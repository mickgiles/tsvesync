import { DeviceStatus, statusFromBool, statusFromInt } from '../../core/const';
import { isPercent } from '../../core/util';
import { EvaporativeHumidifier, NO_CAPABILITIES, flag } from './modern-common';
import { SproutHumidifierResult, type SproutStatus } from './modern-models';

const DEFAULT_COLOR_TEMP = 3500;
const DEFAULT_BRIGHTNESS = 100;

/** Levoit Sprout humidifier (LEH-B381S). */
export class VeSyncSproutHumid extends EvaporativeHumidifier {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      ...NO_CAPABILITIES,
      display: true,
      childLock: true,
      autoStop: true,
      dryingMode: true,
      filterLife: true,
      temperature: true,
      nightlight: this.supportsNightlight,
      nightlightBrightness: this.supportsNightlightBrightness,
    };
  }

  override async getDetails(): Promise<void> {
    const r = await this.readStatus<SproutStatus>(SproutHumidifierResult);
    if (!r) return;
    this.applyEvaporativeStatus(r);
    const s = this.state;
    s.waterLacksDryingSwitch = statusFromInt(r.waterShortageDryingSwitch);
    s.hepaFilterLife = r.hepaFilterLifePercent;
    const lamp = r.breathingLamp;
    if (lamp !== null) {
      s.breathingLamp = {
        breathingLampSwitch: statusFromInt(lamp.breathingLampSwitch),
        colorTemperature: lamp.colorTemperature,
        timeInterval: lamp.timeInterval,
        brightnessStart: lamp.brightnessStart,
        brightnessEnd: lamp.brightnessEnd,
      };
    }
    const light = r.nightLight;
    if (light !== null) {
      s.nightlightBrightness = light.brightness;
      s.nightlightStatus = statusFromInt(light.nightLightSwitch);
      s.nightlightColorTemp = light.colorTemperature;
    }
  }

  /** Set one of `mistLevels`. Setting a mist level also turns this model on. Call `setManualMode()` first. */
  override async setMistLevel(level: number): Promise<boolean> {
    if (!(await super.setMistLevel(level))) return false;
    this.state.deviceStatus = DeviceStatus.ON;
    return true;
  }

  private async setNightlightState(on: boolean, brightness?: number): Promise<boolean> {
    const s = this.state;
    // pyvesync fills in the default before sending, even if the command then fails.
    s.nightlightColorTemp ??= DEFAULT_COLOR_TEMP;
    // Zero or unknown brightness falls back to the last known level, then to full.
    const sent = brightness || s.nightlightBrightness || DEFAULT_BRIGHTNESS;
    const data = { brightness: sent, colorTemperature: s.nightlightColorTemp, nightLightSwitch: flag(on) };
    if (!(await this.commandV2('setNightlightState', 'setLightStatus', data))) return false;
    s.nightlightBrightness = sent;
    s.nightlightStatus = statusFromBool(on);
    return true;
  }

  /** Set brightness 1-100 and turn the light on. 0 turns it off and keeps the previous brightness. */
  override async setNightlightBrightness(brightness: number): Promise<boolean> {
    if (!this.supportsNightlightBrightness) return this.unsupported('setNightlightBrightness');
    if (!isPercent(brightness)) return this.invalid('Brightness value must be set between 0 and 100');
    return this.setNightlightState(brightness > 0, brightness);
  }

  override async toggleNightlight(toggle?: boolean | null): Promise<boolean> {
    if (!this.supportsNightlight) return this.unsupported('toggleNightlight');
    return this.setNightlightState(toggle ?? this.state.nightlightStatus !== DeviceStatus.ON);
  }
}
