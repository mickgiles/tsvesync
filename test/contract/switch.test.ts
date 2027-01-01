import { parseErrorCode } from '../../src/core/errors';
import { isDict, isNil, isValidRgb, parseModel, type Json } from '../../src/core/util';
import { ResponseSwitchDetails, parseSwitchResult } from '../../src/devices/switch/models';
import { contractSuite, type Correction } from '../helpers/contract';

// Intentional divergences, described in docs/divergences/switch.md.
const COLOR_FIX = 'ESWD16 rejects out-of-range backlight colors';
const POWER_FIX = 'ESWD16 backlight commands keep the power state';
const DOC = '(docs/divergences/switch.md)';

const BACKLIGHT = ['setBacklightStatus', 'setBacklightColor', 'turnOnRgbBacklight', 'turnOffRgbBacklight'];
const SETS_POWER = ['turnOn', 'turnOff', 'toggleSwitch', 'setBrightness'];

function invalidColor(step: Json): boolean {
  const rgb: unknown[] = step.method === 'setBacklightColor' ? step.args : step.method === 'setBacklightStatus' ? step.args.slice(1) : [];
  return rgb.length === 3 && rgb.every((c) => !isNil(c)) && !isValidRgb(rgb[0], rgb[1], rgb[2]);
}

/** True when the step overwrote `deviceStatus` from a command or a status read. */
function setsPower(step: Json): boolean {
  if (SETS_POWER.includes(step.method)) return step.result === true && step.calls.length > 0;
  if ((step.method !== 'getDetails' && step.method !== 'update') || step.error) return false;
  const resp = step.calls[0]?.response;
  if (!isDict(resp) || parseErrorCode(resp).code !== 0) return false;
  return parseSwitchResult(parseModel(ResponseSwitchDetails, resp)?.result)?.kind === 'dimmer';
}

/**
 * Rewrite expectations so invalid colors are refused and backlight commands keep the power state.
 * `trace` is null when later steps depend on state that has diverged.
 */
function correct(trace: Json): Correction | null {
  if (trace.className !== 'VeSyncDimmerSwitch') return null;
  const fixed: Json = structuredClone(trace);
  const stale = new Set<string>();
  const fixes = new Set<string>();
  const reason = () => `${[...fixes].join('; ')} ${DOC}`;
  let recorded = trace.initialState?.deviceStatus;
  let expected = recorded;

  for (const step of fixed.steps as Json[]) {
    if (step.seed?.state && 'deviceStatus' in step.seed.state) recorded = expected = step.seed.state.deviceStatus;
    step.state ??= {};
    const prior = expected;
    const diverged = recorded !== expected;
    const moved = 'deviceStatus' in step.state;
    if (moved) recorded = step.state.deviceStatus;

    if (invalidColor(step)) {
      fixes.add(COLOR_FIX);
      for (const k of Object.keys(step.state)) if (k !== 'deviceStatus') stale.add(k);
      Object.assign(step, { calls: [], result: false, state: {} });
    } else {
      const readsPower = (step.method === 'toggleSwitch' && isNil(step.args[0])) || (step.method === 'setTimer' && isNil(step.args[1]));
      if (stale.size || (diverged && readsPower)) return { reason: reason(), trace: null };
      if (BACKLIGHT.includes(step.method)) {
        if (moved) fixes.add(POWER_FIX);
      } else if (moved || setsPower(step)) expected = recorded;
    }
    if (expected !== prior) step.state.deviceStatus = expected;
    else delete step.state.deviceStatus;
  }
  return fixes.size ? { reason: reason(), trace: fixed, strict: true } : null;
}

contractSuite('switch', { correct });
