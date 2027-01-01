import { parseErrorCode } from '../../src/core/errors';
import { isDict, isNil, parseModel, toInt, type Json, type Schema } from '../../src/core/util';
import { LV600SResult, SproutHumidifierResult, Superior6000SResult, type EvaporativeStatus } from '../../src/devices/humidifier/modern-models';
import { contractSuite, type Correction } from '../helpers/contract';
import { CONTRACT_SCOPES } from '../helpers/contract-scope';

// Intentional divergences, described in docs/divergences/humidifier-modern.md.
const DOC = 'docs/divergences/humidifier-modern.md';
const REASON = 'toggleDryingMode() without an argument flips dryingModeAutoSwitch';
const KEY = 'dryingModeAutoSwitch';
const STATUS: Record<string, Schema> = {
  VeSyncSuperior6000S: Superior6000SResult, VeSyncSproutHumid: SproutHumidifierResult, VeSyncLV600S: LV600SResult,
};
const COMMANDS = ['toggleDryingMode', 'turnOnDryingMode', 'turnOffDryingMode'];

/** An argument-less `toggleDryingMode()` that reaches the device. */
const isFlip = (s: Json): boolean => s.method === 'toggleDryingMode' && isNil(s.args?.[0]) && s.calls.length > 0;
const accepted = (s: Json): boolean => s.result === true && !s.error && s.calls.length > 0;

/** The status a read in this step applied, or null. */
function statusRead(className: string, s: Json): Partial<EvaporativeStatus> | null {
  if ((s.method !== 'getDetails' && s.method !== 'update') || s.error || !STATUS[className]) return null;
  const r = s.calls[0]?.response;
  if (!isDict(r) || parseErrorCode(r).code !== 0 || !isDict(r.result) || toInt(r.result.code) !== 0) return null;
  return parseModel<Partial<EvaporativeStatus>>(STATUS[className], r.result.result);
}

/** Rewrite argument-less drying toggles to flip the auto drying switch. */
function correctDrying(trace: Json): void {
  let upstream = trace.initialState?.[KEY];
  let expected = upstream;

  for (const step of trace.steps as Json[]) {
    if (step.seed?.state && KEY in step.seed.state) upstream = expected = step.seed.state[KEY];
    step.state ??= {};
    const prior = expected;
    if (KEY in step.state) upstream = step.state[KEY];
    const data: Json = step.calls[0]?.body?.payload?.data ?? {};
    const ok = accepted(step);

    if (isFlip(step)) {
      const on = prior !== 'on';
      data.autoDryingSwitch = on ? 1 : 0;
      if (ok) expected = on ? 'on' : 'off';
    } else if ((COMMANDS.includes(step.method) && ok) || KEY in step.state || isDict(statusRead(trace.className, step)?.dryingMode)) {
      expected = upstream;
    }
    if (expected !== prior || KEY in step.state) step.state[KEY] = expected;
  }
}

/** Rewrite the mist band and the Superior 6000S display state after commands. Returns the reasons that applied. */
function correctSideEffects(trace: Json): string[] {
  const banded = trace.capabilities?.mistLevels?.length === 9;
  const recorded: Json = { ...trace.initialState };
  const fixed: Json = {};
  const reasons = new Set<string>();
  const fix = (k: string, v: unknown, why: string) => {
    if (v !== recorded[k]) reasons.add(why);
    fixed[k] = v;
  };

  for (const step of trace.steps as Json[]) {
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      recorded[k] = v;
      delete fixed[k];
    }
    Object.assign(recorded, step.state ?? {});
    step.state ??= {};
    const payload: Json = step.calls[0]?.body?.payload ?? {};

    if (statusRead(trace.className, step)) for (const k of Object.keys(fixed)) delete fixed[k];
    if (accepted(step) && banded && step.method === 'setMistLevel') {
      fix('mistLevel', Math.ceil(step.args[0] / 3), 'mistLevel keeps the coarse band after setMistLevel()');
    }
    if (accepted(step) && trace.className === 'VeSyncSuperior6000S' && payload.method === 'setDisplay') {
      fix('displayStatus', payload.data.screenSwitch ? 'on' : 'off', 'displayStatus follows toggleDisplay() on the Superior 6000S');
    }
    Object.assign(step.state, fixed);
  }
  return [...reasons];
}

function correct(recorded: Json): Correction | null {
  const trace: Json = structuredClone(recorded);
  const reasons: string[] = [];
  if ((trace.steps as Json[]).some(isFlip)) {
    correctDrying(trace);
    reasons.push(REASON);
  }
  reasons.push(...correctSideEffects(trace));
  if (!reasons.length) return null;
  return { reason: `${reasons.join('; ')} (${DOC})`, trace };
}

contractSuite('humidifier', {
  only: CONTRACT_SCOPES['humidifier-modern'].only,
  ignore: {
    autoEnabled: "pyvesync's auto_enabled checks `self.mode in [AUTO, self.mode, HUMIDITY]`, which is always True",
  },
  correct,
});
