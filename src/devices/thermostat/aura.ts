import { ThermostatHoldStatus, ThermostatScheduleOrHoldOptions, ThermostatWorkModes, ThermostatWorkStatusCodes } from '../../core/const';
import { isDict, isNil, toInt, type Json } from '../../core/util';
import { VeSyncThermostat } from './base';
import { ResultThermostatDetailsSchema, parseMinorDetails, type ResultThermostatDetails } from './models';

const KNOWN_WORK_MODES: readonly number[] = Object.values(ThermostatWorkModes);

/** Copy of a bypassV2 response without the reminder and alarm lists. */
function withoutCodeLists(resp: Json | null): Json | null {
  if (!isDict(resp) || !isDict(resp.result) || !isDict(resp.result.result)) return resp;
  const { reminderList: _reminders, alarmList: _alarms, ...rest } = resp.result.result;
  return { ...resp, result: { ...resp.result, result: rest } };
}

/** Levoit Aura thermostat (LTM-A401S-WUS). */
export class VeSyncAuraThermostat extends VeSyncThermostat {
  private processDetails(d: ResultThermostatDetails): void {
    // pyvesync raises on a work mode or fan mode it does not know, partway through this update.
    // Unknown values are kept in state like the other thermostat codes, and left out of the selectable modes.
    this.replaceSupportedWorkModes(d.supportMode.filter((mode) => KNOWN_WORK_MODES.includes(mode)));
    const s = this.state;
    s.workMode = d.workMode;
    s.workStatus = d.workStatus;
    s.fanStatus = d.fanStatus;
    s.fanMode = d.fanMode;
    s.temperatureUnit = d.tempUnit;
    s.temperature = d.temperature;
    s.humidity = d.humidity;
    s.heatToTemp = d.heatToTemp;
    s.coolToTemp = d.coolToTemp;
    s.deadband = d.deadband;
    s.lockStatus = d.lockStatus;
    s.scheduleOrHold = d.scheduleOrHold;
    s.holdEndTime = d.holdEndTime;
    s.holdOption = d.holdOption;
    s.ecoType = d.ecoType;
    s.alertStatus = d.alertStatus;
    s.routineRunningId = d.routineRunningId;
    s.routines = d.routines;
  }

  async getDetails(): Promise<void> {
    const d = this.bypassV2Model<ResultThermostatDetails>('getDetails', await this.callBypassV2('getTsStatus'), ResultThermostatDetailsSchema);
    if (d) this.processDetails(d);
  }

  override async getConfiguration(): Promise<void> {
    const resp = await this.callBypassV2('getTsMinorInfo');
    // Reminders and alarms carry a `code` that identifies them. pyvesync mistakes it for an API error.
    if (!this.bypassV2Result('getConfiguration', withoutCodeLists(resp))) return;
    if (this.lastResponse) this.lastResponse.responseData = resp;
    const config = parseMinorDetails(resp!.result.result);
    if (!config) {
      this.markInvalid('getConfiguration');
      return;
    }
    this.state.configuration = config;
  }

  private async hold(name: string, key: string, temperature: number): Promise<boolean> {
    if (typeof temperature !== 'number' || !Number.isFinite(temperature)) return this.invalid(`Invalid temperature ${temperature}`);
    return this.commandV2(name, 'setHoldStatus', { [key]: temperature, holdStatus: ThermostatHoldStatus.SET });
  }

  override async setTempPoint(temperature: number): Promise<boolean> {
    return this.hold('setTempPoint', 'setTempPoint', temperature);
  }

  override async cancelHold(): Promise<boolean> {
    return this.commandV2('cancelHold', 'setHoldStatus', { holdStatus: ThermostatHoldStatus.CANCEL });
  }

  // Accepted commands update local state, as they do for every other device family.
  // pyvesync leaves thermostat state stale until the next status read.
  /** Setting a heat or cool setpoint starts a hold. */
  private async holdSetpoint(name: string, key: 'heatToTemp' | 'coolToTemp', temperature: number): Promise<boolean> {
    if (!(await this.hold(name, key, temperature))) return false;
    this.state[key] = temperature;
    if (this.state.scheduleOrHold === ThermostatScheduleOrHoldOptions.ON_SCHEDULE) {
      this.state.scheduleOrHold = ThermostatScheduleOrHoldOptions.ON_HOLD;
    }
    return true;
  }

  override async setCoolToTemp(temperature: number): Promise<boolean> {
    return this.holdSetpoint('setCoolToTemp', 'coolToTemp', temperature);
  }

  override async setHeatToTemp(temperature: number): Promise<boolean> {
    return this.holdSetpoint('setHeatToTemp', 'heatToTemp', temperature);
  }

  override async setMode(mode: number): Promise<boolean> {
    if (!this.supportedWorkModes.includes(mode)) return this.invalid(`Invalid thermostat mode ${mode}`);
    if (!(await this.commandV2('setMode', 'setTsMode', { tsMode: mode }))) return false;
    // Off stops heating and cooling. What another mode does is known only after the next read.
    if (mode === ThermostatWorkModes.OFF) this.state.workStatus = ThermostatWorkStatusCodes.OFF;
    else if (mode !== this.state.workMode) this.state.workStatus = null;
    this.state.workMode = mode;
    return true;
  }

  override async setFanMode(mode: number): Promise<boolean> {
    if (!this.fanModes.includes(mode)) return this.invalid(`Invalid fan mode ${mode}`);
    if (!(await this.commandV2('setFanMode', 'setFanMode', { fanMode: mode }))) return false;
    this.state.fanMode = mode;
    return true;
  }

  override async toggleLock(toggle: boolean, pin?: number | string | null): Promise<boolean> {
    const data: Json = { lockStatus: toggle };
    if (toggle === true) {
      if (isNil(pin)) return this.invalid('A PIN is required to lock the thermostat');
      const code = typeof pin === 'string' ? toInt(pin) : pin;
      if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 9999) return this.invalid('PIN must be a number between 0 and 9999');
      data.lockPinCode = String(code).padStart(4, '0');
    }
    if (!(await this.commandV2('toggleLock', 'setLockStatus', data))) return false;
    this.state.lockStatus = toggle;
    return true;
  }

  override async setEcoType(ecoType: number): Promise<boolean> {
    if (!this.ecoTypes.includes(ecoType)) return this.invalid(`Invalid eco type ${ecoType}`);
    if (!(await this.commandV2('setEcoType', 'setECOType', { ecoType }))) return false;
    this.state.ecoType = ecoType;
    return true;
  }
}
