import { ThermostatAlarmCodes, ThermostatReminderCodes } from '../../core/const';
import { keyForValue, opt, parseModel, req, type Schema } from '../../core/util';
import type { ThermostatAlarm, ThermostatMinorDetails, ThermostatReminder, ThermostatSimpleRoutine } from './base';

// Response schemas mirroring pyvesync's thermostat_models.py. Configuration keys are camelCased.

export interface ResultThermostatDetails {
  supportMode: number[];
  workMode: number;
  workStatus: number;
  fanMode: number;
  fanStatus: number;
  tempUnit: string;
  temperature: number;
  humidity: number;
  heatToTemp: number;
  coolToTemp: number;
  lockStatus: boolean;
  scheduleOrHold: number;
  holdEndTime: number;
  holdOption: number;
  deadband: number;
  ecoType: number;
  alertStatus: number;
  routines: ThermostatSimpleRoutine[];
  routineRunningId: number | null;
}

// pyvesync reads setpoints as integers, which drops the half degrees used in Celsius.
export const ResultThermostatDetailsSchema: Schema = {
  supportMode: ['int'], workMode: 'int', workStatus: 'int', fanMode: 'int', fanStatus: 'int', tempUnit: 'str',
  temperature: 'float', humidity: 'int', heatToTemp: 'float', coolToTemp: 'float', lockStatus: 'bool',
  scheduleOrHold: 'int', holdEndTime: 'int', holdOption: 'int', deadband: 'int', ecoType: 'int', alertStatus: 'int',
  routines: [{ name: 'str', routineId: 'int' }], routineRunningId: opt('int'),
};

const ReminderSchema: Schema = {
  code: 'int', enabled: 'bool', frequency: 'int', lastMaintenanceTime: opt('int', null, 'lastMaintenTime'),
};
const AlarmSchema: Schema = {
  code: 'int', enabled: 'bool', auxRuntimeLimit: opt('int', null, 'auxRunTimeLimit'),
};

const MinorDetailsSchema: Schema = {
  mcuVersion: 'str',
  hvacCapacity: req('int', 'hvacCapcity'),
  timestamp: req('int', 'timeStamp'),
  timeZone: 'int',
  offsetInSec: 'int',
  timeFmt: 'int',
  dateFmt: 'int',
  fanDelayTime: 'int',
  fanCirculationTime: req('int', 'fanCirTime'),
  hvacProtectTime: req('int', 'hvacProtecTime'),
  hvacMinOnTime: 'int',
  auxMinOnTime: 'int',
  screenBrightness: 'int',
  standbyTimeout: req('int', 'standbyTimeOut'),
  auxLowTemperature: req('int', 'auxLowBalanceTemp'),
  auxHighTemperature: req('int', 'auxHighBalanceTemp'),
  keytone: req('bool', 'keyTone'),
  smartScheduleEnabled: 'bool',
  timeToTempEnabled: 'bool',
  earlyOnEnabled: 'bool',
  reminderList: [ReminderSchema],
  alarmList: [AlarmSchema],
};

const codeName = (codes: Record<string, number>, code: number): string => keyForValue(codes, code) ?? 'UNKNOWN';

export function parseMinorDetails(data: unknown): ThermostatMinorDetails | null {
  const parsed = parseModel<ThermostatMinorDetails>(MinorDetailsSchema, data);
  if (!parsed) return null;
  return {
    ...parsed,
    reminderList: parsed.reminderList.map((r): ThermostatReminder => ({
      code: r.code, enabled: r.enabled, frequency: r.frequency,
      codeName: codeName(ThermostatReminderCodes, r.code), lastMaintenanceTime: r.lastMaintenanceTime,
    })),
    alarmList: parsed.alarmList.map((a): ThermostatAlarm => ({
      code: a.code, enabled: a.enabled,
      codeName: codeName(ThermostatAlarmCodes, a.code), auxRuntimeLimit: a.auxRuntimeLimit,
    })),
  };
}
