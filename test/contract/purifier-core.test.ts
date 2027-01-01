import { DEFAULT_TIMER_ID, statusFromBool, statusFromInt, statusToInt } from '../../src/core/const';
import { parseErrorCode } from '../../src/core/errors';
import { Timer } from '../../src/core/timer';
import { bumpLevel, isDict, isNil, parseModel, toInt, type Json, type Schema } from '../../src/core/util';
import {
  PurifierCoreDetailsResult, PurifierNightlight, PurifierSproutResult, PurifierVitalDetailsResult, ResultV2AddTimerV2, ResultV2GetTimer,
} from '../../src/devices/purifier/core-models';
import { atTime, contractSuite, rewriteTrace, sameValue, traceDiffers, type Correction } from '../helpers/contract';
import { CONTRACT_SCOPES } from '../helpers/contract-scope';

// Intentional divergences, described in docs/divergences/purifier-core.md.
const REASON = 'V2 timers use the app-capture requests (docs/divergences/purifier-core.md)';
/** Classes whose timer commands differ, with the schema of their status response. */
const STATUS: Record<string, Schema> = { VeSyncAirBaseV2: PurifierVitalDetailsResult, VeSyncAirSprout: PurifierSproutResult };
const TIMER_COMMANDS = ['getTimer', 'setTimer', 'clearTimer'];
/** Requests that set the power state when accepted. */
const SETS_POWER = ['setSwitch', 'setLevel', 'setPurifierMode'];
const KEYS = ['timer', 'deviceStatus', 'connectionStatus'];
const SUCCESS = { traceId: '<traceId>', code: 0, msg: null, result: { code: 0, msg: null, traceId: '<traceId>', result: {} } };

const startAct = (action: string) => [{ type: 'powerSwitch', num: 0, act: statusToInt(action) }];
const raised = (step: Json): boolean => String(step.error ?? '').startsWith('VeSync');

/** The response when the device accepted the request. */
function accepted(step: Json): Json | null {
  const r = step.calls[0]?.response;
  return !raised(step) && isDict(r) && parseErrorCode(r).code === 0 ? r : null;
}

/** The inner result of an accepted bypassV2 response. */
function innerOf(step: Json): Json | null {
  const outer = accepted(step)?.result;
  return isDict(outer) && toInt(outer.code) === 0 && isDict(outer.result) ? outer.result : null;
}

/** Rewrite the timer commands in place. Returns false when the trace cannot be rewritten. */
function rewrite(trace: Json): boolean {
  const steps: Json[] = trace.steps;
  const template = structuredClone(steps.find((s) => isDict(s.calls[0]?.body?.payload))?.calls[0]) as Json | undefined;
  const upstream: Json = { ...trace.initialState };
  const expected: Json = Object.fromEntries(KEYS.map((k) => [k, upstream[k]]));
  // A timer introduced by this rewrite, kept live so that it counts down in later steps.
  let live: Timer | null = null;

  for (const step of steps) {
    const args: any[] = step.args ?? [];
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      upstream[k] = v;
      if (k in expected) expected[k] = v;
      if (k === 'timer') live = null;
    }
    const delta: Json = (step.state ??= {});
    const prior = { ...expected };
    const powerDiverged = expected.deviceStatus !== upstream.deviceStatus;
    Object.assign(upstream, delta);

    let call: Json | undefined = step.calls[0];
    const response: Json | null = call && !raised(step) && isDict(call.response) ? call.response : null;
    const follow = (k: string) => {
      expected[k] = upstream[k];
      if (k === 'timer') live = null;
    };
    const start = (id: number, timerDuration: number, action: string, remaining: number) => {
      live = atTime(step.now, () => new Timer({ id, timerDuration, action, remaining }));
    };
    const stop = () => { live = null; expected.timer = null; };
    const snapshot = (): Json | null => {
      const t = live;
      return t ? atTime(step.now, () => t.toJSON()) : expected.timer;
    };
    const succeed = () => {
      delete step.error;
      step.result = true;
    };
    if (response) follow('connectionStatus');

    switch (step.method) {
      case 'getTimer': {
        if (!call) return false;
        call.body.payload.method = 'getTimerV2';
        const inner = innerOf(step);
        const list = parseModel(ResultV2GetTimer, inner);
        if (!inner || !list) break;
        for (const item of inner.timers ?? []) {
          item.startAct = startAct(String(item.action));
          delete item.action;
        }
        // Reading a timer leaves the power state alone.
        const t: Json | undefined = list.timers?.[0];
        if (t) {
          start(t.id, t.total, statusFromInt(statusToInt(t.action)), t.remain);
          step.result = snapshot();
        } else stop();
        break;
      }
      case 'setTimer': {
        const [duration, action] = args;
        if (!isNil(action) && action !== 'off') {
          expected.connectionStatus = prior.connectionStatus;
          Object.assign(step, { calls: [], result: false });
          delete step.error;
          break;
        }
        if (!call) return false;
        Object.assign(call.body.payload, { method: 'addTimerV2', data: { startAct: startAct('off'), total: duration } });
        const resp = accepted(step);
        if (!resp) break;
        const added = isDict(resp.result) ? parseModel(ResultV2AddTimerV2, resp.result.result) : null;
        succeed();
        start(added?.id ?? DEFAULT_TIMER_ID, duration, 'off', duration);
        break;
      }
      case 'clearTimer': {
        if (!call) {
          // pyvesync refuses without a known timer. The V2 form sends the request anyway, for timer 1.
          if (!template || step.error) return false;
          call = { ...structuredClone(template), response: structuredClone(SUCCESS), status: 200 };
          step.calls = [call];
          expected.connectionStatus = 'online';
        }
        Object.assign(call.body.payload, { method: 'delTimerV2', data: { id: expected.timer?.id ?? DEFAULT_TIMER_ID } });
        if (accepted(step)) {
          succeed();
          stop();
        }
        break;
      }
      default: {
        if (powerDiverged && step.method === 'toggleSwitch' && isNil(args[0])) return false;
        if (step.method === 'getDetails' || step.method === 'update') {
          const status = parseModel(STATUS[trace.className], innerOf(step));
          if (status) {
            follow('deviceStatus');
            if (trace.className === 'VeSyncAirBaseV2' && status.timerRemain > 0) follow('timer');
          }
        } else if (step.result === true && SETS_POWER.includes(call?.body?.payload?.method)) follow('deviceStatus');
        for (const k of KEYS) if (k in delta) follow(k);
      }
    }

    expected.timer = snapshot();
    for (const k of KEYS) {
      if (k in delta || !sameValue(prior[k], expected[k])) delta[k] = expected[k];
    }
  }
  return true;
}

function correctTimers(recorded: Json): Correction | null {
  if (!Object.hasOwn(STATUS, recorded.className)) return null;
  if (!(recorded.steps as Json[]).some((s) => TIMER_COMMANDS.includes(s.method))) return null;
  const trace = structuredClone(recorded);
  return { reason: REASON, trace: rewrite(trace) ? trace : null };
}

/** Expect Core purifiers to fill `fanSetLevel` from `level` when the status has no `levelNew`. */
const correctCoreLevel = rewriteTrace('Core fanSetLevel falls back to level (docs/divergences/purifier-core.md)', (trace) => {
  if (trace.className !== 'VeSyncAirBypass') return;
  let upstream = trace.initialState.fanSetLevel;
  let expected = upstream;
  for (const step of trace.steps as Json[]) {
    const seed: Json = step.seed?.state ?? {};
    if ('fanSetLevel' in seed) upstream = expected = seed.fanSetLevel;
    const delta: Json = step.state ?? {};
    const prior = expected;
    if ('fanSetLevel' in delta) upstream = delta.fanSetLevel;
    const payload: Json | undefined = step.calls[0]?.body?.payload;
    if (step.method === 'getDetails' || step.method === 'update') {
      const status = parseModel(PurifierCoreDetailsResult, innerOf(step));
      if (status) expected = status.levelNew || status.level || 0;
    } else if (step.result === true && payload?.method === 'setLevel') expected = payload.data.level;
    else if ('fanSetLevel' in delta) expected = upstream;
    if ('fanSetLevel' in delta || !sameValue(prior, expected)) (step.state ??= {}).fanSetLevel = expected;
  }
});

/** Expect the Sprout Air readings that pyvesync does not take from the status. */
const correctSprout = rewriteTrace('Sprout Air reads nightLight and filterLifePercent (docs/divergences/purifier-core.md)', (trace) => {
  if (trace.className !== 'VeSyncAirSprout') return;
  const expected: Json = Object.fromEntries(['filterLife', 'nightlightStatus', 'nightlightBrightness'].map((k) => [k, trace.initialState[k]]));
  for (const step of trace.steps as Json[]) {
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) if (k in expected) expected[k] = v;
    const prior = { ...expected };
    const status = step.method === 'getDetails' || step.method === 'update' ? parseModel(PurifierSproutResult, innerOf(step)) : null;
    if (status) {
      expected.filterLife = toInt(status.filterLifePercent);
      const light = parseModel(PurifierNightlight, status.nightLight);
      if (light) {
        expected.nightlightStatus = statusFromBool(light.nightLightSwitch);
        expected.nightlightBrightness = light.brightness;
      }
    }
    for (const k of Object.keys(expected)) {
      if (k in (step.state ?? {}) || !sameValue(prior[k], expected[k])) (step.state ??= {})[k] = expected[k];
    }
  }
});

const SPROUT_LEVELS = [1, 2, 3, 4];
const SPROUT_MODES = ['manual', 'auto'];
const FAN_KEYS = ['mode', 'fanLevel', 'fanSetLevel', 'deviceStatus', 'connectionStatus'];
const SHORTCUTS: Record<string, string> = { setAutoMode: 'auto', setSleepMode: 'sleep', setManualMode: 'manual', setTurboMode: 'turbo', setPetMode: 'pet' };

/** Expect four fan levels and no sleep mode on Sprout Air. Not `rewriteTrace`, which overlooks changed capabilities. */
function correctSproutFan(recorded: Json): Correction | null {
  if (recorded.className !== 'VeSyncAirSprout') return null;
  const trace = structuredClone(recorded);
  const caps: Json = trace.capabilities ?? {};
  const capsDiffer = ('fanLevels' in caps && !sameValue(caps.fanLevels, SPROUT_LEVELS)) || ('modes' in caps && !sameValue(caps.modes, SPROUT_MODES));
  if ('fanLevels' in caps) caps.fanLevels = [...SPROUT_LEVELS];
  if ('modes' in caps) caps.modes = [...SPROUT_MODES];

  const steps: Json[] = trace.steps;
  const template = structuredClone(steps.find((s) => isDict(s.calls[0]?.body?.payload))?.calls[0]) as Json | undefined;
  const upstream: Json = { ...trace.initialState };
  const expected: Json = Object.fromEntries(FAN_KEYS.map((k) => [k, upstream[k]]));
  for (const step of steps) {
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      upstream[k] = v;
      if (k in expected) expected[k] = v;
    }
    const delta: Json = step.state ?? {};
    const prior = { ...expected };
    Object.assign(upstream, delta);
    const arg = step.args?.[0];
    const mode = step.method === 'setMode' ? (typeof arg === 'string' ? arg.toLowerCase() : '') : SHORTCUTS[step.method];
    const call: Json | undefined = step.calls[0];
    const payload: Json | undefined = call?.body?.payload;

    let level: number | null = null;
    if (step.method === 'setFanSpeed') {
      if (!isNil(arg)) level = SPROUT_LEVELS.includes(arg) ? arg : null;
      else level = isNil(expected.fanLevel) ? SPROUT_LEVELS[0] : bumpLevel<number>(expected.fanLevel, SPROUT_LEVELS);
    } else if (mode === 'manual') level = SPROUT_LEVELS.includes(expected.fanSetLevel) ? expected.fanSetLevel : SPROUT_LEVELS[0];

    const follow = (...keys: string[]) => { for (const k of keys) expected[k] = upstream[k]; };
    if (mode !== undefined && !SPROUT_MODES.includes(mode)) {
      Object.assign(step, { calls: [], result: false });
      delete step.error;
    } else if (level !== null && (call || template)) {
      const data = { levelIdx: 0, manualSpeedLevel: level, levelType: 'wind' };
      if (call && payload) payload.data = data;
      else {
        // pyvesync refused this level without a request.
        const added = { ...structuredClone(template!), response: structuredClone(SUCCESS), status: 200 } as Json;
        Object.assign(added.body.payload, { method: 'setLevel', data });
        step.calls = [added];
        step.result = true;
        delete step.error;
      }
      if (step.result === true) Object.assign(expected, { mode: 'manual', fanLevel: level, fanSetLevel: level, deviceStatus: 'on', connectionStatus: 'online' });
      else follow(...FAN_KEYS.filter((k) => k in delta));
    } else {
      if (step.method === 'getDetails' || step.method === 'update') {
        if (parseModel(PurifierSproutResult, innerOf(step))) follow(...FAN_KEYS);
      } else if (step.result === true && call) {
        follow('connectionStatus');
        if (payload?.method === 'setSwitch') follow('deviceStatus');
        if (payload?.method === 'setPurifierMode') follow('mode', 'deviceStatus');
      }
      follow(...FAN_KEYS.filter((k) => k in delta));
    }
    for (const k of FAN_KEYS) if (k in delta || !sameValue(prior[k], expected[k])) (step.state ??= {})[k] = expected[k];
  }
  if (!capsDiffer && !traceDiffers(recorded, trace)) return null;
  return { reason: 'Sprout Air has fan levels 1-4 and no sleep mode (docs/divergences/purifier-core.md)', trace };
}

/** Apply `fix` on top of an earlier correction. */
function chain(recorded: Json, prev: Correction | null, fix: (trace: Json) => Correction | null): Correction | null {
  if (prev && !prev.trace) return prev;
  const next = fix(prev?.trace ?? recorded);
  return prev && next ? { ...prev, ...next, reason: `${prev.reason}; ${next.reason}` } : prev ?? next;
}

function correct(recorded: Json): Correction | null {
  return chain(recorded, chain(recorded, chain(recorded, correctTimers(recorded), correctSprout), correctSproutFan), correctCoreLevel);
}

contractSuite('purifier', {
  only: CONTRACT_SCOPES['purifier-core'].only,
  correct,
});
