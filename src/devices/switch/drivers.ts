import { Color } from '../../core/colors';
import { ConnectionStatus, DeviceStatus, statusFromBool } from '../../core/const';
import { Timer } from '../../core/timer';
import { isNil, isPercent, toFloat, toInt, type Json } from '../../core/util';
import { VeSyncSwitch } from './base';
import {
  ResponseSwitchDetails, ResultV1GetTimerList, ResultV1SetTimer, parseSwitchResult, parseTimerListV1,
  type DimmerResult, type SetTimerV1, type SwitchResult, type SwitchDetails, type TimerShape,
} from './models';

type ResultOf<K> = K extends 'dimmer' ? DimmerResult : SwitchResult;

/** Details and cloud timers shared by the bypass v1 switches. */
abstract class VeSyncSwitchV1 extends VeSyncSwitch {
  protected abstract readonly timerShape: TimerShape;
  protected abstract readonly timerExtra: Json;

  protected async readDetails<K extends SwitchDetails['kind']>(kind: K): Promise<ResultOf<K> | null> {
    const resp = this.processResponse('getDetails', await this.callBypassV1('deviceDetail'));
    if (!resp) return null;
    const envelope = this.parse<{ result: unknown }>('getDetails', ResponseSwitchDetails, resp);
    if (!envelope) return null;
    const parsed = parseSwitchResult(envelope.result);
    if (parsed?.kind !== kind) return this.markInvalid('getDetails', `Invalid response model for ${kind} details`);
    return parsed.result as ResultOf<K>;
  }

  /** Reads into `state.timer` and resolves null, as pyvesync does. */
  override async getTimer(): Promise<Timer | null> {
    const resp = await this.callBypassV1({ method: 'getTimers', endpoint: 'timer/getTimers' });
    const r = this.bypassV1Model<{ timers: unknown }>('getTimer', resp, ResultV1GetTimerList);
    if (!r) return null;
    const timers = parseTimerListV1(r.timers);
    if (timers.length === 0) {
      this.log.debug(`${this.deviceName}: no timers found`);
      return null;
    }
    if (timers.length > 1) this.log.debug(`${this.deviceName}: more than one timer found, using the first`);
    const [timer] = timers;
    if (timer.shape !== this.timerShape) {
      this.log.warn(`${this.deviceName}: invalid timer model`);
      return null;
    }
    const timerDuration = toInt(timer.seconds);
    const id = toInt(timer.timerID);
    if (timerDuration === null || id === null) return this.markInvalid('getTimer');
    this.state.timer = new Timer({ timerDuration, action: timer.action, id });
    return null;
  }

  /** Start a countdown of `duration` seconds. The action defaults to the opposite of the current state. */
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    const act = action ?? (this.state.deviceStatus === DeviceStatus.OFF ? DeviceStatus.ON : DeviceStatus.OFF);
    if (act !== DeviceStatus.ON && act !== DeviceStatus.OFF) return this.invalid('Invalid action for timer - on/off');
    if (typeof duration !== 'number' || !Number.isFinite(duration)) return this.invalid(`Invalid timer duration ${String(duration)}`);
    const resp = await this.callBypassV1({
      method: 'addTimer', endpoint: 'timer/addTimer', data: { action: act, counterTime: String(duration), ...this.timerExtra },
    });
    const r = this.bypassV1Model<SetTimerV1>('setTimer', resp, ResultV1SetTimer);
    if (!r) return false;
    const id = toInt(r.timerID);
    if (id === null) {
      this.markInvalid('setTimer', `Invalid timer id ${r.timerID}`);
      return false;
    }
    this.state.timer = new Timer({ timerDuration: Math.trunc(duration), action: act, id });
    return true;
  }

  /** Cancel the known timer. Call `getTimer()` first for a timer set elsewhere. */
  override async clearTimer(): Promise<boolean> {
    const timer = this.state.timer;
    if (!timer) {
      this.log.debug(`${this.deviceName}: no timer set, run getTimer() first`);
      return false;
    }
    const ok = await this.commandV1('clearTimer', {
      method: 'deleteTimer', endpoint: 'timer/deleteTimer', data: { timerId: String(timer.id), ...this.timerExtra },
    });
    if (!ok) return false;
    this.state.timer = null;
    return true;
  }
}

/** Etekcity ESWL01 and ESWL03 wall switches. */
export class VeSyncWallSwitch extends VeSyncSwitchV1 {
  protected readonly timerShape = 'counterTimer';
  protected readonly timerExtra: Json = {};

  async getDetails(): Promise<void> {
    const r = await this.readDetails('switch');
    if (!r) return;
    this.state.deviceStatus = r.deviceStatus;
    this.state.activeTime = r.activeTime;
    this.state.connectionStatus = r.connectionStatus;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const status = statusFromBool(isNil(toggle) ? this.state.deviceStatus !== DeviceStatus.ON : toggle);
    if (!(await this.commandV1('toggleSwitch', 'deviceStatus', { status, switchNo: 0 }))) return false;
    this.state.deviceStatus = status;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}

/** Etekcity ESWD16 dimmer switch with an RGB faceplate. */
export class VeSyncDimmerSwitch extends VeSyncSwitchV1 {
  protected readonly timerShape = 'counterTime';
  protected readonly timerExtra: Json = { status: '1' };

  async getDetails(): Promise<void> {
    const r = await this.readDetails('dimmer');
    if (!r) return;
    const s = this.state;
    s.activeTime = r.activeTime;
    s.connectionStatus = r.connectionStatus;
    s.brightness = r.brightness;
    s.backlightStatus = r.rgbStatus;
    s.backlightColor = Color.fromRgb(r.rgbValue.red, r.rgbValue.green, r.rgbValue.blue);
    s.indicatorStatus = r.indicatorlightStatus;
    s.deviceStatus = r.deviceStatus;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const status = statusFromBool(isNil(toggle) ? this.state.deviceStatus === DeviceStatus.OFF : toggle);
    if (!(await this.commandV1('toggleSwitch', 'dimmerPowerSwitchCtl', { status }))) return false;
    this.state.deviceStatus = status;
    return true;
  }

  override async toggleIndicatorLight(toggle?: boolean | null): Promise<boolean> {
    const status = statusFromBool(isNil(toggle) ? this.state.indicatorStatus === DeviceStatus.OFF : toggle);
    if (!(await this.commandV1('toggleIndicatorLight', 'dimmerIndicatorLightCtl', { status }))) return false;
    this.state.indicatorStatus = status;
    return true;
  }

  /** Switch the RGB backlight, optionally with a new color (each channel 0-255). Leaves the power state alone. */
  override async setBacklightStatus(status: boolean, red?: number | null, green?: number | null, blue?: number | null): Promise<boolean> {
    let color: Color | null = null;
    if (!isNil(red) && !isNil(green) && !isNil(blue)) {
      color = Color.fromRgb(red, green, blue);
      if (!color) return this.invalid('Invalid RGB values');
    }
    const backlight = statusFromBool(status);
    const data: Json = { status: backlight };
    if (color) data.rgbValue = { ...color.rgb };
    if (!(await this.commandV1('setBacklightStatus', 'dimmerRgbValueCtl', data))) return false;
    this.state.backlightStatus = backlight;
    if (color) this.state.backlightColor = color;
    // pyvesync also marks the dimmer on here, apparently copied from set_brightness.
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setBrightness(brightness: number): Promise<boolean> {
    const level = typeof brightness === 'number' || typeof brightness === 'string' ? toFloat(brightness) : null;
    if (level === null || !isPercent(level)) return this.invalid('Invalid brightness - must be between 0 and 100');
    // The request model declares brightness as a string.
    if (!(await this.commandV1('setBrightness', 'dimmerBrightnessCtl', { brightness: String(brightness) }))) return false;
    this.state.brightness = level;
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}
