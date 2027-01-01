import { bypassHeaders, legacyHeaders } from '../../core/base';
import { ConnectionStatus, DeviceStatus, STATUS_OK } from '../../core/const';
import { getErrorInfo, parseErrorCode } from '../../core/errors';
import { Timer } from '../../core/timer';
import { calculateHex, isDict, isNil, pyRound, toFloat, toInt, type Json } from '../../core/util';
import { VeSyncOutlet } from './base';
import {
  Response7AOutlet, Response15AOutletResult, ResponseESW03Details, ResponseOutdoorOutletResult, ResultV1GetTimerList,
  ResultV1SetTimer, Timer7AItem, parseTimerListV1,
  type Details7A, type Details10A, type Details15A, type DetailsOutdoor, type SetTimerV1, type Timer7A,
} from './models';

const DEVICE_STATUSES: readonly string[] = Object.values(DeviceStatus);
const CONNECTION_STATUSES: readonly string[] = Object.values(ConnectionStatus);
const HEX = /^\s*[+-]?(0[xX]_?)?[0-9a-fA-F](_?[0-9a-fA-F])*\s*$/;

const statusOf = (on: boolean): string => (on ? DeviceStatus.ON : DeviceStatus.OFF);

/** Etekcity 7A round outlet on the legacy REST API. */
export class VeSyncOutlet7A extends VeSyncOutlet {
  /** The transport cannot deliver this model's timer list, so keep the timer set through this instance. */
  override async refreshTimer(): Promise<Timer | null> {
    if (this.state.timer?.done) this.state.timer = null;
    return this.state.timer;
  }

  private buildHeaders(): Record<string, string> {
    return { ...bypassHeaders(), tz: this.manager.timeZone, tk: this.manager.token, accountid: this.manager.accountId };
  }

  private call(path: string, method: string, body: Json | null = null): Promise<[Json | null, number]> {
    return this.manager.callApi(path, method, body, legacyHeaders(this.manager));
  }

  /** These responses carry no `code`, but `update()` reads success from `lastResponse`. */
  private markOk(resp: Json | null): void {
    this.lastResponse = { ...getErrorInfo(0), responseData: resp };
  }

  private timerFailed(method: string, message: string, resp?: Json | null): false {
    this.log.warn(`${this.deviceName}: ${message}`);
    const info = isDict(resp) ? parseErrorCode(resp) : null;
    if (info && info.code !== 0) this.lastResponse = { ...info, responseData: resp };
    else this.markInvalid(method, message);
    return false;
  }

  /** Handle a body with an `error` key. */
  private rejectError(method: string, resp: Json): void {
    if (this.processResponse(method, resp)) this.markInvalid(method, `Error in response for ${method}`);
  }

  async getDetails(): Promise<void> {
    const [resp] = await this.manager.callApi(`/v1/device/${this.cid}/detail`, 'get', null, this.buildHeaders());
    if (!isDict(resp)) {
      this.markInvalid('getDetails', 'Response is not valid JSON');
      return;
    }
    if (Object.hasOwn(resp, 'error')) return this.rejectError('getDetails', resp);
    this.state.updateTs();
    const r = this.parse<Details7A>('getDetails', Response7AOutlet, resp);
    if (!r) return;
    this.markOk(resp);
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = r.deviceStatus;
    s.activeTime = r.activeTime;
    s.energy = r.energy;
    s.power = this.readDetail(r.power);
    s.voltage = this.readDetail(r.voltage);
  }

  private readDetail(value: unknown): number {
    const parsed = decodeDetail(value);
    if (parsed === null) this.log.warn(`${this.deviceName}: error parsing power response - ${String(value)}`);
    return parsed ?? 0;
  }

  /** Decode a plain number or a legacy "hex:hex" reading. Unreadable values give 0. */
  static parseEnergyDetail(energy: string | number): number {
    return decodeDetail(energy) ?? 0;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = this.targetPower(toggle);
    const [resp, status] = await this.call(`/v1/wifi-switch-1.3/${this.cid}/status/${statusOf(on)}`, 'put');
    if (status !== STATUS_OK) {
      this.markInvalid('toggleSwitch', `Response code is not 200 (${status})`);
      return false;
    }
    if (isDict(resp) && Object.hasOwn(resp, 'error')) {
      this.rejectError('toggleSwitch', resp);
      return false;
    }
    this.state.updateTs();
    this.markOk(resp);
    return this.applyPower(on);
  }

  /**
   * Reads into `state.timer` and resolves null, as pyvesync does.
   * The API answers with a list, which the transport drops. Without a readable list the known timer is kept
   * until it expires, so that `clearTimer()` can still cancel it.
   */
  override async getTimer(): Promise<Timer | null> {
    const [resp, status] = await this.call(`/v2/device/${this.cid}/timer`, 'get');
    const body: unknown = resp;
    // pyvesync forgets the timer here, losing the only id that can cancel it.
    if (this.state.timer?.done) this.state.timer = null;
    if (!Array.isArray(body) || status !== STATUS_OK) {
      this.log.debug(`${this.deviceName}: no timer list received, keeping the known timer`);
      return null;
    }
    if (body.length === 0) {
      this.log.debug(`${this.deviceName}: no timer set`);
      this.state.timer = null;
      return null;
    }
    const t = this.parse<Timer7A>('getTimer', Timer7AItem, body[0]);
    if (!t) return null;
    const id = toInt(t.timerID);
    if (id === null) return this.markInvalid('getTimer', `Invalid timer id ${t.timerID}`);
    this.state.timer = new Timer({ timerDuration: t.counterTimer, id, action: t.action });
    if (t.timerStatus === 'off') this.state.timer.pause();
    return null;
  }

  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    const act = this.timerAction(duration, action);
    if (act === null) return false;
    const [resp, status] = await this.call(`/v2/device/${this.cid}/timer`, 'post', {
      action: act, counterTimer: duration, timerStatus: 'start',
      conflictAwayIds: [], conflictScheduleIds: [], conflictTimerIds: [],
    });
    if (status !== STATUS_OK || !isDict(resp)) return this.timerFailed('setTimer', 'Failed to set timer');
    if (Object.hasOwn(resp, 'error')) return this.timerFailed('setTimer', `Error in response: ${String(resp.error)}`, resp);
    const r = this.parse<SetTimerV1>('setTimer', ResultV1SetTimer, resp);
    if (!r) return false;
    if (r.timerID === '') {
      const conflicts = r.conflictTimerIds?.length ? ` (conflicting timer IDs - ${r.conflictTimerIds.join(', ')})` : '';
      return this.timerFailed('setTimer', `Unable to set timer${conflicts}`);
    }
    const id = toInt(r.timerID);
    if (id === null) {
      this.markInvalid('setTimer', `Invalid timer id ${r.timerID}`);
      return false;
    }
    this.markOk(resp);
    this.state.timer = new Timer({ timerDuration: duration, action: act, id });
    return true;
  }

  override async clearTimer(): Promise<boolean> {
    if (!this.state.timer) return this.noTimer();
    const [resp, status] = await this.call(`/v2/device/${this.cid}/timer/${this.state.timer.id}`, 'delete');
    if (status !== STATUS_OK) return this.timerFailed('clearTimer', `Failed to clear timer (${status})`);
    this.markOk(resp);
    this.state.timer = null;
    return true;
  }
}

function decodeDetail(value: unknown): number | null {
  if (typeof value === 'string' && value.includes(':')) {
    const [a, b] = value.split(':');
    if (!HEX.test(a) || !HEX.test(b)) return null;
    return pyRound(calculateHex(`${a.replace(/_/g, '')}:${b.replace(/_/g, '')}`), 2);
  }
  return toFloat(value);
}

/** Etekcity 10A ESW01 and ESW03 round outlets. */
export class VeSyncOutlet10A extends VeSyncOutlet {
  async getDetails(): Promise<void> {
    const r = this.bypassV1Model<Details10A>('getDetails', await this.callBypassV1('deviceDetail'), ResponseESW03Details);
    if (!r) return;
    if (!DEVICE_STATUSES.includes(r.deviceStatus) || !CONNECTION_STATUSES.includes(r.connectionStatus)) {
      this.markInvalid('getDetails', `Unknown status ${r.deviceStatus}/${r.connectionStatus}`);
      return;
    }
    const s = this.state;
    s.deviceStatus = r.deviceStatus;
    s.connectionStatus = r.connectionStatus;
    s.energy = r.energy || 0;
    s.power = r.power || 0;
    s.voltage = r.voltage || 0;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = this.targetPower(toggle);
    if (!(await this.commandV1('toggleSwitch', 'deviceStatus', { status: statusOf(on) }))) return false;
    return this.applyPower(on);
  }
}

/** Power and cloud timers shared by the 15A and outdoor outlets. */
abstract class VeSyncOutletV1 extends VeSyncOutlet {
  protected async switchV1(on: boolean, extra: Json = {}): Promise<boolean> {
    if (!(await this.commandV1('toggleSwitch', 'deviceStatus', { ...extra, status: statusOf(on) }))) return false;
    return this.applyPower(on);
  }

  /** Reads into `state.timer` and resolves null, as pyvesync does. */
  protected async readTimer(extra: Json = {}): Promise<null> {
    const resp = await this.callBypassV1({ method: 'getTimers', endpoint: 'timer/getTimers', data: extra });
    const r = this.bypassV1Model<{ timers: unknown }>('getTimer', resp, ResultV1GetTimerList);
    if (!r) return null;
    const timers = parseTimerListV1(r.timers);
    if (timers === 'other') {
      this.log.warn(`${this.deviceName}: invalid timer model`);
      return this.markInvalid('getTimer', 'Invalid timer model');
    }
    if (!timers || timers.length === 0) {
      this.state.timer = null;
      return null;
    }
    if (timers.length > 1) this.log.debug(`${this.deviceName}: multiple timers found, using the first`);
    const timerDuration = toInt(timers[0].counterTimer);
    const id = toInt(timers[0].timerID);
    if (timerDuration === null || id === null) return this.markInvalid('getTimer');
    this.state.timer = new Timer({ timerDuration, id, action: timers[0].action });
    return null;
  }

  protected async addTimer(duration: number, action: string | null | undefined, extra: Json = {}): Promise<boolean> {
    const act = this.timerAction(duration, action);
    if (act === null) return false;
    const resp = await this.callBypassV1({
      method: 'addTimer', endpoint: 'timer/addTimer', data: { action: act, counterTime: String(duration), ...extra },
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

  protected async deleteTimer(dropMissing = false): Promise<boolean> {
    const timer = this.state.timer;
    if (!timer) return this.noTimer();
    if (timer.timeRemaining === 0) {
      this.log.debug(`${this.deviceName}: timer already ended`);
      this.state.timer = null;
      return true;
    }
    const ok = await this.commandV1('clearTimer', {
      method: 'deleteTimer', endpoint: 'timer/deleteTimer', data: { timerId: String(timer.id) },
    });
    if (!ok) {
      if (dropMissing && this.lastResponse?.name === 'TIMER_NOT_EXIST') this.state.timer = null;
      return false;
    }
    this.state.timer = null;
    return true;
  }
}

/** Etekcity 15A rectangular outlet with nightlight. */
export class VeSyncOutlet15A extends VeSyncOutletV1 {
  async getDetails(): Promise<void> {
    const r = this.bypassV1Model<Details15A>('getDetails', await this.callBypassV1('deviceDetail'), Response15AOutletResult);
    if (!r) return;
    const s = this.state;
    s.deviceStatus = r.deviceStatus;
    s.connectionStatus = r.connectionStatus;
    s.nightlightStatus = r.nightLightStatus;
    s.nightlightBrightness = r.nightLightBrightness;
    s.nightlightAutomode = r.nightLightAutomode ?? r.nightLightAutoMode;
    s.activeTime = r.activeTime;
    s.power = r.power || 0;
    s.voltage = r.voltage || 0;
    s.energy = r.energy || 0;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    return this.switchV1(this.targetPower(toggle));
  }

  override async setNightlightState(mode: string): Promise<boolean> {
    const m = typeof mode === 'string' ? mode.toLowerCase() : '';
    if (!this.nightlightModes.includes(m)) return this.invalid(`Invalid nightlight mode - ${String(mode)}`);
    if (!(await this.commandV1('setNightlightState', 'outletNightLightCtl', { mode: m }))) return false;
    this.state.nightlightStatus = m;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async getTimer(): Promise<Timer | null> { return this.readTimer(); }
  override async setTimer(duration: number, action?: string | null): Promise<boolean> { return this.addTimer(duration, action); }
  override async clearTimer(): Promise<boolean> { return this.deleteTimer(true); }
}

/** One socket of an Etekcity outdoor dual outlet. Energy readings cover the whole plug. */
export class VeSyncOutdoorPlug extends VeSyncOutletV1 {
  async getDetails(): Promise<void> {
    const r = this.bypassV1Model<DetailsOutdoor>('getDetails', await this.callBypassV1('deviceDetail'), ResponseOutdoorOutletResult);
    if (!r) return;
    const s = this.state;
    s.connectionStatus = r.connectionStatus;
    s.energy = r.energy;
    s.power = r.power;
    s.voltage = r.voltage;
    s.activeTime = r.activeTime;
    for (const socket of r.subDevices) {
      if (!isNil(this.subDeviceNo) && Math.trunc(this.subDeviceNo) === socket.subDeviceNo) s.deviceStatus = socket.subDeviceStatus;
    }
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    if (isNil(this.subDeviceNo)) return this.invalid('No socket number (subDeviceNo) for this outlet');
    return this.switchV1(this.targetPower(toggle), { switchNo: String(this.subDeviceNo) });
  }

  override async getTimer(): Promise<Timer | null> {
    return this.readTimer({ switchNo: isNil(this.subDeviceNo) ? null : String(this.subDeviceNo) });
  }
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    return this.addTimer(duration, action, { switchNo: this.subDeviceNo });
  }
  override async clearTimer(): Promise<boolean> { return this.deleteTimer(); }
}
