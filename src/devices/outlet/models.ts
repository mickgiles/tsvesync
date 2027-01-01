import { isDict, opt, parseModel, type Json, type Schema } from '../../core/util';
import type { EnergyHistory } from './base';

// Response schemas mirroring pyvesync's outlet_models.py and the timer models in bypass_models.py.

type Opt<T> = T | null;

export interface Details7A { activeTime: number; energy: number; deviceStatus: string; power: unknown; voltage: unknown }
export const Response7AOutlet: Schema = {
  activeTime: 'int', energy: 'float', deviceStatus: 'str',
  // float | str: plain numbers or legacy "hex:hex" readings.
  power: 'any', voltage: 'any',
};

export interface Details10A {
  activeTime: number; deviceStatus: string; connectionStatus: string;
  power: Opt<number>; voltage: Opt<number>; energy: Opt<number>;
}
export const ResponseESW03Details: Schema = {
  activeTime: 'int', deviceStatus: 'str', connectionStatus: 'str',
  power: opt('float'), voltage: opt('float'), energy: opt('float'),
};

export interface Details15A {
  deviceStatus: string; connectionStatus: string; activeTime: number; power: number; voltage: number; energy: Opt<number>;
  nightLightStatus: Opt<string>; nightLightAutomode: Opt<string>; nightLightAutoMode: Opt<string>; nightLightBrightness: Opt<number>;
}
export const Response15AOutletResult: Schema = {
  deviceStatus: 'str', connectionStatus: 'str', activeTime: 'int', power: 'float', voltage: 'float', energy: opt('float'),
  nightLightStatus: opt('str'), nightLightBrightness: opt('int'),
  // The API spells it `nightLightAutomode`. pyvesync 3 reads only the misspelled `nightLightAutoMode`.
  nightLightAutomode: opt('str'), nightLightAutoMode: opt('str'),
};

export interface OutdoorSubDevice { subDeviceNo: number; defaultName: string; subDeviceName: string; subDeviceStatus: string }
export interface DetailsOutdoor {
  deviceStatus: string; connectionStatus: string; activeTime: number; power: number; voltage: number; energy: number;
  subDevices: OutdoorSubDevice[];
}
export const ResponseOutdoorOutletResult: Schema = {
  deviceStatus: 'str', connectionStatus: 'str', activeTime: 'int', power: 'float', voltage: 'float', energy: 'float',
  subDevices: [{ subDeviceNo: 'int', defaultName: 'str', subDeviceName: 'str', subDeviceStatus: 'str' }],
};

export interface DetailsWHOG {
  enabled: boolean; voltage: Opt<number>; power: Opt<number>; energy: Opt<number>; current: Opt<number>;
  highestVoltage: Opt<number>; voltagePtStatus: Opt<boolean>;
}
export const ResponseWHOGResult: Schema = {
  enabled: 'bool', voltage: opt('float'), power: opt('float'), energy: opt('float'), current: opt('float'),
  highestVoltage: opt('float'), voltagePtStatus: opt('bool'),
};

export interface DetailsBSDOG {
  powerSwitch_1: number; realTimeVoltage: Opt<number>; realTimePower: Opt<number>; electricalEnergy: Opt<number>;
  voltageUpperThreshold: Opt<number>; protectionStatus: Opt<string>; currentUpperThreshold: Opt<number>;
}
export const ResponseBSDGO1OutletResult: Schema = {
  powerSwitch_1: 'int', realTimeVoltage: opt('float'), realTimePower: opt('float'), electricalEnergy: opt('float'),
  voltageUpperThreshold: opt('float'), protectionStatus: opt('str'), currentUpperThreshold: opt('float'),
};

export interface DetailsESW10 { enabled: boolean }
export const ResultESW10Details: Schema = { enabled: 'bool' };

// ---- energy history ----

const ResponseEnergyResult: Schema = {
  energyInfos: [{ timestamp: 'int', energyKWH: 'float', money: opt('float') }],
  energyConsumptionOfToday: opt('float'), costPerKWH: opt('float'), maxEnergy: opt('float'), totalEnergy: opt('float'),
};

/** Parse an energy history. Each entry carries `energy` (preferred) or `energyKWH`. */
export function parseEnergyResult(data: unknown): EnergyHistory | null {
  if (!isDict(data) || !Array.isArray(data.energyInfos)) return null;
  const energyInfos = data.energyInfos.map((info: unknown) =>
    isDict(info) && Object.hasOwn(info, 'energy') ? { ...info, energyKWH: info.energy } : info);
  return parseModel<EnergyHistory>(ResponseEnergyResult, { ...data, energyInfos });
}

/** One month (`YYYY-MM`) of a getELECConsumePerMonthLastYear response, in kWh. */
export interface ELECConsumeMonth { month: string; ELECConsume: number }
export const ResultELECConsumePerMonthLastYear: Schema = { ELECConsumeList: [{ month: 'str', ELECConsume: 'float' }] };

/** One hourly record of a getELECConsumeByPeriod response, in kWh. */
export interface ELECConsumeRecord { recordTimeStamp: number; electricalEnergy: number }
export const ResultELECConsumeByPeriod: Schema = { ELECConsumeList: [{ recordTimeStamp: 'int', electricalEnergy: 'float' }] };

// ---- timers ----

export interface Timer7A { timerID: string; counterTimer: number; action: string; timerStatus: string }
export const Timer7AItem: Schema = { timerID: 'str', counterTimer: 'int', action: 'str', timerStatus: 'str' };

export interface TimerV2 { id: number; remain: number; action: string; total: number }
export const ResultV2GetTimer: Schema = { timers: opt([{ id: 'int', remain: 'int', action: 'str', total: 'int' }]) };
export const ResultV2SetTimer: Schema = { id: 'int' };

export interface SetTimerV1 { timerID: string; conflictTimerIds: Opt<string[]> }
export const ResultV1SetTimer: Schema = { timerID: 'str', conflictTimerIds: opt(['str']) };

export interface TimerV1 { timerID: string; counterTimer: string; action: string; status: string; resetTime: string }
const TimerItemV1: Schema = { timerID: 'str', counterTimer: 'str', action: 'str', status: 'str', resetTime: 'str' };
const TimeItemV1: Schema = { timerID: 'str', counterTime: 'str', action: 'str', status: 'str', resetTime: 'str', uuid: 'str' };

export const ResultV1GetTimerList: Schema = { timers: opt('any') };

/**
 * Resolve the `timers` union of a v1 timer list the way mashumaro does.
 * A single object, the form the ESL100 answers with, becomes a one-item list.
 * Returns the list, 'other' for the counterTime shape, or null when absent or unrecognized.
 */
export function parseTimerListV1(timers: unknown): TimerV1[] | 'other' | null {
  if (isDict(timers)) {
    // pyvesync's readers ignore a single object. Its union declares only `counterTimer` for one, so try that first.
    const one = parseModel<TimerV1>(TimerItemV1, timers);
    if (one) return [one];
    return parseModel(TimeItemV1, timers) ? 'other' : null;
  }
  if (!Array.isArray(timers)) return null;
  if (timers.length === 0) return [];
  const list = (item: Schema) => parseModel<{ timers: Json[] }>({ timers: [item] }, { timers });
  if (list(TimeItemV1)) return 'other';
  return (list(TimerItemV1)?.timers as TimerV1[] | undefined) ?? null;
}
