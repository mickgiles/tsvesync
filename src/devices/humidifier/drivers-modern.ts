import type { DriverRegistry } from '../../core/base';
import { VeSyncLV600S } from './modern-lv600s';
import { VeSyncSproutHumid } from './modern-sprout';
import { VeSyncSuperior6000S } from './modern-superior6000s';

export { VeSyncLV600S, VeSyncSproutHumid, VeSyncSuperior6000S };

export const drivers: DriverRegistry = { VeSyncSuperior6000S, VeSyncSproutHumid, VeSyncLV600S };
