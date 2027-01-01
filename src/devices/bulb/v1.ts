import { ConnectionStatus, DeviceStatus } from '../../core/const';
import { Timer } from '../../core/timer';
import { isNil, toInt, truthy, type Json } from '../../core/util';
import { VeSyncBulb } from './base';
import {
  ResponseESL100CWDetailResult, ResponseESL100DetailResult, ResultV1GetTimerList, ResultV1SetTimer,
  parseTimerListV1, toPercent, type ESL100CWDetail, type ESL100Detail, type SetTimerV1, type TimerShape,
} from './models';

const TIMER_STATUS = { status: '1' };

/** Cloud timers shared by the bypass v1 bulbs. */
abstract class VeSyncBulbV1 extends VeSyncBulb {
  protected abstract readonly timerShapes: readonly TimerShape[];
  /** Whether an empty timer list drops the known timer. */
  protected abstract readonly clearMissingTimer: boolean;

  /** Reads into `state.timer` and resolves null, as pyvesync does. */
  override async getTimer(): Promise<Timer | null> {
    const resp = await this.callBypassV1({ method: 'getTimers', endpoint: 'timer/getTimers' });
    const r = this.bypassV1Model<{ timers: unknown }>('getTimer', resp, ResultV1GetTimerList);
    if (!r) return null;
    const timers = parseTimerListV1(r.timers);
    if (timers.length === 0) {
      if (this.clearMissingTimer) this.state.timer = null;
      this.log.debug(`${this.deviceName}: no timers found`);
      return null;
    }
    if (timers.length > 1) this.log.debug(`${this.deviceName}: multiple timers found, using the first`);
    const [timer] = timers;
    if (!this.timerShapes.includes(timer.shape)) {
      this.log.warn(`${this.deviceName}: invalid timer item type`);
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
    if (act !== DeviceStatus.ON && act !== DeviceStatus.OFF) return this.invalid("Invalid action value - must be 'on' or 'off'");
    if (typeof duration !== 'number' || !Number.isFinite(duration)) return this.invalid(`Invalid timer duration ${String(duration)}`);
    const resp = await this.callBypassV1({
      method: 'addTimer', endpoint: 'timer/addTimer', data: { action: act, counterTime: String(duration), ...TIMER_STATUS },
    });
    const r = this.bypassV1Model<SetTimerV1>('setTimer', resp, ResultV1SetTimer);
    if (!r) return false;
    const id = toInt(r.timerID);
    if (id === null) {
      this.markInvalid('setTimer', `Invalid timer id ${r.timerID}`);
      return false;
    }
    this.state.timer = new Timer({ timerDuration: duration, action: act, id });
    return true;
  }

  /** Cancel the known timer. Call `getTimer()` first for a timer set elsewhere. */
  override async clearTimer(): Promise<boolean> {
    const timer = this.state.timer;
    if (!timer) {
      this.log.debug(`${this.deviceName}: no timer set - run getTimer() first`);
      return false;
    }
    const ok = await this.commandV1('clearTimer', {
      method: 'deleteTimer', endpoint: 'timer/deleteTimer', data: { timerId: String(timer.id), ...TIMER_STATUS },
    });
    if (!ok) return false;
    this.state.timer = null;
    return true;
  }

  protected markOn(): true {
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}

/** Etekcity ESL100 dimmable bulb. */
export class VeSyncBulbESL100 extends VeSyncBulbV1 {
  // pyvesync's reader for this model never worked. Real bulbs answer with a single `counterTimer` object.
  // Lists and the `counterTime` shape are accepted too.
  protected readonly timerShapes: readonly TimerShape[] = ['counterTimer', 'counterTime'];
  protected readonly clearMissingTimer = true;

  async getDetails(): Promise<void> {
    const r = this.bypassV1Model<ESL100Detail>('getDetails', await this.callBypassV1('deviceDetail'), ResponseESL100DetailResult);
    if (!r) {
      this.state.connectionStatus = ConnectionStatus.OFFLINE;
      return;
    }
    this.state.brightness = r.brightness ?? 0;
    this.state.deviceStatus = r.deviceStatus;
    this.state.connectionStatus = r.connectionStatus;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = isNil(toggle) ? this.state.deviceStatus !== DeviceStatus.ON : truthy(toggle);
    const status = on ? DeviceStatus.ON : DeviceStatus.OFF;
    if (!(await this.commandV1('toggleSwitch', 'smartBulbPowerSwitchCtl', { status }))) return false;
    this.state.deviceStatus = status;
    return true;
  }

  override async setBrightness(brightness: number): Promise<boolean> {
    if (!this.supportsBrightness) return this.unsupported('setBrightness');
    const value = toPercent(brightness);
    if (value === null) return this.invalid('Invalid brightness value');
    const level = Math.trunc(value);
    if (this.state.deviceStatus === DeviceStatus.ON && level === this.state.brightness) {
      this.log.debug(`${this.deviceName}: device already in requested state`);
      return true;
    }
    const data = { brightNess: level, status: DeviceStatus.ON };
    if (!(await this.commandV1('setBrightness', 'smartBulbBrightnessCtl', data))) return false;
    this.state.brightness = level;
    return this.markOn();
  }
}

/** Etekcity ESL100CW dimmable bulb with tunable white. */
export class VeSyncBulbESL100CW extends VeSyncBulbV1 {
  protected readonly timerShapes: readonly TimerShape[] = ['counterTime'];
  protected readonly clearMissingTimer = false;

  private send(name: string, light: Json): Promise<boolean> {
    return this.commandV1(name, 'bypass', { jsonCmd: { light } });
  }

  async getDetails(): Promise<void> {
    const resp = await this.callBypassV1('bypass', { jsonCmd: { getLightStatus: 'get' } });
    const r = this.bypassV1Model<ESL100CWDetail>('getDetails', resp, ResponseESL100CWDetailResult);
    if (!r) {
      this.state.connectionStatus = ConnectionStatus.OFFLINE;
      return;
    }
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.deviceStatus = r.light.action;
    this.state.brightness = r.light.brightness;
    this.state.colorTemp = r.light.colorTempe;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = isNil(toggle) ? this.state.deviceStatus === DeviceStatus.OFF : truthy(toggle);
    const action = on ? DeviceStatus.ON : DeviceStatus.OFF;
    if (!(await this.send('toggleSwitch', { action }))) return false;
    this.state.deviceStatus = action;
    return true;
  }

  override async setBrightness(brightness: number): Promise<boolean> {
    return this.setStatus(brightness);
  }

  override async setColorTemp(colorTemp: number): Promise<boolean> {
    return this.setStatus(null, colorTemp);
  }

  /** Set brightness and color temperature together. Omitted values keep their current setting, or 100 if unknown. */
  async setStatus(brightness?: number | null, colorTemp?: number | null): Promise<boolean> {
    let level = this.state.brightness ?? 100;
    if (!isNil(brightness)) {
      const value = toPercent(brightness);
      if (value === null) return this.invalid('Invalid brightness value');
      level = Math.trunc(value);
    }
    let temp = this.state.colorTemp ?? 100;
    if (!isNil(colorTemp)) {
      const value = toPercent(colorTemp);
      if (value === null) return this.invalid('Invalid color temperature value');
      temp = value;
    }
    if (this.state.deviceStatus === DeviceStatus.ON && level === this.state.brightness && temp === this.state.colorTemp) {
      this.log.debug(`${this.deviceName}: device already in requested state`);
      return true;
    }
    const light = { colorTempe: Math.trunc(temp), brightness: Math.trunc(level), action: DeviceStatus.ON };
    if (!(await this.send('setStatus', light))) return false;
    this.state.brightness = level;
    this.state.colorTemp = temp;
    return this.markOn();
  }
}
