import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager, type DriverRegistry } from '../../core/base';
import { statusFromBool, statusFromInt } from '../../core/const';
import type { DehumidifierMap } from '../../core/deviceMap';
import { bumpLevel, hasKey, keyForValue, opt, type Json } from '../../core/util';

export class DehumidifierState extends DeviceState {
  mode: string | null = null;
  fanLevel: number | null = null;
  fanSetLevel: number | null = null;
  humidity: number | null = null;
  targetHumidity: number | null = null;
  filterLife: number | null = null;
  childLock: boolean | null = null;
  displayStatus: string | null = null;
  displaySetStatus: string | null = null;
  /** `dehumidification`, `ventilation`, `onStandby`, ... */
  workState: string | null = null;
  tankInPlace: boolean | null = null;
  errorCodes: number[] = [];
  get isDehumidifying(): boolean {
    return this.deviceStatus === 'on' && this.mode !== 'ventilation' && this.workState === 'dehumidification';
  }
}

export abstract class VeSyncDehumidifier extends VeSyncBaseToggleDevice<DehumidifierState, DehumidifierMap> {
  readonly modes: Record<string, string>;
  readonly fanLevels: number[];
  readonly targetMinmax: readonly number[];
  constructor(details: DeviceDetails, manager: DeviceManager, config: DehumidifierMap) {
    super(details, manager, config);
    this.modes = config.modes;
    this.fanLevels = config.fanLevels;
    this.targetMinmax = config.targetMinmax;
    this.state = new DehumidifierState(details);
  }
  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, display: true, childLock: true, filterLife: true };
  }
  abstract setMode(mode: string): Promise<boolean>;
  abstract setFanSpeed(speed?: number | null): Promise<boolean>;
  abstract setHumidity(humidity: number): Promise<boolean>;
  abstract toggleDisplay(toggle: boolean): Promise<boolean>;
  abstract toggleChildLock(toggle?: boolean | null): Promise<boolean>;
}

const SCHEMA = {
  powerSwitch: 'int', workMode: opt('str'), fanSpeedLevel: opt('int'), manualSpeedLevel: opt('int'), humidity: opt('int'),
  targetHumidity: opt('int'), filterLifePercent: opt('int'), childLockSwitch: opt('int'), screenSwitch: opt('int'),
  screenState: opt('int'), workState: opt('str'), tankInPlace: opt('int'), errorCodes: opt('list'),
} as const;

/** Levoit LDH-H251S. Not covered by pyvesync; commands come from contributor hardware tests. */
export class VeSyncDehumidifierH251S extends VeSyncDehumidifier {
  async getDetails(): Promise<void> {
    const r = this.bypassV2Model('getDetails', await this.callBypassV2('getDeHumidifierStatus'), SCHEMA);
    if (!r) return;
    if (r.powerSwitch !== 0 && r.powerSwitch !== 1) { this.markInvalid('getDetails'); return; }
    const s = this.state;
    const st = (v: number | null) => (v === null ? null : statusFromInt(v));
    s.deviceStatus = statusFromInt(r.powerSwitch);
    s.mode = r.workMode === null ? null : keyForValue(this.modes, r.workMode);
    s.fanLevel = r.fanSpeedLevel;
    s.fanSetLevel = r.manualSpeedLevel;
    s.humidity = r.humidity;
    s.targetHumidity = r.targetHumidity;
    s.filterLife = r.filterLifePercent;
    s.childLock = r.childLockSwitch === null ? null : r.childLockSwitch === 1;
    s.displaySetStatus = st(r.screenSwitch);
    s.displayStatus = st(r.screenState ?? r.screenSwitch);
    s.workState = r.workState;
    s.tankInPlace = r.tankInPlace === null ? null : r.tankInPlace === 1;
    s.errorCodes = r.errorCodes ?? [];
  }

  private send(name: string, method: string, data: Json) { return this.commandV2(name, method, data); }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.isOn;
    if (!(await this.send('toggleSwitch', 'setSwitch', { powerSwitch: Number(on), switchIdx: 0 }))) return false;
    if (this.state.deviceStatus !== statusFromBool(on)) this.state.workState = null;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }
  async setMode(mode: string): Promise<boolean> {
    if (!hasKey(this.modes, mode)) return this.invalid(`Invalid mode ${mode}`);
    if (!(await this.send('setMode', 'setWorkMode', { workMode: this.modes[mode] }))) return false;
    if (this.state.mode !== mode) this.state.workState = null;
    this.state.mode = mode;
    return true;
  }
  /** Setting a fan level moves the device into ventilation mode. */
  async setFanSpeed(speed?: number | null): Promise<boolean> {
    const level = speed ?? bumpLevel(this.state.fanLevel, this.fanLevels);
    if (!this.fanLevels.includes(level)) return this.invalid(`Invalid fan speed ${level}`);
    if (!(await this.send('setFanSpeed', 'setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel: level }))) return false;
    Object.assign(this.state, { fanLevel: level, fanSetLevel: level, workState: null, mode: 'ventilation' });
    return true;
  }
  async setHumidity(humidity: number): Promise<boolean> {
    const [min, max] = this.targetMinmax;
    if (!Number.isInteger(humidity) || humidity < min || humidity > max) return this.invalid(`Humidity must be between ${min} and ${max}`);
    if (!(await this.send('setHumidity', 'setTargetHumidity', { targetHumidity: humidity }))) return false;
    this.state.targetHumidity = humidity;
    return true;
  }
  async toggleDisplay(toggle: boolean): Promise<boolean> {
    if (!(await this.send('toggleDisplay', 'setDisplay', { screenSwitch: Number(toggle) }))) return false;
    this.state.displayStatus = this.state.displaySetStatus = statusFromBool(toggle);
    return true;
  }
  async toggleChildLock(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.state.childLock;
    if (!(await this.send('toggleChildLock', 'setChildLock', { childLockSwitch: Number(on) }))) return false;
    this.state.childLock = on;
    return true;
  }
}

export const drivers: DriverRegistry = { VeSyncDehumidifierH251S };
