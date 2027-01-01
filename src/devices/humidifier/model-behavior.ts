import { HumidifierModes } from '../../core/const';
import type { HumidifierMap } from '../../core/deviceMap';
import { hasKey } from '../../core/util';

/** Lowest brightness the RGB night light accepts in the VeSync app. */
export const RGB_MIN_BRIGHTNESS = 40;

/** Hardware behavior that pyvesync's device map does not describe. */
interface ModelBehavior {
  /** Modes in which the chosen target humidity applies, preferred first. */
  targetModes: readonly string[];
  /** The raw mist level groups the nine virtual levels into three bands. */
  mistBands?: boolean;
  /** An accepted mist level moves the unit from auto or sleep to manual. */
  mistSelectsManual?: boolean;
  /** The user chooses the mist level inside `targetModes`, and changing it keeps the mode. */
  mistAdjustableInTargetMode?: boolean;
}

const AUTO: readonly string[] = [HumidifierModes.AUTO];

/**
 * Keyed by device map `setupEntry`, because later pyvesync releases may reuse a driver for other hardware.
 * Sources are listed in docs/divergences/humidifier-classic.md and humidifier-modern.md.
 */
const MODELS: Readonly<Record<string, ModelBehavior>> = {
  Classic300S: { targetModes: [HumidifierModes.AUTO, HumidifierModes.SLEEP], mistBands: true, mistSelectsManual: true },
  Classic200S: { targetModes: AUTO, mistBands: true },
  Dual200S: { targetModes: AUTO, mistSelectsManual: true },
  'LUH-D301S-WUSR': { targetModes: AUTO },
  'LUH-A602S-WUS': { targetModes: AUTO, mistBands: true, mistAdjustableInTargetMode: true },
  'LUH-A603S-WUS': { targetModes: AUTO, mistBands: true, mistAdjustableInTargetMode: true },
  'LUH-O451S-WEU': { targetModes: AUTO, mistBands: true },
  'LUH-O451S-WUS': { targetModes: AUTO, mistBands: true },
  'LUH-O451S-WUSR': { targetModes: AUTO, mistBands: true },
  'LUH-M101S-WUS': { targetModes: AUTO, mistBands: true },
  'LUH-M101S-WEUR': { targetModes: AUTO, mistBands: true },
  'LEH-S601S': { targetModes: [HumidifierModes.HUMIDITY], mistBands: true },
  'LEH-B381S': { targetModes: AUTO },
};

const known = (config: HumidifierMap): ModelBehavior | null => (hasKey(MODELS, config.setupEntry) ? MODELS[config.setupEntry] : null);

/** Unlisted models get the one regulating mode that every known model has. */
export function targetModesOf(config: HumidifierMap): readonly string[] {
  const has = (mode: string) => hasKey(config.mistModes, mode);
  const model = known(config);
  if (model) return Object.freeze(model.targetModes.filter(has));
  return Object.freeze([HumidifierModes.HUMIDITY, HumidifierModes.AUTO].filter(has).slice(0, 1));
}

/** Whether a mist level can be chosen while one of the target modes runs. False for unlisted models. */
export function mistAdjustableInTargetModeOf(config: HumidifierMap): boolean {
  return known(config)?.mistAdjustableInTargetMode === true && targetModesOf(config).length > 0;
}

/** The raw mist level a device reports for an accepted virtual level. */
export function rawMistLevel(config: HumidifierMap, level: number): number {
  return known(config)?.mistBands ? Math.ceil(level / 3) : level;
}

/** The mode a device is in after accepting a mist level. */
export function modeAfterMistLevel(config: HumidifierMap, mode: string | null): string | null {
  if (!known(config)?.mistSelectsManual || !hasKey(config.mistModes, HumidifierModes.MANUAL)) return mode;
  return mode === HumidifierModes.AUTO || mode === HumidifierModes.SLEEP ? HumidifierModes.MANUAL : mode;
}
