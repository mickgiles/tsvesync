import { isDict, opt, type Json, type Schema } from '../../core/util';

// Response schemas mirroring pyvesync's humidifier_models.py and bypass_models.py.
// Output keys keep the Python field names.

export interface RGBNightLight {
  action: string;
  colorMode: string;
  brightness: number;
  red: number;
  green: number;
  blue: number;
  speed: number;
  colorSliderLocation: number;
}
export const RGBNightLightSchema: Schema = {
  action: 'str',
  colorMode: 'str',
  brightness: 'int',
  red: 'int',
  green: 'int',
  blue: 'int',
  speed: opt('int', 0),
  colorSliderLocation: opt('int', 0),
};

export interface ClassicConfig {
  auto_target_humidity: number;
  display: boolean;
  automatic_stop: boolean;
}
const ClassicConfigSchema: Schema = {
  auto_target_humidity: opt('int', 0),
  display: opt('bool', false),
  automatic_stop: opt('bool', false),
};

/** Status of the Classic 200S/300S, Dual 200S, LV600S (LUH-A602S) and OasisMist 4.5L. */
export interface ClassicLVHumidResult {
  enabled: boolean;
  mist_virtual_level: number;
  mist_level: number;
  mode: string;
  display: boolean;
  water_lacks: boolean;
  humidity: number | null;
  humidity_high: boolean;
  automatic_stop_reach_target: boolean;
  water_tank_lifted: boolean;
  warm_enabled: boolean;
  warm_level: number | null;
  night_light_brightness: number | null;
  configuration: ClassicConfig | null;
  rgbNightLight: RGBNightLight | null;
}
export const ClassicLVHumidResultSchema: Schema = {
  enabled: 'bool',
  mist_virtual_level: 'int',
  mist_level: 'int',
  mode: 'str',
  display: 'bool',
  water_lacks: 'bool',
  humidity: opt('int'),
  humidity_high: opt('bool', false),
  automatic_stop_reach_target: opt('bool', false),
  water_tank_lifted: opt('bool', false),
  warm_enabled: opt('bool', false),
  warm_level: opt('int'),
  night_light_brightness: opt('int'),
  configuration: opt(ClassicConfigSchema),
  rgbNightLight: opt(RGBNightLightSchema),
};

const DISPLAY_ALIAS = 'indicator_light_switch';

function resolveDisplay(data: Json): Json {
  return Object.hasOwn(data, DISPLAY_ALIAS) ? { ...data, display: data[DISPLAY_ALIAS] } : data;
}

/**
 * The Classic 200S reports `display` as `indicator_light_switch`, at the top level and in
 * `configuration`. As in pyvesync, that alias wins when both keys are present.
 */
export function resolveClassicAliases(data: Json): Json {
  const out = resolveDisplay(data);
  return isDict(out.configuration) ? { ...out, configuration: resolveDisplay(out.configuration) } : out;
}

export interface Levoit1000SNightLight {
  nightLightSwitch: number;
  brightness: number;
}
const Levoit1000SNightLightSchema: Schema = { nightLightSwitch: 'int', brightness: 'int' };

/** Status of the OasisMist 1000S. */
export interface Levoit1000SResult {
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
  scheduleCount: number;
  timerRemain: number;
  errorCode: number;
  nightLight: Levoit1000SNightLight | null;
}
export const Levoit1000SResultSchema: Schema = {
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
  scheduleCount: 'int',
  timerRemain: 'int',
  errorCode: 'int',
  nightLight: opt(Levoit1000SNightLightSchema),
};

// ---- timers ----

export interface TimerItemV2 { id: number; remain: number; action: string; total: number }
export interface ResultV2GetTimer { timers: TimerItemV2[] | null }
export const ResultV2GetTimerSchema: Schema = {
  timers: opt([{ id: 'int', remain: 'int', action: 'str', total: 'int' }]),
};

export interface ResultV2SetTimer { id: number }
export const ResultV2SetTimerSchema: Schema = { id: 'int' };

export interface TimerV2StartAct { type: string; act: number; num: number }
export interface TimerItemV2Alt { id: number; remain: number; total: number; startAct: TimerV2StartAct[] }
export interface ResultV2GetTimerV2 { timers: TimerItemV2Alt[] }
export const ResultV2GetTimerV2Schema: Schema = {
  timers: opt([{
    id: 'int',
    remain: 'int',
    total: 'int',
    startAct: opt([{ type: 'str', act: 'int', num: 'int' }], []),
  }], []),
};
