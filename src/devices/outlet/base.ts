import { DeviceState, VeSyncBaseToggleDevice, bypassHeaders, type DeviceDetails, type DeviceManager } from '../../core/base';
import type { OutletMap } from '../../core/deviceMap';
import { ConnectionStatus, DeviceStatus, EnergyIntervals, NightlightModes, OutletFeatures } from '../../core/const';
import { hasKey, isNil, type Json } from '../../core/util';
import { ENERGY_HISTORY_MAP } from './energy';
import { parseEnergyResult } from './models';

/** One day or month of energy use. */
export interface EnergyInfo {
  /** Unix time as the API reports it: milliseconds on Etekcity outlets, seconds on WHOG and thing-model plugs. */
  timestamp: number;
  energyKWH: number;
  money: number | null;
}
export interface EnergyHistory {
  energyInfos: EnergyInfo[];
  energyConsumptionOfToday: number | null;
  costPerKWH: number | null;
  maxEnergy: number | null;
  /** kWh over the whole period. */
  totalEnergy: number | null;
}

const ENERGY_KEYS = ['acceptLanguage', 'accountID', 'appVersion', 'phoneBrand', 'phoneOS', 'timeZone', 'token',
  'traceId', 'userCountryCode', 'debugMode', 'homeTimeZone', 'uuid'] as const;

export class OutletState extends DeviceState {
  /** Watts. */
  power: number | null = null;
  /** kWh. */
  energy: number | null = null;
  /** Volts. */
  voltage: number | null = null;
  /** Amps, reported by WHOG plugs only. */
  current: number | null = null;
  nightlightStatus: string | null = null;
  nightlightBrightness: number | null = null;
  nightlightAutomode: string | null = null;
  weeklyHistory: EnergyHistory | null = null;
  monthlyHistory: EnergyHistory | null = null;
  yearlyHistory: EnergyHistory | null = null;
  voltageUpperThreshold: number | null = null;
  /** 'on' or 'off' on WHOG plugs; the raw API value on thing-model plugs. */
  protectionStatus: string | null = null;
  currentUpperThreshold: number | null = null;
  private readonly _hasEnergy: boolean;

  constructor(details: DeviceDetails, config: OutletMap) {
    super(details);
    this.activeTime = 0;
    this._hasEnergy = config.features.includes(OutletFeatures.ENERGY_MONITOR);
  }

  annualHistoryToJson(): string | null { return this._historyJson(this.yearlyHistory); }
  monthlyHistoryToJson(): string | null { return this._historyJson(this.monthlyHistory); }
  weeklyHistoryToJson(): string | null { return this._historyJson(this.weeklyHistory); }
  private _historyJson(history: EnergyHistory | null): string | null {
    return this._hasEnergy && history ? JSON.stringify(history) : null;
  }
}

/**
 * Smart outlets and plugs. `getTimer()` stores its result in `state.timer` and resolves null on most
 * models; `refreshTimer()` returns the timer on all of them.
 */
export abstract class VeSyncOutlet extends VeSyncBaseToggleDevice<OutletState, OutletMap> {
  readonly energyIntervals: string[];
  readonly nightlightModes: OutletMap['nightlightModes'];

  constructor(details: DeviceDetails, manager: DeviceManager, config: OutletMap) {
    super(details, manager, config);
    this.energyIntervals = config.energyIntervals;
    this.nightlightModes = config.nightlightModes;
    this.state = new OutletState(details, config);
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      energy: this.supportsEnergy,
      energyHistory: this.supportsEnergyHistory && this.energyIntervals.length > 0 && this.canFetchHistory,
      nightlight: this.supportsNightlight && this.nightlightModes.length > 0 && this.implements('setNightlightState'),
    };
  }

  get supportsNightlight(): boolean { return this.features.includes(OutletFeatures.NIGHTLIGHT); }
  get supportsEnergy(): boolean { return this.features.includes(OutletFeatures.ENERGY_MONITOR); }
  get supportsEnergyHistory(): boolean { return this.features.includes(OutletFeatures.ENERGY_HISTORY); }

  /** Fetch the last week of energy use into `state.weeklyHistory`. */
  async getWeeklyEnergy(): Promise<void> {
    if (!this.supportsEnergyHistory) return this.noHistory();
    await this.getEnergyHistory(EnergyIntervals.WEEK);
  }
  /** Fetch the last month of energy use into `state.monthlyHistory`. */
  async getMonthlyEnergy(): Promise<void> {
    if (!this.supportsEnergyHistory) return this.noHistory();
    await this.getEnergyHistory(EnergyIntervals.MONTH);
  }
  /** Fetch the last year of energy use into `state.yearlyHistory`. */
  async getYearlyEnergy(): Promise<void> {
    if (!this.supportsEnergyHistory) return this.noHistory();
    await this.getEnergyHistory(EnergyIntervals.YEAR);
  }
  /** Fetch weekly, monthly and yearly history. Not part of `update()`. */
  async updateEnergy(): Promise<void> {
    if (this.supportsEnergy) {
      await this.getWeeklyEnergy();
      await this.getMonthlyEnergy();
      await this.getYearlyEnergy();
    }
  }

  /** Set one of `nightlightModes`. */
  async setNightlightState(_mode: string): Promise<boolean> { return this.unsupported('setNightlightState'); }

  protected async getEnergyHistory(interval: string): Promise<void> {
    if (!this.supportsEnergy) {
      this.log.debug(`${this.deviceName}: device does not support energy monitoring`);
      return;
    }
    if (!this.energyIntervals.includes(interval) || !hasKey(ENERGY_HISTORY_MAP, interval)) {
      this.log.debug(`${this.deviceName}: invalid history interval ${interval}`);
      return;
    }
    if (isNil(this.uuid)) {
      this.log.debug(`${this.deviceName}: no uuid, skipping energy history`);
      return;
    }
    const method = ENERGY_HISTORY_MAP[interval];
    const [resp] = await this.manager.callApi(`/cloud/v1/device/${method}`, 'post', this.buildEnergyRequest(method), bypassHeaders());
    const result = this.bypassV1Result(interval, resp);
    if (!result) return;
    const history = parseEnergyResult(result);
    if (!history) {
      this.markInvalid(interval);
      return;
    }
    this.storeHistory(interval, history);
  }

  async turnOnNightlight(): Promise<boolean> {
    return this.supportsNightlight ? this.setNightlightState(NightlightModes.ON) : false;
  }
  async turnOffNightlight(): Promise<boolean> {
    return this.supportsNightlight ? this.setNightlightState(NightlightModes.OFF) : false;
  }
  async setNightlightAuto(): Promise<boolean> {
    return this.supportsNightlight ? this.setNightlightState(NightlightModes.AUTO) : false;
  }

  // ---- helpers for drivers ----

  /** The classic history request identifies the device by uuid alone. */
  protected get canFetchHistory(): boolean {
    return this.supportsEnergy && !isNil(this.uuid);
  }

  protected noHistory(): void {
    this.log.debug(`${this.deviceName}: device does not support energy history`);
  }

  private buildEnergyRequest(method: string): Json {
    return { ...this.requestBody(ENERGY_KEYS), method };
  }

  protected storeHistory(interval: string, history: EnergyHistory): void {
    if (interval === EnergyIntervals.WEEK) this.state.weeklyHistory = history;
    else if (interval === EnergyIntervals.MONTH) this.state.monthlyHistory = history;
    else if (interval === EnergyIntervals.YEAR) this.state.yearlyHistory = history;
  }

  /** Target power state for toggleSwitch. */
  protected targetPower(toggle?: boolean | null): boolean {
    return isNil(toggle) ? this.state.deviceStatus !== DeviceStatus.ON : Boolean(toggle);
  }

  protected applyPower(on: boolean): true {
    this.state.deviceStatus = on ? DeviceStatus.ON : DeviceStatus.OFF;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Validated timer action, defaulting to the opposite of the current state. Null when invalid. */
  protected timerAction(duration: number, action?: string | null): string | null {
    const act = action ?? (this.state.deviceStatus === DeviceStatus.OFF ? DeviceStatus.ON : DeviceStatus.OFF);
    if (act !== DeviceStatus.ON && act !== DeviceStatus.OFF) {
      this.invalid(`Invalid action for timer - ${String(act)}`);
      return null;
    }
    if (typeof duration !== 'number' || !Number.isFinite(duration)) {
      this.invalid(`Invalid timer duration - ${String(duration)}`);
      return null;
    }
    return act;
  }

  protected noTimer(): false {
    this.log.debug(`${this.deviceName}: no timer set, nothing to clear, run getTimer()`);
    return false;
  }
}
