import { DeviceStatus, dryingModeFromInt, statusFromBool, statusFromInt } from '../../core/const';
import { Timer } from '../../core/timer';
import { hasKey, inRange, truthy, type Schema } from '../../core/util';
import { VeSyncHumidifier } from './base';
import type { CommonStatus, EvaporativeStatus } from './modern-models';

/** Wire value of an on/off flag. */
export const flag = (on: boolean): number => (on ? 1 : 0);

/** Library mode for a reported `workMode`. The last match wins, as in pyvesync's reverse map. */
function modeFromWire(modes: Record<string, string>, workMode: string): string | null {
  let mode: string | null = null;
  for (const [key, wire] of Object.entries(modes)) if (wire === workMode) mode = key;
  return mode;
}

/** Every humidifier capability, all off. Drivers turn on the ones they have. */
export const NO_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze({
  timer: false,
  display: false,
  childLock: false,
  autoStop: false,
  warmMist: false,
  nightlight: false,
  nightlightBrightness: false,
  rgbNightlight: false,
  dryingMode: false,
  filterLife: false,
  temperature: false,
});

/**
 * Commands shared by the humidifiers that use the camelCase protocol (`powerSwitch`, `workMode`, ...).
 * pyvesync repeats these in each class; this internal layer only removes the repetition.
 * `processResponse()` already marks the device online after every successful response.
 */
export abstract class ModernHumidifier extends VeSyncHumidifier {
  protected async readStatus<R extends CommonStatus>(schema: Schema): Promise<R | null> {
    return this.bypassV2Model<R>('getDetails', await this.callBypassV2('getHumidifierStatus'), schema);
  }

  protected applyCommonStatus(r: CommonStatus, displaySet: number = r.screenSwitch): void {
    const s = this.state;
    s.deviceStatus = statusFromInt(r.powerSwitch);
    s.mode = modeFromWire(this.mistModes, r.workMode);
    if (s.mode === null) this.log.warn(`${this.deviceName}: Unknown mist mode received: ${r.workMode}`);
    s.autoTargetHumidity = r.targetHumidity;
    s.humidity = r.humidity;
    s.mistLevel = r.mistLevel;
    s.mistVirtualLevel = r.virtualLevel;
    s.waterLacks = truthy(r.waterLacksState);
    s.waterTankLifted = truthy(r.waterTankLifted);
    s.automaticStopConfig = truthy(r.autoStopSwitch);
    s.autoStopTargetReached = truthy(r.autoStopState);
    s.displaySetStatus = statusFromInt(displaySet);
    s.displayStatus = statusFromInt(r.screenState);
  }

  /** Mirror a running countdown reported in the status. A zero leaves the known timer alone, as in pyvesync. */
  protected applyStatusTimer(timerRemain: number): void {
    if (timerRemain > 0) {
      this.state.timer = new Timer({ timerDuration: timerRemain, action: statusFromBool(this.state.deviceStatus !== DeviceStatus.ON) });
    }
  }

  override async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.deviceStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { powerSwitch: flag(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }

  /** Change mode. The device turns on when it accepts the change. */
  override async setMode(mode: string): Promise<boolean> {
    if (!hasKey(this.mistModes, mode)) {
      return this.invalid(`Invalid humidity mode ${mode}; expected one of ${Object.keys(this.mistModes).join(', ')}`);
    }
    if (!(await this.commandV2('setMode', 'setHumidityMode', { workMode: this.mistModes[mode] }))) return false;
    this.state.mode = mode;
    this.state.deviceStatus = DeviceStatus.ON;
    return true;
  }

  override async setHumidity(humidity: number): Promise<boolean> {
    const [min, max] = this.targetMinmax;
    if (!inRange(humidity, min, max)) return this.invalid(`Humidity value must be set between ${min} and ${max}`);
    if (!(await this.commandV2('setHumidity', 'setTargetHumidity', { targetHumidity: humidity }))) return false;
    this.state.autoTargetHumidity = humidity;
    return true;
  }

  override async setMistLevel(level: number): Promise<boolean> {
    if (!this.mistLevels.includes(level)) {
      return this.invalid(`Humidifier mist level must be one of ${this.mistLevels.join(', ')}`);
    }
    if (!(await this.commandV2('setMistLevel', 'setVirtualLevel', { levelIdx: 0, virtualLevel: level, levelType: 'mist' }))) return false;
    this._recordMistLevel(level);
    return true;
  }

  override async toggleDisplay(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.displaySetStatus !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleDisplay', 'setDisplay', { screenSwitch: flag(on) }))) return false;
    // pyvesync leaves `displayStatus` stale on the Superior 6000S, where both fields share one source.
    this.state.displaySetStatus = statusFromBool(on);
    this.state.displayStatus = statusFromBool(on);
    return true;
  }
}

/** Adds the auto-stop, child lock and drying controls of the evaporative models. */
export abstract class EvaporativeHumidifier extends ModernHumidifier {
  protected applyEvaporativeStatus(r: EvaporativeStatus, displaySet: number = r.screenSwitch): void {
    this.applyCommonStatus(r, displaySet);
    const s = this.state;
    s.autoPreference = r.autoPreference;
    s.filterLife = r.filterLifePercent;
    s.childLock = truthy(r.childLockSwitch);
    s.temperature = r.temperature / 10; // Degrees Fahrenheit.
    const d = r.dryingMode;
    if (d !== null) {
      s.dryingModeStatus = dryingModeFromInt(d.dryingState);
      s.dryingModeAutoSwitch = statusFromInt(d.autoDryingSwitch);
      s.dryingModeLevel = d.dryingLevel;
      s.dryingModeTimeRemain = d.dryingRemain;
    }
  }

  override async toggleAutomaticStop(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? this.state.automaticStopConfig !== true;
    if (!(await this.commandV2('toggleAutomaticStop', 'setAutoStopSwitch', { autoStopSwitch: flag(on) }))) return false;
    this.state.automaticStopConfig = on;
    return true;
  }

  override async toggleChildLock(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.state.childLock;
    if (!(await this.commandV2('toggleChildLock', 'setChildLock', { childLockSwitch: flag(on) }))) return false;
    this.state.childLock = on;
    return true;
  }

  /** Enable or disable drying the filters after the humidifier turns off. With no argument, flips the setting. */
  override async toggleDryingMode(toggle?: boolean | null): Promise<boolean> {
    // pyvesync reads `drying_mode_status` (whether a drying run is active) here, so repeated calls never alternate.
    const on = toggle ?? this.state.dryingModeAutoSwitch !== DeviceStatus.ON;
    if (!(await this.commandV2('toggleDryingMode', 'setDryingMode', { autoDryingSwitch: flag(on) }))) return false;
    this.state.dryingModeAutoSwitch = statusFromBool(on);
    return true;
  }
}
