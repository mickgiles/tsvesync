import type { DriverRegistry } from '../../core/base';
import { drivers as core } from './drivers-core';
import { drivers as ext } from './drivers-v2ext';

export * from './base';
export const drivers: DriverRegistry = { ...core, ...ext };
