import type { DriverRegistry } from '../../core/base';
import { VeSyncPedestalFan, VeSyncTowerFan } from './drivers';

export * from './base';
export { VeSyncPedestalFan, VeSyncTowerFan };

/** Driver classes keyed by the device map's className. */
export const drivers: DriverRegistry = { VeSyncTowerFan, VeSyncPedestalFan };
