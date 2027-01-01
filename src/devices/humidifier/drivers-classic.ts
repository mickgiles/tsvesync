import type { DriverRegistry } from '../../core/base';
import { applyBrightnessToRgb, normalizeToFullBrightness, rgbToColorSliderLocation } from '../../core/colors';
import {
  DEFAULT_TIMER_ID, DeviceStatus, HumidifierFeatures, RGB_FULL_BRIGHTNESS, RGB_STALE_DATA_TIMEOUT, RGBNightlightMode, statusFromBool, statusFromInt,
} from '../../core/const';
import { Timer } from '../../core/timer';
import { clock, hasKey, inRange, isNil, isPercent, isValidRgb, truthy, type Json } from '../../core/util';
import { VeSyncHumidifier } from './base';
import {
  ClassicLVHumidResultSchema, Levoit1000SResultSchema, ResultV2GetTimerSchema, ResultV2GetTimerV2Schema, ResultV2SetTimerSchema,
  resolveClassicAliases,
  type ClassicLVHumidResult, type Levoit1000SResult, type RGBNightLight, type ResultV2GetTimer, type ResultV2GetTimerV2,
  type ResultV2SetTimer,
} from './classic-models';
import { RGB_MIN_BRIGHTNESS, autoStopFixedOf } from './model-behavior';

const RGB_MODES: readonly string[] = Object.values(RGBNightlightMode);
const DEFAULT_NIGHTLIGHT_BRIGHTNESS = 100;

const toFlag = (on: boolean): number => (truthy(on) ? 1 : 0);

/**
 * Classic 300S (LUH-A601S), Dual 200S (LUH-D301S), LV600S (LUH-A602S) and
 * OasisMist 4.5L (LUH-O451S, LUH-O601S) humidifiers.
 */
export class VeSyncHumid200300S extends VeSyncHumidifier {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      timer: true,
      display: true,
      childLock: false,
      // The LUH-A602S always stops at its target and has no such setting.
      autoStop: this.hasFeature(HumidifierFeatures.AUTO_STOP) && !autoStopFixedOf(this.config),
      warmMist: this.supportsWarmMist,
      nightlight: this.supportsNightlight,
      // setNightlightBrightness() is gated on the night light feature.
      nightlightBrightness: this.supportsNightlight && this.supportsNightlightBrightness,
      rgbNightlight: this.supportsRgbNightlight,
      dryingMode: false,
      filterLife: false,
      temperature: false,
    };
  }

  protected _modeFromApi(raw: string): string | null {
    if (hasKey(this._reverseMistModes, raw)) return this._reverseMistModes[raw];
    this.log.warn(`${this.deviceName}: Unknown mist mode received: ${raw}`);
    return null;
  }

  private _setState(r: ClassicLVHumidResult): void {
    const s = this.state;
    s.deviceStatus = statusFromBool(r.enabled);
    s.mode = this._modeFromApi(r.mode);
    s.humidity = r.humidity;
    s.mistVirtualLevel = r.mist_virtual_level || 0;
    s.mistLevel = r.mist_level || 0;
    s.waterLacks = r.water_lacks;
    s.humidityHigh = r.humidity_high;
    s.waterTankLifted = r.water_tank_lifted;
    s.autoStopTargetReached = r.automatic_stop_reach_target;
    if (this.supportsNightlight && r.night_light_brightness !== null) {
      s.nightlightBrightness = r.night_light_brightness;
      s.nightlightStatus = statusFromBool(r.night_light_brightness > 0);
    }
    s.displayStatus = statusFromBool(r.display);
    if (this.supportsWarmMist && r.warm_level !== null) {
      s.warmMistLevel = r.warm_level;
      s.warmMistEnabled = r.warm_enabled;
    }
    if (this.supportsRgbNightlight && r.rgbNightLight !== null) this._setRgbNightlightState(r.rgbNightLight);

    const config = r.configuration;
    if (config !== null) {
      s.autoTargetHumidity = config.auto_target_humidity;
      s.automaticStopConfig = config.automatic_stop;
      s.displaySetStatus = statusFromBool(config.display);
    }
  }

  private _setRgbNightlightState(rgb: RGBNightLight): void {
    const s = this.state;
    // The API keeps returning old RGB values for a few minutes after a change.
    if (s.rgbNightlightSetTime !== null && clock.now() - s.rgbNightlightSetTime < RGB_STALE_DATA_TIMEOUT) return;

    s.rgbNightlightStatus = rgb.action;
    s.rgbNightlightBrightness = rgb.brightness;
    s.rgbNightlightColorMode = rgb.colorMode;
    // The API reports brightness-adjusted colors. Store the full-brightness color so
    // that changing only the brightness does not drift.
    const adjusted = rgb.brightness > 0 && rgb.brightness < RGB_FULL_BRIGHTNESS;
    [s.rgbNightlightRed, s.rgbNightlightGreen, s.rgbNightlightBlue] = adjusted
      ? normalizeToFullBrightness(rgb.red, rgb.green, rgb.blue)
      : [rgb.red, rgb.green, rgb.blue];
    s.rgbNightlightSetTime = null;
  }

  async getDetails(): Promise<void> {
    const raw = this.bypassV2Result('getDetails', await this.callBypassV2('getHumidifierStatus'));
    if (!raw) return;
    const r = this.parse<ClassicLVHumidResult>('getDetails', ClassicLVHumidResultSchema, resolveClassicAliases(raw));
    if (r) this._setState(r);
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    // pyvesync re-sends the current state here; flip it as the base contract promises.
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { enabled: on, id: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }

  // ---- timers ----

  /** Default timer action: the opposite of the current power state. */
  protected _timerAction(action?: string | null): string {
    return action ?? (this.state.deviceStatus === DeviceStatus.ON ? DeviceStatus.OFF : DeviceStatus.ON);
  }

  override async getTimer(): Promise<Timer | null> {
    const r = this.bypassV2Model<ResultV2GetTimer>('getTimer', await this.callBypassV2('getTimer'), ResultV2GetTimerSchema);
    if (!r) return null;
    const timer = r.timers?.[0];
    if (!timer) {
      this.log.debug(`${this.deviceName}: No timers found`);
      return null;
    }
    // pyvesync drops `remain` here; its timer docs list that as a known defect.
    this.state.timer = new Timer({ timerDuration: timer.total, action: timer.action, id: timer.id, remaining: timer.remain });
    return this.state.timer;
  }

  override async clearTimer(): Promise<boolean> {
    if (this.state.timer === null) {
      this.log.debug(`${this.deviceName}: No timer to clear, run getTimer() first.`);
      return false;
    }
    if (!(await this.commandV2('clearTimer', 'delTimer', { id: this.state.timer.id }))) return false;
    this.state.timer = null;
    return true;
  }

  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, action)) return false;
    const act = this._timerAction(action);
    const resp = await this.callBypassV2('addTimer', { action: String(act), total: duration });
    const r = this.bypassV2Model<ResultV2SetTimer>('setTimer', resp, ResultV2SetTimerSchema);
    if (!r) return false;
    // pyvesync stores remaining=0 here; its timer docs list that as a known defect.
    this.state.timer = new Timer({ timerDuration: duration, action: act, id: r.id, remaining: duration });
    return true;
  }

  // ---- controls ----

  override async toggleAutomaticStop(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.automaticStopConfig !== true;
    if (!(await this.commandV2('toggleAutomaticStop', 'setAutomaticStop', { enabled: on }))) return false;
    this.state.automaticStopConfig = on;
    return true;
  }

  override async toggleDisplay(toggle: boolean): Promise<boolean> {
    return this._setDisplay('setDisplay', { state: toggle }, toggle);
  }

  protected async _setDisplay(method: string, data: Json, on: boolean): Promise<boolean> {
    if (!(await this.commandV2('toggleDisplay', method, data))) return false;
    this.state.displaySetStatus = statusFromBool(on);
    this.state.displayStatus = statusFromBool(on);
    return true;
  }

  protected _checkHumidity(humidity: number): boolean {
    const [min, max] = this.targetMinmax;
    return inRange(humidity, min, max) || this.invalid(`Invalid humidity, must be between ${min} and ${max}`);
  }

  override async setHumidity(humidity: number): Promise<boolean> {
    if (!this._checkHumidity(humidity)) return false;
    if (!(await this.commandV2('setHumidity', 'setTargetHumidity', { target_humidity: humidity }))) return false;
    this.state.autoTargetHumidity = humidity;
    return true;
  }

  protected _checkNightlightBrightness(brightness: number): boolean {
    if (!this.supportsNightlight) return this.unsupported('setNightlightBrightness');
    return isPercent(brightness) || this.invalid('Brightness value must be set between 0 and 100');
  }

  override async setNightlightBrightness(brightness: number): Promise<boolean> {
    if (!this._checkNightlightBrightness(brightness)) return false;
    const data = { night_light_brightness: brightness };
    if (!(await this.commandV2('setNightlightBrightness', 'setNightLightBrightness', data))) return false;
    this.state.nightlightBrightness = brightness;
    this.state.nightlightStatus = statusFromBool(brightness > 0);
    return true;
  }

  override async toggleNightlight(toggle?: boolean | null): Promise<boolean> {
    if (!this.supportsNightlight) return this.unsupported('toggleNightlight');
    const on = toggle ?? this.state.nightlightStatus !== DeviceStatus.ON;
    return this.setNightlightBrightness(truthy(on) ? 100 : 0);
  }

  /**
   * Set RGB night light power, brightness, color and color mode. Omitted arguments keep
   * their last known value, except that a color without `colorMode` selects solid color.
   * Brightness below `rgbNightlightMinBrightness` (40) is raised to it.
   */
  override async setRgbNightlight(
    power?: boolean | null,
    brightness?: number | null,
    red?: number | null,
    green?: number | null,
    blue?: number | null,
    colorMode?: string | null,
  ): Promise<boolean> {
    if (!this.supportsRgbNightlight) return this.unsupported('setRgbNightlight');
    const s = this.state;

    let mode: string;
    if (!isNil(colorMode)) {
      if (!RGB_MODES.includes(colorMode)) return this.invalid(`Invalid RGB nightlight color mode - ${colorMode}`);
      mode = colorMode;
    } else if (!isNil(red) || !isNil(green) || !isNil(blue)) {
      // The VeSync app also leaves the cycling mode when a color is picked.
      mode = RGBNightlightMode.COLOR;
    } else {
      mode = s.rgbNightlightColorMode || RGBNightlightMode.COLOR;
    }

    // The API requires every field, so fill gaps from the current state.
    const action = isNil(power) ? s.rgbNightlightStatus || 'on' : truthy(power) ? 'on' : 'off';
    let level = brightness ?? s.rgbNightlightBrightness ?? RGB_MIN_BRIGHTNESS;
    const r = red ?? s.rgbNightlightRed ?? 255;
    const g = green ?? s.rgbNightlightGreen ?? 255;
    const b = blue ?? s.rgbNightlightBlue ?? 255;

    if (!inRange(level, 0, 100)) return this.invalid('Brightness must be between 0 and 100');
    if (!isValidRgb(r, g, b)) return this.invalid('RGB values must be between 0 and 255');
    level = Math.max(RGB_MIN_BRIGHTNESS, level);

    // The VeSync app sends brightness-adjusted RGB.
    const [adjRed, adjGreen, adjBlue] = level !== RGB_FULL_BRIGHTNESS ? applyBrightnessToRgb(r, g, b, level) : [r, g, b];
    const data = {
      action,
      brightness: level,
      red: adjRed,
      green: adjGreen,
      blue: adjBlue,
      colorMode: mode,
      speed: 0,
      colorSliderLocation: rgbToColorSliderLocation(r, g, b),
    };
    if (!(await this.commandV2('setRgbNightlight', 'setLightStatus', data))) return false;

    s.rgbNightlightStatus = action;
    // Turning off keeps the stored settings so the next power-on restores them.
    if (action !== 'off') {
      s.rgbNightlightBrightness = level;
      s.rgbNightlightRed = r;
      s.rgbNightlightGreen = g;
      s.rgbNightlightBlue = b;
      s.rgbNightlightColorMode = mode;
    }
    s.rgbNightlightSetTime = clock.now();
    return true;
  }

  protected _checkMode(mode: string): boolean {
    return hasKey(this.mistModes, mode)
      || this.invalid(`Invalid humidity mode used - ${mode}. Valid modes: ${Object.keys(this.mistModes).join(', ')}`);
  }

  override async setMode(mode: string): Promise<boolean> {
    if (!this._checkMode(mode)) return false;
    if (!(await this.commandV2('setMode', 'setHumidityMode', { mode: this.mistModes[mode] }))) return false;
    this.state.mode = mode;
    this.state.deviceStatus = DeviceStatus.ON;
    return true;
  }

  /** 0 turns warm mist off; 1-3 select a heat level. */
  override async setWarmLevel(warmLevel: number): Promise<boolean> {
    if (!this.supportsWarmMist) return this.unsupported('setWarmLevel');
    if (!this.warmMistLevels.includes(warmLevel)) {
      return this.invalid(`warmLevel value must be one of ${this.warmMistLevels.join(', ')}`);
    }
    const data = { type: 'warm', level: warmLevel, id: 0 };
    if (!(await this.commandV2('setWarmLevel', 'setVirtualLevel', data))) return false;
    this.state.warmMistLevel = warmLevel;
    // pyvesync always stores true here, even for 0 (off).
    this.state.warmMistEnabled = warmLevel > 0;
    return true;
  }

  protected _checkMistLevel(level: number): boolean {
    return this.mistLevels.includes(level)
      || this.invalid(`Humidifier mist level must be between ${this.mistLevels[0]} and ${this.mistLevels[this.mistLevels.length - 1]}`);
  }

  override async setMistLevel(level: number): Promise<boolean> {
    if (!this._checkMistLevel(level)) return false;
    if (!(await this.commandV2('setMistLevel', 'setVirtualLevel', { id: 0, level, type: 'mist' }))) return false;
    this._recordMistLevel(level);
    return true;
  }
}

/** Classic 200S, whose display is an indicator light. */
export class VeSyncHumid200S extends VeSyncHumid200300S {
  override async toggleDisplay(toggle: boolean): Promise<boolean> {
    return this._setDisplay('setIndicatorLightSwitch', { enabled: toggle, id: 0 }, toggle);
  }
}

/** OasisMist 1000S (LUH-M101S). */
export class VeSyncHumid1000S extends VeSyncHumid200300S {
  private _set1000SState(r: Levoit1000SResult): void {
    const s = this.state;
    s.deviceStatus = statusFromInt(r.powerSwitch);
    s.mode = this._modeFromApi(r.workMode);
    s.humidity = r.humidity;
    s.autoTargetHumidity = r.targetHumidity;
    s.mistLevel = r.mistLevel;
    s.mistVirtualLevel = r.virtualLevel;
    s.waterLacks = truthy(r.waterLacksState);
    s.waterTankLifted = truthy(r.waterTankLifted);
    s.automaticStopConfig = truthy(r.autoStopSwitch);
    s.autoStopTargetReached = truthy(r.autoStopState);
    s.displaySetStatus = statusFromInt(r.screenSwitch);
    s.displayStatus = statusFromInt(r.screenState);
    if (r.nightLight !== null) {
      s.nightlightBrightness = r.nightLight.brightness;
      s.nightlightStatus = statusFromInt(r.nightLight.nightLightSwitch);
    }
  }

  override async getDetails(): Promise<void> {
    const r = this.bypassV2Model<Levoit1000SResult>('getDetails', await this.callBypassV2('getHumidifierStatus'), Levoit1000SResultSchema);
    if (r) this._set1000SState(r);
  }

  override async toggleDisplay(toggle: boolean): Promise<boolean> {
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', { screenSwitch: toFlag(toggle) }))) return false;
    this.state.displaySetStatus = statusFromBool(toggle);
    // pyvesync leaves `displayStatus` stale here. A unit that is off keeps its display dark.
    if (this.isOn) this.state.displayStatus = this.state.displaySetStatus;
    return true;
  }

  override async setMode(mode: string): Promise<boolean> {
    if (!this._checkMode(mode)) return false;
    if (!(await this.commandV2('setMode', 'setHumidityMode', { workMode: this.mistModes[mode] }))) return false;
    this.state.mode = mode;
    this.state.deviceStatus = DeviceStatus.ON;
    return true;
  }

  override async setMistLevel(level: number): Promise<boolean> {
    if (!this._checkMistLevel(level)) return false;
    const data = { levelIdx: 0, virtualLevel: level, levelType: 'mist' };
    if (!(await this.commandV2('setMistLevel', 'setVirtualLevel', data))) return false;
    this._recordMistLevel(level);
    this.state.deviceStatus = DeviceStatus.ON;
    return true;
  }

  override async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { powerSwitch: toFlag(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }

  override async setHumidity(humidity: number): Promise<boolean> {
    if (!this._checkHumidity(humidity)) return false;
    if (!(await this.commandV2('setHumidity', 'setTargetHumidity', { targetHumidity: humidity }))) return false;
    this.state.autoTargetHumidity = humidity;
    return true;
  }

  override async toggleAutomaticStop(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.automaticStopConfig !== true;
    if (!(await this.commandV2('toggleAutomaticStop', 'setAutoStopSwitch', { autoStopSwitch: toFlag(on) }))) return false;
    this.state.automaticStopConfig = on;
    return true;
  }

  override async toggleNightlight(toggle?: boolean | null): Promise<boolean> {
    if (!this.supportsNightlight) return this.unsupported('toggleNightlight');
    const on = toggle ?? this.state.nightlightStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleNightlight', 'setNightLightStatus', { nightLightSwitch: toFlag(on) }))) return false;
    this.state.nightlightStatus = statusFromBool(on);
    return true;
  }

  /** Set brightness 1-100 and turn the light on. 0 turns it off and keeps the previous brightness. */
  override async setNightlightBrightness(brightness: number): Promise<boolean> {
    if (!this._checkNightlightBrightness(brightness)) return false;
    const on = brightness > 0;
    // pyvesync sends brightness 0 to turn the light off, which this model ignores. Resend the last level, then full.
    const sent = on ? brightness : this.state.nightlightBrightness || DEFAULT_NIGHTLIGHT_BRIGHTNESS;
    const data = { brightness: sent, nightLightSwitch: on ? 1 : 0 };
    if (!(await this.commandV2('setNightlightBrightness', 'setLightStatus', data))) return false;
    this.state.nightlightBrightness = sent;
    this.state.nightlightStatus = statusFromBool(on);
    return true;
  }

  // ---- V2 timers, as on VeSyncLV600S. pyvesync inherits the V1-style requests,
  // which its timer docs say disagree with an EU capture of this model. ----

  override async getTimer(): Promise<Timer | null> {
    const r = this.bypassV2Model<ResultV2GetTimerV2>('getTimer', await this.callBypassV2('getTimerV2', {}), ResultV2GetTimerV2Schema);
    if (!r) return null;
    const timer = r.timers[0];
    if (!timer) {
      this.log.debug(`${this.deviceName}: No timers found`);
      return null;
    }
    const action = timer.startAct[0]?.act === 1 ? DeviceStatus.ON : DeviceStatus.OFF;
    this.state.timer = new Timer({ timerDuration: timer.total, action, id: timer.id, remaining: timer.remain });
    return this.state.timer;
  }

  override async clearTimer(): Promise<boolean> {
    const id = this.state.timer ? this.state.timer.id : DEFAULT_TIMER_ID;
    if (!(await this.commandV2('clearTimer', 'delTimerV2', { id }))) return false;
    this.state.timer = null;
    return true;
  }

  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, action)) return false;
    const act = this._timerAction(action);
    const data = {
      startAct: [{ type: 'powerSwitch', num: 0, act: act === DeviceStatus.ON ? 1 : 0 }],
      total: duration,
    };
    const r = this.bypassV2Model<ResultV2SetTimer>('setTimer', await this.callBypassV2('addTimerV2', data), ResultV2SetTimerSchema);
    if (!r) return false;
    this.state.timer = new Timer({ timerDuration: duration, action: act, id: r.id, remaining: duration });
    return true;
  }
}

export const drivers: DriverRegistry = { VeSyncHumid200300S, VeSyncHumid200S, VeSyncHumid1000S };
