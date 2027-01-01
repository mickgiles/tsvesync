import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_REGION_CHANGES } from '../../src/core/const';
import { getDeviceConfig } from '../../src/core/deviceMap';
import { FileSessionStore, VeSync } from '../../src/core/manager';
import type { Session, Transport, VeSyncOptions } from '../../src/core/types';
import { clock, isDict, type Json } from '../../src/core/util';
import { PYVESYNC_COMMIT, PYVESYNC_VERSION } from '../../src/generated/deviceMap';
import { diff } from '../helpers/contract';
import { fixture } from '../helpers/mock';

// Replays the client traces recorded from pyvesync by tools/pyvesync/gen_core_golden.py:
// login, cross-region, two-factor, device trust, discovery, polling, firmware and re-login.

interface Reply { response?: unknown; status?: number; networkError?: string }
interface Call extends Reply { url: string; method: string; headers: Record<string, string>; body: Json | null }
interface Failure { name: string; message?: string; [k: string]: unknown }
interface Step { method: string; args: any[]; now: number; calls: Call[]; unused: Reply[]; result: any; error?: Failure; state: Json }
interface Trace { id: string; options: Partial<VeSyncOptions>; stored?: Json; initialState: Json; steps: Step[] }

const golden = fixture('shared/core.json');
const GROUPS = ['outlets', 'switches', 'bulbs', 'airPurifiers', 'fans', 'humidifiers', 'airFryers', 'thermostats'];
const DEVICE_FIELDS = ['cid', 'subDeviceNo', 'deviceName', 'deviceType', 'productType', 'configModule', 'uuid', 'macId',
  'deviceRegion', 'connectionType', 'type', 'deviceImage', 'currentFirmVersion', 'latestFirmVersion', 'firmwareUpdate'];
const plain = (v: unknown): any => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

/** Fill in the defaults the generator leaves out, and give every step the full expected state. */
function expand(raw: Json): Trace {
  const initialState: Json = structuredClone(raw.initialState ?? golden.initialState);
  let state = initialState;
  const steps = (raw.steps as Json[]).map((s): Step => {
    state = { ...structuredClone(state), ...structuredClone(s.state ?? {}) };
    const calls = (s.calls ?? []).map((c: Json): Call => ({
      ...structuredClone(c), url: c.url, method: c.method ?? 'post', headers: c.headers ?? {},
      body: c.body ? { ...structuredClone(golden.bodyTemplates[new URL(c.url).pathname] ?? {}), ...structuredClone(c.body) } : null,
    }));
    return { method: s.method, args: structuredClone(s.args ?? []), now: s.now ?? golden.now, calls, unused: s.unused ?? [], result: s.result ?? null, error: s.error && { ...s.error }, state };
  });
  return { id: raw.id, options: raw.options ?? {}, stored: raw.stored, initialState, steps };
}

// ---- Intentional divergences (docs/divergences/core.md and shared.md) ----

const UPSTREAM_ISSUES = ' - Please report error to github.com/webdjoe/pyvesync/issues';
const UNEXPECTED = 'Unexpected error during login: ';

function adjustFailure(e: Failure | undefined): void {
  if (!e?.message) return;
  // The server error message omits pyvesync's request to report the error upstream.
  if (e.message.endsWith(UPSTREAM_ISSUES)) e.message = e.message.slice(0, -UPSTREAM_ISSUES.length);
  // Errors for malformed login responses do not include the response body.
  if (e.message.startsWith(UNEXPECTED) && !e.message.startsWith(`${UNEXPECTED}Token expired`)) e.message = UNEXPECTED;
}

function adjustState(s: Json): void {
  // `token` and `accountId` are empty strings before login.
  s.token ??= '';
  s.accountId ??= '';
  // `firmwareUpdate` is false until a firmware check has run.
  for (const d of s.devices) if (d.latestFirmVersion === null) d.firmwareUpdate = false;
}

function adjustCommon(t: Trace): void {
  adjustState(t.initialState);
  for (const s of t.steps) {
    adjustState(s.state);
    adjustFailure(s.error);
    if (s.method === 'concurrent') for (const r of s.result) adjustFailure(r.error);
  }
}

const fail = (s: Step, name: string, message?: string): void => {
  s.result = null;
  s.error = message === undefined ? { name } : { name, message };
};
const succeed = (s: Step, result: unknown): void => {
  s.result = result;
  delete s.error;
};

/** Per-trace corrections. Each edits the expanded trace in place. */
const CORRECTIONS: Record<string, { reason: string; apply: (t: Trace) => void }> = {
  'login::divergence::empty-token': {
    reason: 'an empty token is refused',
    apply: (t) => {
      fail(t.steps[0], 'VeSyncAPIResponseError', 'Missing token in login response');
      t.steps[0].state = t.initialState;
    },
  },
  'login::divergence::null-country': {
    reason: 'a null countryCode keeps the current country',
    apply: (t) => { t.steps[0].state.countryCode = t.initialState.countryCode; },
  },
  'login::divergence::region-conflict': {
    reason: 'a region conflict suggests setting countryCode',
    apply: (t) => { if (t.steps[0].error) t.steps[0].error.message += '. Set countryCode to the country of your VeSync account'; },
  },
  'relogin::divergence::lockout': {
    reason: 'automatic re-login pauses after a lockout',
    apply: (t) => {
      const [, first, second] = t.steps;
      second.calls = second.calls.slice(0, 1);
      fail(second, 'VeSyncTokenError', 'Token expired or invalid - Re-login paused after a lockout');
      second.state = first.state;
    },
  },
  ...Object.fromEntries(['unknown-region', 'missing-region'].map((k) => [`cross-region::divergence::${k}`, {
    reason: 'an unknown region is refused before switching',
    apply: (t: Trace) => { t.steps[0].state = t.initialState; },
  }])),
  'cross-region::divergence::too-many-hops': {
    reason: 'region changes are bounded',
    apply: (t) => {
      const s = t.steps[0];
      // One authorization request, the first exchange and one exchange per followed change.
      s.calls = s.calls.slice(0, 2 + MAX_REGION_CHANGES);
      const last = s.calls[s.calls.length - 2].response as Json;
      fail(s, 'VeSyncLoginError', `Login failed - too many region changes (more than ${MAX_REGION_CHANGES})`);
      s.state = { ...t.initialState, countryCode: last.result.countryCode, currentRegion: last.result.currentRegion };
    },
  },
  'credentials::divergence::lowercase-region': {
    reason: 'setCredentials normalizes the region',
    apply: (t) => { t.steps[0].state.currentRegion = t.steps[0].state.currentRegion.toUpperCase(); },
  },
  'discovery::divergence::renamed': {
    reason: 'refreshing updates deviceName',
    apply: (t) => {
      const s = t.steps[t.steps.length - 1];
      s.state.devices[0].deviceName = (s.calls[0].response as Json).result.list[0].deviceName;
    },
  },
  'discovery::divergence::sparse-entry': {
    reason: 'a device list entry needs only deviceType and an id',
    apply: (t) => {
      const s = t.steps[t.steps.length - 1];
      const { deviceType, cid } = (s.calls[0].response as Json).result.list[0];
      const config = getDeviceConfig(deviceType, '')!;
      succeed(s, true);
      s.state.devices = [{
        instance: 0, className: config.className, cid, subDeviceNo: null, deviceName: '', deviceType, productType: config.productType,
        configModule: '', uuid: null, macId: '', deviceRegion: '', connectionType: '', type: '', deviceImage: '',
        currentFirmVersion: null, latestFirmVersion: null, firmwareUpdate: false, deviceStatus: 'off', connectionStatus: 'offline',
      }];
      s.state.groups = { airPurifiers: [cid] };
    },
  },
  'firmware::divergence::malformed': {
    reason: 'a malformed firmware response raises VeSyncAPIResponseError',
    apply: (t) => {
      for (const s of t.steps) if (s.method === 'checkFirmware' && s.error) fail(s, 'VeSyncAPIResponseError', 'Invalid firmware update response');
    },
  },
};

/** pyvesync client members with another name here, or null where tsvesync has no direct counterpart. */
const RENAMED: Record<string, string | null> = {
  async_call_api: 'callApi', send_2fa_email_code: 'sendTwoFactorEmailCode', complete_2fa_login: 'completeTwoFactorLogin',
  pending_2fa: 'pendingTwoFactor', output_credentials_dict: 'getSession', output_credentials_json: 'getSession',
  load_credentials_from_file: 'connect',
  // Members of VeSyncAuth live on VeSync; sessions, logging and transport are options.
  auth: null, manager: null, credentials_saved: null, save_credentials: null, save_credentials_to_file: null,
  debug: null, check_debug: null, log_to_file: null, session: null,
  in_process: null, language: null, measure_unit: null,
  // Internal steps of discovery.
  process_devices: null, add_device_from_model: null, add_new_devices: null, discard: 'remove',
};
const camel = (s: string): string => s.replace(/_(.)/g, (_, c: string) => c.toUpperCase());

// ---- Replay ----

/** Same normalization as `trace_shape` in gen_core_golden.py. */
function traceShape(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const fragment = String(golden.client.terminalId).slice(-5, -1);
  const s = v.replace(new RegExp(`(?<=[A-Za-z])${fragment}(?=\\d{10})`), '{terminal}')
    .replace(/\d{10,}/g, '{time}').replace(/\d+/g, (d) => `{${'#'.repeat(d.length)}}`);
  return `<traceId ${s}>`;
}

function normalize(v: any, key?: string): any {
  if (Array.isArray(v)) {
    const items = v.map((x) => normalize(x));
    return key === 'cidList' ? items.sort() : items;
  }
  if (isDict(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x, k)]));
  return key === 'traceId' ? traceShape(v) : v;
}

/** The fields of an error that pyvesync recorded. */
function failure(e: any, want?: Failure): Failure {
  const out: Failure = { name: e?.name ?? 'Error' };
  if (!want || want.message === undefined) return out;
  out.message = want.message === UNEXPECTED && String(e.message).startsWith(UNEXPECTED) ? UNEXPECTED : e.message;
  for (const k of Object.keys(want)) if (!(k in out)) out[k] = plain(e[k]);
  return out;
}

const sessionOf = (s: Session | null): Json | null =>
  s && { token: s.token, accountId: s.accountId, countryCode: s.countryCode, region: s.region };

const byId = (a: any, b: any): number => (a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : (a.subDeviceNo ?? 0) - (b.subDeviceNo ?? 0));
const outcomeKey = (r: Json): string => JSON.stringify(r.error ? [r.error.name, r.error.message] : r.result);
const sortOutcomes = (list: Json[]): Json[] => [...list].sort((a, b) => (outcomeKey(a) < outcomeKey(b) ? -1 : outcomeKey(a) > outcomeKey(b) ? 1 : 0));

const tmp = mkdtempSync(join(tmpdir(), 'tsvesync-core-golden-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

async function replay(t: Trace): Promise<void> {
  let queue: Reply[] = [];
  let sent: Json[] = [];
  const transport: Transport = async (req) => {
    sent.push({ url: req.url, method: req.method.toLowerCase(), headers: normalize(plain(req.headers)), body: normalize(plain(req.body)) });
    const r: Reply = queue.shift() ?? golden.unscripted;
    if (r.networkError !== undefined) throw new Error(r.networkError);
    await new Promise((resolve) => setImmediate(resolve));
    return { status: r.status ?? 200, body: structuredClone(r.response ?? null) };
  };

  let store: FileSessionStore | undefined;
  if (t.stored) {
    const file = join(tmp, 'session.json');
    // connect() restores a stored session only when it names the account.
    writeFileSync(file, JSON.stringify({ ...t.stored, username: golden.client.username }));
    store = new FileSessionStore(file);
  }
  // pyvesync's terminal id and client name, so request bodies compare exactly.
  const client = new VeSync({ ...golden.client, ...t.options, transport, sessionStore: store });
  const instances: unknown[] = [];

  const snapshot = async (): Promise<Json> => {
    const p = client.pendingTwoFactor;
    const container = client.devices as any;
    const groups: Json = {};
    for (const g of GROUPS) if (container[g].length) groups[g] = [...container[g]].sort(byId).map((d: any) => d.cid);
    const out: Json = {
      enabled: client.enabled, isAuthenticated: client.isAuthenticated, token: client.token, accountId: client.accountId,
      countryCode: client.countryCode, currentRegion: client.currentRegion, timeZone: client.timeZone,
      // The challenge redacts itself when serialized.
      pendingTwoFactor: p && { bizToken: p.bizToken, methods: [...p.methods], email: p.email, accountId: p.accountId },
      newBackupCode: client.newBackupCode, authStopReason: client.authStopReason,
      devices: (client.devices.toArray() as any[]).sort(byId).map((d) => {
        if (!instances.includes(d)) instances.push(d);
        return {
          instance: instances.indexOf(d), className: d.config.className,
          ...Object.fromEntries(DEVICE_FIELDS.map((f) => [f, d[f]])),
          deviceStatus: d.state.deviceStatus, connectionStatus: d.state.connectionStatus,
        };
      }),
      groups,
    };
    if (store) out.stored = sessionOf(await store.load());
    return plain(out);
  };

  const invoke = async (s: Step): Promise<unknown> => {
    const args = structuredClone(s.args);
    switch (s.method) {
      case 'getSession': return sessionOf(client.getSession());
      case 'restoreSession': return client.connect();
      case 'getByName': return client.devices.getByName(args[0], args[1])?.cid ?? null;
      case 'deviceExists': return client.devices.deviceExists(args[0], args[1]);
      case 'concurrent': {
        const want: Json[] = s.result;
        const out = await Promise.all((args[0] as any[][]).map(async (c) => {
          try { return { result: await (client.callApi as any)(...c) }; } catch (e) { return { error: failure(e, want.find((w) => w.error)?.error) }; }
        }));
        return sortOutcomes(out);
      }
      default: {
        const fn = (client as any)[s.method];
        if (typeof fn !== 'function') assert.fail(`${s.method} is not implemented`);
        return fn.apply(client, args);
      }
    }
  };

  const realNow = clock.now;
  clock.now = () => golden.now;
  try {
    const errors: string[] = [];
    diff(await snapshot(), t.initialState, 'initial', null, errors);
    if (errors.length) assert.fail(errors.join('\n'));

    for (const [i, s] of t.steps.entries()) {
      clock.now = () => s.now;
      queue = [...s.calls, ...s.unused];
      sent = [];
      let result: unknown = null;
      let error: Failure | undefined;
      let thrown = '';
      try { result = await invoke(s); } catch (e) { error = failure(e, s.error); thrown = String(e); }

      if (s.error || error) {
        if (!s.error) errors.push(`threw ${thrown}`);
        else if (!error) errors.push(`expected ${s.error.name} (${s.error.message ?? ''}), got ${JSON.stringify(plain(result))}`);
        else diff(error, s.error, 'error', null, errors);
      } else {
        diff(plain(result), s.method === 'concurrent' ? sortOutcomes(s.result) : s.result, 'result', null, errors);
      }
      const paths = (calls: { url: string }[]) => calls.map((c) => c.url.replace('https://', '')).join(', ');
      if (sent.length !== s.calls.length) errors.push(`made ${sent.length} calls [${paths(sent as Call[])}], want ${s.calls.length} [${paths(s.calls)}]`);
      s.calls.forEach((c, j) => {
        if (sent[j]) diff(sent[j], { url: c.url, method: c.method, headers: c.headers, body: c.body }, `call[${j}]`, null, errors);
      });
      diff(await snapshot(), s.state, 'state', null, errors);
      if (errors.length) assert.fail(`step ${i} ${s.method}(${s.args.map((a) => JSON.stringify(a)).join(', ')})\n  ${errors.join('\n  ')}`);
    }
  } finally {
    clock.now = realNow;
    client.close();
  }
}

describe('pyvesync client traces', () => {
  const traces: Json[] = golden.traces;
  const filter = process.env.TRACE ? new RegExp(process.env.TRACE) : null;

  it('come from the same pyvesync as the generated tables', () => {
    assert.equal(golden.pyvesyncVersion, PYVESYNC_VERSION, 'regenerate with tools/pyvesync/sync.sh');
    assert.equal(golden.commit, PYVESYNC_COMMIT, 'regenerate with tools/pyvesync/sync.sh');
  });

  it('cover every client flow', () => {
    const areas = new Set(traces.map((t) => t.id.split('::')[0]));
    for (const a of ['login', 'cross-region', 'two-factor', 'trust', 'discovery', 'polling', 'firmware', 'relogin']) assert.ok(areas.has(a), a);
  });

  it('has a correction for each recorded divergence, and a trace for each correction', () => {
    const ids = traces.map((t) => t.id as string);
    assert.deepEqual(ids.filter((id) => id.includes('::divergence::') && !CORRECTIONS[id]), []);
    assert.deepEqual(Object.keys(CORRECTIONS).filter((id) => !ids.includes(id)), []);
  });

  it('account for every public member of the pyvesync client', () => {
    const client = new VeSync({ transport: async () => ({ status: 500, body: null }) });
    const missing: string[] = [];
    for (const [cls, names] of Object.entries(golden.surface as Record<string, string[]>)) {
      const target = cls === 'DeviceContainer' ? client.devices : client;
      for (const n of names) {
        const mine = Object.hasOwn(RENAMED, n) ? RENAMED[n] : camel(n);
        if (mine !== null && !(mine in target)) missing.push(`${cls}.${n}`);
      }
    }
    client.close();
    assert.deepEqual(missing, [], 'port these members, or list them in RENAMED with a reason in docs/divergences/core.md');
  });

  for (const raw of traces) {
    if (filter && !filter.test(raw.id)) continue;
    const fix = CORRECTIONS[raw.id];
    it(fix ? `${raw.id} [adjusted: ${fix.reason}]` : raw.id, async () => {
      const t = expand(raw);
      adjustCommon(t);
      fix?.apply(t);
      await replay(t);
    });
  }
});
