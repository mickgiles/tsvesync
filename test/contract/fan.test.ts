import { parseErrorCode } from '../../src/core/errors';
import { bumpLevel, isDict, isNil, parseModel, type Json } from '../../src/core/util';
import { PedestalFanResultSchema, TowerFanResultSchema, type PedestalFanResult } from '../../src/devices/fan/models';
import { contractSuite, rewriteTrace } from '../helpers/contract';

// Intentional divergences, described in docs/divergences/fan.md. Affected traces are replayed
// in full with only the affected expectations rewritten.
const REASON = 'intentional difference from pyvesync (docs/divergences/fan.md)';

const SET_STATUS: Record<string, [string, string]> = {
  setOscillationSwitch: ['oscillationSwitch', 'oscillationSetStatus'],
  setMuteSwitch: ['muteSwitch', 'muteSetStatus'],
  setDisplay: ['screenSwitch', 'displaySetStatus'],
};

const inner = (call: Json | undefined): Json | null => {
  const r = call?.response;
  return isDict(r) && isDict(r.result?.result) && parseErrorCode(r).code === 0 ? r.result.result : null;
};

function correct(trace: Json): void {
  const pedestal = trace.className === 'VeSyncPedestalFan';
  const recorded: Json = { ...trace.initialState };
  const fixed: Json = {};
  const now = (k: string) => (k in fixed ? fixed[k] : recorded[k]);

  for (const step of trace.steps as Json[]) {
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      recorded[k] = v;
      delete fixed[k];
    }
    const before = now('fanLevel');
    const modeBefore = now('mode');
    Object.assign(recorded, step.state);
    step.state ??= {};
    const call: Json | undefined = step.calls[0];
    const payload: Json = call?.body?.payload ?? {};
    const data: Json = payload.data ?? {};
    const ok = step.result === true && !step.error;

    if (payload.method === 'setLevel') {
      if (isNil(step.args?.[0]) && isNil(data.manualSpeedLevel)) {
        const level = bumpLevel<number>(before, trace.capabilities.fanLevels);
        data.manualSpeedLevel = level;
        if (ok) {
          fixed.fanLevel = level;
          if (!pedestal) fixed.fanSetLevel = level;
        }
      } else if (ok) {
        delete fixed.fanLevel;
        delete fixed.fanSetLevel;
      }
      // A speed change takes the fan out of turbo.
      if (ok && modeBefore === 'turbo') fixed.mode = 'normal';
    }
    if (ok && (payload.method === 'setTowerFanMode' || payload.method === 'setFanMode')) delete fixed.mode;

    if (!pedestal && ok && SET_STATUS[payload.method]) {
      const [wire, key] = SET_STATUS[payload.method];
      fixed[key] = data[wire] ? 'on' : 'off';
    }

    const details = step.method === 'getDetails' || step.method === 'update' ? inner(call) : null;
    if (details) {
      if (!pedestal && parseModel(TowerFanResultSchema, details)) {
        for (const k of Object.keys(fixed)) delete fixed[k];
      }
      const res = pedestal ? parseModel<PedestalFanResult>(PedestalFanResultSchema, details) : null;
      if (res) {
        delete fixed.fanLevel;
        delete fixed.mode;
        fixed.oscillationCoordinates = res.oscillationCoordinate;
        if (res.oscillationRange) fixed.oscillationRange = res.oscillationRange;
      }
    }

    if (pedestal && ok && payload.method === 'setOscillationStatus') {
      const sent = Object.fromEntries(['left', 'right', 'top', 'bottom'].filter((k) => k in data).map((k) => [k, data[k]]));
      if (Object.keys(sent).length && now('oscillationRange')) fixed.oscillationRange = { ...now('oscillationRange'), ...sent };
    }

    if (pedestal) {
      const h = recorded.horizontalOscillationStatus;
      const v = recorded.verticalOscillationStatus;
      if (!isNil(h) && !isNil(v)) fixed.oscillationStatus = h === 'on' ? h : v;
    }
    Object.assign(step.state, structuredClone(fixed));
  }
}

contractSuite('fan', { correct: rewriteTrace(REASON, correct, { strict: true }) });
