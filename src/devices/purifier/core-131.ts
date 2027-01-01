import { ConnectionStatus, DeviceStatus, PurifierModes, statusFromBool } from '../../core/const';
import { bumpLevel, isNil, type Json } from '../../core/util';
import { VeSyncPurifier } from './base';
import { Purifier131Result, PurifierRH131Result } from './core-models';

const STATUS_VALUES: readonly string[] = Object.values(DeviceStatus);

/** Levoit LV-PUR131S, using the bypass V1 API. */
export class VeSyncAir131 extends VeSyncPurifier {
  protected setState(details: Json): void {
    const s = this.state;
    s.deviceStatus = details.deviceStatus;
    s.connectionStatus = details.connectionStatus;
    s.activeTime = details.activeTime;
    if (!isNil(details.filterLife)) s.filterLife = details.filterLife.percent;
    if (!STATUS_VALUES.includes(details.screenStatus)) {
      // pyvesync stops here with a ValueError.
      this.markInvalid('getDetails', `Unknown screen status ${details.screenStatus}`);
      return;
    }
    s.displayStatus = details.screenStatus;
    s.displaySetStatus = details.screenStatus;
    s.mode = details.mode;
    s.fanLevel = details.level || 0;
    s.fanSetLevel = details.level || 0;
    s.setAirQualityLevel(details.airQuality);
  }

  async getDetails(): Promise<void> {
    const result = this.bypassV1Model('getDetails', await this.callBypassV1('deviceDetail'), Purifier131Result);
    if (result) this.setState(result);
  }

  override async toggleDisplay(mode: boolean): Promise<boolean> {
    const status = mode ? DeviceStatus.ON : DeviceStatus.OFF;
    if (!(await this.commandV1('toggleDisplay', 'airPurifierScreenCtl', { status }))) return false;
    this.state.displaySetStatus = statusFromBool(mode);
    this.state.displayStatus = statusFromBool(mode);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    const status = statusFromBool(on);
    if (!(await this.commandV1('toggleSwitch', 'airPurifierPowerSwitchCtl', { status }))) return false;
    this.state.deviceStatus = status;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    let level: number;
    if (!isNil(speed)) {
      if (!this.fanLevels.includes(speed)) return this.invalid(`${speed} is an invalid speed, valid speeds are ${this.fanLevels.join(', ')}`);
      level = speed;
    } else {
      level = bumpLevel(this.state.fanSetLevel || 0, this.fanLevels);
    }
    if (!(await this.commandV1('setFanSpeed', 'airPurifierSpeedCtl', { level }))) return false;
    this.state.fanLevel = level;
    this.state.fanSetLevel = level;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.mode = PurifierModes.MANUAL;
    return true;
  }

  override async setMode(mode: string | number): Promise<boolean> {
    if (typeof mode !== 'string' || !this.modes.includes(mode)) return this.invalid(`Invalid purifier mode ${mode}`);
    if (mode === PurifierModes.MANUAL) return this.setFanSpeed(this.state.fanSetLevel || 1);
    if (!(await this.commandV1('setMode', 'airPurifierRunModeCtl', { mode }))) return false;
    this.state.mode = mode;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}

/** Levoit LV-RH131S, using the bypass V2 API. */
export class VeSyncAirRH131 extends VeSyncPurifier {
  protected setState(details: Json): void {
    const s = this.state;
    s.deviceStatus = statusFromBool(details.enabled);
    s.connectionStatus = ConnectionStatus.ONLINE;
    if (!isNil(details.filter_life)) s.filterLife = details.filter_life;
    s.displayStatus = statusFromBool(details.display);
    s.displaySetStatus = statusFromBool(details.display);
    s.mode = details.mode;
    s.fanLevel = details.level || 0;
    s.fanSetLevel = details.level || 0;
    s.setAirQualityLevel(details.air_quality || 0);
    s.childLock = details.child_lock;
  }

  async getDetails(): Promise<void> {
    const result = this.bypassV2Model('getDetails', await this.callBypassV2('getPurifierStatus'), PurifierRH131Result);
    if (result) this.setState(result);
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { enabled: on, id: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async toggleDisplay(mode: boolean): Promise<boolean> {
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', { state: mode }))) return false;
    this.state.displaySetStatus = statusFromBool(mode);
    this.state.displayStatus = statusFromBool(mode);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Every mode, including manual, is sent as a mode change. */
  override async setMode(mode: string | number): Promise<boolean> {
    if (typeof mode !== 'string' || !this.modes.includes(mode)) return this.invalid(`Invalid purifier mode ${mode}`);
    if (!(await this.commandV2('setMode', 'setPurifierMode', { mode }))) return false;
    this.state.mode = mode;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    let level: number;
    if (!isNil(speed)) {
      if (!this.fanLevels.includes(speed)) return this.invalid(`${speed} is an invalid speed, valid speeds are ${this.fanLevels.join(', ')}`);
      level = speed;
    } else {
      level = bumpLevel(this.state.fanLevel || 0, this.fanLevels);
    }
    if (!(await this.commandV2('setFanSpeed', 'setLevel', { level, id: 0, type: 'wind' }))) return false;
    this.state.fanLevel = level;
    this.state.fanSetLevel = level;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    this.state.mode = PurifierModes.MANUAL;
    return true;
  }

  override async toggleChildLock(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.state.childLock;
    if (!(await this.commandV2('toggleChildLock', 'setChildLock', { child_lock: on }))) return false;
    this.state.childLock = on;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}
