import {
  ConnectionStatus, DeviceStatus, PurifierAqiLightMode, PurifierHealthProtectProfile, PurifierModes,
  PurifierQuietPeriodMode, statusFromBool, statusFromInt,
} from '../../core/const';
import { bumpLevel, isNil, type Json } from '../../core/util';
import { PurifierElevaResult, type ElevaStatus } from './ext-models';
import {
  SHARED_CAPABILITIES, VeSyncAirTimerV2, enumName, enumNames, enumValue, fanLevelFromStatus, flagToInt,
  resolveEnum,
} from './ext-timer';

const SECONDS_PER_DAY = 86400;

const optionalBool = (value: number | null): boolean | null => (value === null ? null : Boolean(value));
const isTimeOfDay = (t: unknown): boolean => typeof t === 'number' && Number.isInteger(t) && t >= 0 && t < SECONDS_PER_DAY;

type HealthProtectField = 'group' | 'standbyGuardSwitch' | 'manualGuardSwitch' | 'sleepGuardSwitch';

/**
 * Levoit Core 300S MaxAQ / Eleva 300X (LAP-C341S), and the base of the Eleva 500X.
 *
 * Fan level 4 is the app's Turbo. The status can lag about 3 minutes behind a change, so commands are
 * sent even when `state` already shows the requested value. Health Protect settings travel together in
 * one request: call `update()` before the first change, then make back-to-back changes without an
 * `update()` in between.
 */
export class VeSyncAirEleva extends VeSyncAirTimerV2 {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, ...SHARED_CAPABILITIES, pm1: true, pm10: true, quietPeriod: true };
  }

  override async getDetails(): Promise<void> {
    const model = this.bypassV2Model<ElevaStatus>('getDetails', await this.callBypassV2('getPurifierStatus'), PurifierElevaResult);
    if (model) this.setState(model);
  }

  protected override setState(details: Json): void {
    const d = details as ElevaStatus;
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = statusFromInt(d.powerSwitch);
    s.mode = d.workMode;
    s.fanLevel = fanLevelFromStatus(d.fanSpeedLevel);
    s.fanSetLevel = d.manualSpeedLevel;
    s.airQualityLevel = d.AQLevel;
    s.pm25 = d.PM25;
    s.pm1 = d.PM1;
    s.pm10 = d.PM10;
    s.aqPercent = d.AQI;
    s.voc = d.VOC;
    s.no2 = d.NO2;
    s.filterLife = d.filterLifePercent;
    s.filterRemainDay = d.filterRemainDay;
    s.carbonFilterLife = d.carbonFilterLifePercent;
    s.preFilterLife = d.preFilterLifePercent;
    s.displaySetStatus = statusFromInt(d.screenSwitch);
    s.displayStatus = statusFromInt(d.screenState);
    s.childLock = Boolean(d.childLockSwitch);
    s.lightDetectionSwitch = statusFromInt(d.lightDetectionSwitch);
    s.lightDetectionStatus = statusFromInt(d.environmentLightState);
    if (d.autoPreference !== null) s.autoPreferenceType = d.autoPreference.autoPreferenceType;

    s.aqiLightMode = enumName(PurifierAqiLightMode, d.aqiLightMode);
    s.healthProtectProfile = enumName(PurifierHealthProtectProfile, d.group);
    s.adaptiveStart = optionalBool(d.standbyGuardSwitch);
    s.dynamicManual = optionalBool(d.manualGuardSwitch);
    s.dynamicSleep = optionalBool(d.sleepGuardSwitch);
    const quiet = d.quietPeriod;
    s.quietPeriodSwitch = quiet === null ? null : Boolean(quiet.quietPeriodSwitch);
    s.quietPeriodMode = quiet === null ? null : enumName(PurifierQuietPeriodMode, quiet.modeIdx);
    s.quietPeriodStart = quiet === null ? null : quiet.startTime;
    s.quietPeriodEnd = quiet === null ? null : quiet.endTime;

    this.setTimerFromStatus(d.timerRemain);
  }

  override async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { powerSwitch: flagToInt(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** 'manual' is sent as a work mode, and the device resumes `state.fanSetLevel`. */
  override async setMode(mode: string | number): Promise<boolean> {
    const resolved = this.resolveMode(mode);
    if (resolved === null) return this.invalid(`Invalid purifier mode used - ${mode}`);
    if (resolved !== PurifierModes.MANUAL) return super.setMode(resolved);

    if (!(await this.commandV2('setMode', 'setPurifierMode', { workMode: resolved }))) return false;
    this.state.mode = resolved;
    if (!isNil(this.state.fanSetLevel)) this.state.fanLevel = this.state.fanSetLevel;
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** With no argument, steps up from `state.fanSetLevel`, wrapping to the lowest level. */
  override async setFanSpeed(speed?: number | null): Promise<boolean> {
    return super.setFanSpeed(speed ?? bumpLevel(this.state.fanSetLevel, this.fanLevels));
  }

  /** Set the highest fan level, which the app labels Turbo. `state.mode` reads 'manual' afterwards. */
  override async setTurboMode(): Promise<boolean> {
    return this.setFanSpeed(this.fanLevels[this.fanLevels.length - 1]);
  }

  override async toggleDisplay(mode: boolean): Promise<boolean> {
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', { screenSwitch: flagToInt(mode) }))) return false;
    this.state.displaySetStatus = statusFromBool(mode);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  override async toggleLightDetection(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.lightDetectionSwitch !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleLightDetection', 'setLightDetection', { lightDetectionSwitch: flagToInt(on) }))) return false;
    this.state.lightDetectionSwitch = statusFromBool(on);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Set the light ring brightness: 'bright' or 'dim', or a `PurifierAqiLightMode` value. */
  override async setAqiLightMode(mode: string | number): Promise<boolean> {
    const level = resolveEnum(PurifierAqiLightMode, mode);
    if (level === null) return this.invalid(`${mode} is not a valid AQI light mode - valid modes are ${enumNames(PurifierAqiLightMode)}`);
    if (!(await this.commandV2('setAqiLightMode', 'setAqiLight', { mode: level }))) return false;
    this.state.aqiLightMode = enumName(PurifierAqiLightMode, level);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Not supported: no app request to reset the filter is known. */
  override async resetFilter(): Promise<boolean> {
    return this.unsupported('resetFilter');
  }

  /** Send all four Health Protect settings with one changed. An unreported profile is sent as Daily Comfort. */
  private async sendHealthProtect(field: HealthProtectField, value: number): Promise<boolean> {
    const s = this.state;
    if (isNil(s.adaptiveStart) || isNil(s.dynamicManual) || isNil(s.dynamicSleep)) {
      return this.invalid('Health protect settings unknown, run update() first');
    }
    let group: number | null = PurifierHealthProtectProfile.DAILY_COMFORT;
    if (isNil(s.healthProtectProfile)) {
      this.log.debug(`${this.deviceName}: Health protect profile not reported or not recognised, sending daily_comfort`);
    } else {
      group = enumValue(PurifierHealthProtectProfile, s.healthProtectProfile);
      if (group === null) return this.invalid(`Unknown health protect profile ${s.healthProtectProfile}`);
    }
    const data: Record<HealthProtectField, number> = {
      group,
      standbyGuardSwitch: flagToInt(s.adaptiveStart),
      manualGuardSwitch: flagToInt(s.dynamicManual),
      sleepGuardSwitch: flagToInt(s.dynamicSleep),
    };
    data[field] = value;
    if (!(await this.commandV2('setHealthProtect', 'setHealthProtect', data))) return false;
    s.healthProtectProfile = enumName(PurifierHealthProtectProfile, data.group);
    s.adaptiveStart = Boolean(data.standbyGuardSwitch);
    s.dynamicManual = Boolean(data.manualGuardSwitch);
    s.dynamicSleep = Boolean(data.sleepGuardSwitch);
    s.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** 'daily_comfort', 'focused_care' or 'advanced_care', or a `PurifierHealthProtectProfile` value. */
  override async setHealthProtectProfile(profile: string | number): Promise<boolean> {
    const level = resolveEnum(PurifierHealthProtectProfile, profile);
    if (level === null) {
      return this.invalid(`${profile} is not a valid health protect profile - valid profiles are ${enumNames(PurifierHealthProtectProfile)}`);
    }
    return this.sendHealthProtect('group', level);
  }

  override async toggleAdaptiveStart(toggle?: boolean | null): Promise<boolean> {
    return this.sendHealthProtect('standbyGuardSwitch', flagToInt(toggle ?? !this.state.adaptiveStart));
  }

  override async toggleDynamicManual(toggle?: boolean | null): Promise<boolean> {
    return this.sendHealthProtect('manualGuardSwitch', flagToInt(toggle ?? !this.state.dynamicManual));
  }

  override async toggleDynamicSleep(toggle?: boolean | null): Promise<boolean> {
    return this.sendHealthProtect('sleepGuardSwitch', flagToInt(toggle ?? !this.state.dynamicSleep));
  }

  /** Turn the Quiet Period on or off, keeping the reported mode. Call `update()` first. */
  override async toggleQuietPeriod(toggle?: boolean | null): Promise<boolean> {
    const mode = this.state.quietPeriodMode;
    if (isNil(mode)) {
      return this.invalid(isNil(this.state.quietPeriodSwitch)
        ? 'Quiet period not reported, run update() first'
        : 'Quiet period mode not recognised, nothing sent');
    }
    const modeIdx = enumValue(PurifierQuietPeriodMode, mode);
    if (modeIdx === null) return this.invalid('Quiet period mode not recognised, nothing sent');
    const on = toggle ?? !this.state.quietPeriodSwitch;
    if (!(await this.commandV2('toggleQuietPeriod', 'setQuietPeriod', { quietPeriodSwitch: flagToInt(on), modeIdx }))) return false;
    this.state.quietPeriodSwitch = on;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}

/** Levoit Eleva 500X (LAP-C511S). Adds VOC and NO2 readings and control of the Quiet Period mode and window. */
export class VeSyncAirEleva500 extends VeSyncAirEleva {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, voc: true, no2: true, quietPeriodMode: true };
  }

  /** 'light_control' or 'customized', or a `PurifierQuietPeriodMode` value. */
  override async setQuietPeriodMode(mode: string | number): Promise<boolean> {
    const value = resolveEnum(PurifierQuietPeriodMode, mode);
    if (value === null) {
      return this.invalid(`${mode} is not a valid quiet period mode - valid modes are ${enumNames(PurifierQuietPeriodMode)}`);
    }
    return this.sendQuietPeriod({ mode: value });
  }

  /** Set the Customized window in seconds since midnight (0 to 86399). */
  override async setQuietPeriodTimes(start: number, end: number): Promise<boolean> {
    if (!isTimeOfDay(start) || !isTimeOfDay(end)) {
      return this.invalid(`Quiet period times must be seconds since midnight, 0 to ${SECONDS_PER_DAY - 1} - got start ${start}, end ${end}`);
    }
    return this.sendQuietPeriod({ start, end });
  }

  /** Send the full Quiet Period body; values not given come from `state`. */
  private async sendQuietPeriod(change: { mode?: number; start?: number; end?: number }): Promise<boolean> {
    const s = this.state;
    if (isNil(s.quietPeriodSwitch)) return this.invalid('Quiet period not reported, run update() first');
    const mode = change.mode ?? enumValue(PurifierQuietPeriodMode, s.quietPeriodMode);
    if (mode === null) return this.invalid('Quiet period mode not recognised, set it with setQuietPeriodMode()');
    const start = change.start ?? s.quietPeriodStart;
    const end = change.end ?? s.quietPeriodEnd;
    if (isNil(start) || isNil(end)) return this.invalid('Quiet period times not reported, set them with setQuietPeriodTimes()');
    const data = { quietPeriodSwitch: flagToInt(s.quietPeriodSwitch), modeIdx: mode, startTime: start, endTime: end };
    if (!(await this.commandV2('setQuietPeriod', 'setQuietPeriod', data))) return false;
    s.quietPeriodMode = enumName(PurifierQuietPeriodMode, mode);
    s.quietPeriodStart = start;
    s.quietPeriodEnd = end;
    s.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}
