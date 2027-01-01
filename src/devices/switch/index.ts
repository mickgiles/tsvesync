import type { DriverRegistry } from '../../core/base';
import { VeSyncDimmerSwitch, VeSyncWallSwitch } from './drivers';

export * from './base';
export { VeSyncDimmerSwitch, VeSyncWallSwitch };

/** Driver classes keyed by the device map's className. */
export const drivers: DriverRegistry = { VeSyncWallSwitch, VeSyncDimmerSwitch };
