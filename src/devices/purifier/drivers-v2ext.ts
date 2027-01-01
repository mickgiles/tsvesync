import type { DriverRegistry } from '../../core/base';
import { VeSyncAirEleva, VeSyncAirEleva500 } from './ext-eleva';
import { VeSyncAirVitalPet, VeSyncAirVitalPetPro } from './ext-vital-pet';

export { VeSyncAirTimerV2 } from './ext-timer';
export { VeSyncAirVitalPet, VeSyncAirVitalPetPro, VeSyncAirEleva, VeSyncAirEleva500 };

export const drivers: DriverRegistry = { VeSyncAirVitalPet, VeSyncAirVitalPetPro, VeSyncAirEleva, VeSyncAirEleva500 };
