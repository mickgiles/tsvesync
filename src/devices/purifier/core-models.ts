import { nullable, opt, type Schema } from '../../core/util';

// Response schemas mirroring pyvesync's purifier_models.py and bypass_models.py.
// Output keys keep the wire names.

const V2AutoPreferences: Schema = {
  autoPreferenceType: 'str',
  roomSize: 'int',
};

export const PurifierNightlight: Schema = {
  nightLightSwitch: 'bool',
  brightness: 'int',
  colorTemperature: 'int',
};

const PurifierCoreAutoConfig: Schema = {
  type: 'str',
  room_size: 'int',
};

const PurifierCoreDetailsConfig: Schema = {
  display: 'bool',
  display_forever: 'bool',
  auto_preference: opt(PurifierCoreAutoConfig),
};

/** Core 200S-600S status. */
export const PurifierCoreDetailsResult: Schema = {
  enabled: 'bool',
  filter_life: 'int',
  mode: 'str',
  level: 'int',
  device_error_code: opt('int'),
  levelNew: opt('int'),
  air_quality: opt('int'),
  display: opt('bool'),
  child_lock: opt('bool'),
  configuration: opt(PurifierCoreDetailsConfig),
  extension: opt('dict'),
  air_quality_value: opt('int'),
  night_light: opt('str'),
  fan_rotate: opt('str'),
};

/** Vital 100S, Vital 200S and Everest Air status. */
export const PurifierVitalDetailsResult: Schema = {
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
  scheduleCount: 'int',
  timerRemain: 'int',
  efficientModeTimeRemain: 'int',
  errorCode: 'int',
  autoPreference: opt(V2AutoPreferences),
  fanRotateAngle: opt('int'),
  filterOpenState: opt('int'),
  PM1: opt('int'),
  PM10: opt('int'),
  AQPercent: opt('int'),
};

/** Sprout Air status. */
export const PurifierSproutResult: Schema = {
  powerSwitch: 'int',
  workMode: 'str',
  manualSpeedLevel: nullable('int'),
  fanSpeedLevel: nullable('int'),
  PM1: nullable('int'),
  PM25: nullable('int'),
  PM10: nullable('int'),
  screenState: 'int',
  childLockSwitch: 'int',
  screenSwitch: 'int',
  scheduleCount: 'int',
  timerRemain: 'int',
  humidity: nullable('int'),
  AQI: nullable('int'),
  AQLevel: nullable('int'),
  temperature: nullable('int'),
  VOC: nullable('int'),
  CO2: nullable('int'),
  errorCode: 'int',
  autoPreference: opt(V2AutoPreferences),
  // pyvesync ignores `filterLifePercent` and looks for the misspelled `nightlight`. Both are checked
  // separately, so an unexpected value cannot reject a status that pyvesync accepts.
  filterLifePercent: opt('any'),
  nightLight: opt('any'),
};

const Purifier131Filter: Schema = {
  change: 'bool',
  useHour: 'int',
  percent: 'int',
};

/** LV-PUR131S status. */
export const Purifier131Result: Schema = {
  screenStatus: 'str',
  activeTime: 'int',
  levelNew: 'int',
  level: nullable('int'),
  mode: 'str',
  airQuality: 'str',
  deviceName: 'str',
  deviceStatus: 'str',
  connectionStatus: 'str',
  filterLife: opt(Purifier131Filter),
};

const PurifierRH131DetailsExtension: Schema = {
  schedule_count: 'int',
  timer_remain: 'int',
};

/** LV-RH131S status. */
export const PurifierRH131Result: Schema = {
  enabled: 'bool',
  filter_life: 'int',
  mode: 'str',
  level: 'int',
  air_quality: 'int',
  display: 'bool',
  child_lock: 'bool',
  buzzer: 'bool',
  configuration: 'dict',
  extension: opt(PurifierRH131DetailsExtension),
};

// ---- timers ----

const TimerItemV2: Schema = { id: 'int', remain: 'int', action: 'str', total: 'int' };
export const ResultV2GetTimer: Schema = { timers: opt([TimerItemV2]) };
export const ResultV2SetTimer: Schema = { id: 'int' };

const TimerV2StartAct: Schema = { type: 'str', act: 'int', num: 'int' };
const TimerItemV2Alt: Schema = { id: 'int', remain: 'int', total: 'int', startAct: opt([TimerV2StartAct], []) };
export const ResultV2GetTimerV2: Schema = { timers: opt([TimerItemV2Alt], []) };
export const ResultV2AddTimerV2: Schema = { id: opt('int') };
