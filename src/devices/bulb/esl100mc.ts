import { Color, applyBrightnessToRgb, rgb, type RGB } from '../../core/colors';
import { ConnectionStatus, DeviceStatus } from '../../core/const';
import { isNil, truthy } from '../../core/util';
import { VeSyncBulb } from './base';
import { ResponseESL100MCResult, toPercent, type ESL100MCStatus } from './models';

const WHITE = 'white';
const COLOR = 'color';

const sameRgb = (a: RGB | null | undefined, b: RGB | null | undefined): boolean =>
  !!a && !!b && a.red === b.red && a.green === b.green && a.blue === b.blue;

/** Etekcity ESL100MC multicolor bulb. */
export class VeSyncBulbESL100MC extends VeSyncBulb {
  /** Color `setLevel` scales from, so repeated dimming does not drift. */
  private _levelSource: { source: RGB; applied: RGB } | null = null;

  async getDetails(): Promise<void> {
    const r = this.bypassV2Model<ESL100MCStatus>('getDetails', await this.callBypassV2('getLightStatus'), ResponseESL100MCResult);
    if (!r) return;
    // pyvesync requires `action` but never applies it.
    if (r.action === DeviceStatus.ON || r.action === DeviceStatus.OFF) this.state.deviceStatus = r.action;
    this.state.brightness = r.brightness;
    this.state.colorMode = r.colorMode;
    this.state.color = Color.fromRgb(r.red, r.green, r.blue);
  }

  /** Sets white-mode brightness. Use `setLevel` to dim without leaving color mode. */
  override async setBrightness(brightness: number): Promise<boolean> {
    return this.setStatus(brightness);
  }

  override async setRgb(red: number, green: number, blue: number): Promise<boolean> {
    return this.setStatus(null, red, green, blue);
  }

  override async setHsv(hue: number, saturation: number, value: number): Promise<boolean> {
    const color = Color.fromHsv(hue, saturation, value);
    if (!color) return this.invalid('Invalid HSV values');
    return this.setStatus(null, color.rgb.red, color.rgb.green, color.rgb.blue);
  }

  /** Switch to white at full brightness. */
  override async setWhiteMode(): Promise<boolean> {
    return this.setStatus(100);
  }

  /** The color that carries the level, when the bulb is in color mode. */
  private get levelColor(): Color | null {
    return this.state.colorMode === COLOR ? this.state.color : null;
  }

  override get level(): number | null {
    return this.levelColor?.hsv.value ?? super.level;
  }

  override async setLevel(brightness: number): Promise<boolean> {
    const current = this.levelColor;
    if (!current) return this.setBrightness(brightness);
    const value = toPercent(brightness);
    if (value === null) return this.invalid('Invalid brightness value');
    const level = Math.trunc(value);
    if (this.state.deviceStatus === DeviceStatus.ON && level === current.hsv.value) return true;

    let source = this._levelSource && sameRgb(this._levelSource.applied, current.rgb) ? this._levelSource.source : current.rgb;
    // Black carries no hue to scale; brighten it as neutral white.
    if (Math.max(source.red, source.green, source.blue) === 0) source = rgb(255, 255, 255);
    const [red, green, blue] = applyBrightnessToRgb(source.red, source.green, source.blue, level);
    if (!(await this.setStatus(null, red, green, blue))) return false;
    this._levelSource = { source, applied: rgb(red, green, blue) };
    return true;
  }

  /**
   * Set either an RGB color or a white brightness. With all three channels given, `brightness` is ignored.
   * Without them, `brightness` switches the bulb to white mode.
   */
  async setStatus(brightness?: number | null, red?: number | null, green?: number | null, blue?: number | null): Promise<boolean> {
    const isOn = this.state.deviceStatus === DeviceStatus.ON;
    let level = 100;
    let color: Color | null = null;
    if (!isNil(red) && !isNil(green) && !isNil(blue)) {
      color = Color.fromRgb(red, green, blue);
      if (!color) return this.invalid('Invalid RGB values');
      if (isOn && this.state.colorMode === COLOR && sameRgb(color.rgb, this.state.rgb)) {
        this.log.debug(`${this.deviceName}: new color is same as current color`);
        return true;
      }
    } else {
      if (isNil(brightness)) return this.invalid('Brightness and RGB values are not set');
      const value = toPercent(brightness);
      if (value === null) return this.invalid('Invalid brightness value');
      level = Math.trunc(value);
      if (isOn && this.state.colorMode === WHITE && level === this.state.brightness) {
        this.log.debug(`${this.deviceName}: brightness already set to ${level}`);
        return true;
      }
    }

    const data = {
      action: DeviceStatus.ON,
      speed: 0,
      brightness: level,
      red: color?.rgb.red ?? 0,
      green: color?.rgb.green ?? 0,
      blue: color?.rgb.blue ?? 0,
      colorMode: color ? COLOR : WHITE,
    };
    if (!(await this.commandV2('setStatus', 'setLightStatus', data))) return false;
    if (color) {
      this.state.colorMode = COLOR;
      this.state.color = color;
    } else {
      this.state.brightness = level;
      this.state.colorMode = WHITE;
    }
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const enabled = isNil(toggle) ? this.state.deviceStatus === DeviceStatus.OFF : toggle;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { id: 0, enabled }))) return false;
    this.state.deviceStatus = truthy(enabled) ? DeviceStatus.ON : DeviceStatus.OFF;
    return true;
  }
}
