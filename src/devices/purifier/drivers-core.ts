import type { DriverRegistry } from '../../core/base';
import { VeSyncAir131, VeSyncAirRH131 } from './core-131';
import { VeSyncAirSprout } from './core-sprout';
import { VeSyncAirBaseV2, VeSyncAirBypass } from './v2';

export { VeSyncAirBypass, VeSyncAirBaseV2, VeSyncAirSprout, VeSyncAir131, VeSyncAirRH131 };

export const drivers: DriverRegistry = { VeSyncAirBypass, VeSyncAirBaseV2, VeSyncAirSprout, VeSyncAir131, VeSyncAirRH131 };
