import { parseErrorCode } from '../../src/core/errors';
import { Timer } from '../../src/core/timer';
import { isDict, isNil, parseModel, toInt, type Json } from '../../src/core/util';
import { ClassicLVHumidResultSchema, Levoit1000SResultSchema, resolveClassicAliases } from '../../src/devices/humidifier/classic-models';
import { atTime as at, contractSuite, type Correction } from '../helpers/contract';
import { CONTRACT_SCOPES } from '../helpers/contract-scope';

// Intentional divergences, described in docs/divergences/humidifier-classic.md. Affected traces are
// replayed with their expectations corrected.

const DOC = 'see docs/divergences/humidifier-classic.md';
const SETS_POWER = ['turnOn', 'turnOff', 'toggleSwitch', 'setMode', 'setAutoMode', 'setManualMode', 'setSleepMode'];
const IGNORE = { autoEnabled: "pyvesync's auto_enabled checks `self.mode in [AUTO, self.mode, HUMIDITY]`, which is always True" };
const SUCCESS = { traceId: '<traceId>', code: 0, msg: null, result: { traceId: '<traceId>', code: 0, result: {} } };

const startAct = (action: string) => [{ type: 'powerSwitch', num: 0, act: action === 'on' ? 1 : 0 }];

function innerOf(call: Json | undefined): Json | null {
  const r = call?.response;
  return isDict(r) && parseErrorCode(r).code === 0 && isDict(r.result) && isDict(r.result.result) ? r.result.result : null;
}

/** Rewrite one trace in place. Returns false when that is not possible. */
function rewrite(trace: Json): boolean {
  const v2 = trace.className === 'VeSyncHumid1000S';
  const steps: Json[] = trace.steps;
  const template = structuredClone(steps.find((s) => s.calls.length)?.calls[0]) as Json | undefined;
  const recorded: Json = { ...trace.initialState };
  // State that differs from the recording from this point on.
  const fixed: Json = {};
  let timer: Timer | null = null;

  for (const step of steps) {
    const args: any[] = step.args ?? [];
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      recorded[k] = v;
      delete fixed[k];
      if (k === 'timer') timer = null;
    }
    const power = 'deviceStatus' in fixed ? fixed.deviceStatus : recorded.deviceStatus;
    Object.assign(recorded, step.state ?? {});
    step.state ??= {};

    const call: Json | undefined = step.calls[0];
    const payload: Json = call?.body?.payload ?? {};
    const ok = step.result === true && !step.error && call !== undefined;
    const startTimer = (remaining: number, action: string = recorded.timer.action): Timer => {
      const { id, timerDuration } = recorded.timer;
      return (timer = at(step.now, () => new Timer({ id, timerDuration, action, remaining })));
    };

    switch (step.method) {
      case 'getDetails':
      case 'update': {
        if (v2 || step.error || !Object.keys(fixed).length) break;
        const raw = innerOf(call);
        if (!raw || !('enabled' in raw)) break;
        delete fixed.deviceStatus;
        if (!isNil(raw.warm_level)) delete fixed.warmMistEnabled;
        break;
      }
      case 'setWarmLevel':
        if (ok) fixed.warmMistEnabled = args[0] > 0;
        break;
      case 'setTimer': {
        if (!call) break;
        const action = args[1] ?? (power === 'on' ? 'off' : 'on');
        if (v2) Object.assign(payload, { method: 'addTimerV2', data: { startAct: startAct(action), total: args[0] } });
        else payload.data.action = action;
        if (ok) startTimer(args[0], action);
        break;
      }
      case 'getTimer': {
        if (!call) break;
        const inner = innerOf(call);
        if (v2) {
          payload.method = 'getTimerV2';
          if (inner && isNil(inner.timers)) inner.timers = [];
          for (const t of inner?.timers ?? []) {
            t.startAct = startAct(t.action);
            delete t.action;
          }
        }
        if (isDict(step.result) && inner) {
          recorded.timer = step.result;
          const t = startTimer(Number(inner.timers[0].remain));
          step.result = at(step.now, () => t.toJSON());
        }
        break;
      }
      case 'clearTimer':
        if (v2 && call) payload.method = 'delTimerV2';
        else if (v2 && !step.error) {
          // pyvesync refuses without a known timer; the V2 form cancels timer 1.
          if (!template) return false;
          const added = structuredClone(template);
          Object.assign(added.body.payload, { method: 'delTimerV2', data: { id: 1 } });
          Object.assign(added, { response: structuredClone(SUCCESS), status: 200 });
          Object.assign(step, { calls: [added], result: true });
          step.state.connectionStatus = 'online';
        }
        if (ok) timer = null;
        break;
      default:
        if (!v2 && call && step.method === 'toggleSwitch' && isNil(args[0])) {
          const on = power !== 'on';
          payload.data.enabled = on;
          if (ok) fixed.deviceStatus = on ? 'on' : 'off';
        } else if (ok && SETS_POWER.includes(step.method)) delete fixed.deviceStatus;
    }

    Object.assign(step.state, fixed);
    const live = timer as Timer | null;
    if (live) step.state.timer = at(step.now, () => live.toJSON());
  }
  return true;
}

/** Why a trace diverges, or null when it does not. */
function divergence(trace: Json): string | null {
  const v2 = trace.className === 'VeSyncHumid1000S';
  for (const s of trace.steps as Json[]) {
    const [arg] = s.args ?? [];
    const ok = s.result === true && s.calls.length > 0;
    if (v2) {
      if (['getTimer', 'setTimer', 'clearTimer'].includes(s.method)) return 'VeSyncHumid1000S uses the V2 timer requests';
    } else if ((s.method === 'setTimer' && ok) || (s.method === 'getTimer' && isDict(s.result))) {
      return 'timers count down from the real remaining time';
    } else if (s.method === 'toggleSwitch' && isNil(arg) && s.calls.length > 0) {
      return 'toggleSwitch() without an argument flips the power state';
    } else if (s.method === 'setWarmLevel' && arg === 0 && ok) {
      return 'setWarmLevel(0) clears warmMistEnabled';
    }
  }
  return null;
}

const MIST_SELECTS_MANUAL = ['Classic300S', 'Dual200S'];

/** True when a status read in this step replaces the mist level, mode and display state. */
function readsStatus(v2: boolean, step: Json): boolean {
  if ((step.method !== 'getDetails' && step.method !== 'update') || step.error) return false;
  const call: Json | undefined = step.calls[0];
  const raw = innerOf(call);
  if (!raw || toInt(call!.response.result.code) !== 0) return false;
  return v2
    ? parseModel(Levoit1000SResultSchema, raw) !== null
    : parseModel(ClassicLVHumidResultSchema, resolveClassicAliases(raw)) !== null;
}

/**
 * Rewrite state that mist level and display commands leave behind, and the request that turns the
 * VeSyncHumid1000S night light off through `setNightlightBrightness(0)`. Returns the reasons that applied.
 */
function rewriteSideEffects(trace: Json): string[] {
  const v2 = trace.className === 'VeSyncHumid1000S';
  const banded = trace.capabilities?.mistLevels?.length === 9;
  const recorded: Json = { ...trace.initialState };
  const fixed: Json = {};
  const reasons = new Set<string>();
  const now = (k: string) => (k in fixed ? fixed[k] : recorded[k]);
  const fix = (k: string, v: unknown, why: string) => {
    if (v !== recorded[k]) reasons.add(why);
    fixed[k] = v;
  };

  for (const step of trace.steps as Json[]) {
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      recorded[k] = v;
      delete fixed[k];
    }
    const brightness = now('nightlightBrightness');
    Object.assign(recorded, step.state ?? {});
    step.state ??= {};
    const payload: Json = step.calls[0]?.body?.payload ?? {};
    const data: Json = payload.data ?? {};
    const ok = step.result === true && !step.error && step.calls.length > 0;

    if (readsStatus(v2, step)) {
      for (const k of Object.keys(fixed)) {
        if (k !== 'nightlightBrightness' || !isNil(innerOf(step.calls[0])!.nightLight)) delete fixed[k];
      }
    }
    if (v2 && step.method === 'setNightlightBrightness' && payload.method === 'setLightStatus') {
      if (data.nightLightSwitch === 0 && data.brightness === 0) {
        const why = 'setNightlightBrightness(0) keeps the previous brightness on VeSyncHumid1000S';
        data.brightness = brightness || 100;
        reasons.add(why);
        if (ok) fix('nightlightBrightness', data.brightness, why);
      } else if (ok) delete fixed.nightlightBrightness;
    }
    if (ok && step.method === 'setMistLevel') {
      const level: number = step.args[0];
      if (banded) fix('mistLevel', Math.ceil(level / 3), 'mistLevel keeps the coarse band after setMistLevel()');
      if (MIST_SELECTS_MANUAL.includes(trace.setupEntry) && ['auto', 'sleep'].includes(now('mode'))) {
        fix('mode', 'manual', 'setMistLevel() moves this model to manual');
      }
    }
    if (ok && payload.method === 'setHumidityMode') delete fixed.mode;
    if (ok && v2 && payload.method === 'setDisplay' && recorded.deviceStatus === 'on') {
      fix('displayStatus', data.screenSwitch ? 'on' : 'off', 'displayStatus follows toggleDisplay() on VeSyncHumid1000S');
    }
    Object.assign(step.state, fixed);
  }
  return [...reasons];
}

function correct(recorded: Json): Correction | null {
  const why = divergence(recorded);
  const trace = structuredClone(recorded);
  if (why && !rewrite(trace)) return { reason: `${why} (${DOC})`, trace: null, strict: true };
  const reasons = [...(why ? [why] : []), ...rewriteSideEffects(trace)];
  if (!reasons.length) return null;
  return { reason: `${reasons.join('; ')} (${DOC})`, trace, strict: true };
}

contractSuite('humidifier', {
  only: CONTRACT_SCOPES['humidifier-classic'].only,
  ignore: IGNORE,
  correct,
});
