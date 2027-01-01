import { Color } from '../../src/core/colors';
import { parseErrorCode } from '../../src/core/errors';
import { isDict, isNil, isPercent, parseModel, type Json } from '../../src/core/util';
import { ResponseValcenoStatus, type ValcenoResponse } from '../../src/devices/bulb/models';
import { hueFromWire } from '../../src/devices/bulb/valceno';
import { contractSuite, sameValue as same, type Correction } from '../helpers/contract';

// Intentional divergences, described in docs/divergences/bulb.md.
const REASONS: Record<string, string> = {
  VeSyncBulbESL100MC: 'ESL100MC applies `action`, compares colors by value and mode, and rejects invalid RGB',
  VeSyncBulbESL100: 'ESL100 reads timers and compares brightness with the current level',
  VeSyncBulbValcenoA19MC: 'XYD0001 keeps its power state when a toggle is rejected, rounds hue and sends the HSV value as brightness',
};

const isDetails = (s: Json) => s.method === 'getDetails' || s.method === 'update';
const succeeded = (s: Json): boolean => {
  const r = s.calls[0]?.response;
  return !s.error && isDict(r) && parseErrorCode(r).code === 0;
};
const colorState = (c: Color | null): Json => {
  const j = c ? c.toJSON() : null;
  return { color: j, hsv: j?.hsv ?? null, rgb: j?.rgb ?? null };
};

/** Outcome of an ESL100MC setStatus call under the fixed rules. `data` is null when no request is sent. */
function mcOutcome(state: Json, [brightness, red, green, blue]: any[]): { result: boolean; data: Json | null; state: Json } {
  const none = (result: boolean) => ({ result, data: null, state: {} });
  const on = state.deviceStatus === 'on';
  const applied = { deviceStatus: 'on', connectionStatus: 'online' };
  if (!isNil(red) && !isNil(green) && !isNil(blue)) {
    const c = Color.fromRgb(red, green, blue);
    if (!c) return none(false);
    if (on && state.colorMode === 'color' && same(c.rgb, state.rgb)) return none(true);
    return {
      result: true,
      data: { action: 'on', speed: 0, brightness: 100, ...c.rgb, colorMode: 'color' },
      state: { ...colorState(c), colorMode: 'color', ...applied },
    };
  }
  if (!isPercent(brightness)) return none(false);
  const level = Math.trunc(brightness);
  if (on && state.colorMode === 'white' && level === state.brightness) return none(true);
  return {
    result: true,
    data: { action: 'on', speed: 0, brightness: level, red: 0, green: 0, blue: 0, colorMode: 'white' },
    state: { brightness: level, colorMode: 'white', ...applied },
  };
}

function mcArgs(s: Json): any[] | null {
  switch (s.method) {
    case 'setStatus': return s.args;
    case 'setBrightness': return [s.args[0]];
    case 'setWhiteMode': return [100];
    case 'setRgb': return [null, ...s.args];
    case 'setHsv': {
      const c = Color.fromHsv(s.args[0], s.args[1], s.args[2]);
      return c ? [null, c.rgb.red, c.rgb.green, c.rgb.blue] : null;
    }
    default: return null;
  }
}

const SUCCESS_V2 = { traceId: '<traceId>', code: 0, msg: null, result: { code: 0, msg: null, traceId: '<traceId>', result: {} } };
const SUCCESS_V1 = { traceId: '<traceId>', code: 0, msg: null, result: {} };

/**
 * Rewrite a trace's expectations for the fixed behavior.
 * Returns null when the trace is unaffected, or `trace: null` when it cannot be rewritten.
 */
function correct(trace: Json): Correction | null {
  if (!REASONS[trace.className]) return null;
  const reason = `${REASONS[trace.className]} (docs/divergences/bulb.md)`;
  const fixed: Json = structuredClone(trace);
  const template: Json | undefined = trace.steps.find((s: Json) => s.calls.length)?.calls[0];
  const recorded: Json = { ...trace.initialState };
  const expected: Json = { ...trace.initialState };
  const diverged = (...keys: string[]) => keys.some((k) => !same(recorded[k], expected[k]));
  const unfixable = { reason, trace: null };
  let changed = false;

  for (const step of fixed.steps as Json[]) {
    Object.assign(recorded, step.seed?.state ?? {});
    Object.assign(expected, step.seed?.state ?? {});
    const delta: Json = step.state ?? {};
    const before = { ...expected };
    const statusDiverged = diverged('deviceStatus');
    Object.assign(recorded, delta);

    // Commands whose recorded outcome depends on state that now differs.
    const dependsOnStatus = (step.method === 'toggleSwitch' && isNil(step.args[0]))
      || (step.method === 'setTimer' && isNil(step.args[1]))
      || (trace.className === 'VeSyncBulbESL100' && step.method === 'setBrightness');
    if (statusDiverged && dependsOnStatus) return unfixable;

    const rewrite = (calls: Json[], result: boolean, state: Json) => {
      Object.assign(step, { calls, result });
      Object.assign(expected, state);
      changed = true;
    };
    const synth = (patch: (body: Json) => void, response: Json): Json | null => {
      if (!template) return null;
      const call = structuredClone(template);
      patch(call.body);
      return { ...call, response, status: 200 };
    };

    if (trace.className === 'VeSyncBulbESL100MC') {
      const args = mcArgs(step);
      if (args) {
        const out = mcOutcome(before, args);
        const recordedData = step.calls[0]?.body.payload.data ?? null;
        if (same(out.data, recordedData) && (out.data || out.result === step.result)) {
          if (out.data && step.result === true) Object.assign(expected, delta, out.state);
          else Object.assign(expected, delta);
        } else if (!out.data) rewrite([], out.result, {});
        else if (step.calls.length) return unfixable;
        else {
          const call = synth((b) => { b.payload = { data: out.data, method: 'setLightStatus', source: 'APP' }; }, SUCCESS_V2);
          if (!call) return unfixable;
          rewrite([call], true, out.state);
        }
      } else {
        Object.assign(expected, delta);
        const inner = isDetails(step) && succeeded(step) ? step.calls[0].response.result?.result : null;
        if (isDict(inner) && typeof inner.colorMode === 'string' && (inner.action === 'on' || inner.action === 'off')) {
          Object.assign(expected, colorState(Color.fromRgb(inner.red ?? 0, inner.green ?? 0, inner.blue ?? 0)), {
            deviceStatus: inner.action, colorMode: inner.colorMode, brightness: recorded.brightness,
          });
        }
      }
    } else if (trace.className === 'VeSyncBulbESL100') {
      const level = step.method === 'setBrightness' && isPercent(step.args[0]) ? Math.trunc(step.args[0]) : null;
      const redundant = level !== null && before.deviceStatus === 'on' && level === before.brightness;
      const answer = step.method === 'getTimer' && succeeded(step) ? step.calls[0].response.result?.timers : null;
      const timers = isDict(answer) ? [answer] : answer;
      if (redundant && step.calls.length) rewrite([], true, {});
      else if (level !== null && !redundant && !step.calls.length && step.result === true) {
        const call = synth((b) => {
          for (const k of ['action', 'counterTime', 'timerId']) delete b[k];
          Object.assign(b, { method: 'smartBulbBrightnessCtl', brightNess: level, status: 'on' });
        }, SUCCESS_V1);
        if (!call) return unfixable;
        call.path = '/cloud/v1/deviceManaged/smartBulbBrightnessCtl';
        rewrite([call], true, { brightness: level, deviceStatus: 'on', connectionStatus: 'online' });
      } else if (Array.isArray(timers) && timers.length) {
        const t = timers[0];
        const secs = Number(t.counterTimer ?? t.counterTime);
        rewrite(step.calls, step.result, { ...delta, timer: { id: Number(t.timerID), timerDuration: secs, action: t.action, timeRemaining: secs, status: 'active' } });
      } else if (step.method === 'clearTimer' && diverged('timer') && !step.calls.length && before.timer) {
        const call = synth((b) => {
          for (const k of ['action', 'counterTime', 'brightNess']) delete b[k];
          Object.assign(b, { method: 'deleteTimer', timerId: String(before.timer.id), status: '1' });
        }, SUCCESS_V1);
        if (!call) return unfixable;
        call.path = '/cloud/v1/deviceManaged/timer/deleteTimer';
        rewrite([call], true, { timer: null, connectionStatus: 'online' });
      } else Object.assign(expected, delta);
    } else if (['turnOn', 'turnOff', 'toggleSwitch'].includes(step.method) && step.result === false && step.calls.length) {
      const { deviceStatus: _dropped, ...rest } = delta;
      Object.assign(expected, rest);
      changed = true;
    } else {
      Object.assign(expected, delta);
      // Every accepted XYD0001 status, from a poll or a setLightStatusV2 command, sets the color.
      const method = step.calls[0]?.body?.payload?.method;
      const data = method === 'setLightStatusV2' ? step.calls[0].body.payload.data : null;
      if (isDict(data) && data.colorMode === 'hsv' && data.brightness === '' && typeof data.value === 'number') {
        Object.assign(data, { brightness: data.value, value: '' });
        changed = true;
      }
      const applied = (method === 'getLightStatusV2' || method === 'setLightStatusV2') && succeeded(step);
      const r = applied ? parseModel<ValcenoResponse>(ResponseValcenoStatus, step.calls[0].response)?.result.result : null;
      if (r) Object.assign(expected, colorState(Color.fromHsv(hueFromWire(r.hue), r.saturation / 100, r.value)));
    }

    const keys = Object.keys(expected).filter((k) => k in delta || !same(before[k], expected[k]));
    if (keys.some((k) => !same(recorded[k], expected[k]))) changed = true;
    step.state = Object.fromEntries(keys.map((k) => [k, expected[k]]));
  }
  return changed ? { reason, trace: fixed, strict: true } : null;
}

contractSuite('bulb', { correct });
