import {
  APP_ID, APP_VERSION, BYPASS_HEADER_UA, BYPASS_V1_PATH, BYPASS_V2_PATH, CLIENT_TYPE, DEFAULT_LANGUAGE,
  DEFAULT_REGION, PHONE_BRAND, PHONE_OS, USER_TYPE, isOnStatus,
} from './const';
import type { DeviceMapEntry, ProductType } from './deviceMap';
import { type ResponseInfo, parseErrorCode } from './errors';
import { type Logger, REDACTED } from './logger';
import { Timer } from './timer';
import { type Json, type Schema, clock, isDict, isNil, nowSeconds, omitNil, parseModel, toInt } from './util';

/** What a device needs from its manager. */
export interface DeviceManager {
  readonly token: string;
  readonly accountId: string;
  readonly countryCode: string;
  readonly currentRegion: string;
  readonly timeZone: string;
  readonly terminalId: string;
  readonly phoneBrand: string;
  readonly logger: Logger;
  /**
   * Send one API request. Resolves with the parsed body (null if not a JSON object) and HTTP status.
   * Rejects with a VeSyncError subclass for transport, token, rate-limit, credential and server errors.
   */
  callApi(path: string, method: string, body?: Json | null, headers?: Record<string, string> | null): Promise<[Json | null, number]>;
}

/** Normalized device-list entry. */
export interface DeviceDetails {
  deviceRegion: string;
  isOwner: boolean;
  deviceName: string;
  cid: string;
  connectionType: string;
  deviceType: string;
  type: string;
  configModule: string;
  uuid: string | null;
  macID: string;
  mode: string;
  deviceImg: string;
  speed: string | null;
  currentFirmVersion: string | null;
  subDeviceType: string | null;
  subDeviceNo: number | null;
  deviceStatus: string;
  connectionStatus: string;
  extension: Json | null;
}

const str = (v: unknown, d = ''): string => (isNil(v) ? d : String(v));
const nstr = (v: unknown): string | null => (isNil(v) ? null : String(v));

export function normalizeDeviceDetails(raw: Json): DeviceDetails | null {
  if (!isDict(raw) || isNil(raw.deviceType)) return null;
  const d: Json = { ...raw };
  if (isDict(d.deviceProp)) {
    const p = d.deviceProp;
    if (!isNil(p.powerSwitch)) d.deviceStatus = p.powerSwitch === 1 ? 'on' : 'off';
    if (!isNil(p.connectionStatus)) d.connectionStatus = p.connectionStatus;
    if (!isNil(p.wifiMac)) d.macID = p.wifiMac;
  }
  const cid = d.cid ?? d.uuid ?? d.macID;
  if (isNil(cid) || cid === '') return null;
  return {
    deviceRegion: str(d.deviceRegion),
    isOwner: Boolean(d.isOwner ?? true),
    deviceName: str(d.deviceName),
    cid: String(cid),
    connectionType: str(d.connectionType),
    deviceType: String(d.deviceType),
    type: str(d.type),
    configModule: str(d.configModule),
    uuid: nstr(d.uuid),
    macID: str(d.macID),
    mode: str(d.mode),
    deviceImg: str(d.deviceImg),
    speed: nstr(d.speed),
    currentFirmVersion: nstr(d.currentFirmVersion),
    subDeviceType: nstr(d.subDeviceType),
    subDeviceNo: toInt(d.subDeviceNo),
    deviceStatus: str(d.deviceStatus, 'off'),
    connectionStatus: str(d.connectionStatus, 'offline'),
    extension: isDict(d.extension) ? d.extension : null,
  };
}

/** Unique key for a device. Only real sub-devices (number 1 and up) get a suffix. */
export const deviceKey = (cid: string, subDeviceNo: number | null = null): string => (subDeviceNo !== null && subDeviceNo > 0 ? `${cid}_${subDeviceNo}` : cid);

export const bypassHeaders = (): Record<string, string> => ({
  'Content-Type': 'application/json; charset=UTF-8',
  'User-Agent': BYPASS_HEADER_UA,
});

export const legacyHeaders = (m: DeviceManager): Record<string, string> => ({
  'accept-language': 'en',
  accountId: m.accountId,
  appVersion: APP_VERSION,
  'content-type': 'application/json',
  tk: m.token,
  tz: m.timeZone,
});

export const BYPASS_V2_KEYS = ['acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule', 'debugMode', 'method',
  'phoneBrand', 'phoneOS', 'traceId', 'timeZone', 'token', 'userCountryCode', 'deviceId', 'configModel'] as const;
export const BYPASS_V1_KEYS = [...BYPASS_V2_KEYS.slice(0, 13), 'uuid', 'deviceId', 'configModel'] as const;

export function requestDefaults(m: DeviceManager): Json {
  return {
    userType: USER_TYPE, appVersion: APP_VERSION, clientType: CLIENT_TYPE, appId: APP_ID, phoneBrand: m.phoneBrand || PHONE_BRAND,
    phoneOS: PHONE_OS, deviceRegion: DEFAULT_REGION, countryCode: DEFAULT_REGION, userCountryCode: DEFAULT_REGION,
    acceptLanguage: DEFAULT_LANGUAGE, terminalId: m.terminalId, debugMode: false, traceId: String(nowSeconds()),
  };
}

/** Fill request keys from defaults, then the manager. */
export function managerAttributes(m: DeviceManager, keys: readonly string[]): Json {
  const defaults = requestDefaults(m);
  const own: Json = {
    token: m.token, accountID: m.accountId, timeZone: m.timeZone, homeTimeZone: m.timeZone,
    userCountryCode: m.countryCode, countryCode: m.countryCode, region: m.countryCode, currentRegion: m.currentRegion,
  };
  const out: Json = {};
  for (const k of keys) {
    const v = own[k] ?? defaults[k];
    if (!isNil(v)) out[k] = v;
  }
  return out;
}

export class DeviceState {
  deviceStatus: string;
  connectionStatus: string;
  /** Unix seconds of the last processed response. */
  lastUpdateTs: number | null = null;
  activeTime: number | null = null;
  timer: Timer | null = null;

  constructor(details: DeviceDetails) {
    this.deviceStatus = details.deviceStatus || 'unknown';
    this.connectionStatus = details.connectionStatus || 'unknown';
  }

  updateTs(): void {
    this.lastUpdateTs = nowSeconds();
  }

  /** Plain snapshot of public fields and getters. */
  toJSON(): Json {
    const out: Json = {};
    const self = this as unknown as Json;
    for (const k of Object.keys(this)) if (!k.startsWith('_')) out[k] = self[k];
    for (let p = Object.getPrototypeOf(this); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) {
        if (d.get && !k.startsWith('_') && !(k in out)) out[k] = self[k];
      }
    }
    return out;
  }
}

export interface BypassV2Options { method?: string; endpoint?: string; payloadUpdate?: Json }
export interface BypassV1Options { method?: string; endpoint?: string; data?: Json }

export abstract class VeSyncBaseDevice<S extends DeviceState = DeviceState, M extends DeviceMapEntry = DeviceMapEntry> {
  declare protected readonly manager: DeviceManager;
  declare state: S;
  readonly config: M;
  readonly productType: ProductType;
  enabled = true;
  /** Outcome of the most recent API call for this device. */
  lastResponse: ResponseInfo | null = null;
  deviceName: string;
  readonly deviceImage: string;
  readonly cid: string;
  readonly connectionType: string;
  readonly deviceType: string;
  readonly type: string;
  readonly uuid: string | null;
  readonly configModule: string;
  readonly macId: string;
  currentFirmVersion: string | null;
  latestFirmVersion: string | null = null;
  readonly deviceRegion: string;
  pid: string | null = null;
  readonly subDeviceNo: number | null;
  readonly features: readonly string[];
  /** Unix seconds of the last successful status read. */
  lastSuccessTs: number | null = null;
  /** Connection status from the most recent device list. */
  listedConnectionStatus: string;

  constructor(details: DeviceDetails, manager: DeviceManager, config: M) {
    Object.defineProperty(this, 'manager', { value: manager, enumerable: false });
    this.config = config;
    this.productType = config.productType;
    this.deviceName = details.deviceName;
    this.deviceImage = details.deviceImg;
    this.cid = details.cid;
    this.connectionType = details.connectionType;
    this.deviceType = details.deviceType;
    this.type = details.type;
    this.uuid = details.uuid;
    this.configModule = details.configModule;
    this.macId = details.macID;
    this.currentFirmVersion = details.currentFirmVersion;
    this.deviceRegion = details.deviceRegion;
    this.subDeviceNo = details.subDeviceNo;
    this.features = config.features;
    this.listedConnectionStatus = details.connectionStatus;
  }

  /** Unique key across sub-devices that share a cid. */
  get id(): string {
    return deviceKey(this.cid, this.subDeviceNo);
  }
  get isOn(): boolean {
    return isOnStatus(this.state.deviceStatus);
  }
  get isOnline(): boolean {
    return this.state.connectionStatus === 'online';
  }
  get firmwareUpdate(): boolean {
    return this.latestFirmVersion !== null && this.latestFirmVersion !== this.currentFirmVersion;
  }
  hasFeature(feature: string): boolean {
    return this.features.includes(feature);
  }

  /**
   * Controls and sensors this device really has, beyond pyvesync's feature flags.
   * Keys are camelCase, e.g. `childLock`, `display`, `timer`, `pm25`. Consumers should rely on this.
   */
  get capabilities(): Readonly<Record<string, boolean>> {
    return { timer: this.supportsTimer };
  }
  supports(capability: string): boolean {
    return this.capabilities[capability] === true;
  }
  get supportsTimer(): boolean {
    return this.implements('setTimer');
  }

  /** True when a concrete driver overrides the given base method. */
  protected implements(method: string): boolean {
    let owner: object | null = null;
    for (let p = Object.getPrototypeOf(this); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      if (Object.hasOwn(p, method)) owner = p;
    }
    const self = this as unknown as Json;
    return owner !== null && self[method] !== (owner as Json)[method];
  }

  abstract getDetails(): Promise<void>;

  /** Refresh state. Resolves true when the status read succeeded. */
  async update(): Promise<boolean> {
    this.lastResponse = null;
    this._statusTimer = null;
    const before = this.state?.timer ?? null;
    this._noteTimerChange();
    await this.getDetails();
    const r = this.lastResponse as ResponseInfo | null;
    const ok = r !== null && r.code === 0;
    if (ok) {
      this.lastSuccessTs = nowSeconds();
      const outer: unknown = isDict(r.responseData) ? r.responseData.result : null;
      const inner = isDict(outer) ? outer.result : null;
      if (isDict(inner)) {
        const left = toInt(inner.timerRemain ?? (isDict(inner.extension) ? inner.extension.timer_remain : null));
        // On lagging models the countdown can predate a recent local timer command.
        const lagging = this.supportsTimer && this._timerChangedAt !== undefined && Math.abs(clock.now() - this._timerChangedAt) < this.statusLagSeconds;
        if (left !== null && !lagging) this._statusTimer = { left, before, after: this.state?.timer ?? null, at: clock.now() };
      }
    }
    this._seenTimer = this.state?.timer ?? null;
    return ok;
  }

  /** Start a countdown. `duration` is in seconds. */
  async setTimer(_duration: number, _action?: string | null): Promise<boolean> {
    return this.unsupported('setTimer');
  }
  async getTimer(): Promise<Timer | null> {
    return null;
  }
  async clearTimer(): Promise<boolean> {
    return this.unsupported('clearTimer');
  }

  /** True when `getDetails()` already keeps `state.timer` current. */
  get timerInStatus(): boolean {
    return false;
  }

  /**
   * Seconds by which status reads can lag behind commands on this model, or 0 when no such lag is known.
   * `update()` still applies what the cloud reports. Consumers that poll can keep commanded values this long.
   */
  get statusLagSeconds(): number {
    return 0;
  }

  /** Countdown reported by the last status read, and the timer known before it. */
  declare private _statusTimer: { left: number; before: Timer | null; after: Timer | null; at: number } | null;

  declare private _seenTimer: Timer | null | undefined;
  declare private _timerChangedAt: number | undefined;

  /** Remember when the timer was changed outside `update()` and `refreshTimer()`. */
  private _noteTimerChange(): void {
    if ((this._seenTimer ?? null) !== (this.state?.timer ?? null)) this._timerChangedAt = clock.now();
  }

  /**
   * Bring `state.timer` up to date after `update()`, whatever the driver.
   * Uses the countdown in the status when there is one, and otherwise asks the device.
   * Keeps the known timer if the read fails.
   */
  async refreshTimer(): Promise<Timer | null> {
    this._noteTimerChange();
    try {
      return await this._refreshTimer();
    } finally {
      this._seenTimer = this.state.timer ?? null;
    }
  }

  private async _refreshTimer(): Promise<Timer | null> {
    let hint = this._statusTimer;
    this._statusTimer = null;
    // A timer command since the status read, or a long gap, makes the countdown stale.
    if (hint && (hint.after !== (this.state.timer ?? null) || Math.abs(clock.now() - hint.at) > 30)) hint = null;
    if (!this.supportsTimer && hint && hint.left <= 0) return (this.state.timer = null);
    if (!this.supportsTimer || this.timerInStatus) return this.state.timer;
    let before = this.state.timer;
    if (hint) {
      if (hint.left <= 0) return (this.state.timer = null);
      const known = hint.before;
      if (known && known.running && Math.abs(known.timeRemaining - hint.left) <= 60 && hint.left <= known.timerDuration) {
        return (this.state.timer = new Timer({ timerDuration: known.timerDuration, action: known.action, id: known.id, remaining: hint.left }));
      }
      before = new Timer({ timerDuration: hint.left, action: this.isOn ? 'off' : 'on' });
    }
    const saved = this.lastResponse;
    const conn = this.state.connectionStatus;
    const power = this.state.deviceStatus;
    this.state.timer = null;
    this.lastResponse = null;
    try {
      await this.getTimer();
      const r = this.lastResponse as ResponseInfo | null;
      if (this.state.timer === null && r !== null && r.code !== 0) this.state.timer = before;
    } catch (e) {
      this.state.timer = before;
      throw e;
    } finally {
      this.lastResponse = saved;
      this.state.connectionStatus = conn;
      this.state.deviceStatus = power;
    }
    return this.state.timer;
  }

  // ---- helpers for drivers ----

  protected get log(): Logger {
    return this.manager.logger;
  }

  protected unsupported(what: string): false {
    this.log.debug(`${this.deviceName}: ${what} is not supported on ${this.deviceType}`);
    return false;
  }

  protected invalid(what: string): false {
    this.log.warn(`${this.deviceName}: ${what}`);
    return false;
  }

  /** Guard for timer arguments. Rejects only values that cannot be sent. */
  protected validTimerArgs(duration: unknown, action?: unknown): boolean {
    if (typeof duration !== 'number' || !Number.isFinite(duration)) return this.invalid(`Invalid timer duration ${String(duration)}`);
    if (!isNil(action) && typeof action !== 'string') return this.invalid(`Invalid timer action ${String(action)}`);
    return true;
  }

  protected requestBody(keys: readonly string[]): Json {
    const body = managerAttributes(this.manager, keys);
    const own: Json = {
      cid: this.cid, deviceId: this.cid, configModule: this.configModule, configModel: this.configModule,
      uuid: this.uuid, deviceRegion: this.deviceRegion, subDeviceNo: this.subDeviceNo, macId: this.macId,
    };
    for (const k of keys) if (!isNil(own[k])) body[k] = own[k];
    return body;
  }

  protected buildBypassV2(payloadMethod: string, data?: Json | null, opts: BypassV2Options = {}): Json {
    const body = this.requestBody(BYPASS_V2_KEYS);
    body.method = opts.method ?? 'bypassV2';
    body.payload = omitNil({ data: data ?? {}, method: payloadMethod, source: 'APP', ...opts.payloadUpdate });
    return body;
  }

  protected async callBypassV2(payloadMethod: string, data?: Json | null, opts: BypassV2Options = {}): Promise<Json | null> {
    const [resp] = await this.manager.callApi(BYPASS_V2_PATH + (opts.endpoint ?? 'bypassV2'), 'post', this.buildBypassV2(payloadMethod, data, opts), bypassHeaders());
    return resp;
  }

  protected buildBypassV1(opts: BypassV1Options = {}): Json {
    const body = this.requestBody(BYPASS_V1_KEYS);
    body.method = opts.method ?? 'bypass';
    return omitNil({ ...body, ...opts.data });
  }

  /** POST /cloud/v1/deviceManaged/<endpoint>. With a single string, it is both method and endpoint. */
  protected async callBypassV1(methodOrOpts: string | BypassV1Options = {}, data?: Json): Promise<Json | null> {
    const opts = typeof methodOrOpts === 'string' ? { method: methodOrOpts, endpoint: methodOrOpts, data } : methodOrOpts;
    const [resp] = await this.manager.callApi(BYPASS_V1_PATH + (opts.endpoint ?? 'bypass'), 'post', this.buildBypassV1(opts), bypassHeaders());
    return resp;
  }

  /** Record the outcome and connection status. Returns the response only on success. */
  protected processResponse(method: string, resp: Json | null | undefined): Json | null {
    this.state.updateTs();
    if (!isDict(resp)) {
      this.markInvalid(method, `No response from API for ${method}`);
      return null;
    }
    const info = parseErrorCode(resp);
    this.state.connectionStatus = info.deviceOnline ? 'online' : 'offline';
    info.responseData = resp;
    this.lastResponse = info;
    if (info.code !== 0) {
      const msg = `${this.deviceName} (${this.deviceType}) ${method}: ${info.message} [${info.code}]`;
      if (info.deviceOnline) this.log.warn(msg);
      else this.log.debug(msg);
      return null;
    }
    return resp;
  }

  protected markInvalid(method: string, message = `Invalid response for ${method}`): null {
    this.lastResponse = { name: 'INVALID_RESPONSE', errorType: 'bad_response', message, criticalError: false, operationalError: false, deviceOnline: true, code: null };
    this.log.debug(`${this.deviceName}: ${message}`);
    return null;
  }

  /** Validate a model, recording a bad response on failure. */
  protected parse<T = Json>(method: string, schema: Schema, data: unknown): T | null {
    return parseModel<T>(schema, data) ?? this.markInvalid(method);
  }

  /** Inner `result.result` of a successful bypassV2 response. */
  protected bypassV2Result(method: string, resp: Json | null): Json | null {
    const r = this.processResponse(method, resp);
    if (!r) return null;
    const outer = r.result;
    if (!isDict(outer) || !('result' in outer) || toInt(outer.code) !== 0 || !isDict(outer.result)) {
      return this.markInvalid(method);
    }
    return outer.result;
  }

  protected bypassV2Model<T = Json>(method: string, resp: Json | null, schema: Schema): T | null {
    const inner = this.bypassV2Result(method, resp);
    return inner ? this.parse<T>(method, schema, inner) : null;
  }

  protected bypassV1Result(method: string, resp: Json | null): Json | null {
    const r = this.processResponse(method, resp);
    if (!r) return null;
    return isDict(r.result) ? r.result : this.markInvalid(method);
  }

  protected bypassV1Model<T = Json>(method: string, resp: Json | null, schema: Schema): T | null {
    const r = this.bypassV1Result(method, resp);
    return r ? this.parse<T>(method, schema, r) : null;
  }

  /** Send a bypassV2 command and report success. */
  protected async commandV2(name: string, payloadMethod: string, data?: Json | null, opts?: BypassV2Options): Promise<boolean> {
    return this.processResponse(name, await this.callBypassV2(payloadMethod, data, opts)) !== null;
  }

  protected async commandV1(name: string, methodOrOpts: string | BypassV1Options, data?: Json): Promise<boolean> {
    return this.processResponse(name, await this.callBypassV1(methodOrOpts, data)) !== null;
  }

  toJSON(redact = false): Json {
    redact = redact === true; // JSON.stringify passes the property key
    const r = this.lastResponse;
    return {
      deviceName: redact ? REDACTED : this.deviceName,
      productType: this.productType,
      model: this.deviceType,
      modelName: this.config.modelName,
      subDeviceNo: this.subDeviceNo,
      type: this.type,
      cid: redact ? REDACTED : this.cid,
      features: this.features,
      capabilities: this.capabilities,
      configModule: this.configModule,
      connectionType: this.connectionType,
      currentFirmVersion: this.currentFirmVersion,
      latestFirmVersion: this.latestFirmVersion,
      lastResponse: r ? { name: r.name, errorType: r.errorType, message: r.message, code: r.code } : null,
      state: this.state.toJSON(),
    };
  }
}

export abstract class VeSyncBaseToggleDevice<S extends DeviceState = DeviceState, M extends DeviceMapEntry = DeviceMapEntry> extends VeSyncBaseDevice<S, M> {
  /** Set power. With no argument, flips the current state. */
  abstract toggleSwitch(toggle?: boolean | null): Promise<boolean>;
  turnOn(): Promise<boolean> {
    return this.toggleSwitch(true);
  }
  turnOff(): Promise<boolean> {
    return this.toggleSwitch(false);
  }
}

export type DeviceConstructor = new (details: DeviceDetails, manager: DeviceManager, config: never) => VeSyncBaseDevice;
export type DriverRegistry = Record<string, DeviceConstructor>;
