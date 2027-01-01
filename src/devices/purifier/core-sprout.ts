import { ConnectionStatus, PurifierModes, statusFromBool, statusFromInt } from '../../core/const';
import { isNil, parseModel, toInt, truthy, type Json } from '../../core/util';
import { PurifierNightlight, PurifierSproutResult } from './core-models';
import { storeFahrenheitTenths } from './core-temperature';
import { VeSyncAirBaseV2 } from './v2';

// pyvesync lists fan levels 1-3 and a 'sleep' mode. The manual gives four speeds and Auto only;
// its Baby Sleep Mode is a separate setting (`babySleepSwitch`).
const SPROUT_FAN_LEVELS: number[] = [1, 2, 3, 4];
const SPROUT_MODES: string[] = [PurifierModes.MANUAL, PurifierModes.AUTO];
Object.freeze(SPROUT_FAN_LEVELS);
Object.freeze(SPROUT_MODES);

/** Levoit Sprout Air (LAP-B851S). Four fan speeds, manual and auto mode, and humidity, temperature, VOC and CO2 readings. */
export class VeSyncAirSprout extends VeSyncAirBaseV2 {
  override readonly fanLevels: number[] = SPROUT_FAN_LEVELS;
  override readonly modes: string[] = SPROUT_MODES;

  protected override setState(details: Json): void {
    const s = this.state;
    s.connectionStatus = ConnectionStatus.ONLINE;
    s.deviceStatus = statusFromInt(details.powerSwitch);
    s.mode = details.workMode;
    // Real units report filter life, although pyvesync's model leaves it out.
    s.filterLife = toInt(details.filterLifePercent);
    s.fanLevel = details.fanSpeedLevel === 255 ? 0 : details.fanSpeedLevel;
    s.fanSetLevel = details.manualSpeedLevel;
    s.childLock = truthy(details.childLockSwitch);
    s.airQualityLevel = details.AQLevel;
    s.pm25 = details.PM25;
    s.pm1 = details.PM1;
    s.pm10 = details.PM10;
    s.aqPercent = details.AQI;
    s.displaySetStatus = statusFromInt(details.screenSwitch);
    s.displayStatus = statusFromInt(details.screenState);
    const autoPref = details.autoPreference;
    if (!isNil(autoPref)) {
      s.autoPreferenceType = autoPref.autoPreferenceType;
      s.autoRoomSize = autoPref.roomSize;
    }
    s.humidity = details.humidity;
    storeFahrenheitTenths(s, details.temperature ?? null);
    s.voc = details.VOC;
    s.co2 = details.CO2;
    // pyvesync reads `nightlight`, a key the device never sends.
    const light = parseModel(PurifierNightlight, details.nightLight);
    if (light) {
      s.nightlightStatus = statusFromBool(light.nightLightSwitch);
      s.nightlightBrightness = light.brightness;
    }
  }

  override async getDetails(): Promise<void> {
    const result = this.bypassV2Model('getDetails', await this.callBypassV2('getPurifierStatus'), PurifierSproutResult);
    if (result) this.setState(result);
  }
}
