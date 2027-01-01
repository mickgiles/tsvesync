import { GENERATED_DEVICE_MAP } from '../generated/deviceMap';
import { LOCAL_DEVICE_MAP, LOCAL_OVERRIDES } from './localDevices';

export type ProductType = 'outlet' | 'bulb' | 'switch' | 'purifier' | 'fan' | 'humidifier' | 'dehumidifier' | 'air fryer' | 'thermostat';

interface BaseMap {
  devTypes: string[];
  className: string;
  productType: ProductType;
  productLine: string;
  setupEntry: string;
  modelDisplay: string;
  modelName: string;
  features: string[];
  deviceAlias: string;
  configModules: string[];
}

export interface OutletMap extends BaseMap { productType: 'outlet'; energyIntervals: string[]; nightlightModes: string[] }
export interface SwitchMap extends BaseMap { productType: 'switch' }
export interface BulbMap extends BaseMap { productType: 'bulb'; colorModel: string | null; colorModes: string[] }
export interface FanMap extends BaseMap {
  productType: 'fan'; modes: Record<string, string>; fanLevels: number[]; sleepPreferences: string[]; setModeMethod: string;
}
export interface HumidifierMap extends BaseMap {
  productType: 'humidifier'; mistModes: Record<string, string>; mistLevels: number[]; targetMinmax: number[]; warmMistLevels: number[];
}
export interface DehumidifierMap extends BaseMap {
  productType: 'dehumidifier'; modes: Record<string, string>; fanLevels: number[]; targetMinmax: number[];
}
export interface PurifierMap extends BaseMap {
  productType: 'purifier'; fanLevels: number[]; modes: string[]; nightlightModes: string[]; autoPreferences: string[]; autoModeTypes: string[];
}
export interface ThermostatMap extends BaseMap {
  productType: 'thermostat'; modes: number[]; fanModes: number[]; ecoTypes: number[]; holdOptions: number[]; routineTypes: number[];
}
export interface AirFryerPresetRecipe {
  recipeName: string; cookMode: string; recipeId: number; recipeType: number; targetTemp: number;
  tempUnit: string; cookTime: number; preheatTime: number | null;
}
export interface AirFryerTempLimits { minTemp: number; maxTemp: number; step: number }
export interface AirFryerTimeLimits { minSeconds: number; maxSeconds: number; stepSeconds: number }
export interface AirFryerModeConfig {
  apiMode: string; recipeId: number; recipeName: string; cookTime: number;
  tempC: AirFryerTempLimits; tempF: AirFryerTempLimits; defaultTempC: number; defaultTempF: number;
  recipeType: number; timeLimits: AirFryerTimeLimits | null;
}
export interface AirFryerMap extends BaseMap {
  productType: 'air fryer'; timeUnits: string; tempUnit: string; defaultPreset: AirFryerPresetRecipe;
  cookModes: Record<string, AirFryerModeConfig>; defaultCookMode: string; statusMap: Record<string, string>;
}

export type DeviceMapEntry = OutletMap | SwitchMap | BulbMap | FanMap | HumidifierMap | DehumidifierMap | PurifierMap | ThermostatMap | AirFryerMap;

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** All supported device families: pyvesync's map plus local additions. */
export const DEVICE_MAP: readonly DeviceMapEntry[] = deepFreeze([
  ...GENERATED_DEVICE_MAP.map((e) => {
    const extra = LOCAL_OVERRIDES[e.setupEntry];
    return extra ? { ...e, ...extra, devTypes: [...new Set([...e.devTypes, ...(extra.devTypes ?? [])])] } as DeviceMapEntry : e;
  }),
  ...LOCAL_DEVICE_MAP,
]);

function search(entries: readonly DeviceMapEntry[], deviceType: string): DeviceMapEntry | null {
  const exact = entries.find((e) => e.devTypes.includes(deviceType));
  if (exact) return exact;
  const parts = deviceType.split('-');
  if (parts.length > 2) {
    const family = parts.slice(0, -1).join('-').toLowerCase();
    return entries.find((e) => e.devTypes.some((d) => d.toLowerCase().includes(family))) ?? null;
  }
  return null;
}

/** Resolve by configModule, then exact deviceType, then model family. */
export function getDeviceConfig(deviceType: string, configModule?: string | null): DeviceMapEntry | null {
  if (configModule) {
    const hit = DEVICE_MAP.find((e) => e.configModules.includes(configModule));
    if (hit) return hit;
  }
  return typeof deviceType === 'string' ? search(DEVICE_MAP, deviceType) : null;
}

export function getDeviceConfigOfType<T extends ProductType>(productType: T, deviceType: string): Extract<DeviceMapEntry, { productType: T }> | null {
  return search(DEVICE_MAP.filter((e) => e.productType === productType), deviceType) as Extract<DeviceMapEntry, { productType: T }> | null;
}
