import { opt, type Schema } from '../../core/util';

// Response schemas mirroring pyvesync's humidifier_models.py and bypass_models.py.
// Fields the drivers never read stay required, so the same responses are rejected.

/** Status fields shared by every humidifier that uses the camelCase protocol. */
const COMMON = {
  powerSwitch: 'int',
  humidity: 'int',
  targetHumidity: 'int',
  virtualLevel: 'int',
  mistLevel: 'int',
  workMode: 'str',
  waterLacksState: 'int',
  waterTankLifted: 'int',
  autoStopSwitch: 'int',
  autoStopState: 'int',
  screenSwitch: 'int',
  screenState: 'int',
} as const satisfies Schema;

export interface CommonStatus {
  powerSwitch: number;
  humidity: number;
  targetHumidity: number;
  virtualLevel: number;
  mistLevel: number;
  workMode: string;
  waterLacksState: number;
  waterTankLifted: number;
  autoStopSwitch: number;
  autoStopState: number;
  screenSwitch: number;
  screenState: number;
}

const SCHEDULING = { scheduleCount: 'int', timerRemain: 'int', errorCode: 'int' } as const satisfies Schema;

const EVAPORATIVE = {
  autoPreference: 'int',
  childLockSwitch: 'int',
  filterLifePercent: 'int',
  temperature: 'int',
} as const satisfies Schema;

export interface EvaporativeStatus extends CommonStatus {
  autoPreference: number;
  childLockSwitch: number;
  filterLifePercent: number;
  /** Tenths of a degree Fahrenheit. */
  temperature: number;
  dryingMode: DryingModeStatus | null;
}

const DryingModeModel = {
  dryingLevel: 'int',
  autoDryingSwitch: 'int',
  dryingState: 'int',
  dryingRemain: 'int',
} as const satisfies Schema;

export interface DryingModeStatus {
  dryingLevel: number;
  autoDryingSwitch: number;
  dryingState: number;
  dryingRemain: number;
}

/** Superior 6000S status. */
export const Superior6000SResult: Schema = {
  ...COMMON,
  ...SCHEDULING,
  ...EVAPORATIVE,
  dryingMode: opt(DryingModeModel),
};

export interface Superior6000SStatus extends EvaporativeStatus {
  timerRemain: number;
}

const SproutSensorcontent = { selfSensorMac: 'str', selfSenorBattery: 'int', selfSensorStatus: 'str' } as const satisfies Schema;
const SproutGuardinginfo = { guarding: 'int', remainTS: 'int' } as const satisfies Schema;
const SproutNightlight = { nightLightSwitch: 'int', brightness: 'int', colorTemperature: 'int' } as const satisfies Schema;
const SproutBreathinglamp = {
  breathingLampSwitch: 'int',
  colorTemperature: 'int',
  timeInterval: 'int',
  brightnessStart: 'int',
  brightnessEnd: 'int',
} as const satisfies Schema;

/** Sprout humidifier status. */
export const SproutHumidifierResult: Schema = {
  ...COMMON,
  ...EVAPORATIVE,
  autoModePreference: 'int',
  waterShortageDryingSwitch: 'int',
  hepaFilterLifePercent: 'int',
  lampSwitch: 'int',
  lampType: 'int',
  dumpedState: 'int',
  roomSize: 'int',
  supportLampAct: 'int',
  lastDryingCompletedTime: 'int',
  afterDryLastHumidityTime: 'int',
  sensorContent: opt(SproutSensorcontent),
  breathingLamp: opt(SproutBreathinglamp),
  guardingInfo: opt(SproutGuardinginfo),
  dryingMode: opt(DryingModeModel),
  nightLight: opt(SproutNightlight),
};

export interface SproutStatus extends EvaporativeStatus {
  waterShortageDryingSwitch: number;
  hepaFilterLifePercent: number;
  breathingLamp: {
    breathingLampSwitch: number;
    colorTemperature: number;
    timeInterval: number;
    brightnessStart: number;
    brightnessEnd: number;
  } | null;
  nightLight: { nightLightSwitch: number; brightness: number; colorTemperature: number } | null;
}

/** LV600S (LUH-A603S) status. */
export const LV600SResult: Schema = {
  ...COMMON,
  ...SCHEDULING,
  totalWorkTime: opt('int', 0),
  warmPower: opt('bool', false),
  warmLevel: opt('int', 0),
};

export interface LV600SStatus extends CommonStatus {
  timerRemain: number;
  warmPower: boolean;
  warmLevel: number;
}

const TimerItemV2Alt: Schema = {
  id: 'int',
  remain: 'int',
  total: 'int',
  startAct: opt([{ type: 'str', act: 'int', num: 'int' }], []),
};

/** `getTimerV2` result. */
export const ResultV2GetTimerV2: Schema = { timers: opt([TimerItemV2Alt], []) };

export interface TimerV2List {
  timers: { id: number; remain: number; total: number; startAct: { type: string; act: number; num: number }[] }[];
}

/** `addTimerV2` result. */
export const ResultV2SetTimer: Schema = { id: 'int' };
