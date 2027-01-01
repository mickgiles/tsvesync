import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { SwitchMap } from '../../core/deviceMap';
import { SwitchFeatures } from '../../core/const';
import { Color, type HSV, type RGB } from '../../core/colors';

export class SwitchState extends DeviceState {
  brightness: number | null = null;
  backlightStatus: string | null = null;
  indicatorStatus: string | null = null;
  private _backlightColor: Color | null = null;
  private _supportsColor = false;
  get backlightRgb(): RGB | null { return this._backlightColor?.rgb ?? null; }
  get backlightHsv(): HSV | null { return this._backlightColor?.hsv ?? null; }
  get backlightColor(): Color | null { return this._backlightColor; }
  set backlightColor(c: Color | null) { if (this._supportsColor) this._backlightColor = c; }

  constructor(details: DeviceDetails, config: SwitchMap) {
    super(details);
    this._supportsColor = config.features.includes(SwitchFeatures.BACKLIGHT_RGB);
    this.activeTime = 0;
  }
}

export abstract class VeSyncSwitch extends VeSyncBaseToggleDevice<SwitchState, SwitchMap> {
  constructor(details: DeviceDetails, manager: DeviceManager, config: SwitchMap) {
    super(details, manager, config);
    this.state = new SwitchState(details, config);
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      brightness: this.supportsDimmable && this.implements('setBrightness'),
      indicatorLight: this.supportsIndicatorLight && this.implements('toggleIndicatorLight'),
      backlightColor: this.supportsBacklightColor && this.implements('setBacklightStatus'),
    };
  }

  /** True when the switch has an RGB backlight, as the ESWD16 dimmer does. */
  get supportsBacklightColor(): boolean { return this.features.includes(SwitchFeatures.BACKLIGHT_RGB); }
  get supportsIndicatorLight(): boolean { return this.features.includes(SwitchFeatures.INDICATOR_LIGHT); }
  /** True only for a plain `backlight` feature. RGB backlights are reported by `supportsBacklightColor`. */
  get supportsBacklight(): boolean { return this.features.includes(SwitchFeatures.BACKLIGHT); }
  get supportsDimmable(): boolean { return this.features.includes(SwitchFeatures.DIMMABLE); }
  /** Set the indicator light. With no argument, flips the current state. */
  async toggleIndicatorLight(_toggle?: boolean | null): Promise<boolean> { return this.unsupported('toggleIndicatorLight'); }
  async turnOnIndicatorLight(): Promise<boolean> { return this.toggleIndicatorLight(true); }
  async turnOffIndicatorLight(): Promise<boolean> { return this.toggleIndicatorLight(false); }
  /** Switch the backlight, optionally with a color (each channel 0-255). */
  async setBacklightStatus(_status: boolean, _red?: number | null, _green?: number | null, _blue?: number | null): Promise<boolean> { return this.unsupported('setBacklightStatus'); }
  async turnOnRgbBacklight(): Promise<boolean> { return this.setBacklightStatus(true); }
  async turnOffRgbBacklight(): Promise<boolean> { return this.setBacklightStatus(false); }
  async setBacklightColor(red: number, green: number, blue: number): Promise<boolean> { return this.setBacklightStatus(true, red, green, blue); }
  /** Set brightness 0-100. */
  async setBrightness(_brightness: number): Promise<boolean> { return this.unsupported('setBrightness'); }
}
