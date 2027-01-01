import { parseErrorCode } from '../../src/core/errors';
import { isDict, parseModel, type Json } from '../../src/core/util';
import { Response15AOutletResult, type Details15A } from '../../src/devices/outlet/models';
import { contractSuite, rewriteTrace, sameValue as same, type Correction } from '../helpers/contract';

// Intentional divergences, described in docs/divergences/outlet.md.
const OUTDOOR_FIX = 'ESO15-TB applies per-socket state (docs/divergences/outlet.md)';
const TIMER_FIX = 'ESW15 setTimer accepts only valid actions (docs/divergences/outlet.md)';
const AUTOMODE_FIX = 'ESW15 reads nightLightAutomode (docs/divergences/outlet.md)';

const fixPath = (path: string): string => path.replace('/deviceManaged//timer/getTimers', '/deviceManaged/timer/getTimers');

const isDetails = (s: Json) => s.method === 'getDetails' || s.method === 'update';

/** Status of this socket in a successful outdoor details response. */
function socketStatus(trace: Json, step: Json): string | null {
  if (!isDetails(step) || step.error) return null;
  const resp = step.calls[0]?.response;
  const subs = resp?.code === 0 ? resp.result?.subDevices : null;
  if (!Array.isArray(subs) || trace.device.subDeviceNo == null) return null;
  const hit = subs.filter((s: Json) => Number(s.subDeviceNo) === Number(trace.device.subDeviceNo)).pop();
  return hit?.subDeviceStatus ?? null;
}

const validAction = (a: unknown) => a == null || a === 'on' || a === 'off';

/**
 * Rewrite a trace's expectations for the fixed behavior.
 * Returns null when the trace is unaffected, or a reason with `trace: null` when it cannot be rewritten.
 */
function correct(trace: Json): Correction | null {
  const outdoor = trace.className === 'VeSyncOutdoorPlug';
  const esw15 = trace.className === 'VeSyncOutlet15A';
  if (!outdoor && !esw15) return null;
  const reason = outdoor ? OUTDOOR_FIX : TIMER_FIX;
  const key = outdoor ? 'deviceStatus' : 'timer';
  const fixed: Json = structuredClone(trace);
  const template: Json | undefined = esw15
    ? trace.steps.find((s: Json) => s.method === 'setTimer' && s.calls.length && s.result === true)?.calls[0]
    : undefined;

  let recorded = trace.initialState[key];
  let status = trace.initialState.deviceStatus;
  let expected = recorded;
  let changed = false;

  for (const step of fixed.steps as Json[]) {
    const seed = step.seed?.state ?? {};
    if (key in seed) recorded = expected = seed[key];
    if ('deviceStatus' in seed) status = seed.deviceStatus;
    const diverged = !same(recorded, expected);
    if (key in step.state) recorded = step.state[key];

    if (outdoor) {
      if (diverged && ((step.method === 'toggleSwitch' && step.args[0] == null) || (step.method === 'setTimer' && step.args[1] == null))) {
        return { reason, trace: null };
      }
      const socket = socketStatus(trace, step);
      if (socket !== null) expected = socket;
      else if (key in step.state) expected = recorded;
    } else if (step.method === 'setTimer') {
      const [duration, action] = step.args;
      if (validAction(action) && !step.calls.length && !step.error) {
        if (!template) return { reason, trace: null };
        const act = action ?? (status === 'off' ? 'on' : 'off');
        const call = structuredClone(template);
        Object.assign(call.body, { action: act, counterTime: String(duration) });
        expected = { id: Number(call.response.result.timerID), timerDuration: duration, action: act, timeRemaining: duration, status: 'active' };
        Object.assign(step, { calls: [call], result: true });
        changed = true;
      } else if (!validAction(action) && step.calls.length) {
        Object.assign(step, { calls: [], result: false });
        changed = true;
      } else if (key in step.state) expected = recorded;
    } else if (step.method === 'clearTimer' && diverged) {
      if (!expected || !step.calls.length || String(step.calls[0].body.timerId) !== String(expected.id)) return { reason, trace: null };
      if (key in step.state) expected = recorded;
    } else if (key in step.state) expected = recorded;

    if (!same(recorded, expected)) changed = true;
    step.state[key] = expected;
    if ('deviceStatus' in step.state) status = step.state.deviceStatus;
  }
  return changed ? { reason, trace: fixed, strict: true } : null;
}

/** Expect the automode an ESW15 status reports under the API's spelling. */
const correctAutomode = rewriteTrace(AUTOMODE_FIX, (trace) => {
  if (trace.className !== 'VeSyncOutlet15A') return;
  const key = 'nightlightAutomode';
  let expected = trace.initialState?.[key] ?? null;
  for (const step of trace.steps as Json[]) {
    if (step.seed?.state && key in step.seed.state) expected = step.seed.state[key];
    const resp = isDetails(step) && !step.error ? step.calls[0]?.response : null;
    const r = isDict(resp) && parseErrorCode(resp).code === 0 ? parseModel<Details15A>(Response15AOutletResult, resp.result) : null;
    if (!r) continue;
    const value = r.nightLightAutomode ?? r.nightLightAutoMode;
    step.state ??= {};
    if (value !== expected || key in step.state) step.state[key] = value;
    expected = value;
  }
});

/** Apply both corrections to a trace. */
function correctAll(trace: Json): Correction | null {
  const first = correct(trace);
  if (first && !first.trace) return first;
  const second = correctAutomode(first?.trace ?? trace);
  if (!first || !second) return first ?? second;
  return { ...first, reason: `${first.reason}; ${second.reason}`, trace: second.trace };
}

contractSuite('outlet', {
  adjustCall: (call) => ({ ...call, path: fixPath(call.path) }),
  correct: correctAll,
});
