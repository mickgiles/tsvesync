import type { DriverRegistry } from '../../core/base';
import { VeSyncBulbESL100MC } from './esl100mc';
import { VeSyncBulbESL100, VeSyncBulbESL100CW } from './v1';
import { VeSyncBulbValcenoA19MC } from './valceno';

export * from './base';
export { VeSyncBulbESL100, VeSyncBulbESL100CW, VeSyncBulbESL100MC, VeSyncBulbValcenoA19MC };
export type { ValcenoStatusOptions } from './valceno';

/** Driver classes keyed by the device map's className. */
export const drivers: DriverRegistry = { VeSyncBulbESL100, VeSyncBulbESL100CW, VeSyncBulbESL100MC, VeSyncBulbValcenoA19MC };
