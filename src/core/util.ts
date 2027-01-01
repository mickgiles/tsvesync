import { createHash } from 'node:crypto';
import { KELVIN_MAX, KELVIN_MIN } from './const';

/** Loosely typed JSON object from the VeSync API. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export const isDict = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isNil = (v: unknown): v is null | undefined => v === null || v === undefined;

/** Clock in unix seconds. Tests may replace `clock.now`. */
export const clock = { now: (): number => Date.now() / 1000 };
export const nowSeconds = (): number => Math.trunc(clock.now());

export function md5(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex');
}

/** Python `float()`; returns null where Python would raise. */
export function toFloat(v: unknown): number | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v)) return Number(v);
  return null;
}

/** Python `int()`; returns null where Python would raise. */
export function toInt(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v)) return parseInt(v, 10);
  return null;
}

/** Python truthiness. */
export function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (isDict(v) && Object.getPrototypeOf(v) === Object.prototype) return Object.keys(v).length > 0;
  return Boolean(v);
}

/** Python `round()` with banker's rounding. */
export function pyRound(value: number, digits = 0): number {
  if (!Number.isFinite(value)) return value;
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  if (abs >= 1e21) return value; // doubles this large are whole numbers
  const exact = abs.toFixed(Math.min(100, digits + 30));
  const [intPart, frac = ''] = exact.split('.');
  const kept = intPart + frac.slice(0, digits);
  const rest = frac.slice(digits);
  let n = BigInt(kept);
  const first = rest.charCodeAt(0) - 48;
  if (first > 5 || (first === 5 && (/[1-9]/.test(rest.slice(1)) || n % 2n === 1n))) n += 1n;
  return (sign * Number(n)) / 10 ** digits || 0;
}

export function inRange(value: unknown, min: number, max: number): boolean {
  const n = toFloat(value);
  return n !== null && min <= n && n <= max;
}
export const isPercent = (v: unknown): boolean => inRange(v, 0, 100);
export const isValidHsv = (h: unknown, s: unknown, v: unknown): boolean => inRange(h, 0, 360) && isPercent(s) && isPercent(v);
export const isValidRgb = (r: unknown, g: unknown, b: unknown): boolean => [r, g, b].every((c) => inRange(c, 0, 255));

export const kelvinToPercent = (k: number): number => Math.trunc(((k - KELVIN_MIN) / (KELVIN_MAX - KELVIN_MIN)) * 100);
export const percentToKelvin = (p: number): number => Math.trunc(KELVIN_MIN + (p / 100) * (KELVIN_MAX - KELVIN_MIN));

export function bumpLevel<T>(level: T | null | undefined, levels: readonly T[]): T {
  const idx = isNil(level) ? -1 : levels.indexOf(level);
  return idx >= 0 && idx < levels.length - 1 ? levels[idx + 1] : levels[0];
}

export function keyForValue<K extends string, V>(map: Record<K, V>, value: V, fallback: K | null = null): K | null {
  for (const k of Object.keys(map) as K[]) if (map[k] === value) return k;
  return fallback;
}

export const hasKey = <T extends object>(obj: T, key: unknown): key is keyof T =>
  typeof key === 'string' && Object.hasOwn(obj, key);

/** Decode the 7A outlet's "hex:hex" readings. */
export function calculateHex(value: string): number {
  const [a, b] = value.split(':');
  return (parseInt(a, 16) + parseInt(b, 16)) / 8192;
}

export function omitNil<T extends Json>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => !isNil(v))) as Partial<T>;
}

// ---- Minimal response schema validation, mirroring mashumaro coercion ----

export type FieldType = 'int' | 'float' | 'str' | 'bool' | 'any' | 'dict' | 'list' | Schema | FieldList;
export interface FieldList extends Array<FieldType> { readonly 0: FieldType }
export interface Field {
  type: FieldType;
  /** Wire key when it differs from the output key. */
  alias?: string;
  optional?: boolean;
  nullable?: boolean;
  default?: unknown;
}
export interface Schema { readonly [key: string]: FieldType | Field }

const INVALID = Symbol('invalid');

function coerce(type: FieldType, v: unknown): unknown {
  if (Array.isArray(type)) {
    if (!Array.isArray(v)) return INVALID;
    const out = v.map((x) => coerce(type[0], x));
    return out.includes(INVALID) ? INVALID : out;
  }
  if (typeof type === 'object') return parseModel(type as Schema, v) ?? INVALID;
  switch (type) {
    case 'any': return v;
    case 'dict': return isDict(v) ? v : INVALID;
    case 'list': return Array.isArray(v) ? v : INVALID;
    case 'int': return toInt(v) ?? INVALID;
    case 'float': return toFloat(v) ?? INVALID;
    case 'str':
      if (typeof v === 'string') return v;
      if (typeof v === 'boolean') return v ? 'True' : 'False';
      return typeof v === 'number' ? String(v) : INVALID;
    case 'bool': return truthy(v);
  }
}

const FIELD = Symbol('field');
const isField = (f: FieldType | Field): f is Field => isDict(f) && FIELD in f;
const field = (f: Field): Field => Object.assign(f, { [FIELD]: true });

/** Required field. */
export const req = (type: FieldType, alias?: string): Field => field({ type, alias });
/** Required but nullable field. */
export const nullable = (type: FieldType, alias?: string): Field => field({ type, alias, nullable: true });
/** Optional field with a default. A null default also allows null. */
export const opt = (type: FieldType, def: unknown = null, alias?: string): Field => field({ type, alias, optional: true, nullable: def === null, default: def });

/** Validate and coerce a response. Returns null when a required field is missing or invalid. */
export function parseModel<T = Json>(schema: Schema, data: unknown): T | null {
  if (!isDict(data)) return null;
  const out: Json = {};
  for (const [key, spec] of Object.entries(schema)) {
    const f: Field = isField(spec) ? spec : { type: spec as FieldType };
    const wire = f.alias ?? key;
    if (!Object.hasOwn(data, wire) || data[wire] === undefined) {
      if (!f.optional) return null;
      out[key] = f.default === undefined ? null : structuredClone(f.default);
      continue;
    }
    const raw = data[wire];
    if (raw === null) {
      if (f.nullable || f.type === 'any') { out[key] = null; continue; }
      if (f.type === 'bool') { out[key] = false; continue; }
      return null;
    }
    const val = coerce(f.type, raw);
    if (val === INVALID) return null;
    out[key] = val;
  }
  return out as T;
}
