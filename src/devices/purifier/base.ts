import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { PurifierMap } from '../../core/deviceMap';
import {
  NightlightModes, PurifierFeatures, PurifierModes, airQualityFromInt, airQualityFromString, airQualityLabel,
} from '../../core/const';
import { autoPreferencesConfirmed, hasUnlistedLightDetection, modelSensors } from './core-capabilities';
import { fahrenheitToCelsius } from './core-temperature';

export class PurifierState extends DeviceState {
  mode: string = PurifierModes.UNKNOWN;
  /** Current fan level. 0 while idle on some models. */
  fanLevel: number | null = null;
  /** Fan level chosen for manual mode. Equals `fanLevel` where `reportsFanSetLevel` is false. */
  fanSetLevel: number | null = null;
  /** Remaining filter life, percent. */
  filterLife: number | null = null;
  autoPreferenceType: string | null = null;
  autoRoomSize: number | null = null;
  autoModeType: string | null = null;
  childLock: boolean | null = null;
  filterOpenState: boolean = false;
  /** Whether the display is lit: 'on' or 'off'. */
  displayStatus: string | null = null;
  /** Display setting: 'on' or 'off'. */
  displaySetStatus: string | null = null;
  displayForever: boolean = false;
  humidity: number | null = null;
  /** Whole degrees Fahrenheit. */
  temperature: number | null = null;
  pm25: number | null = null;
  pm1: number | null = null;
  pm10: number | null = null;
  /** Air quality percentage on Everest Air; the reported AQI on Sprout Air and Eleva. */
  aqPercent: number | null = null;
  /** VOC as reported, unconverted. A unitless 1-500 index on Sprout Air and Vital Pet Pro. */
  voc: number | null = null;
  /** NO2 as reported, unconverted. The unit is unknown. */
  no2: number | null = null;
  co2: number | null = null;
  /** Light detection setting: 'on' or 'off'. */
  lightDetectionSwitch: string | null = null;
  /** Whether the light sensor detects light: 'on' or 'off'. */
  lightDetectionStatus: string | null = null;
  nightlightBrightness: number | null = null;
  nightlightStatus: string | null = null;
  fanRotateAngle: number | null = null;
  buzzerStatus: string | null = null;
  autoCleanStatus: boolean | null = null;
  autoCleanRemaining: number | null = null;
  autoCleanTotal: number | null = null;
  filterRemainDay: number | null = null;
  childLockAutoSwitch: number | null = null;
  childLockAutoTime: number | null = null;
  displayOnType: number | null = null;
  displayStartTime: number | null = null;
  displayEndTime: number | null = null;
  /** Remaining life of the separate carbon filter, percent. */
  carbonFilterLife: number | null = null;
  preFilterLife: number | null = null;
  aqiLightMode: string | null = null;
  healthProtectProfile: string | null = null;
  adaptiveStart: boolean | null = null;
  dynamicManual: boolean | null = null;
  dynamicSleep: boolean | null = null;
  quietPeriodSwitch: boolean | null = null;
  quietPeriodMode: string | null = null;
  quietPeriodStart: number | null = null;
  quietPeriodEnd: number | null = null;
  private _airQualityLevel: number | null = null;
  /** 1 excellent, 2 good, 3 moderate, 4 poor, -1 unknown. */
  get airQualityLevel(): number | null { return this._airQualityLevel; }
  set airQualityLevel(value: number | null) {
    if (value === null) this._airQualityLevel = null;
    else if (typeof value === 'number') this._airQualityLevel = airQualityFromInt(value);
  }
  setAirQualityLevel(value: number | string | null): void {
    if (typeof value === 'string') this._airQualityLevel = airQualityFromString(value);
    else this.airQualityLevel = value;
  }
  get airQualityString(): string | null { return this._airQualityLevel === null ? null : airQualityLabel(this._airQualityLevel); }
  /** `temperature` converted to degrees Celsius, or null when the device reported no reading. */
  get temperatureCelsius(): number | null {
    return fahrenheitToCelsius(this);
  }
}

export abstract class VeSyncPurifier extends VeSyncBaseToggleDevice<PurifierState, PurifierMap> {
  readonly modes: string[];
  readonly fanLevels: number[];
  readonly nightlightModes: string[];
  readonly autoPreferences: string[];
  readonly autoModeTypes: string[];

  constructor(details: DeviceDetails, manager: DeviceManager, config: PurifierMap) {
    super(details, manager, config);
    this.modes = config.modes;
    this.fanLevels = config.fanLevels;
    this.nightlightModes = config.nightlightModes;
    this.autoPreferences = config.autoPreferences;
    this.autoModeTypes = config.autoModeTypes;
    this.state = new PurifierState(details);
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      display: this.implements('toggleDisplay'),
      childLock: this.implements('toggleChildLock'),
      airQuality: this.supportsAirQuality,
      // Sprout Air has a night light but no command to control it.
      nightlight: this.supportsNightlight && this.nightlightModes.length > 0,
      // Vital 100S has light detection although pyvesync does not list it.
      lightDetection: this.supportsLightDetection || hasUnlistedLightDetection(this.config.setupEntry),
      // Core 200S lists auto preferences but has no auto mode.
      autoPreference: this.autoPreferences.length > 0 && this.modes.includes(PurifierModes.AUTO)
        && autoPreferencesConfirmed(this.config.setupEntry),
      autoModeType: this.autoModeTypes.length > 0,
      resetFilter: this.hasFeature(PurifierFeatures.RESET_FILTER),
      buzzer: this.supportsBuzzer,
      autoClean: this.supportsAutoClean,
      aqiLight: this.supportsAqiLight,
      healthProtect: this.supportsHealthProtect,
      quietPeriod: this.implements('toggleQuietPeriod'),
      quietPeriodMode: this.supportsQuietPeriodMode,
      ...modelSensors(this.config.setupEntry, this.supportsAirQuality, this.features),
    };
  }

  /**
   * True when status reads report the level chosen for manual mode in `state.fanSetLevel`, separately from the
   * running `state.fanLevel`. False on Core and 131 purifiers, where both fields hold the same level.
   */
  get reportsFanSetLevel(): boolean { return false; }

  get supportsAirQuality(): boolean { return this.features.includes(PurifierFeatures.AIR_QUALITY); }
  get supportsFanRotate(): boolean { return this.features.includes(PurifierFeatures.VENT_ANGLE); }
  get supportsNightlight(): boolean { return this.features.includes(PurifierFeatures.NIGHTLIGHT); }
  /** pyvesync's feature flag. Prefer `supports('lightDetection')`, which also covers the Vital 100S. */
  get supportsLightDetection(): boolean { return this.features.includes(PurifierFeatures.LIGHT_DETECT); }
  get supportsBuzzer(): boolean { return this.features.includes(PurifierFeatures.BUZZER); }
  get supportsAutoClean(): boolean { return this.features.includes(PurifierFeatures.AUTO_CLEAN); }
  get supportsAqiLight(): boolean { return this.features.includes(PurifierFeatures.AQI_LIGHT); }
  async setAqiLightMode(_mode: string | number): Promise<boolean> { return this.unsupported('setAqiLightMode'); }
  get supportsHealthProtect(): boolean { return this.features.includes(PurifierFeatures.HEALTH_PROTECT); }
  get supportsQuietPeriodMode(): boolean { return this.features.includes(PurifierFeatures.QUIET_PERIOD_MODE); }
  async setHealthProtectProfile(_profile: string | number): Promise<boolean> { return this.unsupported('setHealthProtectProfile'); }
  async toggleAdaptiveStart(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleAdaptiveStart'); }
  async turnOnAdaptiveStart(): Promise<boolean> { return this.toggleAdaptiveStart(true); }
  async turnOffAdaptiveStart(): Promise<boolean> { return this.toggleAdaptiveStart(false); }
  async toggleDynamicManual(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleDynamicManual'); }
  async turnOnDynamicManual(): Promise<boolean> { return this.toggleDynamicManual(true); }
  async turnOffDynamicManual(): Promise<boolean> { return this.toggleDynamicManual(false); }
  async toggleDynamicSleep(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleDynamicSleep'); }
  async turnOnDynamicSleep(): Promise<boolean> { return this.toggleDynamicSleep(true); }
  async turnOffDynamicSleep(): Promise<boolean> { return this.toggleDynamicSleep(false); }
  async toggleQuietPeriod(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleQuietPeriod'); }
  async turnOnQuietPeriod(): Promise<boolean> { return this.toggleQuietPeriod(true); }
  async turnOffQuietPeriod(): Promise<boolean> { return this.toggleQuietPeriod(false); }
  async setQuietPeriodMode(_mode: string | number): Promise<boolean> { return this.unsupported('setQuietPeriodMode'); }
  async setQuietPeriodTimes(_start: number, _end: number): Promise<boolean> { return this.unsupported('setQuietPeriodTimes'); }
  async toggleBuzzer(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleBuzzer'); }
  async turnOnBuzzer(): Promise<boolean> { return this.toggleBuzzer(true); }
  async turnOffBuzzer(): Promise<boolean> { return this.toggleBuzzer(false); }
  async toggleAutoClean(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleAutoClean'); }
  async turnOnAutoClean(): Promise<boolean> { return this.toggleAutoClean(true); }
  async turnOffAutoClean(): Promise<boolean> { return this.toggleAutoClean(false); }
  async toggleDisplay(_mode: boolean): Promise<boolean> { return this.unsupported('toggleDisplay'); }
  async turnOnDisplay(): Promise<boolean> { return this.toggleDisplay(true); }
  async turnOffDisplay(): Promise<boolean> { return this.toggleDisplay(false); }
  async setNightlightMode(_mode: string | number): Promise<boolean> { return this.unsupported('setNightlightMode'); }
  async setNightlightDim(): Promise<boolean> { return this.setNightlightMode(NightlightModes.DIM); }
  async turnOnNightlight(): Promise<boolean> { return this.setNightlightMode(NightlightModes.ON); }
  async turnOffNightlight(): Promise<boolean> { return this.setNightlightMode(NightlightModes.OFF); }
  async toggleChildLock(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleChildLock'); }
  async turnOnChildLock(): Promise<boolean> { return this.toggleChildLock(true); }
  async turnOffChildLock(): Promise<boolean> { return this.toggleChildLock(false); }
  async setMode(_mode: string | number): Promise<boolean> { return this.unsupported('setMode'); }
  async setFanSpeed(_speed?: number | null): Promise<boolean> { return this.unsupported('setFanSpeed'); }
  async setAutoMode(): Promise<boolean> {
    if (this.modes.includes(PurifierModes.AUTO)) {
      return this.setMode(PurifierModes.AUTO);
    }
    return false;
  }
  async setSleepMode(): Promise<boolean> {
    if (this.modes.includes(PurifierModes.SLEEP)) {
      return this.setMode(PurifierModes.SLEEP);
    }
    return false;
  }
  async setManualMode(): Promise<boolean> {
    if (this.modes.includes(PurifierModes.MANUAL)) {
      return this.setMode(PurifierModes.MANUAL);
    }
    return false;
  }
  async setTurboMode(): Promise<boolean> {
    if (this.modes.includes(PurifierModes.TURBO)) {
      return this.setMode(PurifierModes.TURBO);
    }
    return false;
  }
  async setPetMode(): Promise<boolean> {
    if (this.modes.includes(PurifierModes.PET)) {
      return this.setMode(PurifierModes.PET);
    }
    return false;
  }
  async setAutoPreference(_preference: string, _roomSize?: number): Promise<boolean> { return this.unsupported('setAutoPreference'); }
  async setAutoModeType(_autoModeType: string): Promise<boolean> { return this.unsupported('setAutoModeType'); }
  async toggleLightDetection(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleLightDetection'); }
  async turnOnLightDetection(): Promise<boolean> { return this.toggleLightDetection(true); }
  async turnOffLightDetection(): Promise<boolean> { return this.toggleLightDetection(false); }
  async resetFilter(): Promise<boolean> { return this.unsupported('resetFilter'); }
}
