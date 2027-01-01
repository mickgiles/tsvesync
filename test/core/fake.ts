import assert from 'node:assert/strict';
import { format } from 'node:util';
import { DeviceState, VeSyncBaseToggleDevice, type DeviceDetails, type DeviceManager } from '../../src/core/base';
import { DEVICE_MAP, type DeviceMapEntry, type ProductType } from '../../src/core/deviceMap';
import type { Logger } from '../../src/core/logger';
import { VeSync } from '../../src/core/manager';
import type { HttpRequest, HttpResponse, Session, SessionStore, Transport, VeSyncOptions } from '../../src/core/types';
import { clock, type Json } from '../../src/core/util';
import { DRIVERS } from '../../src/devices';

export const AUTH = '/globalPlatform/api/accountAuth/v1/authByPWDOrOTM';
export const EMAIL = '/globalPlatform/api/accountAuth/v1/sendVerifyEmailCodeNoAuth';
export const VERIFY = '/globalPlatform/api/accountAuth/v1/authBy2fa';
export const LOGIN = '/user/api/accountManage/v1/loginByAuthorizeCode4Vesync';
export const TRUST = '/globalPlatform/api/accountDataManage/v1/trustOrRevokeDevice';
export const DEVICES = '/cloud/v1/deviceManaged/devices';
export const DEVICE = '/cloud/v2/deviceManaged/bypassV2';
export const FIRMWARE = '/cloud/v2/deviceManaged/getFirmwareUpdateInfoList';
export const US = 'smartapi.vesync.com';
export const EU = 'smartapi.vesync.eu';

export const USER = 'someone@example.com';
export const PASS = 'hunter2-secret';
export const OLD = 'sample_tk';
export const NEW = 'new_tk_value';
export const ACCOUNT = 'sample_id';
export const TERMINAL = '2124569cc4905328aac52b39669b1b15e';
export const NOW = 1798804800;

export const body = (code = 0, msg: string | null = 'Success', extra: Json = {}): Json => ({ code, traceId: 'TRACE_ID', msg, ...extra });
export const SUCCESS = body();
export const TOKEN_ERROR = body(-11001000, 'Token expired');
export const RATE_LIMIT = body(-11003000, 'Rate limit exceeded');
export const SERVER_ERROR = body(-11102000, 'Server error');
export const BAD_PASSWORD = body(-11201000, 'Invalid credentials');

export const AUTH_OK: Json = {
  traceId: 'TRACE_ID', code: 0, msg: null,
  result: { accountID: ACCOUNT, avatarIcon: '', nickName: '', mailConfirmation: true, registerSourceDetail: null, verifyEmail: USER, bizToken: null, mfaMethodList: null, authorizeCode: 'AUTHORIZATION_CODE', userType: '1' },
};
export const challenge = (changes: Json = {}): Json => ({
  traceId: 'TRACE_ID', code: -11257129, msg: 'user login requires 2fa authentication',
  result: { accountID: null, authorizeCode: null, bizToken: 'CHALLENGE_TOKEN', mfaMethodList: ['email', 'otp', 'backupCode'], ...changes },
});
export const CHALLENGE = challenge();
export const emailSent = (verifiedEmail: string | null = null): Json => ({ traceId: 'TRACE_ID', code: 0, msg: 'request success', result: { verifiedEmail, accountLockTimeInSec: null } });
export const verified = (changes: Json = {}): Json => ({ traceId: 'TRACE_ID', code: 0, msg: 'request success', result: { accountID: ACCOUNT, authorizeCode: 'AUTHORIZATION_CODE', newBackupCode: null, ...changes } });
export const TRUST_OK: Json = { traceId: 'TRACE_ID', code: 0, msg: 'request success', result: null };
export const loginOk = (token = NEW, changes: Json = {}): Json => ({
  traceId: 'TRACE_ID', code: 0, msg: 'request success', module: null, stacktrace: null,
  result: { birthday: '', gender: '', acceptLanguage: 'en', measureUnit: 'Imperial', regionType: 1, currentRegion: 'US', token, countryCode: 'US', accountID: ACCOUNT, bizToken: null, ...changes },
});
export const crossRegion = (changes: Json = {}): Json => ({
  traceId: 'TRACE_ID', code: -11260022, msg: 'login trigger cross region error.', module: null, stacktrace: null,
  result: { birthday: null, gender: null, acceptLanguage: null, measureUnit: null, regionType: 1, currentRegion: 'EU', token: null, countryCode: 'DE', accountID: ACCOUNT, bizToken: 'BIZ_TOKEN', ...changes },
});
export const exchangeError = (code: number): Json => ({ traceId: 'TRACE_ID', code, msg: 'Login failed', result: { accountID: ACCOUNT, acceptLanguage: 'en', countryCode: 'US', token: '' } });

export const DEHUM = 'LDH-H251S-WUS';
export const item = (cid = 'cid-0001', extra: Json = {}): Json => ({
  extension: null, isOwner: true, authKey: null, deviceStatus: 'on', connectionStatus: 'online', connectionType: 'wifi', mode: null, speed: null,
  deviceProps: null, configModule: 'ConfigModule', deviceRegion: 'US', deviceName: `Name ${cid}`, type: 'wifi-air', cid, uuid: `uuid-${cid}`, macID: `mac-${cid}`, deviceType: DEHUM, ...extra,
});
export const deviceList = (...items: unknown[]): Json => ({ code: 0, traceId: 'TRACE_ID', msg: 'Success', result: { pageNo: 1, pageSize: 100, total: items.length, list: items } });
export const status = (result: Json = { powerSwitch: 1, humidity: 55 }): Json => ({ traceId: '1', code: 0, msg: 'ok', result: { traceId: '1', code: 0, result } });

export interface Sent extends HttpRequest { host: string; path: string; json: Json }
export class Reply { constructor(readonly status: number, readonly body: unknown = null) {} }
export type Answer = Json | null | Reply | Error;
export type Handler = (req: Sent) => Answer | Promise<Answer>;

export const tick = (n = 1): Promise<void> => new Promise((r) => { const f = (i: number) => (i <= 0 ? r() : setImmediate(() => f(i - 1))); f(n); });
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export class FakeApi {
  sent: Sent[] = [];
  queue: Answer[] = [];
  handler: Handler | null = null;
  delay = false;
  active = 0;
  peak = 0;

  reply(...answers: Answer[]): this { this.queue.push(...answers); return this; }
  get paths(): string[] { return this.sent.map((s) => s.path); }
  count(path: string): number { return this.sent.filter((s) => s.path === path).length; }
  get last(): Sent { return this.sent[this.sent.length - 1]; }

  transport: Transport = async (req): Promise<HttpResponse> => {
    const url = new URL(req.url);
    const s: Sent = { ...req, body: req.body ? structuredClone(req.body) : null, headers: { ...req.headers }, host: url.host, path: url.pathname, json: req.body ? structuredClone(req.body) : {} };
    this.sent.push(s);
    this.peak = Math.max(this.peak, ++this.active);
    try {
      if (this.delay) await tick(2);
      let a: Answer;
      if (this.queue.length) a = this.queue.shift()!;
      else if (this.handler) a = await this.handler(s);
      else throw new Error(`unexpected request ${s.path}`);
      if (a instanceof Error) throw a;
      if (a instanceof Reply) return { status: a.status, body: a.body };
      return { status: 200, body: a === null ? null : structuredClone(a) };
    } finally {
      this.active--;
    }
  };
}

export class MemLog implements Logger {
  lines: { level: string; text: string }[] = [];
  private add(level: string, m: string, a: unknown[]) { this.lines.push({ level, text: [m, ...a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? format(x) : JSON.stringify(x)))].join(' ') }); }
  debug(m: string, ...a: unknown[]) { this.add('debug', m, a); }
  info(m: string, ...a: unknown[]) { this.add('info', m, a); }
  warn(m: string, ...a: unknown[]) { this.add('warn', m, a); }
  error(m: string, ...a: unknown[]) { this.add('error', m, a); }
  at(level: string): string[] { return this.lines.filter((l) => l.level === level).map((l) => l.text); }
  get problems(): string[] { return this.lines.filter((l) => l.level === 'warn' || l.level === 'error').map((l) => l.text); }
  get text(): string { return this.lines.map((l) => l.text).join('\n'); }
}

export class MemStore implements SessionStore {
  saves = 0;
  clears = 0;
  loads = 0;
  gate: Promise<void> | null = null;
  constructor(public data: any = null) {}
  async load(): Promise<Session | null> { this.loads++; return this.data ? { ...this.data } : null; }
  async save(s: Session): Promise<void> { if (this.gate) await this.gate; this.saves++; this.data = { ...s }; }
  async clear(): Promise<void> { this.clears++; this.data = null; }
}

export const session = (extra: Partial<Session> = {}): Session => ({ token: OLD, accountId: ACCOUNT, countryCode: 'US', region: 'US', ...extra });

export function setup(opts: VeSyncOptions = {}, authed = true) {
  const api = new FakeApi();
  const log = new MemLog();
  const m = new VeSync({ username: USER, password: PASS, terminalId: TERMINAL, transport: api.transport, logger: log, ...opts });
  if (authed) m.setCredentials(session());
  return { api, log, m };
}

export const deviceBody = (token = OLD): Json => ({ method: 'bypassV2', token, accountID: ACCOUNT, cid: 'sample-cid' });

/** Freeze the clock; returns a setter for advancing it. */
export function freezeClock(start = NOW) {
  const real = clock.now;
  const c = { now: start, advance(s: number) { c.now += s; }, restore() { clock.now = real; } };
  clock.now = () => c.now;
  return c;
}

export const jwt = (payload: Json) => ['{"alg":"none"}', JSON.stringify(payload), 'sig'].map((p, i) => (i < 2 ? Buffer.from(p).toString('base64url') : p)).join('.');

/** Strip per-request trace ids after checking their shape. */
export function noTrace(b: Json): Json {
  if (!/^APP[0-9a-z]{4}\d+-\d{5}$/.test(b.traceId)) throw new Error(`bad traceId ${b.traceId}`);
  return { ...b, traceId: 'TRACE_ID' };
}

export const authContext = (country = 'US'): Json => ({
  acceptLanguage: 'en', accountID: '', clientInfo: 'tsvesync', clientType: 'vesyncApp', clientVersion: 'VeSync 5.6.60', debugMode: false,
  osInfo: 'Android', terminalId: TERMINAL, timeZone: 'America/New_York', token: '', userCountryCode: country, appID: 'eldodkfj', sourceAppID: 'eldodkfj', traceId: 'TRACE_ID',
});
export const loginBody = (country = 'US', extra: Json = {}): Json => ({
  method: 'loginByAuthorizeCode4Vesync', authorizeCode: 'AUTHORIZATION_CODE', acceptLanguage: 'en', accountID: '', clientInfo: 'tsvesync', clientType: 'vesyncApp',
  clientVersion: 'VeSync 5.6.60', debugMode: false, emailSubscriptions: false, osInfo: 'Android', terminalId: TERMINAL, timeZone: 'America/New_York', token: '',
  userCountryCode: country, traceId: 'TRACE_ID', ...extra,
});

// ---- fake driver ----

export class FakeDevice extends VeSyncBaseToggleDevice {
  static built = 0;
  static onBuild: ((d: DeviceDetails) => void) | null = null;
  static onUpdate: ((d: FakeDevice) => Promise<void> | void) | null = null;
  constructor(details: DeviceDetails, manager: DeviceManager, config: DeviceMapEntry) {
    super(details, manager, config);
    FakeDevice.onBuild?.(details);
    FakeDevice.built++;
    this.state = new DeviceState(details);
  }
  async getDetails(): Promise<void> {
    if (FakeDevice.onUpdate) await FakeDevice.onUpdate(this);
    this.processResponse('getDetails', await this.callBypassV2('getStatus'));
  }
  async toggleSwitch(): Promise<boolean> { return this.commandV2('toggleSwitch', 'setSwitch', {}); }
}

/** Register FakeDevice for one model of each family. Returns deviceType per family and a restore function. */
export function installFakeDrivers() {
  const saved = new Map<string, any>();
  const types = {} as Record<ProductType, string>;
  for (const e of DEVICE_MAP) {
    if (types[e.productType] || e.productType === 'dehumidifier' || !e.devTypes.length) continue;
    types[e.productType] = e.devTypes[0];
    if (!saved.has(e.className)) saved.set(e.className, DRIVERS[e.className]);
    DRIVERS[e.className] = FakeDevice as any;
  }
  FakeDevice.built = 0;
  FakeDevice.onBuild = FakeDevice.onUpdate = null;
  return {
    types,
    restore() {
      for (const [k, v] of saved) { if (v) DRIVERS[k] = v; else delete DRIVERS[k]; }
      FakeDevice.onBuild = FakeDevice.onUpdate = null;
    },
  };
}

export const exact = (cls: new (...a: any[]) => Error, re?: RegExp) => (e: any) => {
  assert.equal(e.constructor, cls, `got ${e?.constructor?.name}: ${e?.message}`);
  if (re) assert.match(e.message, re);
  return true;
};

export async function caught<T extends Error = any>(p: Promise<unknown>, cls: new (...a: any[]) => T, re?: RegExp): Promise<T> {
  try { await p; } catch (e: any) {
    assert.ok(e instanceof cls, `got ${e?.constructor?.name}: ${e?.message}`);
    if (re) assert.match(e.message, re);
    return e;
  }
  throw new assert.AssertionError({ message: `expected ${cls.name}` });
}

