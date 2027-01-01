import { bypassHeaders } from '../../core/base';
import { Color } from '../../core/colors';
import { BYPASS_V2_PATH, ConnectionStatus, DeviceStatus } from '../../core/const';
import { inRange, isNil, pyRound, truthy, type Json } from '../../core/util';
import { VeSyncBulb } from './base';
import { ResponseValcenoStatus, toPercent, type ValcenoResponse, type ValcenoStatus, type ValcenoStatusPayload } from './models';

const REQUEST_KEYS = [
  'acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule', 'deviceRegion',
  'debugMode', 'phoneBrand', 'phoneOS', 'timeZone', 'token', 'traceId',
];
const COLOR_MODES = ['color', 'hsv', 'rgb'];

/** Options for `VeSyncBulbValcenoA19MC.setStatus`. */
export interface ValcenoStatusOptions {
  /** 0-100. */
  brightness?: number | null;
  /** 0-100. Switches to white mode. */
  colorTemp?: number | null;
  /** 0-360. Needs `colorSaturation` and `colorValue`. */
  colorHue?: number | null;
  /** 0-100. Needs `colorHue` and `colorValue`. */
  colorSaturation?: number | null;
  /** 0-100. Needs `colorHue` and `colorSaturation`. Also sets the brightness. */
  colorValue?: number | null;
  /** `white`. Color modes need all three HSV values. */
  colorMode?: string | null;
}

const emptyPayload = (): ValcenoStatusPayload => ({
  force: 0, brightness: '', colorTemp: '', colorMode: '', hue: '', saturation: '', value: '',
});

/**
 * The device takes hue and saturation on a 0-10000 scale.
 * It expects the HSV value in `brightness`, although it reports it in `value`. pyvesync 3 sends `value`.
 */
function colorPayload(color: Color): ValcenoStatusPayload {
  return {
    ...emptyPayload(),
    brightness: color.hsv.value,
    hue: Math.trunc((color.hsv.hue * 250) / 9),
    saturation: color.hsv.saturation * 100,
    colorMode: 'hsv',
    force: 1,
  };
}

/**
 * Decode a hue from the 0-10000 scale. Encoding truncates, so 200 comes back as 199.98.
 * pyvesync truncates again and reads 199; rounding to the nearest degree recovers what was sent.
 * Out-of-range values are returned as they are, for validation to reject.
 */
export function hueFromWire(wire: number): number {
  const hue = (wire / 250) * 9;
  return inRange(hue, 0, 360) ? pyRound(hue) : hue;
}

/** Valceno XYD0001 multicolor bulb with tunable white. */
export class VeSyncBulbValcenoA19MC extends VeSyncBulb {
  /** This bulb uses its own envelope, with `deviceRegion` and without the bypass v2 alias keys. */
  private async call(method: string, data: object): Promise<Json | null> {
    const body = this.requestBody(REQUEST_KEYS);
    body.method = 'bypassV2';
    body.payload = { method, source: 'APP', data };
    const [resp] = await this.manager.callApi(`${BYPASS_V2_PATH}bypassV2`, 'post', body, bypassHeaders());
    return this.processResponse(method, resp);
  }

  private applyResponse(method: string, resp: Json): boolean {
    const r = this.parse<ValcenoResponse>(method, ResponseValcenoStatus, resp);
    if (!r) return false;
    this.applyStatus(r.result.result);
    return true;
  }

  private applyStatus(r: ValcenoStatus): void {
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = r.enabled;
    s.brightness = r.brightness;
    s.colorTemp = r.colorTemp;
    s.colorMode = r.colorMode;
    s.color = Color.fromHsv(hueFromWire(r.hue), r.saturation / 100, r.value);
  }

  private async sendStatus(method: string, payload: ValcenoStatusPayload): Promise<boolean> {
    const resp = await this.call('setLightStatusV2', payload);
    return resp !== null && this.applyResponse(method, resp);
  }

  async getDetails(): Promise<void> {
    const resp = await this.call('getLightStatusV2', {});
    if (resp) this.applyResponse('getDetails', resp);
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const enabled = isNil(toggle) ? this.state.deviceStatus === DeviceStatus.OFF : toggle;
    // pyvesync marks the bulb off when this fails; the prior state is kept here.
    if (!(await this.call('setSwitch', { id: 0, enabled }))) return false;
    this.state.deviceStatus = truthy(enabled) ? DeviceStatus.ON : DeviceStatus.OFF;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setRgb(red: number, green: number, blue: number): Promise<boolean> {
    const color = Color.fromRgb(red, green, blue);
    if (!color) return this.invalid('Invalid RGB values');
    return this.setHsv(color.hsv.hue, color.hsv.saturation, color.hsv.value);
  }

  /** Set the color. `value` also becomes the bulb's brightness. */
  override async setHsv(hue: number, saturation: number, value: number): Promise<boolean> {
    const color = Color.fromHsv(hue, saturation, value);
    if (!color) return this.invalid('Invalid HSV values');
    return this.sendStatus('setHsv', colorPayload(color));
  }

  override async setBrightness(brightness: number): Promise<boolean> {
    return this.setStatus({ brightness });
  }

  override async setColorTemp(colorTemp: number): Promise<boolean> {
    return this.setStatus({ colorTemp });
  }

  /** Always false: a color needs hue, saturation and value together. Use `setHsv`. */
  async setColorHue(colorHue: number): Promise<boolean> {
    return this.setStatus({ colorHue });
  }

  /** Always false: a color needs hue, saturation and value together. Use `setHsv`. */
  async setColorSaturation(colorSaturation: number): Promise<boolean> {
    return this.setStatus({ colorSaturation });
  }

  /** Always false: a color needs hue, saturation and value together. Use `setHsv`. */
  async setColorValue(colorValue: number): Promise<boolean> {
    return this.setStatus({ colorValue });
  }

  /** Only `white` works on its own. Use `setHsv` to enter color mode. */
  override async setColorMode(colorMode: string): Promise<boolean> {
    return this.setStatus({ colorMode });
  }

  override async setWhiteMode(): Promise<boolean> {
    return this.setStatus({ colorMode: 'white' });
  }

  /**
   * Set several values in one request. A full HSV color takes precedence over the other options.
   * Out-of-range brightness and color temperature values are left out.
   */
  async setStatus(options: ValcenoStatusOptions = {}): Promise<boolean> {
    const payload = this.buildStatusPayload(options ?? {});
    if (!payload) {
      this.log.debug(`${this.deviceName}: no state change for setStatus`);
      return false;
    }
    return this.sendStatus('setStatus', payload);
  }

  private buildStatusPayload(o: ValcenoStatusOptions): ValcenoStatusPayload | null {
    if (!isNil(o.colorHue) && !isNil(o.colorSaturation) && !isNil(o.colorValue)) {
      const color = Color.fromHsv(o.colorHue, o.colorSaturation, o.colorValue);
      return color ? colorPayload(color) : null;
    }
    if (!isNil(o.colorMode) && COLOR_MODES.includes(o.colorMode)) {
      this.log.debug(`${this.deviceName}: HSV values must be provided when setting color mode`);
      return null;
    }
    const payload = emptyPayload();
    const temp = toPercent(o.colorTemp);
    const level = toPercent(o.brightness);
    if (temp !== null) payload.colorTemp = Math.trunc(temp);
    if (temp !== null || o.colorMode === 'white') {
      payload.colorMode = 'white';
      payload.force = 1;
    }
    if (level !== null) payload.brightness = Math.trunc(level);
    return payload.brightness === '' && payload.colorMode === '' ? null : payload;
  }
}
