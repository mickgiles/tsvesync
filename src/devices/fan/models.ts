import { opt, type Schema } from '../../core/util';
import type { OscillationCoordinates, OscillationRange } from './base';

// Response schemas mirroring pyvesync's fan_models.py and the timer models in bypass_models.py.

export interface FanTowerSleepPreferences {
  sleepPreferenceType: string;
  oscillationSwitch: number;
  fallAsleepRemain: number;
  autoChangeFanLevelSwitch: number;
}
const TowerSleepSchema: Schema = {
  sleepPreferenceType: 'str', oscillationSwitch: 'int', fallAsleepRemain: 'int', autoChangeFanLevelSwitch: 'int',
};

export interface FanPedestalSleepPreferences {
  sleepPreferenceType: string;
  oscillationState: number;
  fallAsleepRemain: number;
  initFanSpeedLevel: number;
}
const PedestalSleepSchema: Schema = {
  sleepPreferenceType: 'str', oscillationState: 'int', fallAsleepRemain: 'int', initFanSpeedLevel: 'int',
};

const CoordinatesSchema: Schema = { yaw: 'int', pitch: 'int' };
const RangeSchema: Schema = { left: 'int', right: 'int', top: 'int', bottom: 'int' };

export interface TowerFanResult {
  powerSwitch: number;
  workMode: string;
  manualSpeedLevel: number;
  fanSpeedLevel: number;
  screenState: number;
  screenSwitch: number;
  oscillationSwitch: number;
  oscillationState: number;
  muteSwitch: number;
  muteState: number;
  timerRemain: number;
  temperature: number;
  errorCode: number;
  scheduleCount: number;
  displayingType: number | null;
  sleepPreference: FanTowerSleepPreferences | null;
}
export const TowerFanResultSchema: Schema = {
  powerSwitch: 'int', workMode: 'str', manualSpeedLevel: 'int', fanSpeedLevel: 'int', screenState: 'int',
  screenSwitch: 'int', oscillationSwitch: 'int', oscillationState: 'int', muteSwitch: 'int', muteState: 'int',
  timerRemain: 'int', temperature: 'int', errorCode: 'int', scheduleCount: 'int',
  displayingType: opt('int'), sleepPreference: opt(TowerSleepSchema),
};

export interface PedestalFanResult {
  powerSwitch: number;
  workMode: string;
  fanSpeedLevel: number;
  temperature: number;
  muteSwitch: number;
  muteState: number;
  screenState: number;
  screenSwitch: number;
  horizontalOscillationState: number;
  verticalOscillationState: number;
  childLock: number;
  errorCode: number;
  oscillationCoordinate: OscillationCoordinates | null;
  oscillationRange: OscillationRange | null;
  sleepPreference: FanPedestalSleepPreferences | null;
}
export const PedestalFanResultSchema: Schema = {
  powerSwitch: 'int', workMode: 'str', fanSpeedLevel: 'int', temperature: 'int', muteSwitch: 'int', muteState: 'int',
  screenState: 'int', screenSwitch: 'int', horizontalOscillationState: 'int', verticalOscillationState: 'int',
  childLock: 'int', errorCode: 'int',
  oscillationCoordinate: opt(CoordinatesSchema), oscillationRange: opt(RangeSchema), sleepPreference: opt(PedestalSleepSchema),
};

export interface TimerItemV2 { id: number; remain: number; action: string; total: number }
export const ResultV2GetTimerSchema: Schema = { timers: opt([{ id: 'int', remain: 'int', action: 'str', total: 'int' }]) };
export const ResultV2SetTimerSchema: Schema = { id: 'int' };
