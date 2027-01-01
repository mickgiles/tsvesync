import { ERROR_CODES } from '../generated/errorCodes';
import type { TwoFactorAuthMethod } from '../generated/enums';
import { UNKNOWN_ERROR_CODE } from './const';

export const ErrorTypes = {
  SUCCESS: 'success',
  AUTHENTICATION: 'auth_error',
  TWO_FACTOR_REQUIRED: 'two_factor_required',
  TWO_FACTOR_ERROR: 'two_factor_error',
  BIZ_TOKEN_ERROR: 'biz_token_error',
  RATE_LIMIT: 'rate_limit_error',
  SERVER_ERROR: 'server_error',
  REQUEST_ERROR: 'request_error',
  DEVICE_ERROR: 'device_error',
  CONFIG_ERROR: 'config_error',
  DEVICE_OFFLINE: 'device_offline',
  UNKNOWN_ERROR: 'unknown_error',
  TOKEN_ERROR: 'token_error',
  BAD_RESPONSE: 'bad_response',
  CROSS_REGION: 'cross_region',
} as const;
export type ErrorType = (typeof ErrorTypes)[keyof typeof ErrorTypes];

export interface ErrorCodeEntry {
  name: string;
  errorType: ErrorType;
  message: string;
  criticalError?: boolean;
  operationalError?: boolean;
  deviceOnline?: boolean;
}

export interface ResponseInfo {
  name: string;
  errorType: ErrorType;
  message: string;
  criticalError: boolean;
  operationalError: boolean;
  deviceOnline: boolean;
  code: number | null;
  responseData?: unknown;
}

function toInt(code: unknown): number | null {
  if (typeof code === 'number') return Number.isFinite(code) ? Math.trunc(code) : null;
  if (typeof code === 'string' && /^\s*[+-]?\d+\s*$/.test(code)) return parseInt(code, 10);
  if (typeof code === 'boolean') return code ? 1 : 0;
  return null;
}

const REQUEST_TOO_FREQUENT: ErrorCodeEntry = { name: 'REQUEST_TOO_FREQUENT', errorType: 'rate_limit_error', message: 'Request too frequent', operationalError: true };

/** Code families pyvesync does not list. Codes pyvesync knows take precedence. */
const LOCAL_ERROR_CODES: Record<string, ErrorCodeEntry> = {
  // -16901086 "device or ip request is too frequent, Please try again later"
  '-16901000': REQUEST_TOO_FREQUENT,
  // -16903086 "request is too frequent, Please try again later"
  '-16903000': REQUEST_TOO_FREQUENT,
};

/** Look up an API code, falling back to its thousands family like the VeSync app. */
export function getErrorInfo(code: unknown, msg?: string | null): ResponseInfo {
  const raw = code ?? UNKNOWN_ERROR_CODE;
  const key = String(raw);
  const num = toInt(raw);
  let entry: ErrorCodeEntry;
  if (key === '0') entry = { name: 'SUCCESS', errorType: 'success', message: 'Success' };
  else if (Object.hasOwn(ERROR_CODES, key)) entry = ERROR_CODES[key];
  else if (num !== null) {
    const base = Math.trunc(Math.abs(num) / 1000) * 1000 * (num < 0 ? -1 : 1);
    entry = ERROR_CODES[String(base)] ?? LOCAL_ERROR_CODES[String(base)] ?? ERROR_CODES[UNKNOWN_ERROR_CODE];
  } else entry = ERROR_CODES[UNKNOWN_ERROR_CODE];
  return {
    name: entry.name,
    errorType: entry.errorType,
    message: msg !== undefined && msg !== null ? `${entry.message} - ${msg}` : entry.message,
    criticalError: entry.criticalError ?? false,
    operationalError: entry.operationalError ?? false,
    deviceOnline: entry.deviceOnline ?? true,
    code: num,
  };
}

export function isCritical(code: unknown): boolean {
  return getErrorInfo(code).criticalError;
}

const isDict = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function collect(key: string, value: unknown, out: [number, string | null][]): void {
  if (!isDict(value)) return;
  for (const [k, v] of Object.entries(value)) {
    if (k === key && (typeof v === 'number' || typeof v === 'boolean') && Number(v) !== 0) {
      const result = value.result;
      const msg = (value.msg as string) || (isDict(result) ? (result.msg as string) : null) || null;
      out.push([Number(v), msg ?? null]);
    }
    if (isDict(v)) collect(key, v, out);
    else if (Array.isArray(v)) for (const item of v) collect(key, item, out);
  }
}

/** Find the error in a response, including nested device-level codes. */
export function parseErrorCode(response: Record<string, unknown>): ResponseInfo {
  if ('code' in response && String(response.code) !== '0') {
    return getErrorInfo(response.code, response.msg as string | null | undefined);
  }
  const found: [number, string | null][] = [];
  for (const key of ['error', 'code', 'error_code', 'errorCode']) collect(key, response, found);
  const last = found[found.length - 1];
  return last ? getErrorInfo(last[0], last[1]) : getErrorInfo(0);
}

export class VeSyncError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * Why VeSync refused a login.
 * `account_locked`: the account is locked or frozen. `too_many_attempts`: too many login attempts.
 * `invalid_format`: the username is malformed. `region_conflict`: the account does not match the region or country used.
 */
export type LoginErrorReason = 'account_locked' | 'too_many_attempts' | 'invalid_format' | 'region_conflict';

const LOGIN_REASONS: Record<string, LoginErrorReason> = {
  ACCOUNT_LOCK: 'account_locked',
  ACCOUNT_FROZEN: 'account_locked',
  ACCOUNT_TOO_MANY_ATTEMPTS: 'too_many_attempts',
  TFA_AUTHENTICATION_TOO_FREQUENT: 'too_many_attempts',
  ACCOUNT_FORMAT_ERROR: 'invalid_format',
};

/** "access region conflict error", seen by tsvesync 1.x. pyvesync does not list this family. */
const REGION_CONFLICT_FAMILY = -11261000;

function loginReason(code: number | null): LoginErrorReason | null {
  if (code === null) return null;
  if (Math.trunc(code / 1000) * 1000 === REGION_CONFLICT_FAMILY) return 'region_conflict';
  const { name } = getErrorInfo(code);
  return Object.hasOwn(LOGIN_REASONS, name) ? LOGIN_REASONS[name] : null;
}

export class VeSyncLoginError extends VeSyncError {
  /** VeSync error code behind the failure, or null. */
  readonly code: number | null;
  /** Known cause of the failure, or null. On VeSyncTwoFactorError this is a TwoFactorErrorReason. */
  readonly reason: LoginErrorReason | TwoFactorErrorReason | null;
  /** `reason` is derived from `code` when omitted. */
  constructor(message: string, options?: { cause?: unknown; code?: number | null; reason?: LoginErrorReason | null }) {
    super(message, options);
    this.code = options?.code ?? null;
    this.reason = options?.reason === undefined ? loginReason(this.code) : options.reason;
  }
}
export class VeSyncInvalidCredentialsError extends VeSyncLoginError {}

export interface TwoFactorChallenge {
  bizToken: string;
  methods: TwoFactorAuthMethod[];
  email: string;
  accountId: string | null;
}

export class VeSyncTwoFactorRequiredError extends VeSyncLoginError {
  readonly challenge: TwoFactorChallenge;
  constructor(challenge: TwoFactorChallenge) {
    super('Two-factor authentication required');
    this.challenge = challenge;
    Object.defineProperty(this, 'challenge', { enumerable: false });
  }
  get methods(): TwoFactorAuthMethod[] {
    return this.challenge.methods;
  }
  get bizToken(): string {
    return this.challenge.bizToken;
  }
  get email(): string {
    return this.challenge.email;
  }
}

export type TwoFactorErrorReason =
  | 'invalid_code' | 'code_expired' | 'send_limit' | 'too_many_attempts'
  | 'account_locked' | 'challenge_expired' | 'unknown';

const TWO_FACTOR_REASONS: Record<string, TwoFactorErrorReason> = {
  TFA_VERIFICATION_CODE_NOT_MATCH: 'invalid_code',
  ACCOUNT_INCORRECT_VERIFICATION_CODE: 'invalid_code',
  ACCOUNT_VERIFICATION_CODE_EXPIRED: 'code_expired',
  ACCOUNT_SEND_TEN_VERIFICATION_CODE: 'send_limit',
  VERIFICATION_CODE_SEND_RESTRICTED: 'send_limit',
  TFA_AUTHENTICATION_TOO_FREQUENT: 'too_many_attempts',
  ACCOUNT_TOO_MANY_ATTEMPTS: 'too_many_attempts',
  ACCOUNT_LOCK: 'account_locked',
  ACCOUNT_FROZEN: 'account_locked',
  BIZ_TOKEN_EXPIRED: 'challenge_expired',
  BIZ_TOKEN_INVALID: 'challenge_expired',
  INVALID_BIZ_TOKEN: 'challenge_expired',
};

export class VeSyncTwoFactorError extends VeSyncLoginError {
  override readonly reason: TwoFactorErrorReason;
  constructor(info: ResponseInfo) {
    super(info.message, { code: info.code, reason: null });
    this.reason = TWO_FACTOR_REASONS[info.name] ?? 'unknown';
  }
}

export class VeSyncTokenError extends VeSyncError {
  constructor(msg?: string | null, options?: { cause?: unknown }) {
    super(`Token expired or invalid - ${msg && msg.trim() ? msg : 'Re-authentication required'}`, options);
  }
}

export class VeSyncServerError extends VeSyncError {}

/** `api`: VeSync refused. `backoff`: paused locally after that. `quota`: daily budget for polling is spent. */
export type RateLimitReason = 'api' | 'backoff' | 'quota';

export class VeSyncRateLimitError extends VeSyncError {
  readonly reason: RateLimitReason;
  constructor(message = 'VeSync API rate limit exceeded', reason: RateLimitReason = 'api') {
    super(message);
    this.reason = reason;
  }
}

export class VeSyncAPIResponseError extends VeSyncError {
  constructor(msg?: string | null) {
    super(msg || 'Unexpected VeSync API response.');
  }
}

export class VeSyncAPIStatusCodeError extends VeSyncError {
  readonly status: number | null;
  constructor(status?: number | string | null) {
    super(status ? `VeSync API returned status code ${status}` : 'VeSync API returned an unknown status code');
    this.status = status ? Number(status) : null;
  }
}

/** Throw for error categories that abort any request. */
export function raiseApiErrors(info: ResponseInfo): void {
  switch (info.errorType) {
    case 'rate_limit_error':
      throw new VeSyncRateLimitError();
    case 'auth_error':
      throw new VeSyncInvalidCredentialsError(info.message, { code: info.code });
    case 'server_error':
      throw new VeSyncServerError(info.message);
  }
}
