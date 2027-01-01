import { opt, type Schema } from '../../core/util';

// Response schemas mirroring pyvesync's purifier_models.py and bypass_models.py
// for the Vital Pet and Eleva families. Output keys keep the wire names.

type Opt = number | null;

// ---- Vital Pet ----

export interface ScreenPreference {
  screenOnType: number;
  screenStartTime: Opt;
  screenEndTime: Opt;
}
const PurifierScreenPreference: Schema = {
  screenOnType: 'int',
  screenStartTime: opt('int'),
  screenEndTime: opt('int'),
};

export interface ChildLockPreference {
  childLockAutoSwitch: number;
  childLockAutoSwitchTime: number;
}
const PurifierChildLockPreference: Schema = {
  childLockAutoSwitch: 'int',
  childLockAutoSwitchTime: 'int',
};

export interface AutoCleanPreference {
  autoCleanState: number;
  autoCleanRemainTime: Opt;
  autoCleanTotalTime: Opt;
  previousCleanTime: Opt;
}
const PurifierAutoCleanPreference: Schema = {
  autoCleanState: 'int',
  autoCleanRemainTime: opt('int'),
  autoCleanTotalTime: opt('int'),
  previousCleanTime: opt('int'),
};

export interface VitalPetStatus {
  powerSwitch: number;
  workMode: string;
  manualSpeedLevel: number;
  fanSpeedLevel: number;
  AQLevel: number;
  PM25: number;
  filterLifePercent: number;
  screenState: number;
  screenSwitch: number;
  childLockSwitch: number;
  scheduleCount: number;
  timerRemain: number;
  errorCode: number;
  VOC: Opt;
  buzzerSwitch: Opt;
  filterRemainDay: Opt;
  filterOpenState: Opt;
  screenPreference: ScreenPreference | null;
  childLockPreference: ChildLockPreference | null;
  autoCleanPreference: AutoCleanPreference | null;
  errorCodes: number[] | null;
  odorLevel: Opt;
  resetFilterDate: Opt;
  cumulativeCleanAir: Opt;
  totalCleanAir: Opt;
}

/** Vital Pet (LAP-P201S) and Vital Pet Pro (LAP-P501S) status. */
export const PurifierVitalPetProResult: Schema = {
  powerSwitch: 'int',
  workMode: 'str',
  manualSpeedLevel: 'int',
  fanSpeedLevel: 'int',
  AQLevel: 'int',
  PM25: 'int',
  filterLifePercent: 'int',
  screenState: 'int',
  screenSwitch: 'int',
  childLockSwitch: 'int',
  scheduleCount: 'int',
  timerRemain: 'int',
  errorCode: 'int',
  VOC: opt('int'),
  buzzerSwitch: opt('int'), // VeSync app Mute switch: 1 = muted, 0 = beep on
  filterRemainDay: opt('int'),
  filterOpenState: opt('int'),
  screenPreference: opt(PurifierScreenPreference),
  childLockPreference: opt(PurifierChildLockPreference),
  autoCleanPreference: opt(PurifierAutoCleanPreference),
  errorCodes: opt(['int']),
  odorLevel: opt('int'),
  resetFilterDate: opt('int'),
  cumulativeCleanAir: opt('int'),
  totalCleanAir: opt('int'),
};

// ---- Eleva ----

const PurifierElevaAutoPreference: Schema = { autoPreferenceType: 'str' };

export interface QuietPeriodStatus {
  quietPeriodSwitch: number;
  modeIdx: number;
  startTime: Opt;
  endTime: Opt;
}
const PurifierQuietPeriod: Schema = {
  quietPeriodSwitch: 'int',
  modeIdx: 'int',
  startTime: opt('int'),
  endTime: opt('int'),
};

export interface ElevaStatus {
  powerSwitch: number;
  filterLifePercent: number;
  workMode: string;
  manualSpeedLevel: number;
  fanSpeedLevel: number;
  AQLevel: number;
  PM25: number;
  screenState: number;
  childLockSwitch: number;
  screenSwitch: number;
  lightDetectionSwitch: number;
  environmentLightState: number;
  timerRemain: number;
  scheduleCount: number;
  errorCode: number;
  filterRemainDay: Opt;
  carbonFilterLifePercent: Opt;
  preFilterLifePercent: Opt;
  PM1: Opt;
  PM10: Opt;
  AQI: Opt;
  VOC: Opt;
  NO2: Opt;
  aqiLightMode: Opt;
  group: Opt;
  standbyGuardSwitch: Opt;
  manualGuardSwitch: Opt;
  sleepGuardSwitch: Opt;
  autoPreference: { autoPreferenceType: string } | null;
  quietPeriod: QuietPeriodStatus | null;
  errorCodes: number[] | null;
}

/** Eleva 300X (LAP-C341S) and Eleva 500X (LAP-C511S) status. */
export const PurifierElevaResult: Schema = {
  powerSwitch: 'int',
  filterLifePercent: 'int',
  workMode: 'str',
  manualSpeedLevel: 'int',
  fanSpeedLevel: 'int',
  AQLevel: 'int',
  PM25: 'int',
  screenState: 'int',
  childLockSwitch: 'int',
  screenSwitch: 'int',
  lightDetectionSwitch: 'int',
  environmentLightState: 'int',
  timerRemain: 'int',
  scheduleCount: 'int',
  errorCode: 'int',
  filterRemainDay: opt('int'),
  carbonFilterLifePercent: opt('int'),
  preFilterLifePercent: opt('int'),
  PM1: opt('int'),
  PM10: opt('int'),
  AQI: opt('int'),
  VOC: opt('int'),
  NO2: opt('int'),
  aqiLightMode: opt('int'),
  group: opt('int'),
  standbyGuardSwitch: opt('int'),
  manualGuardSwitch: opt('int'),
  sleepGuardSwitch: opt('int'),
  autoPreference: opt(PurifierElevaAutoPreference),
  quietPeriod: opt(PurifierQuietPeriod),
  errorCodes: opt(['int']),
};

// ---- timers ----

export interface TimerV2Item {
  id: number;
  remain: number;
  total: number;
  startAct: { type: string; act: number; num: number }[];
}
const TimerV2StartAct: Schema = { type: 'str', act: 'int', num: 'int' };
const TimerItemV2Alt: Schema = { id: 'int', remain: 'int', total: 'int', startAct: opt([TimerV2StartAct], []) };
export const ResultV2GetTimerV2: Schema = { timers: opt([TimerItemV2Alt], []) };
export const ResultV2AddTimerV2: Schema = { id: opt('int') };
