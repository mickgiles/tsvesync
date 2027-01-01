import {
  ConnectionStatus, DeviceStatus, PurifierAutoCleanState, PurifierAutoModeTypes, PurifierModes, PurifierScreenOnType,
  statusFromBool, statusFromInt,
} from '../../core/const';
import { isNil, type Json } from '../../core/util';
import { PurifierVitalPetProResult, type VitalPetStatus } from './ext-models';
import { SHARED_CAPABILITIES, VeSyncAirTimerV2, fanLevelFromStatus, flagToInt, matchIgnoreCase } from './ext-timer';

/**
 * Levoit Vital Pet (LAP-P201S), and the base of the Vital Pet Pro.
 *
 * Auto mode is one of the three work modes in `autoModeTypes`. In any of them `state.mode` is 'auto'
 * and `state.autoModeType` holds the work mode. `state.buzzerStatus` is 'on' while the button beep is on.
 * Turning the display on and changing the child lock re-send settings from the last status,
 * so call `update()` first.
 */
export class VeSyncAirVitalPet extends VeSyncAirTimerV2 {
  /** Auto mode type sent for 'auto' when none is known (the VeSync app default). */
  static readonly DEFAULT_AUTO_MODE_TYPE: string = PurifierAutoModeTypes.ODOR_SHIELD_BALANCED;

  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, ...SHARED_CAPABILITIES, voc: true, autoModeType: true };
  }

  override async getDetails(): Promise<void> {
    const model = this.bypassV2Model<VitalPetStatus>('getDetails', await this.callBypassV2('getPurifierStatus'), PurifierVitalPetProResult);
    if (model) this.setState(model);
  }

  protected override setState(details: Json): void {
    const d = details as VitalPetStatus;
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = statusFromInt(d.powerSwitch);
    // Other modes keep the last known auto mode type, so setAutoMode() can return to it.
    if (this.autoModeTypes.includes(d.workMode)) {
      s.mode = PurifierModes.AUTO;
      s.autoModeType = d.workMode;
    } else {
      s.mode = d.workMode;
    }
    s.fanLevel = fanLevelFromStatus(d.fanSpeedLevel);
    s.fanSetLevel = d.manualSpeedLevel;
    s.airQualityLevel = d.AQLevel;
    s.pm25 = d.PM25;
    s.voc = d.VOC;
    s.filterLife = d.filterLifePercent;
    s.filterRemainDay = d.filterRemainDay;
    if (d.filterOpenState !== null) s.filterOpenState = Boolean(d.filterOpenState);
    s.displaySetStatus = statusFromInt(d.screenSwitch);
    s.displayStatus = statusFromInt(d.screenState);
    if (d.screenPreference !== null) {
      s.displayOnType = d.screenPreference.screenOnType;
      s.displayStartTime = d.screenPreference.screenStartTime;
      s.displayEndTime = d.screenPreference.screenEndTime;
    }
    s.childLock = Boolean(d.childLockSwitch);
    if (d.childLockPreference !== null) {
      s.childLockAutoSwitch = d.childLockPreference.childLockAutoSwitch;
      s.childLockAutoTime = d.childLockPreference.childLockAutoSwitchTime;
    }
    // buzzerSwitch is the app's Mute switch: 1 is muted, 0 beeps.
    if (d.buzzerSwitch !== null) s.buzzerStatus = statusFromBool(!d.buzzerSwitch);
    if (d.autoCleanPreference !== null) {
      s.autoCleanStatus = Boolean(d.autoCleanPreference.autoCleanState);
      s.autoCleanRemaining = d.autoCleanPreference.autoCleanRemainTime;
      s.autoCleanTotal = d.autoCleanPreference.autoCleanTotalTime;
    }
    this.setTimerFromStatus(d.timerRemain);
  }

  /**
   * 'auto' sends the last known auto mode type, or 'odorShieldBalanced'.
   * 'manual' sends the last manual speed, or the lowest level when none is known.
   */
  override async setMode(mode: string | number): Promise<boolean> {
    const resolved = this.resolveMode(mode);
    if (resolved === null) return this.invalid(`Invalid purifier mode used - ${mode}`);
    if (resolved === PurifierModes.AUTO) {
      return this.setAutoModeType(this.state.autoModeType || VeSyncAirVitalPet.DEFAULT_AUTO_MODE_TYPE);
    }
    if (resolved === PurifierModes.MANUAL) {
      // The reported fanLevel can be 0 while running in Auto.
      return this.setFanSpeed(this.state.fanSetLevel || this.fanLevels[0]);
    }
    return super.setMode(resolved);
  }

  /** Select one of `autoModeTypes` (case-insensitive) and switch to auto mode. */
  override async setAutoModeType(autoModeType: string): Promise<boolean> {
    const resolved = matchIgnoreCase(this.autoModeTypes, autoModeType);
    if (resolved === null) {
      return this.invalid(`${autoModeType} is not a valid auto mode type - valid types are ${this.autoModeTypes.join(', ')}`);
    }
    if (!(await this.commandV2('setAutoModeType', 'setPurifierMode', { workMode: resolved }))) return false;
    this.state.mode = PurifierModes.AUTO;
    this.state.autoModeType = resolved;
    this.state.deviceStatus = DeviceStatus.ON;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Turning the display on re-sends its on-mode and daily window from the last status. */
  override async toggleDisplay(mode: boolean): Promise<boolean> {
    const { displayOnType, displayStartTime, displayEndTime } = this.state;
    let data: Json;
    if (!mode) {
      data = { screenSwitch: 0 };
    } else if (isNil(displayOnType)) {
      return this.invalid('Display settings unknown, run update() first');
    } else if (displayOnType === PurifierScreenOnType.SCHEDULED) {
      if (isNil(displayStartTime) || isNil(displayEndTime)) return this.invalid('Display schedule unknown, run update() first');
      data = {
        screenEndTime: displayEndTime,
        screenOnType: PurifierScreenOnType.SCHEDULED,
        screenStartTime: displayStartTime,
        screenSwitch: 1,
      };
    } else {
      data = { screenOnType: displayOnType, screenSwitch: 1 };
    }
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', data))) return false;
    this.state.displaySetStatus = statusFromBool(mode);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Re-sends the auto child lock settings from the last status. */
  override async toggleChildLock(toggle?: boolean | null): Promise<boolean> {
    const { childLockAutoSwitch, childLockAutoTime } = this.state;
    if (isNil(childLockAutoSwitch) || isNil(childLockAutoTime)) {
      return this.invalid('Child lock settings unknown, run update() first');
    }
    const on = toggle ?? !this.state.childLock;
    const data = { childLockAutoSwitch, childLockAutoSwitchTime: childLockAutoTime, childLockSwitch: flagToInt(on) };
    if (!(await this.commandV2('toggleChildLock', 'setChildLock', data))) return false;
    this.state.childLock = on;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Turn the button beep on or off. The wire value is inverted: `buzzerSwitch` 1 mutes. */
  override async toggleBuzzer(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.buzzerStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleBuzzer', 'setBuzzer', { buzzerSwitch: flagToInt(!on) }))) return false;
    this.state.buzzerStatus = statusFromBool(on);
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /** Not supported: these purifiers have no light sensor. */
  override async toggleLightDetection(_toggle?: boolean | null): Promise<boolean> {
    return this.unsupported('toggleLightDetection');
  }

  /** Not supported: no app request to reset the filter is known. */
  override async resetFilter(): Promise<boolean> {
    return this.unsupported('resetFilter');
  }
}

/** Levoit Vital Pet Pro (LAP-P501S). Adds pre-filter self-cleaning. */
export class VeSyncAirVitalPetPro extends VeSyncAirVitalPet {
  /** Start or stop a self-cleaning run. */
  override async toggleAutoClean(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.state.autoCleanStatus;
    const autoCleanState = on ? PurifierAutoCleanState.START : PurifierAutoCleanState.STOP;
    if (!(await this.commandV2('toggleAutoClean', 'setAutoClean', { autoCleanState }))) return false;
    this.state.autoCleanStatus = on;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}
