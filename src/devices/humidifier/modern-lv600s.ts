import { DEFAULT_TIMER_ID, DeviceStatus } from '../../core/const';
import { Timer } from '../../core/timer';
import { ModernHumidifier, NO_CAPABILITIES, flag } from './modern-common';
import { LV600SResult, ResultV2GetTimerV2, ResultV2SetTimer, type LV600SStatus, type TimerV2List } from './modern-models';

/** Levoit LV600S (LUH-A603S) with warm mist and V2 timers. The older LUH-A602S uses another driver. */
export class VeSyncLV600S extends ModernHumidifier {
  override get capabilities(): Readonly<Record<string, boolean>> {
    // The status reports auto-stop fields, but this model has no auto-stop control.
    return { ...super.capabilities, ...NO_CAPABILITIES, display: true, warmMist: this.supportsWarmMist, timer: true };
  }

  override async getDetails(): Promise<void> {
    const r = await this.readStatus<LV600SStatus>(LV600SResult);
    if (!r) return;
    this.applyCommonStatus(r);
    this.state.warmMistEnabled = r.warmPower;
    this.state.warmMistLevel = r.warmLevel;
    this.applyStatusTimer(r.timerRemain);
  }

  /** Set the warm mist level: 0 is off, 1-3 are warm levels. */
  override async setWarmLevel(warmLevel: number): Promise<boolean> {
    if (!this.supportsWarmMist) return this.unsupported('setWarmLevel');
    if (!this.warmMistLevels.includes(warmLevel)) {
      return this.invalid(`Warm mist level must be one of ${this.warmMistLevels.join(', ')}`);
    }
    const data = { levelIdx: 0, levelType: 'warm', mistLevel: 0, warmLevel };
    if (!(await this.commandV2('setWarmLevel', 'setLevel', data))) return false;
    this.state.warmMistLevel = warmLevel;
    this.state.warmMistEnabled = warmLevel > 0;
    return true;
  }

  override async getTimer(): Promise<Timer | null> {
    const r = this.bypassV2Model<TimerV2List>('getTimer', await this.callBypassV2('getTimerV2', {}), ResultV2GetTimerV2);
    if (!r) return null;
    if (r.timers.length === 0) {
      this.log.debug(`${this.deviceName}: No timers found`);
      return null;
    }
    const t = r.timers[0];
    const action = t.startAct.length > 0 && t.startAct[0].act === 1 ? DeviceStatus.ON : DeviceStatus.OFF;
    this.state.timer = new Timer({ timerDuration: t.total, action, id: t.id, remaining: t.remain });
    return this.state.timer;
  }

  /** Cancel the known timer, or timer 1 when none is known. */
  override async clearTimer(): Promise<boolean> {
    const id = this.state.timer ? this.state.timer.id : DEFAULT_TIMER_ID;
    if (!(await this.commandV2('clearTimer', 'delTimerV2', { id }))) return false;
    this.state.timer = null;
    return true;
  }

  /**
   * Start a countdown of `duration` seconds. `action` defaults to the opposite of the current power state.
   * As in pyvesync, any action other than 'on' is sent as off.
   */
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, action)) return false;
    const act = action ?? (this.state.deviceStatus === DeviceStatus.ON ? DeviceStatus.OFF : DeviceStatus.ON);
    const data = { startAct: [{ type: 'powerSwitch', num: 0, act: flag(act === DeviceStatus.ON) }], total: duration };
    const r = this.bypassV2Model<{ id: number }>('setTimer', await this.callBypassV2('addTimerV2', data), ResultV2SetTimer);
    if (!r) return false;
    this.state.timer = new Timer({ timerDuration: duration, action: act, id: r.id, remaining: duration });
    return true;
  }
}
