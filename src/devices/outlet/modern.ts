import { bypassHeaders, requestDefaults } from '../../core/base';
import { CLIENT_TYPE, CLIENT_VERSION, ConnectionStatus, EnergyIntervals, PHONE_OS, statusFromBool, statusFromInt } from '../../core/const';
import { Timer } from '../../core/timer';
import { clock, hasKey, nowSeconds, type Json } from '../../core/util';
import { VeSyncOutlet } from './base';
import {
  ENERGY_HISTORY_DAYS_THING_MODEL, ENERGY_HISTORY_OFFSET_WHOGPLUG, SECONDS_PER_DAY, energyHistoryBounds,
  energyHistoryTotal, isKnownTimeZone, monthlyHistory, thingModelDailyEnergy, thingModelEnergyBounds,
} from './energy';
import {
  ResponseBSDGO1OutletResult, ResponseWHOGResult, ResultELECConsumeByPeriod, ResultELECConsumePerMonthLastYear,
  ResultESW10Details, ResultV2GetTimer, ResultV2SetTimer, parseEnergyResult,
  type DetailsBSDOG, type DetailsESW10, type DetailsWHOG, type ELECConsumeMonth, type ELECConsumeRecord, type TimerV2,
} from './models';

const YEARLY_METHOD = 'getELECConsumePerMonthLastYear';
const PERIOD_METHOD = 'getELECConsumeByPeriod';
const PERIOD_KEYS = ['acceptLanguage', 'accountID', 'cid', 'configModule', 'debugMode', 'timeZone', 'token',
  'userCountryCode', 'deviceId', 'configModel'] as const;
const BSDOG_PROPERTIES = ['powerSwitch_1', 'realTimeVoltage', 'realTimePower', 'electricalEnergy', 'protectionStatus',
  'voltageUpperThreshold', 'currentUpperThreshold', 'scheduleNum'];

let callNumber = 0;

/** WHOG smart plugs (Greensun, Sagewe) on bypassV2. */
export class VeSyncOutletWHOGPlug extends VeSyncOutlet {
  protected override get canFetchHistory(): boolean {
    return true;
  }

  async getDetails(): Promise<void> {
    const r = this.bypassV2Model<DetailsWHOG>('getDetails', await this.callBypassV2('getOutletStatus'), ResponseWHOGResult);
    if (!r) return this.markOffline();
    const s = this.state;
    s.deviceStatus = statusFromInt(Number(r.enabled));
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.voltage = r.voltage;
    s.power = r.power;
    s.energy = r.energy;
    s.current = r.current;
    s.voltageUpperThreshold = r.highestVoltage;
    s.protectionStatus = r.voltagePtStatus ? 'on' : 'off';
  }

  protected markOffline(): void {
    this.log.debug(`${this.deviceName}: error getting details`);
    this.state.connectionStatus = ConnectionStatus.OFFLINE;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = this.targetPower(toggle);
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { id: 0, enabled: on }))) return false;
    return this.applyPower(on);
  }

  /** Account time zone, or UTC when it is unknown. */
  protected energyTimeZone(): string {
    const tz = this.manager.timeZone;
    if (isKnownTimeZone(tz)) return tz;
    this.log.debug(`${this.deviceName}: time zone ${tz} not found, using UTC for energy history`);
    return 'UTC';
  }

  /** Window size for a week or month request. Null when there is nothing (more) to fetch. */
  protected async dailyWindow(interval: string, windows: Readonly<Record<string, number>>): Promise<number | null> {
    if (!this.supportsEnergyHistory) {
      this.noHistory();
      return null;
    }
    if (this.energyIntervals.includes(interval)) {
      if (interval === EnergyIntervals.YEAR) {
        await this.getYearlyEnergy();
        return null;
      }
      if (hasKey(windows, interval)) return windows[interval];
    }
    this.log.error(`${this.deviceName}: invalid energy history interval - ${interval}`);
    return null;
  }

  protected override async getEnergyHistory(interval: string): Promise<void> {
    const offset = await this.dailyWindow(interval, ENERGY_HISTORY_OFFSET_WHOGPLUG);
    if (offset === null) return;
    const [fromDay, toDay] = energyHistoryBounds(clock.now(), offset, this.energyTimeZone());
    const inner = this.bypassV2Result('getEnergyHistory', await this.callBypassV2('getEnergyHistory', { fromDay, toDay }));
    if (!inner) return;
    const history = parseEnergyResult(inner);
    if (!history) {
      this.markInvalid('getEnergyHistory');
      return;
    }
    // The response has no energy total; its `total` is the number of days.
    history.totalEnergy = energyHistoryTotal(history.energyInfos);
    this.storeHistory(interval, history);
  }

  /** Each month is stamped 23:59:59 UTC on its last day. A malformed month keeps the stored history. */
  override async getYearlyEnergy(): Promise<void> {
    if (!this.supportsEnergyHistory) return this.noHistory();
    const body = this.buildBypassV1({ method: YEARLY_METHOD, data: { uuid: null, subDeviceNo: 0 } });
    const [resp] = await this.manager.callApi(`/cloud/v1/outlet/${YEARLY_METHOD}`, 'post', body, bypassHeaders());
    const r = this.bypassV1Model<{ ELECConsumeList: ELECConsumeMonth[] }>('getYearlyEnergy', resp, ResultELECConsumePerMonthLastYear);
    if (!r) return;
    const history = monthlyHistory(r.ELECConsumeList);
    if ('invalidMonth' in history) {
      this.markInvalid('getYearlyEnergy', `Invalid month ${history.invalidMonth}`);
      return;
    }
    this.state.yearlyHistory = history;
  }
}

/** Thing-model smart plugs (BSDOG, WYLDR and others). */
export class VeSyncBSDOGPlug extends VeSyncOutletWHOGPlug {
  override async getDetails(): Promise<void> {
    const resp = await this.callBypassV2('getProperty', { properties: [...BSDOG_PROPERTIES] });
    const r = this.bypassV2Model<DetailsBSDOG>('getDetails', resp, ResponseBSDGO1OutletResult);
    if (!r) return this.markOffline();
    const s = this.state;
    s.deviceStatus = statusFromInt(r.powerSwitch_1);
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.voltage = r.realTimeVoltage;
    s.power = r.realTimePower;
    s.energy = r.electricalEnergy;
    s.voltageUpperThreshold = r.voltageUpperThreshold;
    s.protectionStatus = r.protectionStatus;
    s.currentUpperThreshold = r.currentUpperThreshold;
  }

  override async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = this.targetPower(toggle);
    const ok = await this.commandV2('toggleSwitch', 'setProperty', { powerSwitch_1: Number(on) }, { payloadUpdate: { subDeviceNo: 0 } });
    return ok && this.applyPower(on);
  }

  protected override async getEnergyHistory(interval: string): Promise<void> {
    const days = await this.dailyWindow(interval, ENERGY_HISTORY_DAYS_THING_MODEL);
    if (days === null) return;
    const [startTs, endTs] = thingModelEnergyBounds(clock.now(), days, this.energyTimeZone());
    const defaults = requestDefaults(this.manager);
    const terminalId: string = defaults.terminalId;
    callNumber += 1;
    const body: Json = {
      ...this.requestBody(PERIOD_KEYS),
      method: PERIOD_METHOD, startTs, endTs, subDeviceNo: 0,
      clientInfo: defaults.phoneBrand, clientType: CLIENT_TYPE, clientVersion: CLIENT_VERSION, osInfo: PHONE_OS,
      terminalId,
      traceId: `APP${String(terminalId).slice(-5, -1)}${nowSeconds()}-${String(callNumber).padStart(5, '0')}`,
    };
    const [resp] = await this.manager.callApi(`/iot/api/energy/v1/${PERIOD_METHOD}`, 'post', body, bypassHeaders());
    const r = this.bypassV1Model<{ ELECConsumeList: ELECConsumeRecord[] }>('getEnergyHistory', resp, ResultELECConsumeByPeriod);
    if (!r) return;
    this.storeHistory(interval, thingModelDailyEnergy(r.ELECConsumeList, startTs + (days - 1) * SECONDS_PER_DAY, days));
  }
}

/** Etekcity ESW10 outlet. No energy monitoring. */
export class VeSyncESW10USA extends VeSyncOutlet {
  async getDetails(): Promise<void> {
    const r = this.bypassV2Model<DetailsESW10>('getDetails', await this.callBypassV2('getSwitch', { id: 0 }), ResultESW10Details);
    if (!r) {
      // pyvesync warns here, which repeats for as long as the plug stays offline.
      this.log.debug(`${this.deviceName}: error getting details`);
      this.state.connectionStatus = ConnectionStatus.OFFLINE;
      return;
    }
    this.state.deviceStatus = statusFromBool(r.enabled);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = this.targetPower(toggle);
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { id: 0, enabled: on }))) return false;
    return this.applyPower(on);
  }

  override async getTimer(): Promise<Timer | null> {
    const r = this.bypassV2Model<{ timers: TimerV2[] | null }>('getTimer', await this.callBypassV2('getTimer'), ResultV2GetTimer);
    if (!r) return null;
    if (!r.timers || r.timers.length === 0) {
      this.state.timer = null;
      return null;
    }
    if (r.timers.length > 1) this.log.debug(`${this.deviceName}: multiple timers found, using the first`);
    const t = r.timers[0];
    this.state.timer = new Timer({ timerDuration: t.remain, id: t.id, action: t.action });
    return this.state.timer;
  }

  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    const act = this.timerAction(duration, action);
    if (act === null) return false;
    const resp = await this.callBypassV2('addTimer', { action: act, total: duration });
    const r = this.bypassV2Model<{ id: number }>('setTimer', resp, ResultV2SetTimer);
    if (!r) return false;
    this.state.timer = new Timer({ timerDuration: duration, action: act, id: r.id });
    return true;
  }

  override async clearTimer(): Promise<boolean> {
    const timer = this.state.timer;
    if (!timer) return this.noTimer();
    if (timer.timeRemaining !== 0 && !(await this.commandV2('clearTimer', 'delTimer', { id: timer.id }))) return false;
    this.state.timer = null;
    return true;
  }
}
