import type { VeSyncBaseDevice } from './base';
import type { Logger } from './logger';
import type { Json } from './util';

/** Persisted login. Field names stay compatible with tsvesync 1.x session files. */
export interface Session {
  token: string;
  accountId: string;
  countryCode: string;
  /** 'US' or 'EU'. */
  region: string;
  terminalId?: string;
  /** Account the session belongs to, so a store is never reused across accounts. */
  username?: string;
  /** Unix seconds, decoded from the token when possible. */
  issuedAt?: number | null;
  expiresAt?: number | null;
}

export interface SessionStore {
  load(): Promise<Session | null>;
  save(session: Session): Promise<void>;
  clear(): Promise<void>;
  /** Optional: terminal id remembered from earlier sessions, even after clear(). */
  loadTerminalId?(): Promise<string | null>;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Json | null;
  timeoutMs: number;
}
export interface HttpResponse {
  status: number;
  /** Parsed JSON, or null when the body is not JSON. */
  body: unknown;
}
/** Low-level HTTP function. Rejects on network failure or timeout. */
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export interface RateLimitOptions {
  /** Minimum gap between the starts of two requests. Default 0. */
  minIntervalMs?: number;
  /** Maximum requests in flight. Default unlimited. */
  maxConcurrent?: number;
  /** Pause after VeSync reports a rate limit; doubles on repeats up to maxBackoffMs. Default 0 (no pause). */
  backoffMs?: number;
  /** Upper bound for the pause. Default 15 minutes, or backoffMs if larger. */
  maxBackoffMs?: number;
  /** Daily request budget. When exhausted, background polls are refused; commands still pass. */
  dailyQuota?: number | ((deviceCount: number) => number);
}

export interface RequestStats {
  /** Requests sent today (local day). */
  today: number;
  total: number;
  quota: number | null;
  /** Unix ms until which requests are paused after a rate limit, or null. */
  backoffUntil: number | null;
}

/** Why automatic re-login stopped. */
export type AuthStopReason = 'auth_error' | 'two_factor_required';

export interface VeSyncOptions {
  username?: string;
  password?: string;
  /** ISO 3166 alpha-2. Default 'US'. The real region is discovered at login. */
  countryCode?: string;
  /** IANA zone sent with requests. Default 'America/New_York'. */
  timeZone?: string;
  /** Stable client identity. Defaults to one derived from the machine, or the one in a stored session. */
  terminalId?: string;
  /** Name shown for this client in VeSync login notices. */
  clientName?: string;
  logger?: Logger;
  debug?: boolean;
  /** Redact secrets and identifiers in logs. Default true. */
  redact?: boolean;
  timeoutMs?: number;
  /** Override the API base URL (testing). */
  apiUrl?: string;
  transport?: Transport;
  sessionStore?: SessionStore;
  onSessionChange?: (session: Session | null) => void;
  rateLimit?: RateLimitOptions;
  /** Return false to leave a device out of `updateAllDevices`. */
  pollFilter?: (device: VeSyncBaseDevice) => boolean;
}

export interface UnsupportedDevice { deviceType: string; deviceName: string; configModule: string }
