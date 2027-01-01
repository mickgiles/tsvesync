import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { HumidifierMap } from '../../core/deviceMap';
import { CLOUD_STATUS_LAG_SECONDS, DeviceStatus, DryingModes, HumidifierFeatures, HumidifierModes, TemperatureUnits, toCelsius } from '../../core/const';
import { type AutoStopBand, RGB_MIN_BRIGHTNESS, autoStopBandOf, mistAdjustableInTargetModeOf, modeAfterMistLevel, rawMistLevel, targetModesOf } from './model-behavior';

export type { AutoStopBand } from './model-behavior';

/** Breathing lamp settings of the Sprout humidifier. */
export interface BreathingLampState {
  /** 'on' or 'off'. */
  breathingLampSwitch: string;
  colorTemperature: number;
  timeInterval: number;
  brightnessStart: number;
  brightnessEnd: number;
}

export class HumidifierState extends DeviceState {
  /** True while the humidifier is paused because it reached its target. */
  autoStopTargetReached: boolean = false;
  autoTargetHumidity: number | null = null;
  /** Whether automatic stop at the target humidity is enabled. */
  automaticStopConfig: boolean = false;
  /** Configured display setting. On the Superior 6000S this equals `displayStatus`. */
  displaySetStatus: string = DeviceStatus.UNKNOWN;
  /**
   * Whether the display is lit right now. `toggleDisplay()` updates it. Changes caused by power or
   * mode commands, such as the display going dark when the unit turns off, show up on the next status read.
   */
  displayStatus: string = DeviceStatus.UNKNOWN;
  /** Current room humidity. */
  humidity: number | null = null;
  humidityHigh: boolean = false;
  /**
   * Coarse mist band shown on the unit itself. On models with nine mist levels it is 1 (low) for
   * levels 1-3, 2 (medium) for 4-6 and 3 (high) for 7-9. On two-level models it equals `mistVirtualLevel`.
   * Use `mistVirtualLevel` to read the level that `setMistLevel()` sets.
   */
  mistLevel: number | null = null;
  /** Mist level on the scale of `mistLevels`, which is what `setMistLevel()` takes. */
  mistVirtualLevel: number | null = null;
  /** Key from the device's `mistModes`; null before the first update or for an unknown mode. */
  mode: string | null = null;
  /** 0-100. The OasisMist 1000S and Sprout keep the last level while the light is off; see `nightlightStatus`. */
  nightlightBrightness: number | null = null;
  nightlightStatus: string | null = null;
  rgbNightlightStatus: string | null = null;
  rgbNightlightBrightness: number | null = null;
  /** RGB night light color at full brightness. */
  rgbNightlightRed: number | null = null;
  rgbNightlightGreen: number | null = null;
  rgbNightlightBlue: number | null = null;
  /** 'color' or 'marquee'. */
  rgbNightlightColorMode: string | null = null;
  /** Unix seconds of the last RGB change; reported RGB values are ignored for a while after it. */
  rgbNightlightSetTime: number | null = null;
  /** Night light color temperature in Kelvin (Sprout). */
  nightlightColorTemp: number | null = null;
  warmMistEnabled: boolean | null = null;
  warmMistLevel: number | null = null;
  waterLacks: boolean = false;
  waterTankLifted: boolean = false;
  childLock: boolean | null = null;
  /** Degrees Fahrenheit. */
  temperature: number | null = null;
  autoPreference: number | null = null;
  filterLife: number | null = null;
  dryingModeLevel: number | null = null;
  dryingModeAutoSwitch: string | null = null;
  dryingModeStatus: DryingModes | null = null;
  dryingModeTimeRemain: number | null = null;
  waterLacksDryingSwitch: string | null = null;
  hepaFilterLife: number | null = null;
  breathingLamp: BreathingLampState | null = null;
  get automaticStop(): boolean { return this.automaticStopConfig; }
  get targetHumidity(): number | null { return this.autoTargetHumidity; }
  get autoHumidity(): number | null { return this.autoTargetHumidity; }
  /** True in auto and humidity mode. pyvesync's check is always true. */
  get autoEnabled(): boolean { return this.mode === HumidifierModes.AUTO || this.mode === HumidifierModes.HUMIDITY; }
  get dryingModeState(): string | null { return this.dryingModeStatus; }
  get dryingModeSecondsRemaining(): number | null { return this.dryingModeTimeRemain; }
  get dryingModeRunning(): boolean { return this.dryingModeStatus === DryingModes.RUNNING; }
  get breathingLampStatus(): string | null { return this.breathingLamp?.breathingLampSwitch ?? null; }
  /** Temperature in degrees Celsius. */
  get temperatureCelsius(): number | null {
    return this.temperature === null ? null : toCelsius(this.temperature, TemperatureUnits.FAHRENHEIT);
  }
}

export abstract class VeSyncHumidifier extends VeSyncBaseToggleDevice<HumidifierState, HumidifierMap> {
  /** Supported modes, mapping each library mode to the value the API uses. */
  readonly mistModes: Record<string, string>;
  /** Levels `setMistLevel()` accepts and `state.mistVirtualLevel` reports. */
  readonly mistLevels: number[];
  readonly warmMistLevels: number[];
  /** Inclusive [min, max] accepted by `setHumidity()`. */
  readonly targetMinmax: readonly number[];
  /**
   * Keys of `mistModes` in which the target set by `setHumidity()` applies, the usual one first.
   * This is 'humidity' on the Superior 6000S, 'auto' and 'sleep' on the Classic 300S, and 'auto' elsewhere.
   */
  readonly targetModes: readonly string[];
  /**
   * True when the user chooses the mist level inside `targetModes` and `setMistLevel()` keeps that mode.
   * This holds for the LV600S. On other models the unit picks the level there, refuses a change or leaves the mode.
   */
  readonly mistAdjustableInTargetMode: boolean;
  /**
   * Offsets from the target, in percentage points, at which the unit stops and resumes misting in `targetModes`.
   * `{ stop: 5, resume: -5 }` on the Classic 300S and Dual 200S, `{ stop: 0, resume: -5 }` on the LV600S and
   * `{ stop: 0, resume: 0 }` elsewhere. Informational: `state.autoStopTargetReached` is what the unit reports.
   * Where `capabilities.autoStop` is true, the unit stops only while `state.automaticStop` is on.
   */
  readonly autoStopBand: AutoStopBand;
  /** API mode value -> library mode key. */
  protected readonly _reverseMistModes: Record<string, string> = Object.create(null);

  constructor(details: DeviceDetails, manager: DeviceManager, config: HumidifierMap) {
    super(details, manager, config);
    this.mistModes = config.mistModes;
    for (const [key, value] of Object.entries(this.mistModes)) this._reverseMistModes[value] = key;
    this.mistLevels = config.mistLevels;
    this.warmMistLevels = config.warmMistLevels;
    this.targetMinmax = config.targetMinmax;
    this.targetModes = targetModesOf(config);
    this.mistAdjustableInTargetMode = mistAdjustableInTargetModeOf(config);
    this.autoStopBand = autoStopBandOf(config);
    this.state = new HumidifierState(details);
  }

  /** `getHumidifierStatus` can trail commands by about 3 minutes. */
  override get statusLagSeconds(): number { return CLOUD_STATUS_LAG_SECONDS; }

  /**
   * `nightlight` and `nightlightBrightness` cover `toggleNightlight()` and `setNightlightBrightness()`.
   * Models with an RGB night light report `rgbNightlight` and are driven with `setRgbNightlight()`.
   * `autoStop` covers `toggleAutomaticStop()`. It is false on the LV600S, which always stops at its target.
   */
  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      display: this.implements('toggleDisplay'),
      childLock: this.implements('toggleChildLock'),
      autoStop: this.hasFeature(HumidifierFeatures.AUTO_STOP),
      warmMist: this.supportsWarmMist,
      nightlight: this.supportsNightlight,
      nightlightBrightness: this.supportsNightlightBrightness,
      rgbNightlight: this.supportsRgbNightlight,
      dryingMode: this.supportsDryingMode,
      filterLife: false,
      temperature: false,
    };
  }

  get supportsWarmMist(): boolean { return this.features.includes(HumidifierFeatures.WARM_MIST); }
  get supportsNightlight(): boolean { return this.features.includes(HumidifierFeatures.NIGHTLIGHT); }
  get supportsNightlightBrightness(): boolean { return this.features.includes(HumidifierFeatures.NIGHTLIGHT_BRIGHTNESS); }
  get supportsRgbNightlight(): boolean { return this.features.includes(HumidifierFeatures.RGB_NIGHTLIGHT); }
  get supportsDryingMode(): boolean { return this.features.includes(HumidifierFeatures.DRYING_MODE); }
  /** Lowest brightness `setRgbNightlight()` sends; lower values are raised to it. Null without an RGB night light. */
  get rgbNightlightMinBrightness(): number | null { return this.supportsRgbNightlight ? RGB_MIN_BRIGHTNESS : null; }

  /** Record an accepted mist level. */
  protected _recordMistLevel(level: number): void {
    // pyvesync stores the virtual level in both fields and leaves the mode alone.
    this.state.mistVirtualLevel = level;
    this.state.mistLevel = rawMistLevel(this.config, level);
    this.state.mode = modeAfterMistLevel(this.config, this.state.mode);
  }

  /**
   * Choose whether the unit stops misting at its target. Check `supports('autoStop')` first: the LV600S has no
   * such setting, although the LUH-A602S driver still sends the request as pyvesync does.
   */
  async toggleAutomaticStop(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleAutomaticStop'); }
  async toggleDisplay(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleDisplay'); }
  async setMode(_mode: string): Promise<boolean> { return this.unsupported('setMode'); }
  /**
   * Set one of `mistLevels`. The effect on the mode depends on the model: the Classic 300S and Dual 200S
   * switch to manual, some models refuse outside manual, and others keep their mode. To be sure the level
   * is used, call `setManualMode()` first, unless `mistAdjustableInTargetMode` is true and a target mode runs. Outside the Classic 300S and Dual 200S, `state.mode` keeps its
   * old value until the next status read.
   */
  async setMistLevel(_level: number): Promise<boolean> { return this.unsupported('setMistLevel'); }
  async turnOnDisplay(): Promise<boolean> { return this.toggleDisplay(true); }
  async turnOffDisplay(): Promise<boolean> { return this.toggleDisplay(false); }
  async turnOnAutomaticStop(): Promise<boolean> { return this.toggleAutomaticStop(true); }
  async turnOffAutomaticStop(): Promise<boolean> { return this.toggleAutomaticStop(false); }
  async setAutoMode(): Promise<boolean> {
    if (Object.hasOwn(this.mistModes, HumidifierModes.AUTO)) {
      return this.setMode(HumidifierModes.AUTO);
    }
    return false;
  }
  async setManualMode(): Promise<boolean> {
    if (Object.hasOwn(this.mistModes, HumidifierModes.MANUAL)) {
      return this.setMode(HumidifierModes.MANUAL);
    }
    return false;
  }
  async setSleepMode(): Promise<boolean> {
    if (Object.hasOwn(this.mistModes, HumidifierModes.SLEEP)) {
      return this.setMode(HumidifierModes.SLEEP);
    }
    return false;
  }
  /**
   * Set the target humidity, within `targetMinmax`. The target applies in the modes listed in `targetModes`.
   * This call does not change the mode, and some models refuse it in other modes or while off.
   */
  async setHumidity(_humidity: number): Promise<boolean> { return this.unsupported('setHumidity'); }
  /**
   * 0-100; 0 turns the night light off. On the OasisMist 1000S and Sprout, 0 leaves the previous brightness
   * in `state.nightlightBrightness`, so read `state.nightlightStatus` to tell whether the light is on.
   */
  async setNightlightBrightness(_brightness: number): Promise<boolean> { return this.unsupported('setNightlightBrightness'); }
  async toggleNightlight(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleNightlight'); }
  /**
   * Omitted arguments keep their last known value. A color without `colorMode` selects solid color.
   * Brightness is 0-100 and is raised to at least `rgbNightlightMinBrightness` (40); channels are 0-255 at full brightness;
   * `colorMode` is 'color' or 'marquee'.
   */
  async setRgbNightlight(_power?: boolean | null, _brightness?: number | null, _red?: number | null, _green?: number | null, _blue?: number | null, _colorMode?: string | null): Promise<boolean> { return this.unsupported('setRgbNightlight'); }
  /** One of `warmMistLevels`; 0 turns warm mist off. */
  async setWarmLevel(_warmLevel: number): Promise<boolean> { return this.unsupported('setWarmLevel'); }
  async turnOnNightlight(): Promise<boolean> { return this.toggleNightlight(true); }
  async turnOffNightlight(): Promise<boolean> { return this.toggleNightlight(false); }
  /** Enable or disable drying the filters after the humidifier turns off. */
  async toggleDryingMode(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleDryingMode'); }
  async turnOnDryingMode(): Promise<boolean> { return this.toggleDryingMode(true); }
  async turnOffDryingMode(): Promise<boolean> { return this.toggleDryingMode(false); }
  async toggleChildLock(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleChildLock'); }
  async turnOnChildLock(): Promise<boolean> { return this.toggleChildLock(true); }
  async turnOffChildLock(): Promise<boolean> { return this.toggleChildLock(false); }
}
