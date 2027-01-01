import type { Json } from '../../src/core/util';

/** The traces one contract suite runs. */
export interface ContractScope {
  /** Fixture family: test/fixtures/pyvesync/<family>.json. */
  family: string;
  /** Only traces whose setupEntry or className is listed. Omitted means the whole family. */
  only?: readonly string[];
}

/**
 * Every contract suite, keyed by the name of its file: test/contract/<name>.test.ts.
 * test/contract/coverage.test.ts checks that each recorded trace belongs to exactly one suite.
 */
export const CONTRACT_SCOPES = {
  bulb: { family: 'bulb' },
  fan: { family: 'fan' },
  fryer: { family: 'fryer' },
  'humidifier-classic': {
    family: 'humidifier',
    only: ['VeSyncHumid200300S', 'VeSyncHumid200S', 'VeSyncHumid1000S'],
  },
  'humidifier-modern': {
    family: 'humidifier',
    only: ['VeSyncSuperior6000S', 'VeSyncSproutHumid', 'VeSyncLV600S'],
  },
  outlet: { family: 'outlet' },
  'purifier-core': {
    family: 'purifier',
    only: ['VeSyncAirBypass', 'VeSyncAirBaseV2', 'VeSyncAirSprout', 'VeSyncAir131', 'VeSyncAirRH131'],
  },
  'purifier-ext': {
    family: 'purifier',
    only: ['VeSyncAirTimerV2', 'VeSyncAirVitalPet', 'VeSyncAirVitalPetPro', 'VeSyncAirEleva', 'VeSyncAirEleva500'],
  },
  switch: { family: 'switch' },
  thermostat: { family: 'thermostat' },
} as const satisfies Record<string, ContractScope>;

export type ContractScopeName = keyof typeof CONTRACT_SCOPES;

/** True when a trace falls inside an `only` list, or when there is no list. */
export function inContractScope(trace: Json, only?: readonly string[]): boolean {
  return !only || only.includes(trace.setupEntry) || only.includes(trace.className);
}
