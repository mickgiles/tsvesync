import type { DriverRegistry } from '../../core/base';
import { VeSyncOutdoorPlug, VeSyncOutlet10A, VeSyncOutlet15A, VeSyncOutlet7A } from './classic';
import { VeSyncBSDOGPlug, VeSyncESW10USA, VeSyncOutletWHOGPlug } from './modern';

export * from './base';

/** Driver classes keyed by the device map's className. */
export const drivers: DriverRegistry = {
  VeSyncOutlet7A, VeSyncOutlet10A, VeSyncOutlet15A, VeSyncOutdoorPlug, VeSyncOutletWHOGPlug, VeSyncBSDOGPlug, VeSyncESW10USA,
};
