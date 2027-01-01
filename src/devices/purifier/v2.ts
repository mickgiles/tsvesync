import {
  CLOUD_STATUS_LAG_SECONDS, ConnectionStatus, DEFAULT_TIMER_ID, DeviceStatus, NightlightModes, PurifierAutoPreference, PurifierModes,
  statusFromBool, statusFromInt, statusToInt,
} from '../../core/const';
import { Timer } from '../../core/timer';
import { bumpLevel, isDict, isNil, parseModel, truthy, type Json } from '../../core/util';
import { VeSyncPurifier } from './base';
import {
  PurifierCoreDetailsResult, PurifierVitalDetailsResult, ResultV2AddTimerV2, ResultV2GetTimer,
  ResultV2GetTimerV2, ResultV2SetTimer,
} from './core-models';

const NIGHTLIGHT_VALUES: readonly string[] = Object.values(NightlightModes);

/** `fanSpeedLevel` value some V2 purifiers report while the fan is idle. */
const FAN_SPEED_IDLE = 255;

/** Level for entering manual mode: `level` when it is one of `levels`, otherwise the lowest. */
const manualLevel = (level: number | null, levels: readonly number[]): number =>
  !isNil(level) && levels.includes(level) ? level : levels[0];

/** Levoit Core 200S, 300S, 400S and 600S. Bypass V2 API with snake_case payloads. */
export class VeSyncAirBypass extends VeSyncPurifier {
  /** `getPurifierStatus` can trail commands by about 3 minutes. `getTimer()` is not affected. */
  override get statusLagSeconds(): number {
    return CLOUD_STATUS_LAG_SECONDS;
  }

  protected setPurifierState(result: Json): void {
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = result.enabled ? DeviceStatus.ON : DeviceStatus.OFF;
    s.filterLife = result.filter_life || 0;
    s.mode = result.mode;
    s.fanLevel = result.level || 0;
    // pyvesync reads `levelNew`, which Core purifiers do not report.
    s.fanSetLevel = result.levelNew || s.fanLevel;
    s.displayStatus = result.display ? DeviceStatus.ON : DeviceStatus.OFF;
    s.childLock = result.child_lock || false;
    const config = result.configuration;
    if (!isNil(config)) {
      s.displaySetStatus = config.display ? DeviceStatus.ON : DeviceStatus.OFF;
      s.displayForever = config.display_forever;
      if (!isNil(config.auto_preference)) {
        s.autoPreferenceType = config.auto_preference.type;
        s.autoRoomSize = config.auto_preference.room_size;
      }
    }
    if (this.supportsAirQuality) {
      s.pm25 = result.air_quality_value;
      s.setAirQualityLevel(result.air_quality);
    }
    if (!isNil(result.night_light)) {
      if (!NIGHTLIGHT_VALUES.includes(result.night_light)) {
        this.markInvalid('getDetails', `Unknown night light mode ${result.night_light}`);
        return;
      }
      s.nightlightStatus = result.night_light;
    }
  }

  async getDetails(): Promise<void> {
    const result = this.bypassV2Model('getDetails', await this.callBypassV2('getPurifierStatus'), PurifierCoreDetailsResult);
    if (result) this.setPurifierState(result);
  }

  // pyvesync marks the device on after each timer command. None of them changes the power state.

  override async getTimer(): Promise<Timer | null> {
    const result = this.bypassV2Model('getTimer', await this.callBypassV2('getTimer'), ResultV2GetTimer);
    if (!result) return null;
    const timers: Json[] | null = result.timers;
    if (!timers || timers.length === 0) {
      this.log.debug(`${this.deviceName}: no timers found`);
      this.state.timer = null;
      return null;
    }
    const timer = timers[0];
    this.state.timer = new Timer({ timerDuration: timer.total, action: timer.action, id: timer.id, remaining: timer.remain });
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return this.state.timer;
  }

  /** Start a countdown of `duration` seconds that turns the purifier off. */
  override async setTimer(duration: number, _action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, _action)) return false;
    // No other action is available on these devices.
    const resp = await this.callBypassV2('addTimer', { action: DeviceStatus.OFF, total: duration });
    const result = this.bypassV2Model('setTimer', resp, ResultV2SetTimer);
    if (!result) return false;
    this.state.timer = new Timer({ timerDuration: duration, action: DeviceStatus.OFF, id: result.id });
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async clearTimer(): Promise<boolean> {
    if (isNil(this.state.timer)) {
      this.log.debug(`${this.deviceName}: no timer to clear, run getTimer() to get the active timer`);
      return false;
    }
    if (!(await this.commandV2('clearTimer', 'delTimer', { id: this.state.timer.id }))) return false;
    this.state.timer = null;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setAutoPreference(preference: string, roomSize = 800): Promise<boolean> {
    if (typeof preference !== 'string' || !Number.isFinite(roomSize)) return this.invalid('Invalid auto preference or room size');
    if (!(await this.commandV2('setAutoPreference', 'setAutoPreference', { type: preference, room_size: roomSize }))) return false;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.autoPreferenceType = preference;
    this.state.autoRoomSize = roomSize;
    return true;
  }

  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    let level: number;
    if (!isNil(speed)) {
      if (!this.fanLevels.includes(speed)) return this.invalid(`${speed} is an invalid speed, valid speeds are ${this.fanLevels.join(', ')}`);
      level = speed;
    } else {
      level = bumpLevel(this.state.fanLevel, this.fanLevels);
    }
    if (!(await this.commandV2('setFanSpeed', 'setLevel', { id: 0, level, type: 'wind' }))) return false;
    this.state.fanLevel = level;
    this.state.fanSetLevel = level;
    this.state.mode = PurifierModes.MANUAL;
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** With no argument, turns the lock on only when it is known to be off. */
  override async toggleChildLock(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.childLock === false;
    if (!(await this.commandV2('toggleChildLock', 'setChildLock', { child_lock: on }))) return false;
    this.state.childLock = on;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async resetFilter(): Promise<boolean> {
    return this.commandV2('resetFilter', 'resetFilter');
  }

  /** 'manual' keeps the current fan level, or uses the lowest when that level is not one of `fanLevels`. */
  override async setMode(mode: string | number): Promise<boolean> {
    if (typeof mode !== 'string' || !this.modes.includes(mode.toLowerCase())) return this.invalid(`Invalid purifier mode ${mode}`);
    // pyvesync falls back only for 0 and fails on any other level outside `fanLevels`.
    if (mode.toLowerCase() === PurifierModes.MANUAL) return this.setFanSpeed(manualLevel(this.state.fanLevel, this.fanLevels));
    if (!(await this.commandV2('setMode', 'setPurifierMode', { mode }))) return false;
    this.state.mode = mode;
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { enabled: on, id: 0 }))) return false;
    this.state.deviceStatus = on ? DeviceStatus.ON : DeviceStatus.OFF;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async toggleDisplay(mode: boolean): Promise<boolean> {
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', { state: mode }))) return false;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.displaySetStatus = statusFromBool(mode);
    return true;
  }

  override async setNightlightMode(mode: string | number): Promise<boolean> {
    if (!this.supportsNightlight) return this.unsupported('setNightlightMode');
    const value = typeof mode === 'string' ? mode.toLowerCase() : null;
    if (value === null || !this.nightlightModes.includes(value)) return this.invalid(`Invalid night light mode ${mode}`);
    if (!(await this.commandV2('setNightlightMode', 'setNightLight', { night_light: value }))) return false;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.nightlightStatus = value;
    return true;
  }
}

/**
 * Levoit Vital 100S, Vital 200S and Everest Air, and the base for newer purifiers
 * that use camelCase payloads.
 */
export class VeSyncAirBaseV2 extends VeSyncAirBypass {
  override get reportsFanSetLevel(): boolean {
    return true;
  }

  /** Apply a parsed `getPurifierStatus` result. Keys are the wire names. */
  protected setState(details: Json): void {
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = statusFromInt(details.powerSwitch);
    s.mode = details.workMode;
    s.filterLife = details.filterLifePercent;
    s.fanLevel = details.fanSpeedLevel === FAN_SPEED_IDLE ? 0 : details.fanSpeedLevel;
    s.fanSetLevel = details.manualSpeedLevel;
    s.childLock = truthy(details.childLockSwitch);
    s.airQualityLevel = details.AQLevel;
    s.pm25 = details.PM25;
    s.lightDetectionSwitch = statusFromInt(details.lightDetectionSwitch);
    s.lightDetectionStatus = statusFromInt(details.environmentLightState);
    s.displaySetStatus = statusFromInt(details.screenSwitch);
    s.displayStatus = statusFromInt(details.screenState);
    const autoPref = details.autoPreference;
    if (!isNil(autoPref)) {
      s.autoPreferenceType = autoPref.autoPreferenceType;
      s.autoRoomSize = autoPref.roomSize;
    }
    s.pm1 = details.PM1 ?? null;
    s.pm10 = details.PM10 ?? null;
    s.aqPercent = details.AQPercent ?? null;
    s.fanRotateAngle = details.fanRotateAngle ?? null;
    if (!isNil(details.filterOpenState)) s.filterOpenState = truthy(details.filterOpenState);
    if (details.timerRemain > 0) s.timer = new Timer({ timerDuration: details.timerRemain, action: DeviceStatus.OFF });
  }

  override async getDetails(): Promise<void> {
    const result = this.bypassV2Model('getDetails', await this.callBypassV2('getPurifierStatus'), PurifierVitalDetailsResult);
    if (result) this.setState(result);
  }

  override async toggleLightDetection(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.lightDetectionSwitch !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleLightDetection', 'setLightDetection', { lightDetectionSwitch: Number(on) }))) return false;
    this.state.lightDetectionSwitch = statusFromBool(on);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { powerSwitch: Number(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async toggleChildLock(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.state.childLock;
    if (!(await this.commandV2('toggleChildLock', 'setChildLock', { childLockSwitch: Number(on) }))) return false;
    this.state.childLock = on;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async toggleDisplay(mode: boolean): Promise<boolean> {
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', { screenSwitch: Number(mode) }))) return false;
    this.state.displaySetStatus = statusFromBool(mode);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  // The timer commands follow the VeSync app's V2 timer requests. pyvesync 3.7.0 sends
  // different ones here, which its own docs/development/timers.md describes as wrong.

  override async getTimer(): Promise<Timer | null> {
    const result = this.bypassV2Model('getTimer', await this.callBypassV2('getTimerV2', {}), ResultV2GetTimerV2);
    if (!result) return null;
    const timers: Json[] = result.timers;
    if (timers.length === 0) {
      this.log.debug(`${this.deviceName}: no timers found`);
      this.state.timer = null;
      return null;
    }
    const timer = timers[0];
    const action = timer.startAct.length > 0 ? statusFromInt(timer.startAct[0].act) : DeviceStatus.OFF;
    this.state.timer = new Timer({ timerDuration: timer.total, action, id: timer.id, remaining: timer.remain });
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return this.state.timer;
  }

  /** Start a countdown of `duration` seconds that turns the purifier off. Replaces a running timer. */
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, action)) return false;
    if (!isNil(action) && action !== DeviceStatus.OFF) return this.invalid('Only an "off" timer is supported');
    const data = { startAct: [{ type: 'powerSwitch', num: 0, act: statusToInt(DeviceStatus.OFF) }], total: duration };
    const resp = this.processResponse('setTimer', await this.callBypassV2('addTimerV2', data));
    if (!resp) return false;
    const inner = isDict(resp.result) ? resp.result.result : null;
    const added = isDict(inner) ? parseModel(ResultV2AddTimerV2, inner) : null;
    this.state.timer = new Timer({ timerDuration: duration, action: DeviceStatus.OFF, id: added?.id ?? DEFAULT_TIMER_ID });
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Cancel the known timer, or timer 1 when none is known. */
  override async clearTimer(): Promise<boolean> {
    const id = isNil(this.state.timer) ? DEFAULT_TIMER_ID : this.state.timer.id;
    if (!(await this.commandV2('clearTimer', 'delTimerV2', { id }))) return false;
    this.state.timer = null;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setAutoPreference(preference: string = PurifierAutoPreference.DEFAULT, roomSize = 600): Promise<boolean> {
    if (!Number.isFinite(roomSize)) return this.invalid('Invalid room size');
    if (!this.autoPreferences.includes(preference)) {
      return this.invalid(`${preference} is an invalid preference, valid preferences are ${this.autoPreferences.join(', ') || 'none'}`);
    }
    if (!(await this.commandV2('setAutoPreference', 'setAutoPreference', { autoPreferenceType: preference, roomSize }))) return false;
    this.state.autoPreferenceType = preference;
    this.state.autoRoomSize = roomSize;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    let level: number;
    if (!isNil(speed)) {
      if (!this.fanLevels.includes(speed)) return this.invalid(`${speed} is an invalid speed, valid speeds are ${this.fanLevels.join(', ')}`);
      level = speed;
    } else if (isNil(this.state.fanLevel)) {
      level = this.fanLevels[0];
    } else {
      level = bumpLevel(this.state.fanLevel, this.fanLevels);
    }
    if (!(await this.commandV2('setFanSpeed', 'setLevel', { levelIdx: 0, manualSpeedLevel: level, levelType: 'wind' }))) return false;
    this.state.fanSetLevel = level;
    this.state.fanLevel = level;
    this.state.mode = PurifierModes.MANUAL;
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** The entry of `modes` matching `mode` regardless of case, in the spelling the API expects. */
  protected resolveMode(mode: string | number): string | null {
    if (typeof mode !== 'string') return null;
    const wanted = mode.toLowerCase();
    return this.modes.find((m) => m.toLowerCase() === wanted) ?? null;
  }

  /** 'manual' resumes `state.fanSetLevel`, or uses the lowest level when no valid one is known. */
  override async setMode(mode: string | number): Promise<boolean> {
    const resolved = this.resolveMode(mode);
    if (resolved === null) return this.invalid(`Invalid purifier mode ${mode}`);
    if (resolved === PurifierModes.MANUAL) {
      // pyvesync sends 1 whenever `fanLevel` is 0, which these purifiers report in idle auto and while off.
      return this.setFanSpeed(manualLevel(this.state.fanSetLevel, this.fanLevels));
    }
    if (!(await this.commandV2('setMode', 'setPurifierMode', { workMode: resolved }))) return false;
    this.state.mode = resolved;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.deviceStatus = DeviceStatus.ON;
    return true;
  }
}
