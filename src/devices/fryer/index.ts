import type { DriverRegistry } from '../../core/base';
import { VeSyncDualAirFryer } from './dual';
import { VeSyncAirFryer158 } from './fryer158';
import { VeSyncAirFryer358, VeSyncDualBlazeFryer, VeSyncDualBlazeFryerEU, VeSyncTurboBlazeFryer } from './turboblaze';

export * from './base';
export { VeSyncAirFryer158, VeSyncAirFryer358, VeSyncDualAirFryer, VeSyncDualBlazeFryer, VeSyncDualBlazeFryerEU, VeSyncTurboBlazeFryer };

/** Driver classes keyed by the device map's className. */
export const drivers: DriverRegistry = {
  VeSyncAirFryer158, VeSyncTurboBlazeFryer, VeSyncDualBlazeFryer, VeSyncDualBlazeFryerEU, VeSyncAirFryer358, VeSyncDualAirFryer,
};
