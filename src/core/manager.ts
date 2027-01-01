import { inspect } from 'node:util';
import { createDevice } from '../devices';
import type { TwoFactorAuthMethod } from '../generated/enums';
import { VeSyncAuth } from './auth';
import { type DeviceDetails, type DeviceManager, type VeSyncBaseDevice, bypassHeaders, managerAttributes, normalizeDeviceDetails } from './base';
import {
  DEFAULT_REGION, DEFAULT_TIMEOUT_MS, DEFAULT_TZ, DEVICE_LIST_PATH, FIRMWARE_PATH, MAX_API_REAUTH_RETRIES, PHONE_BRAND,
  REAUTH_WINDOW_SECONDS, REGION_API_MAP, STATUS_OK, defaultTerminalId,
} from './const';
import { DeviceContainer, deviceKey } from './container';
import {
  type ErrorType, type ResponseInfo, type TwoFactorChallenge, VeSyncAPIResponseError, VeSyncAPIStatusCodeError, VeSyncError,
  VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncRateLimitError, VeSyncServerError, VeSyncTokenError,
  VeSyncTwoFactorRequiredError, getErrorInfo,
} from './errors';
import { RateLimiter, closedError } from './limiter';
import { type Logger, REDACTED, consoleLogger, redactingLogger, silentLogger } from './logger';
import { hasGuessedCountry, normalizeSession, sameUser, tokenTimes } from './session';
import { checkResponse, connectionError, createFetchTransport, errorMessage, requestToken, sourceInfo, withToken } from './transport';
import type { AuthStopReason, HttpResponse, RequestStats, Session, SessionStore, Transport, UnsupportedDevice, VeSyncOptions } from './types';
import { type Json, type Schema, clock, isDict, isNil, nullable, opt, parseModel } from './util';

export { FileSessionStore } from './session';

/** First-in first-out mutex. */
class Mutex {
  private _tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this._tail;
    let release!: () => void;
    this._tail = new Promise<void>((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

interface FirmwareInfo { currentVersion: string | null; latestVersion: string | null; isMainFw: boolean }
interface FirmwareItem { deviceCid: string; deviceName: string | null; code: number; msg: string | null; firmUpdateInfos: FirmwareInfo[] | null }

const FIRMWARE_SCHEMA: Schema = {
  result: {
    cidFwInfoList: [{
      deviceCid: 'str', deviceName: opt('str'), code: opt('int', 0), msg: opt('str'),
      firmUpdateInfos: opt([{ currentVersion: nullable('str'), latestVersion: nullable('str'), isMainFw: opt('bool', false) }]),
    }],
  },
};

function validTimeZone(tz: unknown): string | null {
  if (typeof tz !== 'string' || !tz.trim() || /^[+\-\u2212]/.test(tz.trim())) return null;
  const zone = tz.trim();
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
    return canonical.toLowerCase() === zone.toLowerCase() ? canonical : zone;
  } catch {
    return null;
  }
}

/** How long automatic re-login waits after VeSync reports a locked account or too many attempts. */
const LOCKOUT_PAUSE_SECONDS = 3600;

const msgOf = (v: unknown): string | null => (isNil(v) ? null : String(v));

function failureInfo(e: unknown, online: boolean): ResponseInfo {
  const source = sourceInfo(e);
  if (source) return { ...source, message: errorMessage(e) };
  let name = 'UNEXPECTED_ERROR';
  let errorType: ErrorType = 'unknown_error';
  if (e instanceof VeSyncRateLimitError) [name, errorType] = [e.reason === 'quota' ? 'QUOTA_EXCEEDED' : e.reason === 'backoff' ? 'RATE_LIMIT_BACKOFF' : 'REQUEST_HIGH', 'rate_limit_error'];
  else if (e instanceof VeSyncTokenError) [name, errorType] = ['TOKEN_EXPIRED', 'token_error'];
  else if (e instanceof VeSyncTwoFactorRequiredError) [name, errorType] = ['REQUIRES_2FA_AUTHENTICATION', 'two_factor_required'];
  else if (e instanceof VeSyncLoginError) [name, errorType] = ['LOGIN_ERROR', 'auth_error'];
  else if (e instanceof VeSyncAPIStatusCodeError) [name, errorType] = ['HTTP_STATUS_ERROR', 'server_error'];
  else if (e instanceof VeSyncServerError) [name, errorType] = ['CONNECTION_ERROR', 'server_error'];
  else if (e instanceof VeSyncAPIResponseError) [name, errorType] = ['INVALID_RESPONSE', 'bad_response'];
  return { name, errorType, message: errorMessage(e), criticalError: false, operationalError: false, deviceOnline: online, code: null };
}

export class VeSync implements DeviceManager {
  readonly devices = new DeviceContainer();
  /** Devices on the account that this library has no driver for. */
  unsupportedDevices: UnsupportedDevice[] = [];
  readonly logger: Logger;
  readonly phoneBrand: string;
  timeZone: string = DEFAULT_TZ;
  enabled = false;
  redact = true;

  private readonly _auth: VeSyncAuth;
  private readonly _transport: Transport;
  private readonly _abort = new AbortController();
  private readonly _limiter: RateLimiter;
  private readonly _timeoutMs: number;
  private readonly _apiUrl: string | null;
  private readonly _store: SessionStore | null;
  private readonly _onSessionChange: ((session: Session | null) => void) | null;
  private readonly _pollFilter: ((device: VeSyncBaseDevice) => boolean) | null;
  private readonly _logCalls: boolean;
  private readonly _fixedTerminal: boolean;
  private _terminalId: string;
  private _identityLoaded = false;
  private _sessionUser: string | null = null;
  private _sessionTimes: { issuedAt: number | null; expiresAt: number | null } = { issuedAt: null, expiresAt: null };
  private _closed = false;

  private readonly _lock = new Mutex();
  private _storeQueue: Promise<void> = Promise.resolve();
  private _reauthAttempts = 0;
  private _reauthWindowStart = -Infinity;
  private _reauthLimitLogged = false;
  private _retryRejectionLogged: string | null = null;
  private _reauthRuns = 0;
  private _reauthSucceeded = false;
  private _stopReason: AuthStopReason | null = null;
  private _lockout: { error: VeSyncLoginError; since: number } | null = null;
  private _clears = 0;
  private readonly _skipWarned = new Set<string>();

  constructor(options: VeSyncOptions = {}) {
    this.redact = options.redact ?? true;
    const inner = options.logger ?? (options.debug ? consoleLogger(true) : silentLogger);
    this._logCalls = inner !== silentLogger;
    this.logger = inner === silentLogger ? inner : redactingLogger(inner, () => this.redact, (s) => this._scrub(s));
    this.phoneBrand = options.clientName?.trim() || PHONE_BRAND;

    if (!isNil(options.timeZone) && options.timeZone !== '') {
      const zone = validTimeZone(options.timeZone);
      if (zone) this.timeZone = zone;
      else this.logger.warn(`Invalid time zone '${String(options.timeZone)}', using ${DEFAULT_TZ}`);
    }

    this._fixedTerminal = typeof options.terminalId === 'string' && options.terminalId.trim() !== '';
    this._terminalId = this._fixedTerminal ? options.terminalId!.trim() : defaultTerminalId();
    this._timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    this._apiUrl = options.apiUrl ? options.apiUrl.replace(/\/+$/, '') : null;
    this._transport = options.transport ?? createFetchTransport(this._abort.signal);
    this._store = options.sessionStore ?? null;
    this._onSessionChange = options.onSessionChange ?? null;
    this._pollFilter = options.pollFilter ?? null;
    this._limiter = new RateLimiter(options.rateLimit ?? {}, () => this.devices.size, this.logger);

    const country = typeof options.countryCode === 'string' && options.countryCode.trim() ? options.countryCode.trim() : DEFAULT_REGION;
    const terminalId = () => this._terminalId;
    const redact = () => this.redact;
    this._auth = new VeSyncAuth({
      get terminalId() { return terminalId(); },
      phoneBrand: this.phoneBrand,
      logger: this.logger,
      get redact() { return redact(); },
      // Login traffic is never refused by the daily quota.
      callApi: (path, method, body, headers) => this._limiter.scope(false, () => this.callApi(path, method, body, headers)),
    }, options.username ?? '', options.password ?? '', country);

    for (const k of Object.keys(this)) if (k.startsWith('_')) Object.defineProperty(this, k, { enumerable: false });
  }

  [inspect.custom](): Json {
    return {
      enabled: this.enabled, isAuthenticated: this.isAuthenticated, countryCode: this.countryCode, currentRegion: this.currentRegion,
      timeZone: this.timeZone, devices: this.devices.size, authStopReason: this._stopReason,
    };
  }

  /** Empty string before login. */
  get token(): string { return this._auth.token ?? ''; }
  /** Empty string before login. */
  get accountId(): string { return this._auth.accountId ?? ''; }
  get countryCode(): string { return this._auth.countryCode; }
  get currentRegion(): string { return this._auth.currentRegion; }
  get terminalId(): string { return this._terminalId; }
  get isAuthenticated(): boolean { return this._auth.isAuthenticated; }
  get pendingTwoFactor(): TwoFactorChallenge | null { return this._auth.pending; }
  /** Replacement backup code issued by the last 2FA login. */
  get newBackupCode(): string | null { return this._auth.newBackupCode; }
  /** Why automatic re-login stopped, if it did. */
  get authStopReason(): 'auth_error' | 'two_factor_required' | null { return this._stopReason; }
  get stats(): RequestStats { return this._limiter.stats; }

  // ---- authentication ----

  /**
   * Password login. Rejects with VeSyncTwoFactorRequiredError, VeSyncInvalidCredentialsError,
   * VeSyncLoginError, VeSyncAPIResponseError or VeSyncServerError.
   */
  async login(): Promise<boolean> {
    return this._lock.run(() => this._loginLocked());
  }

  private async _loginLocked(): Promise<boolean> {
    this.enabled = false;
    await this._loadIdentity();
    return this._runLogin(false);
  }

  /** Log in again with the password, keeping the current session if that fails for a transient reason. */
  async reauthenticate(): Promise<boolean> {
    return this._lock.run(async () => {
      await this._loadIdentity();
      return this._runLogin(true);
    });
  }

  private async _runLogin(reauthenticate: boolean): Promise<boolean> {
    let success: boolean;
    try {
      success = await this._auth.login(!reauthenticate);
    } catch (e) {
      if (e instanceof VeSyncTwoFactorRequiredError) {
        this.enabled = false;
        this._stopReason = 'two_factor_required';
      } else if (e instanceof VeSyncInvalidCredentialsError) {
        this.enabled = false;
        if (reauthenticate || this._stopReason !== null) this._stopReason = 'auth_error';
      } else if (e instanceof VeSyncLoginError && (e.reason === 'account_locked' || e.reason === 'too_many_attempts')) {
        // pyvesync retries these like any other failure. Locks usually expire, so wait instead of stopping.
        this._lockout = { error: e, since: clock.now() };
      }
      throw e;
    }
    if (success) {
      await this._established();
      if (reauthenticate) this.logger.debug('Re-authentication successful');
    }
    return success;
  }

  /** Restore a session from the store if it matches this account; otherwise log in. */
  async connect(): Promise<boolean> {
    return this._lock.run(async () => {
      if (this.enabled && this._auth.isAuthenticated) return true;
      const generation = this._auth.generation;
      const stored = await this._loadStored();
      if (generation !== this._auth.generation && this.enabled && this._auth.isAuthenticated) return true;
      if (stored) {
        const user = this._auth.username;
        if (user && !sameUser(user, stored.username)) {
          this.logger.info(stored.username ? 'Stored VeSync session belongs to another account; logging in' : 'Stored VeSync session names no account; logging in');
        } else if (stored.token === this._auth.token) {
          // The token in hand is already unusable.
          this.logger.debug('Stored VeSync session is the one already in use; logging in');
        } else {
          this._adopt(stored);
          this.logger.debug('Restored stored VeSync session');
          return true;
        }
      }
      return this._loginLocked();
    });
  }

  async sendTwoFactorEmailCode(): Promise<string | null> {
    return this._lock.run(() => this._auth.sendEmailCode());
  }

  async completeTwoFactorLogin(code: string, method?: TwoFactorAuthMethod | string | null): Promise<boolean> {
    return this._lock.run(async () => {
      const ok = await this._auth.complete(code, method);
      await this._established();
      return ok;
    });
  }

  async setDeviceTrust(trusted = true, deviceId?: string): Promise<boolean> {
    return this._auth.setDeviceTrust(trusted, deviceId);
  }

  setCredentials(session: Session): void {
    const s = this._normalize(session);
    if (!s) throw new VeSyncLoginError('Session needs a token and an accountId');
    this._adopt(s);
  }

  getSession(): Session | null {
    const { token, accountId } = this._auth;
    if (token === null || accountId === null) return null;
    const s: Session = { token, accountId, countryCode: this._auth.countryCode, region: this._auth.currentRegion, terminalId: this._terminalId };
    const username = this._auth.username || this._sessionUser;
    if (username) s.username = username;
    s.issuedAt = this._sessionTimes.issuedAt;
    s.expiresAt = this._sessionTimes.expiresAt;
    return s;
  }

  async clearCredentials(): Promise<void> {
    this._clears++;
    this._auth.clear();
    this._sessionUser = null;
    this._sessionTimes = { issuedAt: null, expiresAt: null };
    this.enabled = false;
    this._stopReason = null;
    this._lockout = null;
    const cleared = this._persist(null);
    this._notify(null);
    await cleared;
  }

  private _normalize(raw: unknown): Session | null {
    if (isDict(raw) && hasGuessedCountry(raw as Session)) return normalizeSession({ ...raw, countryCode: null }, this._auth.countryCode);
    return normalizeSession(raw, this._auth.countryCode);
  }

  private _adopt(s: Session): void {
    if (s.terminalId && !this._fixedTerminal) this._terminalId = s.terminalId;
    this._identityLoaded = true;
    this._auth.setCredentials(s.token, s.accountId, s.countryCode, s.region);
    this._sessionUser = s.username ?? null;
    this._sessionTimes = { issuedAt: s.issuedAt ?? null, expiresAt: s.expiresAt ?? null };
    this._syncAuthenticated();
  }

  private _syncAuthenticated(): void {
    this.enabled = true;
    if (this._stopReason === 'two_factor_required') {
      this._reauthAttempts = 0;
      this._reauthLimitLogged = false;
    }
    this._stopReason = null;
    this._lockout = null;
  }

  /** Activate, save and announce a newly issued session. */
  private async _established(): Promise<void> {
    const generation = this._auth.generation;
    this._syncAuthenticated();
    this._sessionTimes = tokenTimes(this._auth.token ?? '');
    const session = this.getSession();
    if (this._store) {
      await this._persist(session);
      if (!this._auth.isAuthenticated) await this._persist(null);
      this._auth.ensureGeneration(generation);
    }
    this._notify(session);
  }

  private _persist(session: Session | null): Promise<void> {
    const store = this._store;
    if (!store) return Promise.resolve();
    this._storeQueue = this._storeQueue.then(async () => {
      try {
        if (session) await store.save({ ...session });
        else await store.clear();
      } catch (e) {
        this.logger.warn(`Failed to ${session ? 'save' : 'clear'} VeSync session: ${errorMessage(e)}`);
      }
    });
    return this._storeQueue;
  }

  private _notify(session: Session | null): void {
    if (!this._onSessionChange) return;
    try {
      const r: unknown = this._onSessionChange(session ? { ...session } : null);
      if (r instanceof Promise) r.catch((e) => this.logger.warn(`onSessionChange failed: ${errorMessage(e)}`));
    } catch (e) {
      this.logger.warn(`onSessionChange failed: ${errorMessage(e)}`);
    }
  }

  private async _loadStored(): Promise<Session | null> {
    const store = this._store;
    if (!store) return null;
    let session: Session | null = null;
    try {
      await this._storeQueue;
      session = this._normalize(await store.load());
      let id = session?.terminalId ?? null;
      if (!id && !this._fixedTerminal && typeof store.loadTerminalId === 'function') id = await store.loadTerminalId();
      if (id && !this._fixedTerminal && !this._identityLoaded) this._terminalId = id;
    } catch (e) {
      this.logger.warn(`Failed to load VeSync session: ${errorMessage(e)}`);
    }
    this._identityLoaded = true;
    return session;
  }

  private async _loadIdentity(): Promise<void> {
    if (this._store && !this._identityLoaded && !this._fixedTerminal) await this._loadStored();
  }

  // ---- re-authentication ----

  private _raiseIfStopped(): void {
    if (this._auth.pending) throw new VeSyncTwoFactorRequiredError(this._auth.pending);
    if (this._stopReason === 'two_factor_required') throw new VeSyncLoginError('Two-factor challenge ended. Call login() again.');
    if (this._stopReason === 'auth_error') {
      throw new VeSyncInvalidCredentialsError('Automatic re-login stopped because the username or password was rejected; call login() with valid credentials');
    }
  }

  /** The lockout that still holds back automatic re-login, if any. */
  private _activeLockout(): VeSyncLoginError | null {
    if (!this._lockout) return null;
    const now = clock.now();
    if (now < this._lockout.since) this._lockout.since = now;
    if (now - this._lockout.since < LOCKOUT_PAUSE_SECONDS) return this._lockout.error;
    this._lockout = null;
    return null;
  }

  private async _reauthAfterRejection(rejected: string, clears: number): Promise<void> {
    const runsBefore = this._reauthRuns;
    await this._lock.run(async () => {
      if (this._auth.isAuthenticated && this._auth.token !== rejected) {
        this.logger.debug('Token already renewed by another request');
        return;
      }
      // pyvesync logs in again here, which undoes clearCredentials().
      if (clears !== this._clears && !this._auth.isAuthenticated) throw new VeSyncTokenError('Credentials were cleared');
      this._raiseIfStopped();
      const lockout = this._activeLockout();
      if (lockout) throw new VeSyncTokenError('Re-login paused after a lockout', { cause: lockout });
      if (this._reauthRuns !== runsBefore) {
        if (this._reauthSucceeded) {
          this.logger.debug('Re-authenticated by another request');
          return;
        }
        throw new VeSyncTokenError('Re-authentication by another request failed');
      }
      const now = clock.now();
      if (now - this._reauthWindowStart > REAUTH_WINDOW_SECONDS || now < this._reauthWindowStart) {
        this._reauthWindowStart = now;
        this._reauthAttempts = 0;
        this._reauthLimitLogged = false;
      }
      if (this._reauthAttempts >= MAX_API_REAUTH_RETRIES) {
        if (!this._reauthLimitLogged) {
          this._reauthLimitLogged = true;
          this.logger.error(`Re-login limit reached (${MAX_API_REAUTH_RETRIES} in ${REAUTH_WINDOW_SECONDS} seconds); requests with a rejected token fail until the limit resets`);
        }
        throw new VeSyncTokenError('Re-login limit reached');
      }
      this._reauthAttempts++;
      this._reauthSucceeded = false;
      try {
        await this._runLogin(true);
      } catch (e) {
        if (e instanceof VeSyncInvalidCredentialsError || e instanceof VeSyncTwoFactorRequiredError) {
          const reason = e instanceof VeSyncTwoFactorRequiredError ? 'Two-factor authentication required' : 'Username or password rejected';
          this.logger.error(`${reason}. Automatic re-login stopped`);
          throw e;
        }
        if (e instanceof VeSyncError) {
          if (this._lockout?.error === e) this.logger.warn(`Re-login failed: ${e.message}. Automatic re-login paused for ${LOCKOUT_PAUSE_SECONDS / 60} minutes`);
          else this.logger.info(`Re-login failed: ${e.message}`);
          throw new VeSyncTokenError('Re-authentication failed', { cause: e });
        }
        throw e;
      } finally {
        this._reauthRuns++;
      }
      this._reauthSucceeded = true;
      this.enabled = true;
    });
  }

  // ---- transport ----

  async callApi(path: string, method: string, body?: Json | null, headers?: Record<string, string> | null): Promise<[Json | null, number]> {
    const req = isDict(body) ? body : null;
    const hdrs = headers ?? null;
    const clears = this._clears;
    try {
      return await this._send(path, method, req, hdrs);
    } catch (e) {
      if (!(e instanceof VeSyncTokenError)) throw e;
      const rejected = requestToken(req, hdrs);
      if (rejected === null) throw e;
      await this._reauthAfterRejection(rejected, clears);
    }
    const token = this._auth.token;
    if (token === null) throw new VeSyncTokenError('Credentials were cleared');
    const attempt = `${this._reauthRuns}:${token}`;
    try {
      return await this._send(path, method, withToken(req, token), withToken(hdrs, token));
    } catch (e) {
      if (e instanceof VeSyncTokenError && this._retryRejectionLogged !== attempt) {
        this._retryRejectionLogged = attempt;
        this.logger.error('The API rejected the new token after logging in again');
      }
      throw e;
    }
  }

  private _baseUrl(): string {
    if (this._apiUrl) return this._apiUrl;
    const region = this._auth.currentRegion;
    if (!Object.hasOwn(REGION_API_MAP, region)) throw new VeSyncError(`Unknown VeSync region '${region}'`);
    return REGION_API_MAP[region];
  }

  private async _send(path: string, method: string, body: Json | null, headers: Record<string, string> | null): Promise<[Json | null, number]> {
    if (this._closed) throw closedError();
    const admission = await this._limiter.acquire();
    let res: HttpResponse;
    try {
      const url = this._baseUrl() + path;
      try {
        res = await this._transport({ url, method, headers: headers ? { ...headers } : {}, body, timeoutMs: this._timeoutMs });
      } catch (e) {
        if (this._closed) throw closedError();
        throw connectionError(e);
      }
      if (res.status !== STATUS_OK) this.logger.error(`Status Code ${res.status} error in ${method.toUpperCase()} API CALL to endpoint: ${path}`);
      else if (this._logCalls) this.logger.debug(`API CALL ${method.toUpperCase()} ${url} -> ${res.status}`, { headers: headers ?? {}, request: body, response: res.body });
      try {
        const out = checkResponse(res.body, res.status);
        this._limiter.report(admission, false);
        return out;
      } catch (e) {
        if (e instanceof VeSyncRateLimitError) this._limiter.report(admission, true);
        throw e;
      }
    } finally {
      admission.release();
    }
  }

  private _scrub(text: string): string {
    if (!this._auth || typeof text !== 'string' || !text) return text;
    let out = text;
    const mask = (v: string | null | undefined, min: number) => {
      if (typeof v === 'string' && v.length >= min && out.includes(v)) out = out.split(v).join(REDACTED);
    };
    for (const s of this._auth.secrets()) mask(s, 6);
    mask(this._auth.username, 5);
    mask(this._terminalId, 8);
    // Legacy endpoints carry the device id in the path.
    if (out.includes('/device/') || out.includes('/v1/wifi-')) for (const d of this.devices) mask(d.cid, 4);
    return out;
  }

  // ---- devices ----

  /** Refresh the device list, keeping existing instances. */
  async getDevices(): Promise<boolean> {
    const { token, accountId } = this._auth;
    if (!token || !accountId) {
      this.logger.info("Not logged in to VeSync, can't get devices");
      return false;
    }
    const attrs = managerAttributes(this, ['token', 'accountID', 'timeZone', 'appVersion', 'phoneBrand', 'phoneOS', 'acceptLanguage', 'traceId']);
    const body: Json = {
      token: attrs.token, accountID: attrs.accountID, timeZone: attrs.timeZone, method: 'devices', pageNo: 1, pageSize: 100,
      appVersion: attrs.appVersion, phoneBrand: attrs.phoneBrand, phoneOS: attrs.phoneOS, acceptLanguage: attrs.acceptLanguage, traceId: attrs.traceId,
    };
    this.logger.debug('Requesting device list from VeSync');
    const [resp] = await this.callApi(DEVICE_LIST_PATH, 'post', body, bypassHeaders());
    if (resp === null) throw new VeSyncAPIResponseError('Error receiving response to device list request');
    if (resp.code !== 0) {
      const info = getErrorInfo(resp.code, msgOf(resp.msg));
      if (info.errorType === 'server_error') throw new VeSyncServerError(info.message);
      throw new VeSyncAPIResponseError(`Error receiving response to device list request: ${info.message}`);
    }
    const list: unknown = isDict(resp.result) ? resp.result.list : null;
    const entries: { raw: Json; details: DeviceDetails }[] = [];
    let valid = Array.isArray(list);
    if (Array.isArray(list)) {
      for (const raw of list) {
        const details = isDict(raw) ? normalizeDeviceDetails(raw) : null;
        if (!details) { valid = false; break; }
        entries.push({ raw, details });
      }
    }
    if (!valid) {
      this.logger.warn('Error parsing getDevices response');
      this.logger.debug('Full Response:', resp);
      throw new VeSyncAPIResponseError('Invalid device list response');
    }
    return this._processDevices(entries);
  }

  private _processDevices(entries: { raw: Json; details: DeviceDetails }[]): boolean {
    for (const d of this.devices.removeStaleDevices(entries.map((e) => e.details))) this.logger.debug(`Removing stale device ${d.deviceName}`);

    const unsupported: UnsupportedDevice[] = [];
    const seen = new Set<string>();
    for (const { raw, details } of entries) {
      const key = deviceKey(details.cid, details.subDeviceNo);
      if (seen.has(key)) continue;
      seen.add(key);
      const existing = this.devices.get(key);
      if (existing) {
        if (details.deviceName) existing.deviceName = details.deviceName;
        existing.listedConnectionStatus = details.connectionStatus;
        continue;
      }
      let device: VeSyncBaseDevice | null = null;
      try {
        device = this._build(raw);
        if (!device) this.logger.debug(`Device type ${details.deviceType} not found in device map`);
      } catch (e) {
        // A skipped device is built again on every refresh, so warn only the first time.
        const message = `Skipping device ${details.deviceName} (${details.deviceType}): ${errorMessage(e)}`;
        if (this._skipWarned.has(key)) this.logger.debug(message);
        else this.logger.warn(message);
        this._skipWarned.add(key);
      }
      if (device) {
        this.devices.add(device);
        this.logger.debug(`Added device ${device.deviceName} - ${device.deviceType} to container.`);
      } else {
        unsupported.push({ deviceType: details.deviceType, deviceName: details.deviceName, configModule: details.configModule });
      }
    }
    this.unsupportedDevices = unsupported;
    return true;
  }

  /** Create a device whose status polls count as background traffic and record failures on `lastResponse`. */
  private _build(raw: Json): VeSyncBaseDevice | null {
    const device = createDevice(raw, this);
    if (!device) return null;
    const update = device.update.bind(device);
    Object.defineProperty(device, 'update', {
      configurable: true, writable: true, enumerable: false,
      value: (): Promise<boolean> => this._limiter.scope(true, async () => {
        try {
          return await update();
        } catch (e) {
          device.lastResponse = failureInfo(e, device.state?.connectionStatus !== 'offline');
          throw e;
        }
      }),
    });
    return device;
  }

  /** getDevices() then updateAllDevices(). Rejects if discovery fails or re-login is stopped. */
  async update(): Promise<void> {
    this._raiseIfStopped();
    if (!this.enabled) {
      this.logger.error('Not logged in to VeSync');
      return;
    }
    await this._limiter.scope(true, async () => {
      await this.getDevices();
      await this.updateAllDevices();
    });
  }

  /**
   * Run `fn` as background polling, so its requests are refused once the daily quota is spent
   * and wait behind queued foreground requests.
   * `update()`, `updateAllDevices()` and `device.update()` on discovered devices already count as background.
   */
  runInBackground<T>(fn: () => Promise<T>): Promise<T> {
    return this._limiter.scope(true, fn);
  }

  /** Refresh every device. Per-device failures are logged and recorded on the device. */
  async updateAllDevices(): Promise<void> {
    this.logger.debug('Start updating the device details');
    if (this.devices.size === 0) {
      this.logger.debug('No devices to update');
      return;
    }
    const targets: VeSyncBaseDevice[] = [];
    for (const d of this.devices) {
      try {
        if (!this._pollFilter || this._pollFilter(d)) targets.push(d);
      } catch (e) {
        this.logger.error(`pollFilter failed for ${d.deviceName}: ${errorMessage(e)}`);
      }
    }
    const results = await this._limiter.scope(true, () => Promise.allSettled(targets.map(async (d) => d.update())));
    let loginError: VeSyncLoginError | null = null;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') return;
      const e: unknown = r.reason;
      const d = targets[i];
      const info = failureInfo(e, d.state?.connectionStatus !== 'offline');
      d.lastResponse = info;
      const msg = errorMessage(e);
      if (e instanceof VeSyncLoginError && this._stopReason !== null) {
        loginError ??= e;
        this.logger.debug(`Error updating device: ${msg}`);
      } else if (e instanceof VeSyncTokenError || (e instanceof VeSyncRateLimitError && e.reason !== 'api')) {
        this.logger.debug(`Error updating device: ${msg}`);
      } else if (e instanceof VeSyncError) {
        this.logger.error(`Error updating device: ${msg}`);
      } else {
        this.logger.error(`Unexpected error updating device: ${msg}`, e);
      }
    });
    if (loginError) throw loginError;
  }

  async checkFirmware(): Promise<boolean> {
    if (this.devices.size === 0) {
      this.logger.warn('No devices to check for firmware updates');
      return false;
    }
    const a = managerAttributes(this, ['accountID', 'timeZone', 'token', 'userCountryCode', 'acceptLanguage', 'traceId', 'appVersion', 'phoneBrand', 'phoneOS']);
    const cidList = this.devices.toArray().filter((d) => d.state.connectionStatus === 'online').map((d) => d.cid);
    if (!cidList.length) {
      this.logger.warn('No online devices to check firmware for');
      return false;
    }
    const body: Json = {
      accountID: a.accountID, timeZone: a.timeZone, token: a.token, userCountryCode: a.userCountryCode, cidList,
      acceptLanguage: a.acceptLanguage, traceId: a.traceId, appVersion: a.appVersion, phoneBrand: a.phoneBrand, phoneOS: a.phoneOS,
      method: 'getFirmwareUpdateInfoList', debugMode: false,
    };
    const [resp] = await this.callApi(FIRMWARE_PATH, 'post', body);
    if (resp === null) throw new VeSyncAPIResponseError('Error receiving response to firmware update request');
    if (resp.code !== 0) {
      this.logger.warn(`Error in firmware update response: ${getErrorInfo(resp.code, msgOf(resp.msg)).message}`);
      return false;
    }
    const parsed = parseModel<{ result: { cidFwInfoList: FirmwareItem[] } }>(FIRMWARE_SCHEMA, resp);
    if (!parsed) throw new VeSyncAPIResponseError('Invalid firmware update response');
    const items = parsed.result.cidFwInfoList;
    if (!items.length) {
      this.logger.info('No devices found in firmware response');
      return false;
    }
    const versions = new Map<string, FirmwareInfo>();
    for (const item of items) {
      const infos = item.firmUpdateInfos ?? [];
      if (!infos.length) {
        if (item.code !== 0) this.logger.info(`Device ${item.deviceName} has error code ${item.code} with message: ${item.msg}`);
        else this.logger.debug(`Device ${item.deviceName} has no firmware updates available`);
        continue;
      }
      versions.set(item.deviceCid, infos.find((i) => i.isMainFw === true) ?? infos[infos.length - 1]);
    }
    for (const d of this.devices) {
      const v = versions.get(d.cid);
      if (!v) continue;
      d.latestFirmVersion = v.latestVersion;
      d.currentFirmVersion = v.currentVersion;
    }
    return true;
  }

  /** Stop timers and reject queued requests. */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._limiter.close();
    this._abort.abort(closedError());
  }
}
