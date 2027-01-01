import { createHash } from 'node:crypto';
import { hostname, networkInterfaces } from 'node:os';
import { AirQualityLevel, DeviceStatus, DryingModes, TemperatureUnits } from '../generated/enums';

export * from '../generated/enums';

export const MAX_API_REAUTH_RETRIES = 3;
export const REAUTH_WINDOW_SECONDS = 300;
export const API_TOKEN_KEYS = ['token', 'tk'] as const;
export const ACCOUNT_AUTH_PATH = '/globalPlatform/api/accountAuth/v1/';
export const ACCOUNT_DATA_MANAGE_PATH = '/globalPlatform/api/accountDataManage/v1/';
export const AUTH_METHOD_CREDENTIALS = 'authByPWDOrOTM';
export const AUTH_METHOD_EMAIL_CODE = 'sendVerifyEmailCodeNoAuth';
export const AUTH_METHOD_2FA = 'authBy2fa';
export const AUTH_METHOD_TRUST_DEVICE = 'trustOrRevokeDevice';
export const VERIFY_CODE_SOURCE_2FA = 'verify2fa';
export const LOGIN_PATH = '/user/api/accountManage/v1/loginByAuthorizeCode4Vesync';

export const DEFAULT_LANGUAGE = 'en';
export const API_BASE_URL_US = 'https://smartapi.vesync.com';
export const API_BASE_URL_EU = 'https://smartapi.vesync.eu';
export const REGION_API_MAP: Readonly<Record<string, string>> = { US: API_BASE_URL_US, EU: API_BASE_URL_EU };
export const NON_EU_COUNTRY_CODES: readonly string[] = ['US', 'CA', 'MX', 'JP'];
export const DEFAULT_TZ = 'America/New_York';
export const DEFAULT_REGION = 'US';
export const APP_VERSION = '5.6.60';
export const APP_ID = 'eldodkfj';
export const PHONE_BRAND = 'tsvesync';
export const PHONE_OS = 'Android';
export const USER_TYPE = '1';
export const CLIENT_TYPE = 'vesyncApp';
export const CLIENT_VERSION = `VeSync ${APP_VERSION}`;
export const BYPASS_HEADER_UA = 'okhttp/3.12.1';
export const DEFAULT_TIMEOUT_MS = 15000;
export const UNKNOWN_ERROR_CODE = '-999999999';

export const KELVIN_MIN = 2700;
export const KELVIN_MAX = 6500;
export const RGB_STALE_DATA_TIMEOUT = 180;
/**
 * Seconds a status read can trail a command on Levoit purifiers and humidifiers. The VeSync cloud answers
 * from a copy it refreshes about every 3 minutes; this covers one cycle with some margin.
 */
export const CLOUD_STATUS_LAG_SECONDS = 200;
export const RGB_FULL_BRIGHTNESS = 100;
export const DEFAULT_TIMER_ID = 1;

export const BYPASS_V1_PATH = '/cloud/v1/deviceManaged/';
export const BYPASS_V2_PATH = '/cloud/v2/deviceManaged/';

export const STATUS_OK = 200;
export const DEVICE_LIST_PATH = '/cloud/v1/deviceManaged/devices';
export const FIRMWARE_PATH = '/cloud/v2/deviceManaged/getFirmwareUpdateInfoList';
/** Most server-directed region changes followed in one login. */
export const MAX_REGION_CHANGES = 3;

export function regionForCountry(countryCode: string): 'US' | 'EU' {
  return NON_EU_COUNTRY_CODES.includes(countryCode.toUpperCase()) ? 'US' : 'EU';
}

/** Stable per-machine terminal id, in the same shape pyvesync uses. */
export function defaultTerminalId(): string {
  let mac = '';
  for (const list of Object.values(networkInterfaces())) {
    const hit = list?.find((i) => !i.internal && i.mac && i.mac !== '00:00:00:00:00:00');
    if (hit) {
      mac = hit.mac;
      break;
    }
  }
  return '2' + createHash('sha1').update(`tsvesync:${mac}-${hostname()}`).digest('hex').slice(0, 32);
}

export function isOnStatus(status: string | null | undefined): boolean {
  return status === DeviceStatus.ON || status === DeviceStatus.RUNNING;
}

export function statusFromInt(value: number | null | undefined): string {
  if (value === 1) return DeviceStatus.ON;
  if (value === 0) return DeviceStatus.OFF;
  if (value === -999) return 'not_supported';
  return DeviceStatus.UNKNOWN;
}

export function statusFromBool(value: unknown): string {
  if (typeof value === 'string') return value === 'true' ? DeviceStatus.ON : DeviceStatus.OFF;
  return value === true ? DeviceStatus.ON : DeviceStatus.OFF;
}

export function statusToInt(status: string): number {
  if (isOnStatus(status)) return 1;
  return ['off', 'paused', 'standby', 'idle'].includes(status) ? 0 : -1;
}

export function isNightlightOn(status: string | null | undefined): boolean {
  return status === 'on' || status === 'auto' || status === 'dim';
}

const AQ_STRINGS: Record<string, number> = {
  excellent: 1, 'very good': 1, good: 2, moderate: 3, fine: 3, poor: 4, bad: 4, unknown: -1,
};
const AQ_LABELS: Record<number, string> = { 1: 'excellent', 2: 'good', 3: 'moderate', 4: 'poor', [-1]: 'unknown' };

export function airQualityFromString(value: unknown): number {
  if (typeof value !== 'string') return AirQualityLevel.UNKNOWN;
  const key = value.toLowerCase();
  return Object.hasOwn(AQ_STRINGS, key) ? AQ_STRINGS[key] : AirQualityLevel.UNKNOWN;
}

export function airQualityFromInt(value: unknown): number {
  return typeof value === 'number' && Object.hasOwn(AQ_LABELS, value) ? value : AirQualityLevel.UNKNOWN;
}

export function airQualityLabel(level: number): string {
  return AQ_LABELS[level] ?? 'unknown';
}

export function dryingModeFromInt(value: unknown): DryingModes | null {
  return value === 0 ? 'done' : value === 1 ? 'on' : value === 2 ? 'pause' : null;
}

export function dryingModeToInt(mode: DryingModes): number {
  return mode === 'done' ? 0 : mode === 'on' ? 1 : 2;
}

export function parseTemperatureUnit(value: unknown): TemperatureUnits | null {
  const first = typeof value === 'string' ? value.trim().toLowerCase().charAt(0) : '';
  return first === 'c' || first === 'f' ? first : null;
}

export function toCelsius(value: number, unit: TemperatureUnits): number {
  return unit === 'f' ? ((value - 32) * 5) / 9 : value;
}

export function toFahrenheit(value: number, unit: TemperatureUnits): number {
  return unit === 'c' ? (value * 9) / 5 + 32 : value;
}
