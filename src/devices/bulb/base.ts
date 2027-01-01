import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { BulbMap } from '../../core/deviceMap';
import { BulbFeatures } from '../../core/const';
import { Color, type HSV, type RGB } from '../../core/colors';
import { isPercent, percentToKelvin } from '../../core/util';

export class BulbState extends DeviceState {
  /** Color modes the model has, e.g. `['white', 'color']`. */
  readonly colorModes: string[];
  /** Active color mode as the bulb reports it: `white`, `color`, or `hsv` on the XYD0001. */
  colorMode: string | null = null;
  private _color: Color | null = null;
  private _brightness: number | null = null;
  private _colorTemp: number | null = null;
  private _features: readonly string[] = [];
  get color(): Color | null { return this._color; }
  set color(c: Color | null) { this._color = c; }
  get hsv(): HSV | null { return this._color?.hsv ?? null; }
  set hsv(v: HSV | null) { this._color = v ? new Color(v) : null; }
  get rgb(): RGB | null { return this._color?.rgb ?? null; }
  set rgb(v: RGB | null) { this._color = v ? new Color(v) : null; }
  /** 0-100. Values outside that range are stored as null. */
  get brightness(): number | null { return this._features.includes(BulbFeatures.DIMMABLE) ? this._brightness : null; }
  set brightness(v: number | null) { if (this._features.includes(BulbFeatures.DIMMABLE)) this._brightness = isPercent(v) ? v : null; }
  /** 0 (warm, 2700 K) to 100 (cool, 6500 K). */
  get colorTemp(): number | null { return this._features.includes(BulbFeatures.COLOR_TEMP) ? this._colorTemp : null; }
  set colorTemp(v: number | null) { if (this._features.includes(BulbFeatures.COLOR_TEMP) && isPercent(v)) this._colorTemp = v; }
  get colorTempKelvin(): number | null { const p = this.colorTemp; return p === null ? null : percentToKelvin(p); }

  constructor(details: DeviceDetails, config: BulbMap) {
    super(details);
    this._features = config.features;
    this.colorModes = config.colorModes;
  }
}

export abstract class VeSyncBulb extends VeSyncBaseToggleDevice<BulbState, BulbMap> {
  constructor(details: DeviceDetails, manager: DeviceManager, config: BulbMap) {
    super(details, manager, config);
    this.state = new BulbState(details, config);
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      brightness: this.supportsBrightness && this.implements('setBrightness'),
      colorTemp: this.supportsColorTemp && this.implements('setColorTemp'),
      color: this.supportsMulticolor && this.implements('setHsv'),
    };
  }

  get supportsBrightness(): boolean { return this.features.includes(BulbFeatures.DIMMABLE); }
  get supportsColorTemp(): boolean { return this.features.includes(BulbFeatures.COLOR_TEMP); }
  get supportsMulticolor(): boolean { return this.features.includes(BulbFeatures.MULTICOLOR); }
  /** Set the color: hue 0-360, saturation 0-100, value 0-100. */
  async setHsv(_hue: number, _saturation: number, _value: number): Promise<boolean> { return this.unsupported('setHsv'); }
  /** Set the color, each channel 0-255. */
  async setRgb(_red: number, _green: number, _blue: number): Promise<boolean> { return this.unsupported('setRgb'); }
  /** Set brightness 0-100. On the ESL100MC this also switches to white mode; see `setLevel`. */
  async setBrightness(_brightness: number): Promise<boolean> { return this.unsupported('setBrightness'); }
  /**
   * The brightness (0-100) that `setLevel` controls, or null when unknown.
   * This is `state.brightness`, except on the ESL100MC in color mode, where it is `state.hsv.value`.
   */
  get level(): number | null { return this.state.brightness; }
  /**
   * Dim the bulb (0-100) while keeping its current color mode. `level` reports the value in effect.
   * Defaults to `setBrightness`. On the ESL100MC in color mode it changes the HSV value instead.
   */
  async setLevel(brightness: number): Promise<boolean> { return this.setBrightness(brightness); }
  /** Set white color temperature, 0 (warm) to 100 (cool). */
  async setColorTemp(_colorTemp: number): Promise<boolean> { return this.unsupported('setColorTemp'); }
  async setWhiteMode(): Promise<boolean> { return this.unsupported('setWhiteMode'); }
  async setColorMode(_colorMode: string): Promise<boolean> { return this.unsupported('setColorMode'); }
}
