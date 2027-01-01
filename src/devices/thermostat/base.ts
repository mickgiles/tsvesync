import { DeviceState, VeSyncBaseDevice, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { ThermostatMap } from '../../core/deviceMap';
import {
  TemperatureUnits, ThermostatEcoTypes, ThermostatFanModes, ThermostatFanStatus, ThermostatWorkModes,
  ThermostatWorkStatusCodes, parseTemperatureUnit, toCelsius, toFahrenheit,
} from '../../core/const';
import { isNil } from '../../core/util';

// Declared as type aliases so these objects stay assignable to `Record<string, unknown>` and loose JSON.

/** A routine as listed in the thermostat status. */
export type ThermostatSimpleRoutine = { name: string; routineId: number };

export type ThermostatReminder = {
  /** One of `ThermostatReminderCodes`. */
  code: number;
  enabled: boolean;
  frequency: number;
  /** Name of the code, such as 'FILTER', or 'UNKNOWN'. */
  codeName: string | null;
  lastMaintenanceTime: number | null;
};

export type ThermostatAlarm = {
  /** One of `ThermostatAlarmCodes`. */
  code: number;
  enabled: boolean;
  /** Name of the code, such as 'HEAT_COOL', or 'UNKNOWN'. */
  codeName: string | null;
  auxRuntimeLimit: number | null;
};

/** Thermostat configuration read by `getConfiguration()`. */
export type ThermostatMinorDetails = {
  mcuVersion: string;
  hvacCapacity: number;
  timestamp: number;
  timeZone: number;
  offsetInSec: number;
  timeFmt: number;
  dateFmt: number;
  fanDelayTime: number;
  fanCirculationTime: number;
  hvacProtectTime: number;
  hvacMinOnTime: number;
  auxMinOnTime: number;
  screenBrightness: number;
  standbyTimeout: number;
  auxLowTemperature: number;
  auxHighTemperature: number;
  keytone: boolean;
  smartScheduleEnabled: boolean;
  timeToTempEnabled: boolean;
  earlyOnEnabled: boolean;
  reminderList: ThermostatReminder[];
  alarmList: ThermostatAlarm[];
};
export type ThermostatConfiguration = ThermostatMinorDetails;

export interface ThermostatTemperatureRange { min: number; max: number }

/** Setpoints a thermostat accepts in one unit. */
interface SetpointLimits extends ThermostatTemperatureRange { step: number }

/**
 * Setting range and increments from the Levoit Aura (LTM-A401S-WUS) user manual.
 * pyvesync defines no setpoint limits.
 */
const SETPOINT_LIMITS: Readonly<Record<TemperatureUnits, Readonly<SetpointLimits>>> = {
  [TemperatureUnits.FAHRENHEIT]: { min: 32, max: 99, step: 1 },
  [TemperatureUnits.CELSIUS]: { min: 0, max: 37, step: 0.5 },
};

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export class ThermostatState extends DeviceState {
  /** Null until `getConfiguration()` succeeds. */
  configuration: ThermostatMinorDetails | null = null;
  /** One of `ThermostatWorkModes`. */
  workMode: number | null = null;
  /**
   * One of `ThermostatWorkStatusCodes`. Becomes `OFF` after `turnOff()` and `null` after a change to
   * another mode, until the next status read.
   */
  workStatus: number | null = null;
  /** One of `ThermostatFanModes`. */
  fanMode: number | null = null;
  /** One of `ThermostatFanStatus`. */
  fanStatus: number | null = null;
  /** Unit of every temperature in this state, as reported by the device ('f' or 'c'). */
  temperatureUnit: string | null = null;
  temperature: number | null = null;
  humidity: number | null = null;
  heatToTemp: number | null = null;
  coolToTemp: number | null = null;
  lockStatus: boolean = false;
  /** One of `ThermostatScheduleOrHoldOptions`. A new heat or cool setpoint moves `ON_SCHEDULE` to `ON_HOLD`. */
  scheduleOrHold: number | null = null;
  holdEndTime: number | null = null;
  /** One of `ThermostatHoldOptions`. */
  holdOption: number | null = null;
  deadband: number | null = null;
  /** One of `ThermostatEcoTypes`. */
  ecoType: number | null = null;
  alertStatus: number | null = null;
  routines: ThermostatSimpleRoutine[] = [];
  routineRunningId: number | null = null;
  /** Never reported by the API. */
  batteryLevel: number | null = null;
  /** Never reported by the API. */
  filterLife: number | null = null;
  /** False until the first status read. */
  get isRunning(): boolean { return !isNil(this.workStatus) && this.workStatus !== ThermostatWorkStatusCodes.OFF; }
  /** True during regular and emergency heating. pyvesync counts only regular heating. */
  get isHeating(): boolean {
    return this.workStatus === ThermostatWorkStatusCodes.HEATING || this.workStatus === ThermostatWorkStatusCodes.EM_HEATING;
  }
  get isCooling(): boolean { return this.workStatus === ThermostatWorkStatusCodes.COOLING; }
  get isFanOn(): boolean { return this.fanStatus === ThermostatFanStatus.ON; }
  /** Current temperature in degrees Celsius, or null while it or its unit is unknown. */
  get temperatureCelsius(): number | null { return this._celsius(this.temperature); }
  get heatToTempCelsius(): number | null { return this._celsius(this.heatToTemp); }
  get coolToTempCelsius(): number | null { return this._celsius(this.coolToTemp); }

  private _celsius(value: number | null): number | null {
    const unit = parseTemperatureUnit(this.temperatureUnit);
    return unit !== null && isFiniteNumber(value) ? toCelsius(value, unit) : null;
  }
}

/**
 * Thermostat base class. Temperatures are in the device's unit (`state.temperatureUnit`)
 * except for members whose names end in `Celsius`.
 */
export abstract class VeSyncThermostat extends VeSyncBaseDevice<ThermostatState, ThermostatMap> {
  readonly fanModes: ThermostatMap['fanModes'];
  /** Modes from the device map, replaced by the modes the device reports on the first status read. */
  readonly supportedWorkModes: ThermostatMap['modes'];
  readonly ecoTypes: ThermostatMap['ecoTypes'];
  readonly holdOptions: ThermostatMap['holdOptions'];

  constructor(details: DeviceDetails, manager: DeviceManager, config: ThermostatMap) {
    super(details, manager, config);
    this.fanModes = config.fanModes;
    this.supportedWorkModes = config.modes;
    this.ecoTypes = config.ecoTypes;
    this.holdOptions = config.holdOptions;
    this.state = new ThermostatState(details);
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      lock: this.implements('toggleLock'),
      eco: this.implements('setEcoType') && this.ecoTypes.length > 0,
      fanMode: this.implements('setFanMode') && this.fanModes.length > 0,
    };
  }

  protected replaceSupportedWorkModes(modes: number[]): void {
    (this as { supportedWorkModes: number[] }).supportedWorkModes = modes;
  }

  /** Select one of `supportedWorkModes`. Call `update()` afterwards to learn the resulting activity. */
  async setMode(_mode: number): Promise<boolean> { return this.unsupported('setMode'); }
  async turnOff(): Promise<boolean> { return this.setMode(ThermostatWorkModes.OFF); }
  async setModeCool(): Promise<boolean> { return this.setMode(ThermostatWorkModes.COOL); }
  async setModeHeat(): Promise<boolean> { return this.setMode(ThermostatWorkModes.HEAT); }
  async setModeAuto(): Promise<boolean> { return this.setMode(ThermostatWorkModes.AUTO); }
  async setModeSmartAuto(): Promise<boolean> { return this.setMode(ThermostatWorkModes.SMART_AUTO); }
  async setModeEmergencyHeat(): Promise<boolean> { return this.setMode(ThermostatWorkModes.EM_HEAT); }
  async setFanMode(_mode: number): Promise<boolean> { return this.unsupported('setFanMode'); }
  async setFanCiruclate(): Promise<boolean> { return this.setFanMode(ThermostatFanModes.CIRCULATE); }
  async setFanCirculate(): Promise<boolean> { return this.setFanCiruclate(); }
  async setFanAuto(): Promise<boolean> { return this.setFanMode(ThermostatFanModes.AUTO); }
  async setFanOn(): Promise<boolean> { return this.setFanMode(ThermostatFanModes.ON); }
  /** Read the configuration into `state.configuration`. */
  async getConfiguration(): Promise<void> { this.unsupported('getConfiguration'); }
  /** Hold a single target temperature. The effect on `state` shows up after the next `update()`. */
  async setTempPoint(_temperature: number): Promise<boolean> { return this.unsupported('setTempPoint'); }
  /** End a hold. The resulting hold status and setpoints show up after the next `update()`. */
  async cancelHold(): Promise<boolean> { return this.unsupported('cancelHold'); }
  /** Hold a cooling setpoint. `state.holdEndTime` and activity follow on the next `update()`. */
  async setCoolToTemp(_temperature: number): Promise<boolean> { return this.unsupported('setCoolToTemp'); }
  /** Hold a heating setpoint. `state.holdEndTime` and activity follow on the next `update()`. */
  async setHeatToTemp(_temperature: number): Promise<boolean> { return this.unsupported('setHeatToTemp'); }
  /** Locking needs a PIN of up to four digits. */
  async toggleLock(_toggle: boolean, _pin?: number | string | null): Promise<boolean> { return this.unsupported('toggleLock'); }
  async turnOnLock(pin: number | string): Promise<boolean> { return this.toggleLock(true, pin); }
  async turnOffLock(): Promise<boolean> { return this.toggleLock(false); }
  async setEcoType(_ecoType: number): Promise<boolean> { return this.unsupported('setEcoType'); }
  async setEcoFirst(): Promise<boolean> { return this.setEcoType(ThermostatEcoTypes.ECO_FIRST); }
  async setEcoSecond(): Promise<boolean> { return this.setEcoType(ThermostatEcoTypes.ECO_SECOND); }
  async setEcoComfortFirst(): Promise<boolean> { return this.setEcoType(ThermostatEcoTypes.COMFORT_FIRST); }
  async setEcoComfortSecond(): Promise<boolean> { return this.setEcoType(ThermostatEcoTypes.COMFORT_SECOND); }

  /**
   * Increment between setpoints in the device's unit: 1 °F or 0.5 °C. The Celsius setters round to it.
   * Before the unit is known this is the Fahrenheit increment.
   */
  get temperatureStep(): number {
    const unit = parseTemperatureUnit(this.state.temperatureUnit) ?? TemperatureUnits.FAHRENHEIT;
    return SETPOINT_LIMITS[unit].step;
  }

  /** Lowest and highest setpoint the Celsius setters accept. */
  get temperatureRangeCelsius(): ThermostatTemperatureRange {
    const unit = parseTemperatureUnit(this.state.temperatureUnit) ?? TemperatureUnits.FAHRENHEIT;
    const { min, max } = SETPOINT_LIMITS[unit];
    return { min: toCelsius(min, unit), max: toCelsius(max, unit) };
  }

  /** `setTempPoint` in degrees Celsius. */
  async setTempPointCelsius(celsius: number): Promise<boolean> {
    return this._setCelsius(celsius, (t) => this.setTempPoint(t));
  }
  /** `setHeatToTemp` in degrees Celsius. */
  async setHeatToTempCelsius(celsius: number): Promise<boolean> {
    return this._setCelsius(celsius, (t) => this.setHeatToTemp(t));
  }
  /** `setCoolToTemp` in degrees Celsius. */
  async setCoolToTempCelsius(celsius: number): Promise<boolean> {
    return this._setCelsius(celsius, (t) => this.setCoolToTemp(t));
  }

  /** Convert to the device unit, round to its increment, and reject values outside its range. */
  private async _setCelsius(celsius: number, set: (temperature: number) => Promise<boolean>): Promise<boolean> {
    if (!isFiniteNumber(celsius)) return this.invalid(`Invalid temperature ${celsius}`);
    if (isNil(this.state.temperatureUnit)) await this.getDetails();
    const unit = parseTemperatureUnit(this.state.temperatureUnit);
    if (unit === null) return this.invalid('Temperature unit of the thermostat is unknown');
    const { min, max, step } = SETPOINT_LIMITS[unit];
    const raw = unit === TemperatureUnits.FAHRENHEIT ? toFahrenheit(celsius, TemperatureUnits.CELSIUS) : celsius;
    // Trim float noise so that a value exactly between two steps rounds the same way every time.
    const value = Math.round(Number((raw / step).toFixed(6))) * step || 0;
    if (value < min || value > max) {
      const range = this.temperatureRangeCelsius;
      return this.invalid(`Temperature must be between ${range.min.toFixed(1)} and ${range.max.toFixed(1)} °C`);
    }
    return set(value);
  }
}
