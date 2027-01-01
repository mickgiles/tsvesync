import type { DeviceMapEntry } from './deviceMap';

/** Extra device types for families pyvesync already supports, keyed by setupEntry. */
export const LOCAL_OVERRIDES: Record<string, { devTypes?: string[] }> = {
  'LTF-F422S': { devTypes: ['LTF-F422_WJP'] },
  'LAP-C341S': { devTypes: ['LAP-C341S-WUS'] },
};

/** Families supported by tsvesync that pyvesync does not cover. */
export const LOCAL_DEVICE_MAP: DeviceMapEntry[] = [
  {
    devTypes: ['LDH-H251S-WUS'],
    className: 'VeSyncDehumidifierH251S',
    productType: 'dehumidifier',
    productLine: 'wifi-air',
    setupEntry: 'LDH-H251S',
    modelDisplay: 'LDH-H251S Series',
    modelName: 'LDH-H251S',
    deviceAlias: 'Levoit Dehumidifier',
    features: ['child_lock', 'display', 'filter_life'],
    configModules: [],
    modes: { auto: 'auto', ventilation: 'ventilation' },
    fanLevels: [1, 2, 3],
    targetMinmax: [35, 70],
  },
];
