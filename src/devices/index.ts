import { type DeviceManager, type DriverRegistry, type VeSyncBaseDevice, normalizeDeviceDetails } from '../core/base';
import { getDeviceConfig } from '../core/deviceMap';
import type { Json } from '../core/util';
import * as bulb from './bulb';
import * as dehumidifier from './dehumidifier';
import * as fan from './fan';
import * as fryer from './fryer';
import * as humidifier from './humidifier';
import * as outlet from './outlet';
import * as purifier from './purifier';
import * as sw from './switch';
import * as thermostat from './thermostat';

export const DRIVERS: DriverRegistry = Object.assign({}, ...[bulb, dehumidifier, fan, fryer, humidifier, outlet, purifier, sw, thermostat].map((m) => m.drivers));

/** Build a device from a raw device-list entry, or null if the model is unsupported. */
export function createDevice(raw: Json, manager: DeviceManager): VeSyncBaseDevice | null {
  const details = normalizeDeviceDetails(raw);
  if (!details) return null;
  const config = getDeviceConfig(details.deviceType, details.configModule);
  const Driver = config && DRIVERS[config.className];
  if (!config || !Driver) return null;
  return new Driver(details, manager, config as never);
}
