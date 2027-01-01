import type { DriverRegistry } from '../../core/base';
import { drivers as core } from './drivers-classic';
import { drivers as ext } from './drivers-modern';

export * from './base';
export const drivers: DriverRegistry = { ...core, ...ext };
