import { AirFryerChamber, AirFryerCookStatus, AirFryerSyncType, TemperatureUnits } from '../../core/const';
import type { AirFryerModeConfig, AirFryerPresetRecipe, AirFryerTempLimits, AirFryerTimeLimits } from '../../core/deviceMap';
import { pyRound, toFloat, toInt } from '../../core/util';

/** Recipe accepted by the start methods. `preheatTime` may be left out. A recipe without `cookMode` is refused. */
export interface AirFryerRecipeInput extends Omit<AirFryerPresetRecipe, 'preheatTime'> {
  /** Preheat time in seconds. Omitted, null or 0 means no preheat. */
  preheatTime?: number | null;
}

/** Product ids of the CS137/CS158 fryers, by config module. */
export const AIRFRYER_PID_MAP: Readonly<Record<string, string>> = Object.freeze({
  'WiFi_SKA_AirFryer137_US': 'wnxwqs76gknqyzjn',
  'WiFi_SKA_AirFryer158_US': '2cl8hmafsthl65bd',
  'WiFi_AirFryer_CS158-AF_EU': '8t8op7pcvzlsbosm',
});

/** Config module of the supported CS358-AF (US). Other CS358 modules are not supported. */
export const AIRFRYER_CS358_CONFIG_MODULE = 'WiFiBTOnboarding_AirFryer_CS358-AF_US';

/** Payload keys the VeSync app sends on every kitchen bypassV2 request. */
export const BYPASSV2_SUB_DEVICE_PAYLOAD: Readonly<{ subDeviceNo: number; subDeviceType: string }> =
  Object.freeze({ subDeviceNo: 0, subDeviceType: '' });

/** recipeType of every preset in the VeSync app. */
export const AIRFRYER_PRESET_RECIPE_TYPE = 3;
/** Recipe id of the CS137/CS158 Manual Cooking preset. */
export const CUSTOM_RECIPE_ID = 1;
export const CUSTOM_RECIPE_TYPE = AIRFRYER_PRESET_RECIPE_TYPE;
export const CUSTOM_RECIPE_NAME = 'Manual Cooking';
/** API mode string of the CS137/CS158 Manual Cooking preset. */
export const CUSTOM_COOK_MODE = 'custom';

const preset = (cookMode: string, recipeName: string, recipeId: number, targetTemp: number, minutes: number): Readonly<AirFryerPresetRecipe> =>
  Object.freeze({
    recipeName, cookMode, recipeId, recipeType: AIRFRYER_PRESET_RECIPE_TYPE, targetTemp, tempUnit: 'f',
    cookTime: minutes * 60, preheatTime: null,
  });

/**
 * Library preset recipes, used as each fryer's `defaultPreset`. Their times and temperatures are
 * library defaults; use `VeSyncFryer.getModeRecipe()` for the VeSync app's defaults.
 */
export const AirFryerPresets: Readonly<Record<'custom' | 'airFry' | 'cs358Manual' | 'broil' | 'roast' | 'bake', Readonly<AirFryerPresetRecipe>>> =
  Object.freeze({
    /** CS137/CS158 Manual Cooking. Starts Manual on the CS358-AF. */
    custom: preset(CUSTOM_COOK_MODE, CUSTOM_RECIPE_NAME, CUSTOM_RECIPE_ID, 350, 10),
    airFry: preset('AirFry', 'Air Fry', 14, 400, 10),
    cs358Manual: preset('Custom', 'Manual', 11, 350, 15),
    /** 450 F exceeds the CAF-P583S maximum, so that fryer rejects it. */
    broil: preset('Broil', 'Broil', 17, 450, 12),
    roast: preset('Roast', 'Roast', 13, 380, 30),
    bake: preset('Bake', 'Bake', 9, 340, 30),
  });

const statuses = (...s: AirFryerCookStatus[]): readonly AirFryerCookStatus[] => Object.freeze(s);

/** Statuses counted as preheat mode. `pullOut` also counts while preheat time remains. */
export const PREHEAT_STATUSES = statuses(AirFryerCookStatus.PREHEAT_END, AirFryerCookStatus.PREHEAT_STOP, AirFryerCookStatus.HEATING);
/** Statuses counted as cook mode. `pullOut` also counts when no preheat time remains. */
export const COOK_STATUSES = statuses(
  AirFryerCookStatus.COOKING, AirFryerCookStatus.COOK_STOP, AirFryerCookStatus.COOK_END, AirFryerCookStatus.READY, AirFryerCookStatus.HOLD,
);
/** Paused statuses. */
export const RESUMABLE_STATUSES = statuses(AirFryerCookStatus.COOK_STOP, AirFryerCookStatus.PREHEAT_STOP);
/** Statuses whose remaining times count down. Setting one stamps `lastTimestamp`. */
export const RUNNING_STATUSES = statuses(AirFryerCookStatus.COOKING, AirFryerCookStatus.HEATING, AirFryerCookStatus.HOLD);

export const inStatuses = (list: readonly AirFryerCookStatus[], status: AirFryerCookStatus | null): boolean =>
  status !== null && list.includes(status);

/**
 * Whether a cook time is within the range and on a step (`AirFryerTimeLimits.accepts` upstream).
 * A whole number given as a string counts; a fraction or a boolean does not.
 */
export function acceptsCookTime(limits: AirFryerTimeLimits, seconds: number | string): boolean {
  if (typeof seconds === 'boolean') return false;
  const value = toFloat(seconds);
  if (value === null || !Number.isInteger(value)) return false;
  return limits.minSeconds <= value && value <= limits.maxSeconds && (value - limits.minSeconds) % limits.stepSeconds === 0;
}

/** A cook mode's temperature limits in the given unit (`AirFryerModeConfig.limits` upstream). */
export function cookModeTempLimits(mode: AirFryerModeConfig, tempUnit: TemperatureUnits): AirFryerTempLimits {
  return tempUnit === TemperatureUnits.FAHRENHEIT ? mode.tempF : mode.tempC;
}

/** A cook mode's preset as a recipe at its default time and temperature (`AirFryerModeConfig.to_recipe` upstream). */
export function cookModeToRecipe(mode: AirFryerModeConfig, tempUnit: TemperatureUnits): AirFryerPresetRecipe {
  return {
    recipeName: mode.recipeName,
    cookMode: mode.apiMode,
    recipeId: mode.recipeId,
    recipeType: mode.recipeType,
    targetTemp: tempUnit === TemperatureUnits.FAHRENHEIT ? mode.defaultTempF : mode.defaultTempC,
    tempUnit,
    cookTime: mode.cookTime,
    preheatTime: null,
  };
}

// ---- internal helpers ----

const CHAMBERS: readonly number[] = Object.values(AirFryerChamber);
const SYNC_TYPES: readonly number[] = Object.values(AirFryerSyncType);

export const toChamber = (v: unknown): AirFryerChamber | null =>
  typeof v === 'number' && CHAMBERS.includes(v) ? (v as AirFryerChamber) : null;
export const toSyncType = (v: unknown): AirFryerSyncType | null =>
  typeof v === 'number' && SYNC_TYPES.includes(v) ? (v as AirFryerSyncType) : null;

export const tempUnitLabel = (unit: TemperatureUnits): string => (unit === TemperatureUnits.CELSIUS ? 'celsius' : 'fahrenheit');

/** Python `int()` without negative zero. Null where Python raises. */
export function wholeSeconds(v: unknown): number | null {
  const n = toInt(v);
  return n === null ? null : n + 0;
}

/** Python `round()` to an integer. Doubles from 1e21 up are already whole and exceed pyRound's range. */
export const roundWhole = (v: number): number => (Math.abs(v) >= 1e21 ? v : pyRound(v));

export const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Safe rendering of caller input for log messages. */
export function show(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && v !== null) return Array.isArray(v) ? '[array]' : '[object]';
  return String(v);
}
