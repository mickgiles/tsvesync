import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { FanMap } from '../../core/deviceMap';
import { FanFeatures, FanModes, TemperatureUnits, isOnStatus, toCelsius } from '../../core/const';
import { isNil } from '../../core/util';

export interface OscillationCoordinates { yaw: number; pitch: number }
export interface OscillationRange { left: number; right: number; top: number; bottom: number }

export class FanState extends DeviceState {
  mode: string | null = null;
  /** Level the fan is running at. */
  fanLevel: number | null = null;
  /** Level chosen for manual operation. */
  fanSetLevel: number | null = null;
  childLock: boolean | null = null;
  humidity: number | null = null;
  /**
   * Temperature as pyvesync reports it: tenths of a degree Fahrenheit on tower fans,
   * degrees Fahrenheit on pedestal fans. Prefer `temperatureCelsius`.
   */
  temperature: number | null = null;
  thermalComfort: number | null = null;
  sleepPreferenceType: string | null = null;
  sleepFallasleepRemain: string | null = null;
  sleepOscillationSwitch: string | null = null;
  sleepChangeFanLevel: string | null = null;
  muteStatus: string | null = null;
  muteSetStatus: string | null = null;
  horizontalOscillationStatus: string | null = null;
  verticalOscillationStatus: string | null = null;
  oscillationSetStatus: string | null = null;
  displayStatus: string | null = null;
  displaySetStatus: string | null = null;
  displayingType: string | null = null;
  oscillationCoordinates: OscillationCoordinates | null = null;
  /** All zeros on fans that can set a range until a status read or range command fills it in; null on other fans. */
  oscillationRange: OscillationRange | null = null;
  private _oscillationStatus: string | null = null;

  constructor(details: DeviceDetails, config?: FanMap) {
    super(details);
    if (config?.features.includes(FanFeatures.SET_OSCILLATION_RANGE)) {
      this.oscillationRange = { left: 0, right: 0, top: 0, bottom: 0 };
    }
  }

  /** On fans with two axes, 'on' when either axis oscillates. */
  get oscillationStatus(): string | null {
    const h = this.horizontalOscillationStatus;
    const v = this.verticalOscillationStatus;
    // pyvesync tests the truthiness of DeviceStatus members here, so it only gets this far when both are on.
    if (!isNil(h) && !isNil(v)) return isOnStatus(h) ? h : v;
    return this._oscillationStatus;
  }
  set oscillationStatus(value: string | null) { this._oscillationStatus = value; }
  /** Temperature in degrees Celsius, whatever scale the device reports. */
  get temperatureCelsius(): number | null {
    const t = this.temperature;
    if (typeof t !== 'number' || !Number.isFinite(t)) return null;
    return toCelsius(t, TemperatureUnits.FAHRENHEIT);
  }
}

export abstract class VeSyncFanBase extends VeSyncBaseToggleDevice<FanState, FanMap> {
  /** Supported modes, mapping each library mode to the value the API uses. */
  readonly modes: Record<string, string>;
  readonly fanLevels: number[];
  readonly sleepPreferences: string[];

  constructor(details: DeviceDetails, manager: DeviceManager, config: FanMap) {
    super(details, manager, config);
    this.modes = config.modes;
    this.fanLevels = config.fanLevels;
    this.sleepPreferences = config.sleepPreferences;
    this.state = new FanState(details, config);
  }

  /**
   * Controls and sensors this fan really has. `oscillation` means the single `toggleOscillation` control;
   * two-axis fans report `horizontalOscillation` and `verticalOscillation` instead.
   */
  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      display: this.implements('toggleDisplay'),
      childLock: false,
      oscillation: this.supportsOscillation && this.implements('toggleOscillation'),
      oscillationRange: this.supportsSetOscillationRange,
      verticalOscillation: this.supportsVerticalOscillation,
      horizontalOscillation: this.supportsHorizontalOscillation,
      mute: this.supportsMute && this.implements('toggleMute'),
      temperature: true,
    };
  }

  get supportsOscillation(): boolean { return this.features.includes(FanFeatures.OSCILLATION); }
  get supportsSetOscillationRange(): boolean { return this.features.includes(FanFeatures.SET_OSCILLATION_RANGE); }
  get supportsVerticalOscillation(): boolean { return this.features.includes(FanFeatures.VERTICAL_OSCILLATION); }
  get supportsHorizontalOscillation(): boolean { return this.features.includes(FanFeatures.HORIZONTAL_OSCILLATION); }
  get supportsMute(): boolean { return this.features.includes(FanFeatures.SOUND); }
  get supportsDisplayingType(): boolean { return this.features.includes(FanFeatures.DISPLAYING_TYPE); }
  async toggleDisplay(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleDisplay'); }
  async turnOnDisplay(): Promise<boolean> { return this.toggleDisplay(true); }
  async turnOffDisplay(): Promise<boolean> { return this.toggleDisplay(false); }
  async setMode(_mode: string): Promise<boolean> { return this.unsupported('setMode'); }
  /**
   * Set one of `fanLevels`. With no argument, steps to the next level and wraps around.
   * In turbo mode this returns the fan to 'normal'.
   */
  async setFanSpeed(_speed?: number | null): Promise<boolean> { return this.unsupported('setFanSpeed'); }
  async setAutoMode(): Promise<boolean> {
    if (Object.hasOwn(this.modes, FanModes.AUTO)) {
      return this.setMode(FanModes.AUTO);
    }
    return false;
  }
  async setAdvancedSleepMode(): Promise<boolean> {
    if (Object.hasOwn(this.modes, FanModes.SLEEP)) {
      return this.setMode(FanModes.SLEEP);
    }
    return false;
  }
  async setSleepMode(): Promise<boolean> {
    if (Object.hasOwn(this.modes, FanModes.SLEEP)) {
      return this.setMode(FanModes.SLEEP);
    }
    return false;
  }
  async setManualMode(): Promise<boolean> {
    if (Object.hasOwn(this.modes, FanModes.NORMAL)) {
      return this.setMode(FanModes.NORMAL);
    }
    return false;
  }
  async setNormalMode(): Promise<boolean> {
    if (Object.hasOwn(this.modes, FanModes.NORMAL)) {
      return this.setMode(FanModes.NORMAL);
    }
    return false;
  }
  async setTurboMode(): Promise<boolean> {
    if (Object.hasOwn(this.modes, FanModes.TURBO)) {
      return this.setMode(FanModes.TURBO);
    }
    return false;
  }
  async toggleOscillation(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleOscillation'); }
  async turnOnOscillation(): Promise<boolean> { return this.toggleOscillation(true); }
  async turnOffOscillation(): Promise<boolean> { return this.toggleOscillation(false); }
  async toggleVerticalOscillation(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleVerticalOscillation'); }
  async turnOnVerticalOscillation(): Promise<boolean> { return this.toggleVerticalOscillation(true); }
  async turnOffVerticalOscillation(): Promise<boolean> { return this.toggleVerticalOscillation(false); }
  async toggleHorizontalOscillation(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleHorizontalOscillation'); }
  async turnOnHorizontalOscillation(): Promise<boolean> { return this.toggleHorizontalOscillation(true); }
  async turnOffHorizontalOscillation(): Promise<boolean> { return this.toggleHorizontalOscillation(false); }
  /** Set the vertical range in degrees. This also turns vertical oscillation on. */
  async setVerticalOscillationRange(_opts: { top?: number; bottom?: number } = {}): Promise<boolean> { return this.unsupported('setVerticalOscillationRange'); }
  /** Set the horizontal range in degrees. This also turns horizontal oscillation on. */
  async setHorizontalOscillationRange(_opts: { left?: number; right?: number } = {}): Promise<boolean> { return this.unsupported('setHorizontalOscillationRange'); }
  async toggleMute(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleMute'); }
  async turnOnMute(): Promise<boolean> { return this.toggleMute(true); }
  async turnOffMute(): Promise<boolean> { return this.toggleMute(false); }
  /** Command seen in API captures; its effect is unknown. */
  async toggleDisplayingType(_toggle: boolean): Promise<boolean> { return this.unsupported('toggleDisplayingType'); }
}
