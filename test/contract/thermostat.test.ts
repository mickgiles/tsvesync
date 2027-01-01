import {
  ThermostatScheduleOrHoldOptions as Hold, ThermostatWorkModes as Mode, ThermostatWorkStatusCodes as Status,
} from '../../src/core/const';
import { isDict, isNil, parseModel, type Json } from '../../src/core/util';
import { ResultThermostatDetailsSchema, parseMinorDetails } from '../../src/devices/thermostat/models';
import { contractSuite, rewriteTrace } from '../helpers/contract';

// Intentional divergences, described in docs/divergences/thermostat.md. Affected traces are replayed
// in full with only the affected expectations rewritten.
const REASON = 'pyvesync bug fixed (docs/divergences/thermostat.md)';

/** State written by each accepted command: wire key -> state key. */
const WRITES: Record<string, Record<string, string>> = {
  setTsMode: { tsMode: 'workMode' },
  setFanMode: { fanMode: 'fanMode' },
  setECOType: { ecoType: 'ecoType' },
  setLockStatus: { lockStatus: 'lockStatus' },
  setHoldStatus: { heatToTemp: 'heatToTemp', coolToTemp: 'coolToTemp' },
};

const inner = (call: Json | undefined): Json | null => {
  const r = call?.response;
  return r?.code === 0 && r.result?.code === 0 && isDict(r.result.result) ? r.result.result : null;
};

function correct(trace: Json): void {
  const recorded: Json = { ...trace.initialState };
  const fixed: Json = {};
  if (isNil(recorded.workStatus) && recorded.isRunning === true) trace.initialState.isRunning = false;

  for (const step of trace.steps as Json[]) {
    for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
      recorded[k] = v;
      delete fixed[k];
    }
    Object.assign(recorded, step.state);
    step.state ??= {};
    const call: Json | undefined = step.calls[0];
    const payload: Json = call?.body?.payload ?? {};
    const data: Json = payload.data ?? {};
    const body = inner(call);

    if (payload.method === 'getTsStatus' && parseModel(ResultThermostatDetailsSchema, body)) {
      for (const k of Object.keys(fixed)) if (k !== 'configuration') delete fixed[k];
    }
    if (payload.method === 'getTsMinorInfo' && isNil(recorded.configuration)) {
      const config = parseMinorDetails(body);
      if (config) fixed.configuration = config;
    }
    const now = (k: string) => (k in fixed ? fixed[k] : recorded[k]);
    if (step.result === true && !step.error) {
      if (payload.method === 'setTsMode') {
        if (data.tsMode === Mode.OFF) fixed.workStatus = Status.OFF;
        else if (data.tsMode !== now('workMode')) fixed.workStatus = null;
      }
      if (payload.method === 'setHoldStatus' && ('heatToTemp' in data || 'coolToTemp' in data) && now('scheduleOrHold') === Hold.ON_SCHEDULE) {
        fixed.scheduleOrHold = Hold.ON_HOLD;
      }
      for (const [wire, key] of Object.entries(WRITES[payload.method] ?? {})) if (wire in data) fixed[key] = data[wire];
    }
    Object.assign(step.state, structuredClone(fixed));
    const status = now('workStatus');
    step.state.isRunning = !isNil(status) && status !== Status.OFF;
    step.state.isHeating = status === Status.HEATING || status === Status.EM_HEATING;
    step.state.isCooling = status === Status.COOLING;
  }
}

contractSuite('thermostat', { correct: rewriteTrace(REASON, correct, { strict: true }) });
