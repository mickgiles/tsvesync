import { inspect } from 'node:util';
import {
  ACCOUNT_AUTH_PATH, ACCOUNT_DATA_MANAGE_PATH, APP_ID, AUTH_METHOD_2FA, AUTH_METHOD_CREDENTIALS, AUTH_METHOD_EMAIL_CODE,
  AUTH_METHOD_TRUST_DEVICE, CLIENT_TYPE, CLIENT_VERSION, DEFAULT_LANGUAGE, DEFAULT_REGION, DEFAULT_TZ, DeviceTrustStatus,
  LOGIN_PATH, MAX_REGION_CHANGES, PHONE_OS, REGION_API_MAP, TwoFactorAuthMethod, VERIFY_CODE_SOURCE_2FA, regionForCountry,
} from './const';
import {
  type TwoFactorChallenge, VeSyncAPIResponseError, VeSyncAPIStatusCodeError, VeSyncInvalidCredentialsError, VeSyncLoginError,
  VeSyncRateLimitError, VeSyncServerError, VeSyncTwoFactorError, VeSyncTwoFactorRequiredError, getErrorInfo,
} from './errors';
import { type Logger, REDACTED, redactValue } from './logger';
import { errorMessage, sourceInfo } from './transport';
import { type Json, isDict, isNil, md5, nowSeconds, nullable, opt, parseModel, toInt, truthy } from './util';

/** What the auth flow needs from its owner. */
export interface AuthHost {
  readonly terminalId: string;
  readonly phoneBrand: string;
  readonly logger: Logger;
  readonly redact: boolean;
  callApi(path: string, method: string, body?: Json | null, headers?: Record<string, string> | null): Promise<[Json | null, number]>;
}

/** Raised where pyvesync's models raise InvalidFieldValue or KeyError. */
class InvalidLoginData extends Error {}

const CODE_FIELDS: Record<TwoFactorAuthMethod, string> = { email: 'emailCode', otp: 'otpCode', backupCode: 'backupCode' };
const METHODS: readonly string[] = Object.values(TwoFactorAuthMethod);

const EMAIL_SCHEMA = {
  traceId: nullable('str'), code: 'int', msg: nullable('str'),
  result: opt({ verifiedEmail: opt('str'), accountLockTimeInSec: opt('int') }),
} as const;

interface AuthResult {
  accountID: string | null;
  authorizeCode: string | null;
  bizToken: string | null;
  mfaMethodList: string[];
  newBackupCode: string | null;
}
interface LoginResult {
  accountID: string | null;
  countryCode: string | null;
  token: string | null;
  bizToken: string | null;
  currentRegion: string | null;
}
type ParsedLogin = { code: number; kind: 'auth'; result: AuthResult } | { code: number; kind: 'login'; result: LoginResult } | 'missing' | 'invalid';

const has = (o: Json, k: string) => Object.hasOwn(o, k) && o[k] !== undefined;
const apiMsg = (v: unknown): string | null => (truthy(v) ? String(v) : null);

/** mashumaro `str`: present keys may hold null. */
function looseStr(v: unknown): string | null | undefined {
  if (isNil(v)) return null;
  if (typeof v === 'string') return v;
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined;
}

function parseEnvelope(data: Json): number | 'missing' | 'invalid' {
  if (!has(data, 'traceId')) return 'missing';
  if (!has(data, 'code')) return 'missing';
  const code = toInt(data.code);
  if (code === null) return 'invalid';
  if (!has(data, 'msg')) return 'missing';
  if (looseStr(data.msg) === undefined) return 'invalid';
  return code;
}

function parseLoginResult(r: Json): LoginResult | null {
  if (!['accountID', 'acceptLanguage', 'countryCode', 'token'].every((k) => has(r, k))) return null;
  const out: Json = {};
  for (const k of ['accountID', 'countryCode', 'token', 'bizToken', 'currentRegion']) {
    const v = looseStr(r[k]);
    if (v === undefined) return null;
    out[k] = v;
  }
  if (!has(r, 'bizToken')) out.bizToken = '';
  return out as LoginResult;
}

function parseAuthResult(r: Json): AuthResult | null {
  for (const k of ['bizToken', 'authorizeCode', 'newBackupCode']) if (!isNil(r[k]) && typeof r[k] !== 'string') return null;
  if (!isNil(r.mfaMethodList) && !Array.isArray(r.mfaMethodList)) return null;
  const accountID = looseStr(r.accountID);
  if (accountID === undefined) return null;
  return {
    accountID,
    authorizeCode: r.authorizeCode ?? null,
    bizToken: r.bizToken ?? null,
    mfaMethodList: ((r.mfaMethodList ?? []) as unknown[]).filter((m): m is string => typeof m === 'string'),
    newBackupCode: r.newBackupCode ?? null,
  };
}

function parseLogin(data: Json): ParsedLogin {
  const code = parseEnvelope(data);
  if (typeof code === 'string') return code;
  if (!has(data, 'result')) return 'missing';
  if (!isDict(data.result)) return 'invalid';
  const login = parseLoginResult(data.result);
  if (login) return { code, kind: 'login', result: login };
  const auth = parseAuthResult(data.result);
  return auth ? { code, kind: 'auth', result: auth } : 'invalid';
}

/** Login failure caused by an API error code. The class stays the one pyvesync raises. */
function loginError(message: string, code: unknown): VeSyncLoginError {
  const error = new VeSyncLoginError(message, { code: toInt(code) });
  if (error.reason !== 'region_conflict') return error;
  // pyvesync reports this code as an unknown error.
  return new VeSyncLoginError(`${message}. Set countryCode to the country of your VeSync account`, { code: error.code });
}

function requireField(value: string | null, name: string): string {
  if (!value || !value.trim()) throw new VeSyncAPIResponseError(`Missing ${name} in login response`);
  return value;
}

/** Challenge whose secrets stay out of logs and serialized output. */
function makeChallenge(c: TwoFactorChallenge): TwoFactorChallenge {
  const safe = () => ({ methods: [...c.methods], bizToken: REDACTED, email: REDACTED, accountId: c.accountId === null ? null : REDACTED });
  const out: TwoFactorChallenge = { ...c };
  Object.defineProperty(out, inspect.custom, { value: safe, enumerable: false });
  Object.defineProperty(out, 'toJSON', { value: safe, enumerable: false });
  return out;
}

export class VeSyncAuth {
  readonly username: string;
  private readonly _password: string;
  private _token: string | null = null;
  private _accountId: string | null = null;
  private _countryCode: string;
  private _region: string;
  private _generation = 0;
  private _pending: TwoFactorChallenge | null = null;
  private _newBackupCode: string | null = null;
  private _calls = 0;
  private readonly _hash: string;

  constructor(private readonly _host: AuthHost, username: string, password: string, countryCode: string = DEFAULT_REGION) {
    this.username = username;
    this._password = password;
    this._hash = typeof password === 'string' && password ? md5(password) : '';
    this._countryCode = (countryCode || DEFAULT_REGION).toUpperCase();
    this._region = regionForCountry(this._countryCode);
    for (const k of Object.keys(this)) Object.defineProperty(this, k, { enumerable: false });
  }

  get token(): string | null { return this._token; }
  get accountId(): string | null { return this._accountId; }
  get countryCode(): string { return this._countryCode; }
  set countryCode(v: string) { this._countryCode = v.toUpperCase(); }
  get currentRegion(): string { return this._region; }
  get isAuthenticated(): boolean { return this._token !== null && this._accountId !== null; }
  get hasCredentials(): boolean { return Boolean(this.username && this._password); }
  get pending(): TwoFactorChallenge | null { return this._pending; }
  get newBackupCode(): string | null { return this._newBackupCode; }
  get generation(): number { return this._generation; }

  /** Values that must never appear in logs. */
  secrets(): (string | null)[] {
    return [this._password, this._hash, this._token, this._pending?.bizToken ?? null, this._newBackupCode];
  }

  private _reset(clearBackupCode = true): void {
    this._generation++;
    this._pending = null;
    if (clearBackupCode) this._newBackupCode = null;
  }

  ensureGeneration(generation: number): void {
    if (this._generation !== generation) throw new VeSyncLoginError('Authentication credentials changed while login was in progress');
  }

  setCredentials(token: string, accountId: string, countryCode: string, region: string): void {
    this._token = token;
    this._accountId = accountId;
    this._countryCode = countryCode.toUpperCase();
    this._region = region;
    this._reset();
  }

  clear(): void {
    this._token = null;
    this._accountId = null;
    this._reset();
  }

  private _user(): string {
    return String(redactValue(this.username, this._host.redact));
  }

  private _traceId(): string {
    this._calls++;
    return `APP${this._host.terminalId.slice(-5, -1)}${nowSeconds()}-${String(this._calls).padStart(5, '0')}`;
  }

  private _context(): Json {
    return {
      acceptLanguage: DEFAULT_LANGUAGE, accountID: '', clientInfo: this._host.phoneBrand, clientType: CLIENT_TYPE,
      clientVersion: CLIENT_VERSION, debugMode: false, osInfo: PHONE_OS, terminalId: this._host.terminalId,
      timeZone: DEFAULT_TZ, token: '', userCountryCode: this._countryCode, appID: APP_ID, sourceAppID: APP_ID,
      traceId: this._traceId(),
    };
  }

  /** Password login. Existing credentials stay until it succeeds. */
  async login(clearBackupCode = true): Promise<boolean> {
    this._reset(clearBackupCode);
    if (!this.username || !this._password) {
      throw new VeSyncLoginError('No valid authentication method available. Provide either username/password or valid token/account_id.');
    }
    if (typeof this.username !== 'string') throw new VeSyncLoginError('Username must be a non-empty string');
    if (typeof this._password !== 'string') throw new VeSyncLoginError('Password must be a non-empty string');
    const generation = this._generation;
    try {
      const request = { ...this._context(), email: this.username, method: AUTH_METHOD_CREDENTIALS, password: this._hash, authProtocolType: 'generic' };
      const code = await this._authorize(request, true);
      await this._exchange(code);
      this._host.logger.debug(`Login successful for user: ${this._user()}`);
    } catch (e) {
      if (e instanceof VeSyncInvalidCredentialsError) this.ensureGeneration(generation);
      if (e instanceof VeSyncLoginError || e instanceof VeSyncAPIResponseError || e instanceof VeSyncServerError) throw e;
      if (e instanceof VeSyncAPIStatusCodeError || e instanceof VeSyncRateLimitError) throw new VeSyncServerError(e.message, { cause: e });
      throw new VeSyncLoginError(`Unexpected error during login: ${errorMessage(e)}`, { cause: e, code: sourceInfo(e)?.code });
    }
    return true;
  }

  private _challenge(): TwoFactorChallenge {
    if (!this._pending) throw new VeSyncLoginError('No pending two-factor challenge. Call login() first.');
    return this._pending;
  }

  async sendEmailCode(): Promise<string | null> {
    const challenge = this._challenge();
    if (!challenge.methods.includes('email')) throw new VeSyncLoginError('Email verification is unavailable for this login');
    const data = await this._callAuth({
      ...this._context(), email: challenge.email, bizToken: challenge.bizToken, method: AUTH_METHOD_EMAIL_CODE, bizType: VERIFY_CODE_SOURCE_2FA,
    }, false);
    const parsed = parseModel<{ result: { verifiedEmail: string | null } | null }>(EMAIL_SCHEMA, data);
    if (!parsed) throw new VeSyncAPIResponseError('Invalid email verification response');
    return parsed.result?.verifiedEmail ?? null;
  }

  async complete(code: string, method?: string | null): Promise<boolean> {
    const challenge = this._challenge();
    if (typeof code !== 'string' || !code.trim()) throw new VeSyncLoginError('Verification code must be a non-empty string');
    const selected = (method ?? challenge.methods[0]) as TwoFactorAuthMethod;
    if (!challenge.methods.includes(selected)) throw new VeSyncLoginError('Verification method unavailable for this login');
    const generation = this._generation;
    this._newBackupCode = null;
    const authCode = await this._authorize({
      ...this._context(), bizToken: challenge.bizToken, mfaMethod: selected, method: AUTH_METHOD_2FA,
      [CODE_FIELDS[selected]]: code.replace(/\s+/g, ''),
    }, false);
    const [country, region] = [this._countryCode, this._region];
    try {
      await this._exchange(authCode);
    } catch (e) {
      if (!(e instanceof InvalidLoginData)) throw e;
      this.ensureGeneration(generation);
      this._countryCode = country;
      this._region = region;
      throw new VeSyncAPIResponseError('Invalid login response format');
    }
    this._host.logger.debug(`Two-factor login successful for user: ${this._user()}`);
    return true;
  }

  async setDeviceTrust(trusted: boolean = true, deviceId?: string | null): Promise<boolean> {
    if (typeof trusted !== 'boolean') throw new VeSyncLoginError('Trusted flag must be a boolean');
    const target = deviceId ?? this._host.terminalId;
    if (typeof target !== 'string' || !target.trim()) throw new VeSyncLoginError('Device ID must be a non-empty string');
    if (!this._token || !this._accountId) throw new VeSyncLoginError('Not logged in to VeSync');
    const [data] = await this._host.callApi(ACCOUNT_DATA_MANAGE_PATH + AUTH_METHOD_TRUST_DEVICE, 'post', {
      ...this._context(), token: this._token, accountID: this._accountId, deviceId: target.trim(),
      trustStatus: trusted ? DeviceTrustStatus.TRUSTED : DeviceTrustStatus.UNTRUSTED, method: AUTH_METHOD_TRUST_DEVICE,
    });
    if (data === null) throw new VeSyncAPIResponseError('Error receiving response to trust device request');
    if (data.code !== 0) throw new VeSyncAPIResponseError(`Trust device request failed: ${getErrorInfo(data.code, apiMsg(data.msg)).message}`);
    if (typeof parseEnvelope(data) === 'string') throw new VeSyncAPIResponseError('Invalid trust device response');
    return true;
  }

  private async _callAuth(request: Json, passwordLogin: boolean): Promise<Json> {
    const generation = this._generation;
    const [data] = await this._host.callApi(ACCOUNT_AUTH_PATH + request.method, 'post', request);
    this.ensureGeneration(generation);
    if (data === null) throw new VeSyncAPIResponseError('Error receiving response to auth request');
    if (data.code === 0) return data;
    const msg = apiMsg(data.msg);
    const error = getErrorInfo(data.code, passwordLogin ? null : msg);
    if (passwordLogin) {
      if (error.errorType === 'two_factor_required') return data;
    } else if (error.errorType === 'biz_token_error' || error.errorType === 'two_factor_error') {
      if (error.errorType === 'biz_token_error') this._pending = null;
      throw new VeSyncTwoFactorError(error);
    }
    throw loginError(`Authentication failed - ${error.message}${passwordLogin && msg ? ` (${msg})` : ''}`, data.code);
  }

  private async _authorize(request: Json, passwordLogin: boolean): Promise<string> {
    const parsed = parseLogin(await this._callAuth(request, passwordLogin));
    if (typeof parsed === 'string' || parsed.kind !== 'auth') throw new VeSyncAPIResponseError('Invalid authentication response format');
    const r = parsed.result;
    if (parsed.code !== 0) {
      const methods = [...new Set(r.mfaMethodList.filter((m) => METHODS.includes(m)))] as TwoFactorAuthMethod[];
      if (!methods.length) throw new VeSyncAPIResponseError('No supported two-factor methods');
      const challenge = makeChallenge({ bizToken: requireField(r.bizToken, 'challenge token'), methods, email: this.username, accountId: r.accountID });
      this._pending = challenge;
      throw new VeSyncTwoFactorRequiredError(challenge);
    }
    if (!passwordLogin) {
      this._pending = null;
      if (r.newBackupCode && r.newBackupCode.trim()) this._newBackupCode = r.newBackupCode;
    }
    requireField(r.accountID, 'account ID');
    return requireField(r.authorizeCode, 'authorization code');
  }

  private async _exchange(authCode: string): Promise<void> {
    let regionToken: string | null = null;
    for (let hop = 0; ; hop++) {
      const request: Json = {
        method: 'loginByAuthorizeCode4Vesync', authorizeCode: authCode, acceptLanguage: DEFAULT_LANGUAGE, accountID: '',
        clientInfo: this._host.phoneBrand, clientType: CLIENT_TYPE, clientVersion: CLIENT_VERSION, debugMode: false,
        emailSubscriptions: false, osInfo: PHONE_OS, terminalId: this._host.terminalId, timeZone: DEFAULT_TZ, token: '',
      };
      if (regionToken !== null) request.bizToken = regionToken;
      if (regionToken) request.regionChange = 'lastRegion';
      request.userCountryCode = this._countryCode;
      request.traceId = this._traceId();

      const generation = this._generation;
      const [data] = await this._host.callApi(LOGIN_PATH, 'post', request);
      this.ensureGeneration(generation);
      if (data === null) throw new VeSyncAPIResponseError('Error receiving response to login request');

      const code: unknown = data.code;
      if (!isNil(code) && code !== 0) {
        const info = getErrorInfo(code);
        if (info.errorType !== 'cross_region') {
          const msg = `Login failed - ${info.message}${isNil(data.msg) ? '' : ` (${data.msg})`}`;
          throw info.errorType === 'server_error' ? new VeSyncServerError(msg) : loginError(msg, code);
        }
      }

      const parsed = parseLogin(data);
      if (parsed === 'missing') throw new VeSyncAPIResponseError('Error parsing login response');
      if (parsed === 'invalid') throw new InvalidLoginData('Invalid login response format');
      if (parsed.kind !== 'login') throw new VeSyncAPIResponseError('Invalid login response format');
      const r = parsed.result;

      if (parsed.code !== 0) {
        if (hop >= MAX_REGION_CHANGES) throw new VeSyncLoginError(`Login failed - too many region changes (more than ${MAX_REGION_CHANGES})`, { code: parsed.code });
        const region = r.currentRegion ?? '';
        if (!Object.hasOwn(REGION_API_MAP, region)) throw new InvalidLoginData(`Unknown region '${region}' in login response`);
        this._countryCode = r.countryCode || this._countryCode;
        this._region = region;
        this._host.logger.debug(`Cross-region error, retrying with country: ${this._countryCode}`);
        regionToken = r.bizToken;
        continue;
      }

      const token = requireField(r.token, 'token');
      const accountId = requireField(r.accountID, 'account ID');
      this._token = token;
      this._accountId = accountId;
      this._countryCode = r.countryCode || this._countryCode;
      return;
    }
  }
}
