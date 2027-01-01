import type { DriverRegistry } from '../../core/base';
import { VeSyncAuraThermostat } from './aura';

export * from './base';
export { VeSyncAuraThermostat };

/** Driver classes keyed by the device map's className. */
export const drivers: DriverRegistry = { VeSyncAuraThermostat };
