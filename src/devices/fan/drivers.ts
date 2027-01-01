import type { DeviceDetails, DeviceManager } from '../../core/base';
import { ConnectionStatus, DeviceStatus, FanModes, TemperatureUnits, statusFromBool, statusFromInt, toCelsius } from '../../core/const';
import type { FanMap } from '../../core/deviceMap';
import { Timer } from '../../core/timer';
import { bumpLevel, hasKey, isNil, truthy, type Json } from '../../core/util';
import { FanState, VeSyncFanBase } from './base';
import {
  PedestalFanResultSchema, ResultV2GetTimerSchema, ResultV2SetTimerSchema, TowerFanResultSchema,
  type PedestalFanResult, type TimerItemV2, type TowerFanResult,
} from './models';

/** Library mode for an API mode value. */
function modeFor(modes: Record<string, string>, wire: string): string | null {
  let found: string | null = null;
  for (const [mode, value] of Object.entries(modes)) if (value === wire) found = mode;
  return found;
}

const levelData = (level: number): Json => ({ levelIdx: 0, levelType: 'wind', manualSpeedLevel: level });

/** An accepted speed change takes a fan out of turbo. pyvesync leaves the mode at turbo. */
function leaveTurbo(s: FanState): void {
  if (s.mode === FanModes.TURBO) s.mode = FanModes.NORMAL;
}

/** Seconds by which a status countdown may differ from the known timer and still be the same timer. */
const TIMER_TOLERANCE = 60;

class TowerFanState extends FanState {
  /** `temperature` holds the raw reading in tenths of a degree Fahrenheit. */
  override get temperatureCelsius(): number | null {
    const t = this.temperature;
    if (typeof t !== 'number' || !Number.isFinite(t)) return null;
    return toCelsius(t / 10, TemperatureUnits.FAHRENHEIT);
  }
}

/** Levoit Classic 42-Inch Tower Fan (LTF-F422S). */
export class VeSyncTowerFan extends VeSyncFanBase {
  /** Countdown from the last status read, until `refreshTimer()` applies it. */
  private _countdown: { left: number; known: Timer | null; after: Timer | null } | null = null;

  constructor(details: DeviceDetails, manager: DeviceManager, config: FanMap) {
    super(details, manager, config);
    this.state = new TowerFanState(details, config);
  }

  /**
   * False: real fans reject the timer requests pyvesync uses. The timer methods still send them, and
   * `refreshTimer()` follows the countdown in the status.
   */
  override get supportsTimer(): boolean {
    return false;
  }

  private setFanState(res: TowerFanResult): void {
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = statusFromInt(res.powerSwitch);
    s.mode = modeFor(this.modes, res.workMode);
    s.fanLevel = res.fanSpeedLevel;
    s.fanSetLevel = res.manualSpeedLevel;
    s.temperature = res.temperature;
    s.muteStatus = statusFromInt(res.muteState);
    s.muteSetStatus = statusFromInt(res.muteSwitch);
    s.oscillationStatus = statusFromInt(res.oscillationState);
    s.oscillationSetStatus = statusFromInt(res.oscillationSwitch);
    s.displayStatus = statusFromInt(res.screenState);
    s.displaySetStatus = statusFromInt(res.screenSwitch);
    s.displayingType = statusFromInt(res.displayingType);
    if (res.timerRemain > 0) {
      const action = s.deviceStatus === DeviceStatus.ON ? DeviceStatus.OFF : DeviceStatus.ON;
      s.timer = new Timer({ timerDuration: res.timerRemain, action });
    }
    const sleep = res.sleepPreference;
    if (!sleep) return;
    s.sleepPreferenceType = sleep.sleepPreferenceType;
    s.sleepFallasleepRemain = statusFromInt(sleep.fallAsleepRemain);
    s.sleepOscillationSwitch = statusFromInt(sleep.oscillationSwitch);
    s.sleepChangeFanLevel = statusFromInt(sleep.autoChangeFanLevelSwitch);
  }

  async getDetails(): Promise<void> {
    const res = this.bypassV2Model<TowerFanResult>('getDetails', await this.callBypassV2('getTowerFanStatus'), TowerFanResultSchema);
    if (!res) return;
    const known = this.state.timer ?? null;
    this.setFanState(res);
    this._countdown = { left: res.timerRemain, known, after: this.state.timer ?? null };
  }

  private async send(name: string, method: string, data: Json): Promise<boolean> {
    if (!(await this.commandV2(name, method, data))) return false;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setMode(mode: string): Promise<boolean> {
    if (!hasKey(this.modes, mode)) return this.invalid(`Invalid fan mode ${mode}`);
    if (!(await this.send('setMode', 'setTowerFanMode', { workMode: this.modes[mode] }))) return false;
    this.state.mode = mode;
    return true;
  }

  /** With no argument, turns the fan on only when it is known to be off. */
  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus === DeviceStatus.OFF;
    if (!(await this.send('toggleSwitch', 'setSwitch', { powerSwitch: Number(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }

  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    // pyvesync computes the next level but sends and stores `speed`, which is null in that case.
    const level = speed ?? bumpLevel(this.state.fanLevel, this.fanLevels);
    if (!this.fanLevels.includes(level)) return this.invalid(`Invalid fan speed level ${speed}`);
    if (!(await this.send('setFanSpeed', 'setLevel', levelData(level)))) return false;
    this.state.fanLevel = level;
    this.state.fanSetLevel = level;
    leaveTurbo(this.state);
    return true;
  }

  // The toggles below write the `*Switch` setting, which a status read reports as `*SetStatus`.
  // pyvesync updates only `*Status`, leaving the setting stale until the next read.

  override async toggleOscillation(toggle: boolean): Promise<boolean> {
    if (!(await this.send('toggleOscillation', 'setOscillationSwitch', { oscillationSwitch: Number(toggle) }))) return false;
    this.state.oscillationSetStatus = this.state.oscillationStatus = statusFromBool(toggle);
    return true;
  }

  override async toggleMute(toggle: boolean): Promise<boolean> {
    if (!(await this.send('toggleMute', 'setMuteSwitch', { muteSwitch: Number(toggle) }))) return false;
    this.state.muteSetStatus = this.state.muteStatus = statusFromBool(toggle);
    return true;
  }

  override async toggleDisplay(toggle: boolean): Promise<boolean> {
    if (!(await this.send('toggleDisplay', 'setDisplay', { screenSwitch: Number(toggle) }))) return false;
    this.state.displaySetStatus = this.state.displayStatus = statusFromBool(toggle);
    return true;
  }

  override async toggleDisplayingType(toggle: boolean): Promise<boolean> {
    if (!(await this.send('toggleDisplayingType', 'setDisplayingType', { displayingType: Number(toggle) }))) return false;
    this.state.displayingType = statusFromBool(toggle);
    return true;
  }

  /**
   * Apply the countdown from the last `update()` to `state.timer` without a request. A countdown that matches
   * the known timer advances it and keeps its duration, action and id. No countdown, or an expired timer, clears it.
   */
  override async refreshTimer(): Promise<Timer | null> {
    const hint = this._countdown;
    this._countdown = null;
    const s = this.state;
    // A timer changed since the status read is newer than the countdown.
    if (hint && hint.after === (s.timer ?? null)) {
      const { known, after } = hint;
      if (hint.left <= 0) s.timer = null;
      else if (known?.running && after?.running && hint.left <= known.timerDuration
        && Math.abs(known.timeRemaining - after.timeRemaining) <= TIMER_TOLERANCE) {
        s.timer = new Timer({ timerDuration: known.timerDuration, action: known.action, id: known.id, remaining: after.timeRemaining });
      }
    }
    if (s.timer?.done) s.timer = null;
    return s.timer;
  }

  // The timer commands below send pyvesync's requests, which real fans reject. See `supportsTimer`.

  /** Reads into `state.timer` and, like pyvesync, always resolves null. */
  override async getTimer(): Promise<Timer | null> {
    const res = this.bypassV2Model<{ timers: TimerItemV2[] | null }>('getTimer', await this.callBypassV2('getTimer', {}), ResultV2GetTimerSchema);
    const timer = res?.timers?.[0];
    if (!timer) {
      this.log.debug(`${this.deviceName}: no timer found`);
      return null;
    }
    this.state.timer = new Timer({ timerDuration: timer.remain, action: timer.action, id: timer.id });
    return null;
  }

  /** Start a countdown of `duration` seconds. By default it flips the current power state. */
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, action)) return false;
    const act = action ?? (this.state.deviceStatus === DeviceStatus.ON ? DeviceStatus.OFF : DeviceStatus.ON);
    if (act !== DeviceStatus.ON && act !== DeviceStatus.OFF) return this.invalid(`Invalid timer action ${act}`);
    const res = this.bypassV2Model<{ id: number }>('setTimer', await this.callBypassV2('setTimer', { action: act, total: duration }), ResultV2SetTimerSchema);
    if (!res) return false;
    this.state.timer = new Timer({ timerDuration: duration, action: act, id: res.id });
    return true;
  }

  override async clearTimer(): Promise<boolean> {
    if (isNil(this.state.timer)) {
      this.log.debug(`${this.deviceName}: no timer found, run getTimer() first`);
      return false;
    }
    if (!(await this.commandV2('clearTimer', 'clearTimer', { id: this.state.timer.id }))) return false;
    this.state.timer = null;
    return true;
  }
}

interface OscillationChange {
  axis: 'vertical' | 'horizontal';
  on: boolean;
  range?: { top: number; bottom: number } | { left: number; right: number };
}

/** Levoit pedestal fan (LPF-R432S). */
export class VeSyncPedestalFan extends VeSyncFanBase {
  private setFanState(res: PedestalFanResult): void {
    const s = this.state;
    s.deviceStatus = statusFromInt(res.powerSwitch);
    s.mode = modeFor(this.modes, res.workMode);
    s.fanLevel = res.fanSpeedLevel;
    s.temperature = res.temperature ? res.temperature / 10 : null;
    s.muteSetStatus = statusFromInt(res.muteSwitch);
    s.displaySetStatus = statusFromInt(res.screenSwitch);
    s.displayStatus = statusFromInt(res.screenState);
    s.verticalOscillationStatus = statusFromInt(res.verticalOscillationState);
    s.horizontalOscillationStatus = statusFromInt(res.horizontalOscillationState);
    s.childLock = truthy(res.childLock);
    // pyvesync parses both of these and never stores them.
    s.oscillationCoordinates = res.oscillationCoordinate;
    if (res.oscillationRange) s.oscillationRange = res.oscillationRange;
    const sleep = res.sleepPreference;
    if (!sleep) return;
    s.sleepChangeFanLevel = statusFromInt(sleep.initFanSpeedLevel);
    s.sleepFallasleepRemain = statusFromInt(sleep.fallAsleepRemain);
    s.sleepOscillationSwitch = statusFromInt(sleep.oscillationState);
    s.sleepPreferenceType = sleep.sleepPreferenceType;
  }

  async getDetails(): Promise<void> {
    const res = this.bypassV2Model<PedestalFanResult>('getDetails', await this.callBypassV2('getFanStatus'), PedestalFanResultSchema);
    if (res) this.setFanState(res);
  }

  private async send(name: string, method: string, data: Json): Promise<boolean> {
    if (!(await this.commandV2(name, method, data))) return false;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setMode(mode: string): Promise<boolean> {
    if (!hasKey(this.modes, mode)) return this.invalid(`Invalid fan mode ${mode}`);
    if (!(await this.send('setMode', 'setFanMode', { workMode: this.modes[mode] }))) return false;
    this.state.mode = mode;
    return true;
  }

  /** With no argument, turns the fan on only when it is known to be off. */
  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus === DeviceStatus.OFF;
    if (!(await this.send('toggleSwitch', 'setSwitch', { powerSwitch: Number(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }

  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    // pyvesync computes the next level but sends and stores `speed`, which is null in that case.
    const level = speed ?? bumpLevel(this.state.fanLevel, this.fanLevels);
    if (!this.fanLevels.includes(level)) return this.invalid(`Invalid fan speed level ${speed}`);
    if (!(await this.send('setFanSpeed', 'setLevel', levelData(level)))) return false;
    this.state.fanLevel = level;
    leaveTurbo(this.state);
    return true;
  }

  /** Only one axis can change per request. */
  private async setOscillationState({ axis, on, range }: OscillationChange): Promise<boolean> {
    const key = `${axis}OscillationStatus` as const;
    if (isNil(on)) return this.invalid('Oscillation state must be true or false');
    if (range && !Object.values(range).every((v) => Number.isFinite(v))) return this.invalid('Oscillation range must be numeric');
    const data: Json = { [`${axis}OscillationState`]: Number(on), actType: 'default' };
    if (on === true && range) Object.assign(data, range);
    if (!(await this.send('setOscillationState', 'setOscillationStatus', data))) return false;
    this.state[key] = statusFromBool(on);
    // pyvesync never updates the range.
    if (range && this.state.oscillationRange) this.state.oscillationRange = { ...this.state.oscillationRange, ...range };
    return true;
  }

  override async toggleVerticalOscillation(toggle: boolean): Promise<boolean> {
    return this.setOscillationState({ axis: 'vertical', on: toggle });
  }

  override async toggleHorizontalOscillation(toggle: boolean): Promise<boolean> {
    return this.setOscillationState({ axis: 'horizontal', on: toggle });
  }

  override async setVerticalOscillationRange({ top = 0, bottom = 0 }: { top?: number; bottom?: number } = {}): Promise<boolean> {
    return this.setOscillationState({ axis: 'vertical', on: true, range: { top, bottom } });
  }

  override async setHorizontalOscillationRange({ left = 0, right = 0 }: { left?: number; right?: number } = {}): Promise<boolean> {
    return this.setOscillationState({ axis: 'horizontal', on: true, range: { left, right } });
  }
}
