import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceManager, VeSyncBaseDevice } from '../../src/core/base';
import { parseErrorCode, raiseApiErrors, VeSyncTokenError } from '../../src/core/errors';
import { silentLogger } from '../../src/core/logger';
import { isDict, type Json } from '../../src/core/util';
import { createDevice } from '../../src/devices';

export const ROOT = process.env.TSVESYNC_ROOT ?? process.cwd();
export const fixture = <T = any>(name: string): T => JSON.parse(readFileSync(join(ROOT, 'test/fixtures', name), 'utf8'));

export interface Call { path: string; method: string; body: Json | null; headers: Record<string, string> | null }
export type Reply = Json | null | ((call: Call) => Json | null);

export const v2 = (result: Json = {}, inner = 0): Json => ({ traceId: '1', code: 0, msg: 'ok', result: { traceId: '1', code: inner, result } });
export const v1 = (result: unknown = {}, code = 0): Json => ({ traceId: '1', code, msg: 'ok', result });

/** In-memory manager for driver tests. */
export class MockManager implements DeviceManager {
  token = 'sample_tk';
  accountId = 'sample_id';
  countryCode = 'US';
  currentRegion = 'US';
  timeZone = 'America/New_York';
  terminalId = '2terminal';
  phoneBrand = 'pyvesync';
  logger = silentLogger;
  calls: Call[] = [];
  queue: { body: any; status?: number }[] = [];
  fallback: Reply = v2();
  /** Apply the transport-level error raising the real manager does. */
  raise = true;

  reply(...bodies: any[]): this {
    this.queue.push(...bodies.map((body) => ({ body })));
    return this;
  }
  get last(): Call { return this.calls[this.calls.length - 1]; }
  get payload(): Json { return this.last.body!.payload; }

  async callApi(path: string, method: string, body?: Json | null, headers?: Record<string, string> | null): Promise<[Json | null, number]> {
    const call = { path, method: method.toLowerCase(), body: body ? JSON.parse(JSON.stringify(body)) : null, headers: headers ?? null };
    this.calls.push(call);
    const next = this.queue.shift() ?? { body: typeof this.fallback === 'function' ? this.fallback(call) : this.fallback };
    const resp = next.body === undefined ? null : structuredClone(next.body);
    if (this.raise && isDict(resp)) {
      const info = parseErrorCode(resp);
      if (info.errorType === 'token_error') throw new VeSyncTokenError(info.message);
      raiseApiErrors(info);
    }
    return [isDict(resp) ? resp : null, next.status ?? 200];
  }

  device<T extends VeSyncBaseDevice = any>(deviceType: string | Json, extra: Json = {}): T {
    const raw = typeof deviceType === 'string'
      ? { deviceType, cid: 'CID', uuid: 'UUID', deviceName: 'Test', connectionStatus: 'online', deviceStatus: 'on', configModule: 'CM', deviceRegion: 'US', macID: 'MAC', type: 'wifi-air', isOwner: true, ...extra }
      : { ...deviceType, ...extra };
    const d = createDevice(raw, this);
    if (!d) throw new Error(`No driver for ${raw.deviceType}`);
    return d as T;
  }
}
