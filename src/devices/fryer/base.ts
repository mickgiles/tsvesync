import { DeviceState, VeSyncBaseDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import {
  AirFryerChamber, AirFryerCookStatus, AirFryerFeatures, TemperatureUnits, TimeUnits,
  parseTemperatureUnit, toCelsius, toFahrenheit,
} from '../../core/const';
import type { AirFryerMap, AirFryerModeConfig, AirFryerPresetRecipe, AirFryerTempLimits } from '../../core/deviceMap';
import { clock, hasKey, isDict, isNil, toFloat, type Json } from '../../core/util';
import {
  AIRFRYER_PID_MAP, COOK_STATUSES, PREHEAT_STATUSES, RESUMABLE_STATUSES, RUNNING_STATUSES,
  acceptsCookTime, cookModeTempLimits, cookModeToRecipe, inStatuses, isFiniteNumber, roundWhole, show, toChamber, wholeSeconds,
  type AirFryerRecipeInput,
} from './const';

export type { AirFryerModeConfig, AirFryerPresetRecipe, AirFryerTempLimits, AirFryerTimeLimits } from '../../core/deviceMap';
export {
  AIRFRYER_CS358_CONFIG_MODULE, AIRFRYER_PID_MAP, AIRFRYER_PRESET_RECIPE_TYPE, AirFryerPresets,
  COOK_STATUSES, CUSTOM_COOK_MODE, CUSTOM_RECIPE_ID, CUSTOM_RECIPE_NAME, CUSTOM_RECIPE_TYPE,
  PREHEAT_STATUSES, RESUMABLE_STATUSES, RUNNING_STATUSES,
  acceptsCookTime, cookModeTempLimits, cookModeToRecipe, type AirFryerRecipeInput,
} from './const';

/** Options of `setModeFromRecipe()`. A key this interface does not declare makes the call return false. */
export interface FryerRecipeOptions {
  /** An `AirFryerChamber` value. Default CHAMBER_1. BOTH cooks both chambers in sync. */
  chamber?: number;
  /**
   * True (default) sends the cook without starting it: the fryer shows it and waits for its start button.
   * False starts the cook at once.
   */
  readyStart?: boolean;
}

/** Options of `setMode()`. A key this interface does not declare makes the call return false. */
export interface FryerSetModeOptions extends FryerRecipeOptions {
  /** Unit of `cookTemp`: 'c', 'f' or any string starting with either. Default: the fryer's unit. */
  tempUnit?: TemperatureUnits | string | null;
  /** Preheat time in seconds. Ignored by fryers without preheat. */
  preheatTime?: number | null;
  /** An `AirFryerCookModes` key or an API mode string. Default: the fryer's default preset. */
  cookMode?: string | null;
}

/** Options of `setChamberModes()`. A key this interface does not declare makes the call return false. */
export interface FryerChamberModesOptions {
  /** An `AirFryerSyncType` value. Default SYNC. */
  syncType?: number;
  /** True (default) waits for the fryer's start button. False starts at once. */
  readyStart?: boolean;
}

/** The keys of an options interface. The compiler requires every key to be listed. */
const optionKeys = <T>(keys: Record<keyof T, true>): readonly string[] => Object.freeze(Object.keys(keys));
const RECIPE_OPTIONS = optionKeys<FryerRecipeOptions>({ chamber: true, readyStart: true });
const SET_MODE_OPTIONS = optionKeys<FryerSetModeOptions>({ chamber: true, readyStart: true, tempUnit: true, preheatTime: true, cookMode: true });
const CHAMBER_MODES_OPTIONS = optionKeys<FryerChamberModesOptions>({ syncType: true, readyStart: true });

/** Values for `FryerState.setState()`. Times are in device units. */
export interface FryerStateUpdate {
  cookStatus: AirFryerCookStatus;
  cookTime?: number | null;
  cookLastTime?: number | null;
  cookTemp?: number | null;
  cookMode?: string | null;
  preheatSetTime?: number | null;
  preheatLastTime?: number | null;
  currentTemp?: number | null;
  recipe?: string | null;
  /** Device-reported total remaining time. Null clears the stored total. */
  totalLastTime?: number | null;
}

const S = AirFryerCookStatus;
const C = AirFryerChamber;

/**
 * State of one cooking chamber. Times are in seconds and temperatures in `tempUnit`.
 * Single-chamber fryers use `state`; dual-chamber fryers have `stateChamber1` and `stateChamber2`.
 */
export class FryerState extends DeviceState {
  private readonly _device: VeSyncFryer;
  private _cookStatus: AirFryerCookStatus | null = null;

  /** Time unit of the device's API. State times are always seconds. */
  timeUnits: TimeUnits;
  /** True only in the app's Sync mode, where both chambers finish together. */
  syncChambers = false;
  /** Chamber the device reports as active. Null when idle and on single-chamber fryers. */
  workChamber: AirFryerChamber | null = null;
  currentTemp: number | null = null;
  /** API mode string of the current or last cook. Kept in standby. */
  cookMode: string | null = null;
  cookSetTemp: number | null = null;
  cookSetTime: number | null = null;
  /** Remaining cook time at the last update or command. */
  cookLastTime: number | null = null;
  preheatSetTime: number | null = null;
  /** Remaining preheat time at the last update or command. */
  preheatLastTime: number | null = null;
  /** Device-reported total remaining time at the last update, when reported. */
  totalLastTime: number | null = null;
  /** Unix seconds when the remaining times were last refreshed. */
  lastTimestamp: number | null = null;
  recipe: string | null = null;
  /** Unused and always false. Unrelated to the `readyStart` option of the start methods. */
  readyStart = false;

  constructor(details: DeviceDetails, device: VeSyncFryer, config: AirFryerMap) {
    super(details);
    this._device = device;
    this.timeUnits = config.timeUnits as TimeUnits;
  }

  get tempUnit(): TemperatureUnits {
    return this._device.tempUnit;
  }
  /** True in any preheat status, and with the basket out while preheat time remains. */
  get isInPreheatMode(): boolean {
    return inStatuses(PREHEAT_STATUSES, this.cookStatus) || (this.cookStatus === S.PULL_OUT && Boolean(this.preheatLastTime));
  }
  /** True in any cook status, including paused, finished and waiting. */
  get isInCookMode(): boolean {
    return inStatuses(COOK_STATUSES, this.cookStatus) || (this.cookStatus === S.PULL_OUT && !this.preheatLastTime);
  }
  get isCooking(): boolean {
    return this.cookStatus === S.COOKING;
  }
  get isPreheating(): boolean {
    return this.cookStatus === S.HEATING;
  }
  /** Cooking or preheating. False while a program waits for the start button. */
  get isRunning(): boolean {
    return this.isCooking || this.isPreheating;
  }
  /** True when paused. The CS137/CS158 also reports these statuses while waiting for its start button. */
  get canResume(): boolean {
    return inStatuses(RESUMABLE_STATUSES, this.cookStatus);
  }

  get cookStatus(): AirFryerCookStatus | null {
    return this._cookStatus;
  }
  /** Setting a running status restamps `lastTimestamp`. */
  set cookStatus(value: AirFryerCookStatus | null) {
    if (inStatuses(RUNNING_STATUSES, value)) this.lastTimestamp = clock.now();
    this._cookStatus = value;
  }

  private countdown(last: number, since: number): number {
    return Math.max(0, last - Math.trunc(clock.now() - since));
  }

  get preheatTimeRemaining(): number | null {
    if (!this.isInPreheatMode) return null;
    if (this.cookStatus === S.PREHEAT_STOP || this.cookStatus === S.PULL_OUT) return this.preheatLastTime;
    if (!isNil(this.preheatLastTime) && !isNil(this.lastTimestamp)) return this.countdown(this.preheatLastTime, this.lastTimestamp);
    return null;
  }

  /** In `hold`, this is the wait before the chamber starts cooking. */
  get cookTimeRemaining(): number | null {
    if (!this.isInCookMode) return null;
    const s = this.cookStatus;
    if (s === S.PULL_OUT || s === S.COOK_STOP || s === S.READY) return this.cookLastTime;
    if (s === S.HOLD && isNil(this.lastTimestamp)) return this.cookLastTime;
    if (!isNil(this.cookLastTime) && !isNil(this.lastTimestamp)) return this.countdown(this.cookLastTime, this.lastTimestamp);
    return null;
  }

  /** Time until the cook finishes, preheat included. */
  get totalTimeRemaining(): number | null {
    const s = this.cookStatus;
    if (isNil(s) || s === S.STANDBY) return null;
    if (!isNil(this.totalLastTime)) {
      if (inStatuses(RUNNING_STATUSES, s) && !isNil(this.lastTimestamp)) return this.countdown(this.totalLastTime, this.lastTimestamp);
      return this.totalLastTime;
    }
    if (this.isInPreheatMode) {
      const preheat = this.preheatTimeRemaining;
      const cook = this.cookLastTime;
      return isNil(preheat) || isNil(cook) ? null : preheat + cook;
    }
    if (s === S.READY && this.preheatLastTime) {
      // A waiting program with preheat runs the preheat first.
      return isNil(this.cookLastTime) ? null : this.preheatLastTime + this.cookLastTime;
    }
    return this.isInCookMode ? this.cookTimeRemaining : null;
  }

  private clearPreheat(): void {
    this.preheatSetTime = null;
    this.preheatLastTime = null;
  }

  /** Clear the cook values. `cookMode`, `syncChambers` and `workChamber` are kept. */
  setStandby(): void {
    this.cookStatus = S.STANDBY;
    this.currentTemp = null;
    this.cookSetTemp = null;
    this.cookSetTime = null;
    this.cookLastTime = null;
    this.lastTimestamp = null;
    this.totalLastTime = null;
    this.recipe = null;
    this.clearPreheat();
  }

  /** Times in seconds. A null `cookLastTime` freezes the live remaining time. */
  setCookStopState(cookSetTime: number | null = null, cookLastTime: number | null = null, totalLastTime: number | null = null): void {
    const last = cookLastTime ?? this.cookTimeRemaining;
    this.clearPreheat();
    this.cookStatus = S.COOK_STOP;
    if (!isNil(cookSetTime)) this.cookSetTime = cookSetTime;
    this.cookLastTime = last;
    this.totalLastTime = totalLastTime ?? null;
    this.lastTimestamp = null;
  }

  /** Times in seconds. A null `preheatLastTime` freezes the live remaining time. */
  setPreheatStopState(preheatSetTime: number | null = null, preheatLastTime: number | null = null, totalLastTime: number | null = null): void {
    const last = preheatLastTime ?? this.preheatTimeRemaining;
    this.cookStatus = S.PREHEAT_STOP;
    if (!isNil(preheatSetTime)) this.preheatSetTime = preheatSetTime;
    this.preheatLastTime = last;
    this.totalLastTime = totalLastTime ?? null;
    this.lastTimestamp = null;
  }

  /** Resume preheating, carrying over the remaining time. */
  setPreheatResumeState(preheatSetTime: number | null = null): void {
    const remaining = this.preheatTimeRemaining;
    const total = this.carriedTotal();
    this.cookStatus = S.HEATING;
    if (!isNil(preheatSetTime)) this.preheatSetTime = preheatSetTime;
    this.preheatLastTime = remaining;
    this.totalLastTime = total;
  }

  /** Resume cooking, carrying over the remaining time. */
  setCookResumeState(): void {
    const remaining = this.cookTimeRemaining;
    const total = this.carriedTotal();
    this.clearPreheat();
    this.cookStatus = S.COOKING;
    if (!isNil(remaining)) this.cookLastTime = remaining;
    this.totalLastTime = total;
  }

  private carriedTotal(): number | null {
    return isNil(this.totalLastTime) ? null : this.totalTimeRemaining;
  }

  /**
   * Apply a status response or a sent command. Times are in device units and converted to seconds.
   * Null settings keep their stored values; a null `totalLastTime` clears the stored total.
   */
  setState(update: FryerStateUpdate): void {
    const { cookStatus, cookTime, cookLastTime, preheatSetTime, preheatLastTime, totalLastTime } = update;
    if (cookStatus === S.STANDBY) {
      this.setStandby();
      return;
    }
    if (cookStatus === S.COOK_STOP) {
      this.setCookStopState(this.toSeconds(cookTime), this.toSeconds(cookLastTime), this.toSeconds(totalLastTime));
      this.applySettings(update);
      return;
    }
    if (cookStatus === S.PREHEAT_STOP) {
      this.setPreheatStopState(this.toSeconds(preheatSetTime), this.toSeconds(preheatLastTime), this.toSeconds(totalLastTime));
      this.applySettings(update);
      return;
    }

    this.cookStatus = cookStatus;
    this.totalLastTime = this.toSeconds(totalLastTime);

    if (!isNil(preheatSetTime)) {
      this.preheatSetTime = this._device.convertTimeForState(preheatSetTime);
      this.preheatLastTime = isNil(preheatLastTime) ? this.preheatSetTime : this._device.convertTimeForState(preheatLastTime);
    } else if (!inStatuses(PREHEAT_STATUSES, cookStatus)) {
      this.clearPreheat();
    }

    if (!isNil(cookTime)) this.cookSetTime = this._device.convertTimeForState(cookTime);
    if (!isNil(cookLastTime)) this.cookLastTime = this._device.convertTimeForState(cookLastTime);
    else if (cookStatus === S.HEATING) this.cookLastTime = null;

    this.applySettings(update);
  }

  private toSeconds(value: number | null | undefined): number | null {
    return isNil(value) ? null : this._device.convertTimeForState(value);
  }

  private applySettings({ cookTemp, cookMode, currentTemp, recipe }: FryerStateUpdate): void {
    if (!isNil(cookTemp)) this.cookSetTemp = cookTemp;
    if (!isNil(cookMode)) this.cookMode = cookMode;
    if (!isNil(currentTemp)) this.currentTemp = currentTemp;
    if (!isNil(recipe)) this.recipe = recipe;
  }
}

/**
 * Base class for air fryers. Public times are in seconds. Every control method resolves true when the
 * device accepted the command, and false (without a request) for invalid input.
 */
export abstract class VeSyncFryer extends VeSyncBaseDevice<FryerState, AirFryerMap> {
  /** The fryer's presets, keyed by `AirFryerCookModes`. */
  readonly cookModes: Readonly<Record<string, AirFryerModeConfig>>;
  /** This fryer's own copy of the preset `setMode()` uses when no cook mode is given. */
  defaultPreset: AirFryerPresetRecipe;
  readonly stateChamber1: FryerState;
  /** Exists on every fryer; only dual-chamber fryers update it. */
  readonly stateChamber2: FryerState;
  /** Time unit of the device's API. */
  readonly timeUnits: TimeUnits;
  /** API status string to `AirFryerCookStatus`. */
  readonly statusMap: Readonly<Record<string, AirFryerCookStatus>>;
  private _tempUnit: TemperatureUnits;

  constructor(details: DeviceDetails, manager: DeviceManager, config: AirFryerMap) {
    super(details, manager, config);
    this.cookModes = config.cookModes;
    this.pid = hasKey(AIRFRYER_PID_MAP, details.configModule) ? AIRFRYER_PID_MAP[details.configModule] : null;
    this.defaultPreset = { ...config.defaultPreset };
    this.stateChamber1 = new FryerState(details, this, config);
    this.stateChamber2 = new FryerState(details, this, config);
    this.timeUnits = config.timeUnits as TimeUnits;
    this.statusMap = config.statusMap as Record<string, AirFryerCookStatus>;
    this._tempUnit = config.tempUnit as TemperatureUnits;
    this.state = this.stateChamber1;
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      preheat: this.hasFeature(AirFryerFeatures.PREHEAT),
      cookFromPreheat: this.implements('cookFromPreheat'),
      resumable: this.implements('stop') && this.implements('resume'),
      dualChamber: this.isDualChamber,
      wholeChamber: this.hasFeature(AirFryerFeatures.WHOLE_CHAMBER),
      chamberModes: this.implements('setChamberModes') && this.hasFeature(AirFryerFeatures.CHAMBER_MODES),
      currentTemp: false,
    };
  }

  /**
   * The device's temperature unit, seeded from the device map ('c' on the EU CS158) and updated by `update()`.
   * The CS137/CS158 reports its unit only while a program is active, so until then the seeded unit applies.
   * Assign a unit to override it.
   */
  get tempUnit(): TemperatureUnits {
    return this._tempUnit;
  }
  /** An unrecognized unit is logged and the current unit kept. */
  set tempUnit(value: TemperatureUnits | string) {
    const unit = parseTemperatureUnit(value);
    if (unit === null) this.log.warn(`${this.deviceName}: Invalid temperature unit ${show(value)}, keeping ${this._tempUnit}`);
    else this._tempUnit = unit;
  }

  get syncChambers(): boolean {
    return this.stateChamber1.syncChambers;
  }
  get workChamber(): AirFryerChamber | null {
    return this.stateChamber1.workChamber;
  }

  /** Chambers this fryer accepts, in ascending order. */
  get supportedChambers(): AirFryerChamber[] {
    const chambers: AirFryerChamber[] = [C.CHAMBER_1];
    if (this.hasFeature(AirFryerFeatures.DUAL_CHAMBER)) chambers.push(C.CHAMBER_2);
    if (this.hasFeature(AirFryerFeatures.WHOLE_CHAMBER)) chambers.push(C.WHOLE);
    if (this.hasFeature(AirFryerFeatures.DUAL_CHAMBER)) chambers.push(C.BOTH);
    return chambers;
  }
  get isDualChamber(): boolean {
    return this.hasFeature(AirFryerFeatures.DUAL_CHAMBER);
  }

  protected validateChamber(chamber: unknown): AirFryerChamber | null {
    const member = toChamber(chamber);
    if (member === null) {
      this.log.debug(`${this.deviceName}: Invalid chamber ${show(chamber)}`);
      return null;
    }
    if (!this.supportedChambers.includes(member)) {
      this.log.debug(`${this.deviceName}: Chamber ${member} not supported`);
      return null;
    }
    return member;
  }

  /** State of one chamber. Null for BOTH, which has two states, and for unsupported chambers. */
  getChamberState(chamber: number): FryerState | null {
    const member = this.validateChamber(chamber);
    if (member === null) return null;
    if (member === C.BOTH) {
      this.log.debug(`${this.deviceName}: Chamber BOTH has two states; read stateChamber1 and stateChamber2`);
      return null;
    }
    return this.chamberState(member);
  }

  protected chamberState(member: AirFryerChamber): FryerState {
    return member === C.CHAMBER_2 ? this.stateChamber2 : this.stateChamber1;
  }

  /** Look up a preset by `AirFryerCookModes` key or API mode string. Null gives the default mode. */
  getCookMode(cookMode: string | null = null): AirFryerModeConfig | null {
    let mode: unknown = cookMode;
    if (isNil(mode)) mode = this.defaultPreset.cookMode;
    else if (hasKey(this.cookModes, mode)) return this.cookModes[mode];
    return Object.values(this.cookModes).find((m) => m.apiMode === mode) ?? null;
  }

  /** A cook mode's preset at the app's default time and temperature, in the current unit. */
  getModeRecipe(cookMode: string | null = null): AirFryerPresetRecipe | null {
    const mode = this.getCookMode(cookMode);
    return mode === null ? null : cookModeToRecipe(mode, this.tempUnit);
  }

  protected recipeForSetMode(
    cookTime: number, cookTemp: number, cookMode: string | null, preheatTime: number | null, tempUnit: TemperatureUnits | null = null,
  ): AirFryerPresetRecipe | null {
    const config = this.getCookMode(cookMode);
    if (config === null) {
      this.invalid(`Cook mode ${show(cookMode)} is not supported`);
      return null;
    }
    const recipe = config.apiMode === this.defaultPreset.cookMode ? { ...this.defaultPreset } : cookModeToRecipe(config, this.tempUnit);
    recipe.cookTime = cookTime;
    recipe.targetTemp = cookTemp;
    recipe.tempUnit = tempUnit || this.tempUnit;
    if (!isNil(preheatTime)) recipe.preheatTime = preheatTime;
    return recipe;
  }

  protected resolveTempUnit(tempUnit: string | null | undefined): TemperatureUnits | null {
    if (isNil(tempUnit)) return this.tempUnit;
    const unit = parseTemperatureUnit(tempUnit);
    if (unit === null) this.invalid(`Invalid temperature unit ${show(tempUnit)}`);
    return unit;
  }

  protected get defaultModeConfig(): AirFryerModeConfig {
    const mode = this.getCookMode();
    if (mode === null) throw new Error(`No cook mode matches the default preset of ${this.deviceName}`);
    return mode;
  }

  get minTempF(): number {
    return Math.min(...Object.values(this.cookModes).map((m) => m.tempF.minTemp));
  }
  get maxTempF(): number {
    return Math.max(...Object.values(this.cookModes).map((m) => m.tempF.maxTemp));
  }
  get minTempC(): number {
    return Math.min(...Object.values(this.cookModes).map((m) => m.tempC.minTemp));
  }
  get maxTempC(): number {
    return Math.max(...Object.values(this.cookModes).map((m) => m.tempC.maxTemp));
  }
  /** The default mode's temperature step in the current unit. */
  get temperatureStep(): number {
    return cookModeTempLimits(this.defaultModeConfig, this.tempUnit).step;
  }
  /** Lowest temperature over all modes. A single mode can have a narrower range; see `tempLimits()`. */
  get minTemp(): number {
    return this.tempUnit === TemperatureUnits.FAHRENHEIT ? this.minTempF : this.minTempC;
  }
  /** Highest temperature over all modes. A single mode can have a narrower range; see `tempLimits()`. */
  get maxTemp(): number {
    return this.tempUnit === TemperatureUnits.FAHRENHEIT ? this.maxTempF : this.maxTempC;
  }

  /** A mode's temperature limits in the current unit. Unknown modes get the default mode's limits. */
  tempLimits(cookMode: string | null = null): AirFryerTempLimits {
    let mode = this.getCookMode(cookMode);
    if (mode === null) {
      this.log.debug(`${this.deviceName}: Cook mode ${show(cookMode)} not found; using the default mode's temperature limits`);
      mode = this.defaultModeConfig;
    }
    return cookModeTempLimits(mode, this.tempUnit);
  }

  /** Whether the temperature is within the mode's range. The step is not checked. */
  validateTemperature(temperature: number, cookMode: string | null = null): boolean {
    const limits = this.tempLimits(cookMode);
    return typeof temperature === 'number' && limits.minTemp <= temperature && temperature <= limits.maxTemp;
  }

  /** Round to the nearest step. Halfway values go to the even multiple (385 -> 380 with a step of 10). */
  roundTemperature(temperature: number, cookMode: string | null = null): number {
    const { step } = this.tempLimits(cookMode);
    if (!isFiniteNumber(temperature)) return NaN;
    return roundWhole(temperature / step) * step;
  }

  /** Round to the mode's step, then check its range. Null when out of range. */
  prepareTemperature(temperature: number, cookMode: string | null = null): number | null {
    const rounded = this.roundTemperature(temperature, cookMode);
    if (!this.validateTemperature(rounded, cookMode)) {
      const limits = this.tempLimits(cookMode);
      const mode = this.getCookMode(cookMode) ?? this.defaultModeConfig;
      this.invalid(`Cook temperature ${show(temperature)}${this.tempUnit.toUpperCase()} is outside the ${mode.apiMode} range ${limits.minTemp}-${limits.maxTemp}`);
      return null;
    }
    return rounded;
  }

  /** Convert a recipe's temperature to the device unit, round and validate. */
  prepareRecipeTemperature(recipe: AirFryerRecipeInput): number | null {
    let temperature = isDict(recipe) ? toFloat(recipe.targetTemp) : null;
    const unit = isDict(recipe) ? parseTemperatureUnit(recipe.tempUnit) : null;
    if (temperature === null || unit === null || !Number.isFinite(temperature)) {
      this.invalid(`Invalid recipe temperature ${show(recipe?.targetTemp)} ${show(recipe?.tempUnit)}`);
      return null;
    }
    if (unit !== this.tempUnit) {
      temperature = this.tempUnit === TemperatureUnits.CELSIUS ? toCelsius(temperature, unit) : toFahrenheit(temperature, unit);
    }
    return this.prepareTemperature(roundWhole(temperature), recipe.cookMode);
  }

  /** Seconds to device units. Minutes are truncated. */
  convertTimeForApi(timeInSeconds: number): number {
    return Math.trunc(this.timeUnits === TimeUnits.MINUTES ? timeInSeconds / 60 : timeInSeconds) + 0;
  }

  /** Device units to seconds. */
  convertTimeForState(timeInDeviceUnits: number): number {
    return this.timeUnits === TimeUnits.MINUTES ? timeInDeviceUnits * 60 : timeInDeviceUnits;
  }

  protected recipeTimes(recipe: AirFryerRecipeInput): [number, number | null] | null {
    const mode = this.getCookMode(recipe.cookMode);
    if (mode !== null && !isNil(mode.timeLimits) && !acceptsCookTime(mode.timeLimits, recipe.cookTime)) {
      this.invalid(`Cook time ${show(recipe.cookTime)} is outside the limits or steps of ${mode.apiMode}`);
      return null;
    }
    const minimum = this.convertTimeForState(1);
    const cookTime = wholeSeconds(recipe.cookTime) ?? 0;
    if (cookTime < minimum) {
      this.invalid(`Cook time ${show(recipe.cookTime)} is not a number of seconds of at least ${minimum}`);
      return null;
    }
    if (isNil(recipe.preheatTime)) return [cookTime, null];
    if (!this.hasFeature(AirFryerFeatures.PREHEAT)) {
      this.log.debug(`${this.deviceName}: Preheat not supported, ignoring`);
      return [cookTime, null];
    }
    const preheatTime = wholeSeconds(recipe.preheatTime) ?? -1;
    if (preheatTime < 0 || (preheatTime > 0 && preheatTime < minimum)) {
      this.invalid(`Preheat time ${show(recipe.preheatTime)} is not 0 or at least ${minimum} seconds`);
      return null;
    }
    return [cookTime, preheatTime];
  }

  /** Check a recipe and return a normalized copy ready to send. The input is not changed. */
  protected prepareRecipe(recipe: AirFryerRecipeInput): AirFryerPresetRecipe | null {
    if (!isDict(recipe)) {
      this.invalid('A recipe object is required');
      return null;
    }
    // `cookMode` is a required field. Only an explicit null selects the default mode.
    if (recipe.cookMode === undefined) {
      this.invalid('Recipe has no cookMode');
      return null;
    }
    const mode = this.getCookMode(recipe.cookMode);
    if (mode === null) {
      this.invalid(`Cook mode ${show(recipe.cookMode)} is not supported`);
      return null;
    }
    const times = this.recipeTimes(recipe);
    if (times === null) return null;
    const targetTemp = this.prepareRecipeTemperature(recipe);
    if (targetTemp === null) return null;
    return {
      recipeName: recipe.recipeName,
      cookMode: mode.apiMode,
      recipeId: recipe.recipeId,
      recipeType: recipe.recipeType,
      targetTemp,
      tempUnit: this.tempUnit,
      cookTime: times[0],
      preheatTime: times[1],
    };
  }

  /**
   * Read the options every start method shares. Only an explicit `false` starts a cook at once;
   * a non-boolean `readyStart` is refused, and so is any key outside `accepted`.
   */
  protected startOptions<T extends { readyStart?: boolean }>(
    opts: T | undefined, accepted: readonly string[] = RECIPE_OPTIONS,
  ): { opts: T; readyStart: boolean } | null {
    if (opts === undefined) return { opts: {} as T, readyStart: true };
    if (!isDict(opts)) {
      this.invalid(`Options must be an object, got ${show(opts)}`);
      return null;
    }
    // Ignoring a misspelled key would cook with a default the caller did not ask for.
    const unknown = Object.keys(opts).find((k) => !accepted.includes(k));
    if (unknown !== undefined) {
      this.invalid(`Unknown option ${unknown}; expected ${accepted.join(', ')}`);
      return null;
    }
    const readyStart = opts.readyStart === undefined ? true : opts.readyStart;
    if (typeof readyStart !== 'boolean') {
      this.invalid(`readyStart must be true or false, got ${show(readyStart)}`);
      return null;
    }
    return { opts, readyStart };
  }

  protected chamberModesOptions(opts: FryerChamberModesOptions | undefined): { opts: FryerChamberModesOptions; readyStart: boolean } | null {
    return this.startOptions(opts, CHAMBER_MODES_OPTIONS);
  }

  protected chamberOption(opts: FryerRecipeOptions): number {
    return opts.chamber === undefined ? C.CHAMBER_1 : opts.chamber;
  }

  /** Shared body of the drivers' `setMode()`. */
  protected async startMode(cookTime: number, cookTemp: number, options: FryerSetModeOptions | undefined, usePreheat = true): Promise<boolean> {
    const start = this.startOptions(options, SET_MODE_OPTIONS);
    if (start === null) return false;
    const { opts, readyStart } = start;
    const unit = this.resolveTempUnit(opts.tempUnit);
    if (unit === null) return false;
    const recipe = this.recipeForSetMode(cookTime, cookTemp, opts.cookMode ?? null, usePreheat ? (opts.preheatTime ?? null) : null, unit);
    if (recipe === null) return false;
    return this.setModeFromRecipe(recipe, { chamber: this.chamberOption(opts), readyStart });
  }

  /** Record a status read that was discarded, so `update()` reports the failure. */
  protected unreadableStatus(message: string): null {
    this.log.warn(`${this.deviceName}: ${message}, keeping the last state`);
    return this.markInvalid('getDetails', message);
  }

  /** Map a reported status. An unknown one is recorded as an unreadable status. */
  protected mapStatus(raw: string, where = ''): AirFryerCookStatus | null {
    if (hasKey(this.statusMap, raw)) return this.statusMap[raw];
    return this.unreadableStatus(`Unknown cook status ${raw}${where}`);
  }

  /** End the cook or preheat and return the chamber to standby. */
  async end(_chamber: number = C.CHAMBER_1): Promise<boolean> {
    return this.unsupported('end');
  }
  /** Pause the cook or preheat (CS137/CS158, CAF-DC111S-AEU). */
  async stop(_chamber: number = C.CHAMBER_1): Promise<boolean> {
    return this.unsupported('stop');
  }
  /** Resume a paused cook or preheat (CS137/CS158, CAF-DC111S-AEU). */
  async resume(_chamber: number = C.CHAMBER_1): Promise<boolean> {
    return this.unsupported('resume');
  }

  /**
   * Start a cook. `cookTime` is in seconds. `cookTemp` is converted to the device unit, rounded to the
   * mode's step and checked against its range. By default the fryer waits for its start button.
   */
  async setMode(_cookTime: number, _cookTemp: number, _opts: FryerSetModeOptions = {}): Promise<boolean> {
    return this.unsupported('setMode');
  }

  /**
   * Start a recipe in each chamber (CAF-DC111S-AEU). SYNC and OFF need both recipes;
   * MATCH takes one: `setChamberModes(recipe, null, { syncType: AirFryerSyncType.MATCH })`.
   */
  async setChamberModes(_chamber1: AirFryerRecipeInput, _chamber2: AirFryerRecipeInput | null = null, _opts: FryerChamberModesOptions = {}): Promise<boolean> {
    return this.unsupported('setChamberModes');
  }

  /** Leave Sync mode so a waiting chamber starts at once (CAF-DC111S-AEU). */
  async quitSync(): Promise<boolean> {
    return this.unsupported('quitSync');
  }

  /** Start a cook from a recipe, e.g. one from `getModeRecipe()`. By default the fryer waits for its start button. */
  async setModeFromRecipe(_recipe: AirFryerRecipeInput, _opts: FryerRecipeOptions = {}): Promise<boolean> {
    return this.unsupported('setModeFromRecipe');
  }

  /** Start cooking once preheat has finished (CS137/CS158, CS358-AF). */
  async cookFromPreheat(_chamber: number = C.CHAMBER_1): Promise<boolean> {
    return this.unsupported('cookFromPreheat');
  }

  override toJSON(redact = false): Json {
    const out = super.toJSON(redact);
    if (this.isDualChamber) out.stateChamber2 = this.stateChamber2.toJSON();
    return out;
  }
}
