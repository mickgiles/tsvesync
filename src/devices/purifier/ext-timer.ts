import { ConnectionStatus, DEFAULT_TIMER_ID, DeviceStatus, statusFromInt, statusToInt } from '../../core/const';
import { Timer } from '../../core/timer';
import { hasKey, isDict, isNil, parseModel } from '../../core/util';
import { ResultV2AddTimerV2, ResultV2GetTimerV2, type TimerV2Item } from './ext-models';
import { VeSyncAirBaseV2 } from './v2';

/** Find the entry matching `value` ignoring case, keeping the entry's spelling. */
export function matchIgnoreCase(options: readonly string[], value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const wanted = value.toLowerCase();
  return options.find((o) => o.toLowerCase() === wanted) ?? null;
}

/** Python `int()` of a boolean flag. */
export const flagToInt = (value: unknown): number => (value ? 1 : 0);

/** `fanSpeedLevel` 255 means the fan is idle. */
export const fanLevelFromStatus = (level: number): number => (level === 255 ? 0 : level);

type IntEnum = Readonly<Record<string, number>>;

/** Lowercase member name for an enum value, or null when absent or unknown. */
export function enumName(members: IntEnum, value: number | null | undefined): string | null {
  if (isNil(value)) return null;
  const name = Object.keys(members).find((k) => members[k] === value);
  return name === undefined ? null : name.toLowerCase();
}

/** Enum value for a member name, ignoring case. */
export function enumValue(members: IntEnum, name: unknown): number | null {
  if (typeof name !== 'string') return null;
  const key = name.toUpperCase();
  return hasKey(members, key) ? members[key] : null;
}

/** Enum value for a member name (ignoring case) or a valid member value. */
export function resolveEnum(members: IntEnum, input: unknown): number | null {
  if (typeof input === 'number') return Object.values(members).includes(input) ? input : null;
  return enumValue(members, input);
}

export const enumNames = (members: IntEnum): string => Object.keys(members).map((k) => k.toLowerCase()).join(', ');

/** Capabilities shared by the Vital Pet and Eleva families; each driver adds its own. */
export const SHARED_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze({
  pm25: true,
  pm1: false,
  pm10: false,
  voc: false,
  no2: false,
  co2: false,
  filterLife: true,
  childLock: true,
  display: true,
  autoPreference: false,
  autoModeType: false,
  quietPeriod: false,
  quietPeriodMode: false,
  resetFilter: false,
  timer: true,
});

/**
 * VeSyncAirBaseV2 with the app's version 2 countdown timer (`getTimerV2`, `addTimerV2`, `delTimerV2`).
 * Only the off action is supported. Subclasses feed the status `timerRemain` to `setTimerFromStatus()`.
 */
export class VeSyncAirTimerV2 extends VeSyncAirBaseV2 {
  /** Update `state.timer` from the status `timerRemain` seconds. */
  protected setTimerFromStatus(timerRemain: number): void {
    if (timerRemain <= 0) {
      this.state.timer = null;
      return;
    }
    const current = this.state.timer;
    this.state.timer = isNil(current)
      ? new Timer({ timerDuration: timerRemain, action: DeviceStatus.OFF, id: DEFAULT_TIMER_ID })
      : new Timer({ timerDuration: current.timerDuration, action: current.action, id: current.id, remaining: timerRemain });
    this.state.timer.updateTs();
  }

  override async getTimer(): Promise<Timer | null> {
    const model = this.bypassV2Model<{ timers: TimerV2Item[] }>('getTimer', await this.callBypassV2('getTimerV2', {}), ResultV2GetTimerV2);
    if (!model) return null;
    if (model.timers.length === 0) {
      this.log.debug(`${this.deviceName}: No timers found`);
      this.state.timer = null;
      return null;
    }
    const timer = model.timers[0];
    const action = timer.startAct.length > 0 ? statusFromInt(timer.startAct[0].act) : DeviceStatus.OFF;
    this.state.timer = new Timer({ timerDuration: timer.total, action, id: timer.id, remaining: timer.remain });
    this.state.timer.updateTs();
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return this.state.timer;
  }

  /**
   * Set a timer that turns the purifier off after `duration` seconds, replacing any running timer.
   * Only the 'off' action (the default) is supported. The length is not checked.
   */
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    if (!this.validTimerArgs(duration, action)) return false;
    if (!isNil(action) && action !== DeviceStatus.OFF) return this.invalid('Only an "off" timer is supported for this device');
    const data = { startAct: [{ type: 'powerSwitch', num: 0, act: statusToInt(DeviceStatus.OFF) }], total: duration };
    const resp = this.processResponse('setTimer', await this.callBypassV2('addTimerV2', data));
    if (!resp) return false;

    // The command succeeded even when no usable id comes back, so keep `lastResponse` as a success.
    const outer: unknown = resp.result;
    const inner: unknown = isDict(outer) ? outer.result : null;
    const model = isDict(inner) ? parseModel<{ id: number | null }>(ResultV2AddTimerV2, inner) : null;
    this.state.timer = new Timer({ timerDuration: duration, action: DeviceStatus.OFF, id: model?.id ?? DEFAULT_TIMER_ID });
    this.state.timer.updateTs();
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }

  /**
   * Cancel the running timer by its known id, or id 1 when none is known.
   * Call `getTimer()` first to cancel a timer that was set elsewhere.
   */
  override async clearTimer(): Promise<boolean> {
    const id = isNil(this.state.timer) ? DEFAULT_TIMER_ID : this.state.timer.id;
    if (!(await this.commandV2('clearTimer', 'delTimerV2', { id }))) return false;
    this.state.timer = null;
    this.state.connectionStatus = ConnectionStatus.ONLINE;
    return true;
  }
}
