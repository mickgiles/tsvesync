import { PurifierFeatures } from '../../core/const';
import { hasKey } from '../../core/util';

const SENSORS = ['filterLife', 'carbonFilterLife', 'pm25', 'pm1', 'pm10', 'voc', 'co2', 'no2', 'humidity', 'temperature'] as const;
type Sensor = (typeof SENSORS)[number];

const CORE: readonly Sensor[] = ['filterLife', 'pm25'];
const PARTICLES: readonly Sensor[] = ['filterLife', 'pm25', 'pm1', 'pm10'];

/**
 * Readings each purifier family reports, keyed by device map `setupEntry`.
 * Sources: pyvesync docs/supported_devices.md, docs/devices/air_purifiers.md and models/purifier_models.py.
 */
const MODEL_SENSORS: Readonly<Record<string, readonly Sensor[]>> = {
  Core200S: ['filterLife'],
  Core300S: CORE,
  Core400S: CORE,
  Core600S: CORE,
  // The 131 models report an air quality level only.
  'LV-PUR131S': ['filterLife'],
  'LV-RH131S': ['filterLife'],
  'LAP-V102S': CORE,
  'LAP-V201S': CORE,
  EL551S: PARTICLES,
  // Sprout Air's filter life comes from real responses in pyvesync PR #332.
  'LAP-B851S-WUS': [...PARTICLES, 'voc', 'co2', 'humidity', 'temperature'],
  'LAP-P201S': [...CORE, 'voc'],
  'LAP-P501S': [...CORE, 'voc'],
  'LAP-C341S': [...PARTICLES, 'carbonFilterLife'],
  'LAP-C511S': [...PARTICLES, 'carbonFilterLife', 'voc', 'no2'],
};

/** Sensor capabilities for one purifier family. Unlisted families fall back to their feature flags. */
export function modelSensors(setupEntry: string, airQuality: boolean, features: readonly string[]): Record<Sensor, boolean> {
  const known = hasKey(MODEL_SENSORS, setupEntry) ? MODEL_SENSORS[setupEntry] : null;
  const fallback: Partial<Record<Sensor, boolean>> = {
    filterLife: true,
    pm25: airQuality || features.includes(PurifierFeatures.PM25),
    pm1: features.includes(PurifierFeatures.PM1),
    pm10: features.includes(PurifierFeatures.PM10),
  };
  const out = {} as Record<Sensor, boolean>;
  for (const sensor of SENSORS) out[sensor] = known ? known.includes(sensor) : fallback[sensor] === true;
  return out;
}

/**
 * Families whose listed auto preferences do not match the device. Everest Air offers Default and ECO Auto,
 * while pyvesync gives it the Vital list, and the value that selects ECO is unconfirmed.
 */
const UNCONFIRMED_AUTO_PREFERENCES: readonly string[] = ['EL551S'];

/** Whether the auto preferences listed for this family can be offered to consumers. */
export const autoPreferencesConfirmed = (setupEntry: string): boolean => !UNCONFIRMED_AUTO_PREFERENCES.includes(setupEntry);

/**
 * Families that have working light detection although pyvesync does not list the feature. The Vital 100S
 * accepts `setLightDetection` and refuses display commands while light detection is on.
 */
const UNLISTED_LIGHT_DETECTION: readonly string[] = ['LAP-V102S'];

/** Whether this family has light detection that pyvesync's feature list leaves out. */
export const hasUnlistedLightDetection = (setupEntry: string): boolean => UNLISTED_LIGHT_DETECTION.includes(setupEntry);
