import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { Color } from '../../src/core/colors';
import { DEVICE_MAP, type DeviceMapEntry } from '../../src/core/deviceMap';
import { VeSyncServerError, parseErrorCode } from '../../src/core/errors';
import { Timer } from '../../src/core/timer';
import { clock, isDict, type Json } from '../../src/core/util';
import { MockManager, ROOT, fixture, v2, type Call } from './mock';

// Shared fixtures and replay helpers for the cross-cutting suites in test/robustness.

/** Fixed unix time used by every suite, the same instant the synthetic traces were recorded at. */
export const NOW = 1798804800;

/** Freeze `clock.now` for the enclosing suite. */
export function freezeClock(now = NOW): void {
  const real = clock.now;
  before(() => { clock.now = () => now; });
  after(() => { clock.now = real; });
}

// ---- known issues ----

/**
 * Known bugs of a suite. Each key is a glob over `<check> <className> <model> [<detail>]`, where `*` matches
 * anything and `{a,b}` matches alternatives. Matching cases run as `{ todo: reason }`.
 */
export type KnownIssues = Record<string, string>;

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+?^$()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    .replace(/\{([^}]*)\}/g, (_, alts: string) => `(?:${alts.split(',').join('|')})`);
  return new RegExp(`^${body}$`);
}

export interface CaseRunner {
  (id: string, name: string, fn: () => unknown): void;
  /** The table key matching `id`, if any. */
  known(id: string): string | undefined;
}

/** Build an `it` that marks cases listed in `issues` as todo. */
export function caseRunner(issues: KnownIssues): CaseRunner {
  const table = Object.entries(issues).map(([glob, reason]) => ({ glob, re: globToRegExp(glob), reason, hits: 0 }));
  if (table.length) {
    it('every known issue still names a case', () => {
      assert.deepEqual(table.filter((t) => !t.hits).map((t) => t.glob), [], 'remove stale known issues');
    });
  }
  const find = (id: string) => table.find((t) => t.re.test(id));
  const runner = (id: string, name: string, fn: () => unknown) => {
    const hit = find(id);
    if (hit) {
      hit.hits++;
      it(name, { todo: hit.reason }, async () => { await fn(); });
    } else {
      it(name, async () => {
        try { await fn(); } catch (e) {
          // Name the case so it can be added to the known issues.
          if (e instanceof Error) e.message = `[${id}] ${e.message}`;
          throw e;
        }
      });
    }
  };
  return Object.assign(runner, { known: (id: string) => find(id)?.glob });
}

export const caseId = (check: string, m: { className: string; model: string }, detail?: string): string =>
  [check, m.className, m.model, detail].filter(Boolean).join(' ');

// ---- fixtures ----

export interface RecordedCall { path: string; method: string; body: Json | null; response: Json | null; status?: number }
export interface Step {
  now: number;
  method: string;
  args: any[];
  kwargs?: Json;
  calls: RecordedCall[];
  result: any;
  error?: string;
  state: Json;
  seed?: { state?: Json; device?: Json; stateChamber2?: Json };
}
export interface Trace { id: string; setupEntry: string; className: string; device: Json; steps: Step[] }

export type Protocol = 'v2' | 'v1' | 'legacy';

export interface Model {
  /** setupEntry of the device map. */
  model: string;
  family: string;
  className: string;
  config: DeviceMapEntry | undefined;
  device: Json;
  details: Json;
  success: Json | null;
  protocol: Protocol;
  /** True for models pyvesync does not cover. */
  local: boolean;
}

const localStep = (method: string, args: any[], response: Json): Step => ({
  now: NOW, method, args, calls: [{ path: '/cloud/v2/deviceManaged/bypassV2', method: 'post', body: null, response, status: 200 }],
  result: method === 'getDetails' ? null : true, state: {},
});

/** Models supported only by tsvesync, with example arguments for each command. */
const LOCAL: Record<string, { family: string; className: string; device: Json; details: Json; success: Json; commands: [string, ...any[]][] }> = {
  'LDH-H251S': {
    family: 'dehumidifier',
    className: 'VeSyncDehumidifierH251S',
    device: {
      deviceType: 'LDH-H251S-WUS', cid: 'LDH-H251S-CID', uuid: 'LDH-H251S-UUID', macID: 'LDH-H251S-MACID', deviceName: 'LDH-H251S-NAME',
      configModule: 'ConfigModule', deviceRegion: 'US', connectionType: 'wifi', type: 'wifi-air', isOwner: true,
      deviceStatus: 'on', connectionStatus: 'online',
    },
    details: v2({
      powerSwitch: 1, humidity: 55, targetHumidity: 45, workState: 'dehumidification', workMode: 'auto',
      fanSpeedLevel: 3, manualSpeedLevel: 1, tankInPlace: 1, screenSwitch: 1, screenState: 1,
      errorCodes: [], filterLifePercent: 80, childLockSwitch: 0,
    }),
    success: v2(),
    commands: [
      ['toggleSwitch', false], ['turnOn'], ['turnOff'], ['setMode', 'ventilation'], ['setFanSpeed', 2], ['setHumidity', 50],
      ['toggleDisplay', false], ['toggleChildLock', true],
    ],
  },
};

function protocolOf(details: Json | null): Protocol {
  if (!isDict(details)) return 'v2';
  if (!('code' in details)) return 'legacy';
  return isDict(details.result) && 'code' in details.result && 'result' in details.result ? 'v2' : 'v1';
}

const recorded: Record<string, Json> = fixture('pyvesync/devices.json');

/** bypassV2 status fields that real devices report and pyvesync's fixtures omit. Recorded values win. */
const EXTRA_STATUS: Record<string, Json> = {
  // docs/divergences/purifier-core.md
  'LAP-B851S-WUS': { filterLifePercent: 72 },
};
for (const [model, extra] of Object.entries(EXTRA_STATUS)) {
  const outer = recorded[model]?.details?.result;
  if (isDict(outer) && isDict(outer.result)) outer.result = { ...extra, ...outer.result };
}

/** Every model with a fixture: the pyvesync device map plus local additions. */
export const MODELS: Model[] = [
  ...Object.entries(recorded).map(([model, f]) => ({ model, ...f, local: false })),
  ...Object.entries(LOCAL).map(([model, { commands: _c, ...f }]) => ({ model, ...f, local: true })),
].map((f: any) => ({ ...f, protocol: protocolOf(f.details), config: DEVICE_MAP.find((e) => e.setupEntry === f.model) }));

export const FAMILIES: string[] = [...new Set(MODELS.map((m) => m.family))];
export const modelsOf = (family: string): Model[] => MODELS.filter((m) => m.family === family);

const traceCache = new Map<string, Trace[]>();

/** All recorded traces of a family. */
export function familyTraces(family: string): Trace[] {
  let traces = traceCache.get(family);
  if (!traces) {
    const file = `pyvesync/${family}.json`;
    traces = existsSync(join(ROOT, 'test/fixtures', file)) ? fixture<{ traces: Trace[] }>(file).traces : [];
    for (const [model, f] of Object.entries(LOCAL)) {
      if (f.family !== family) continue;
      traces.push({
        id: `synthetic::${model}::local`, setupEntry: model, className: f.className, device: f.device,
        steps: [localStep('getDetails', [], f.details), ...f.commands.map(([method, ...args]) => localStep(method, args, f.success))],
      });
    }
    traceCache.set(family, traces);
  }
  return traces;
}

export const syntheticTraces = (m: Model): Trace[] =>
  familyTraces(m.family).filter((t) => t.setupEntry === m.model && t.id.startsWith('synthetic::'));

// ---- responses ----

export const REJECT_CODE = -11004000;
export const OFFLINE_CODE = -11300030;

/** An error response in the shape the model's API uses. */
export function errorBody(m: Model, code = REJECT_CODE, msg = 'error'): Json {
  return m.protocol === 'legacy' ? { error: code } : { traceId: '1', code, msg, result: null };
}

/** The object holding status fields inside a response body. */
export function statusFields(body: Json): Json {
  if (!('code' in body)) return body;
  const inner = isDict(body.result) && 'code' in body.result && isDict(body.result.result) ? body.result.result : body.result;
  const keys = Object.keys(inner);
  // Some v1 bodies wrap everything in one key (`light`, `returnStatus`).
  return keys.length === 1 && isDict(inner[keys[0]]) ? inner[keys[0]] : inner;
}

/** Wrap a result in the envelope the model's API uses. */
export function envelope(m: Model, inner: unknown): Json {
  if (m.protocol === 'legacy') return inner as Json;
  if (m.protocol === 'v1') return { traceId: '1', code: 0, msg: 'ok', result: inner };
  return { traceId: '1', code: 0, msg: 'ok', result: { traceId: '1', code: 0, result: inner } };
}

/** Name of the operation a request performs. */
export function opOf(call: { path: string; method: string; body?: Json | null }): string {
  const payload = call.body?.payload?.method;
  if (typeof payload === 'string') return payload;
  const cmd = call.body?.jsonCmd;
  const path = call.path.replace(/\/{2,}/g, '/');
  return `${call.method.toLowerCase()} ${path}${isDict(cmd) ? ` ${Object.keys(cmd).join(',')}` : ''}`;
}

// ---- manager ----

export interface RawCall { path: string; method: string; body: Json | null }

/** MockManager that also keeps request bodies as sent, before JSON serialization hides NaN and undefined. */
export class ProbeManager extends MockManager {
  raw: RawCall[] = [];
  /** Thrown by every request while set. */
  failWith: Error | null = null;
  private status = 200;

  override async callApi(path: string, method: string, body?: Json | null, headers?: Record<string, string> | null): Promise<[Json | null, number]> {
    this.raw.push({ path, method: method.toLowerCase(), body: body ? structuredClone(body) : null });
    if (this.failWith) {
      this.calls.push({ path, method: method.toLowerCase(), body: body ?? null, headers: headers ?? null });
      throw this.failWith;
    }
    if (this.status !== 200 && !this.queue.length) this.queue.push({ body: this.fallback, status: this.status });
    return super.callApi(path, method, body, headers);
  }

  reset(): void {
    this.calls = [];
    this.raw = [];
    this.queue = [];
    this.failWith = null;
    this.status = 200;
  }

  /** Answer every request with `body`. */
  answer(body: Json | null, status = 200): void {
    this.reset();
    this.fallback = body;
    this.status = status;
  }
}

export const transportError = (): VeSyncServerError => new VeSyncServerError('Error connecting to the VeSync API: test');

export interface Rig { m: ProbeManager; dev: any; model: Model }

export function build(model: Model, extra: Json = {}): Rig {
  const m = new ProbeManager();
  m.fallback = model.success;
  return { m, dev: m.device(model.device, extra), model };
}

/** A device that has read its fixture status. */
export async function loaded(model: Model, details: Json = model.details): Promise<Rig> {
  const rig = build(model);
  rig.m.fallback = details;
  await rig.dev.update();
  rig.m.reset();
  rig.m.fallback = model.success;
  return rig;
}

/** Make every following request fail the way the model's API reports a refusal. */
export function reject(rig: Rig): void {
  // The legacy 7A REST API signals most failures through the HTTP status.
  rig.m.answer(errorBody(rig.model), rig.model.protocol === 'legacy' ? 400 : 200);
}

// ---- state inspection ----

/** Raw state, including the second chamber of dual fryers. Values are not serialized. */
export function rawState(dev: any): Json {
  const out: Json = { ...dev.state.toJSON() };
  if (dev.isDualChamber && dev.stateChamber2) out.stateChamber2 = { ...dev.stateChamber2.toJSON() };
  return out;
}

/** Plain copy of the state for comparisons. */
export function snapshot(dev: any, ignore: readonly string[] = ['lastUpdateTs']): Json {
  const out = JSON.parse(JSON.stringify(rawState(dev)));
  for (const s of [out, out.stateChamber2]) if (s) for (const k of ignore) delete s[k];
  return out;
}

function walk(v: unknown, path: string, visit: (v: unknown, path: string) => void, depth = 0): void {
  if (depth > 20) return;
  if (v && typeof v === 'object' && typeof (v as any).toJSON === 'function') v = (v as any).toJSON();
  visit(v, path);
  if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, visit, depth + 1));
  else if (isDict(v)) for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, visit, depth + 1);
}

/** Paths inside `v` holding NaN. */
export function nanPaths(v: unknown, root = 'state'): string[] {
  const out: string[] = [];
  walk(v, root, (x, p) => { if (typeof x === 'number' && Number.isNaN(x)) out.push(p); });
  return out;
}

/** Paths inside `v` that JSON cannot represent faithfully. */
export function unserializable(v: unknown, root = 'state'): string[] {
  const out: string[] = [];
  try { JSON.stringify(v); } catch (e) { return [`${root}: ${String(e)}`]; }
  walk(v, root, (x, p) => {
    const t = typeof x;
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') out.push(`${p} is ${t}`);
    else if (t === 'number' && !Number.isFinite(x)) out.push(`${p} is ${String(x)}`);
    else if (x instanceof Map || x instanceof Set) out.push(`${p} is a ${x.constructor.name}`);
  });
  return out;
}

export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const at = (e.stack ?? '').split('\n').find((l) => /src\//.test(l))?.trim() ?? '';
  return `${e.name}: ${e.message} ${at}`.trim();
}

export async function attempt(fn: () => unknown): Promise<{ result?: any; error?: unknown; threw: boolean }> {
  try { return { result: await fn(), threw: false }; } catch (error) { return { error, threw: true }; }
}

// ---- command replay ----

/** Methods that read from the device and resolve with something other than a boolean. */
export const READS = new Set(['getTimer', 'getWeeklyEnergy', 'getMonthlyEnergy', 'getYearlyEnergy', 'updateEnergy', 'getConfiguration']);
const STATUS = new Set(['getDetails', 'update']);

export function decode(v: any, key = 'arg'): any {
  if (Array.isArray(v)) return v.map((x) => decode(x));
  if (!isDict(v)) return v;
  if (key === 'timer' || v.__type === 'Timer') {
    const t = new Timer({ timerDuration: v.timerDuration, action: v.action, id: v.id, remaining: v.timeRemaining });
    if (v.status === 'paused') t.pause();
    if (v.status === 'done') t.end();
    return t;
  }
  if (isDict(v.hsv) && isDict(v.rgb)) return Object.assign(new Color(v.rgb as any), { hsv: { ...v.hsv }, rgb: { ...v.rgb } });
  const { __type: _t, ...rest } = v;
  return structuredClone(rest);
}

export function argsOf(step: Step): any[] {
  const args = (step.args ?? []).map((a) => decode(a));
  if (step.kwargs) args.push(decode(step.kwargs));
  return args;
}

/** pyvesync records V1-style timer lists for models whose driver here reads the V2 shape. */
function adapt(call: Call, recordedCall: RecordedCall | undefined, body: Json | null): Json | null {
  if (call.body?.payload?.method === 'getTimerV2' && recordedCall?.body?.payload?.method === 'getTimer') {
    const copy = structuredClone(body);
    const inner = copy?.result?.result;
    if (isDict(inner) && Array.isArray(inner.timers)) {
      inner.timers = inner.timers.map(({ action, ...t }: Json) => ({ ...t, startAct: [{ type: 'powerSwitch', num: 0, act: action === 'on' ? 1 : 0 }] }));
    }
    return copy;
  }
  return body;
}

/** Answer requests from a recorded step, matching by operation and falling back to position. */
export function serve(rig: Rig, calls: RecordedCall[], fallback: Json | null = rig.model.success): void {
  const { m } = rig;
  m.reset();
  const left = [...calls];
  m.fallback = (call) => {
    let idx = left.findIndex((c) => opOf(c) === opOf(call));
    if (idx < 0) idx = left.length ? 0 : -1;
    if (idx < 0) return fallback;
    const [c] = left.splice(idx, 1);
    return adapt(call, c, c.response);
  };
}

function applySeed(dev: any, step: Step): void {
  if (!step.seed) return;
  const put = (target: any, values?: Json) => {
    for (const [k, v] of Object.entries(values ?? {})) {
      try { target[k] = decode(v, k); } catch { /* read-only getter */ }
    }
  };
  put(dev, step.seed.device);
  put(dev.state, step.seed.state);
  if (dev.stateChamber2) put(dev.stateChamber2, step.seed.stateChamber2);
}

/** One recorded invocation of a command. */
export interface Sample { trace: Trace; index: number; step: Step }

export interface Command {
  model: Model;
  method: string;
  /** True for reads such as getTimer, which do not resolve with a boolean. */
  read: boolean;
  /** True when pyvesync itself never completed this command with a request. */
  optional: boolean;
  /** Recorded invocations, most promising first. */
  samples: Sample[];
}

const succeededUpstream = (s: Step): boolean =>
  !s.error && s.calls.length > 0 && (s.result === true || (READS.has(s.method) && s.calls.every((c) => !isDict(c.response) || parseErrorCode(c.response).code === 0)));

const commandCache = new Map<string, Command[]>();

/**
 * Commands that succeeded in a synthetic trace of this model. Commands pyvesync failed on internally after a
 * request, or accepted without one, are included as optional because drivers here fix some upstream bugs.
 */
export function commandsOf(model: Model): Command[] {
  const hit = commandCache.get(model.model);
  if (hit) return hit;
  const byMethod = new Map<string, { good: Sample[]; other: Sample[] }>();
  for (const trace of syntheticTraces(model)) {
    if (trace.id.endsWith('::errors')) continue;
    trace.steps.forEach((step, index) => {
      if (STATUS.has(step.method)) return;
      const entry = byMethod.get(step.method) ?? { good: [], other: [] };
      byMethod.set(step.method, entry);
      const sample = { trace, index, step };
      if (succeededUpstream(step)) entry.good.push(sample);
      else if (!String(step.error ?? '').startsWith('VeSync')) entry.other.push(sample);
    });
  }
  const out: Command[] = [];
  for (const [method, { good, other }] of byMethod) {
    // A Python-internal failure after a successful request, or a no-op success, can be a fixed upstream bug.
    const fixed = other.filter(({ step }) => (step.error && step.calls.length > 0) || step.result === true);
    if (!good.length && !fixed.length) continue;
    const ordered = [...good, ...other];
    // Borrow responses for samples recorded without a request.
    const donor = [...good, ...other].find((s) => s.step.calls.length)?.step.calls;
    const samples = ordered.map((s) => (s.step.calls.length || !donor ? s : { ...s, step: { ...s.step, calls: donor } }));
    out.push({ model, method, read: READS.has(method), optional: !good.length, samples });
  }
  commandCache.set(model.model, out);
  return out;
}

export const commandNamed = (model: Model, method: string): Command | undefined => commandsOf(model).find((c) => c.method === method);

/** Replay the steps leading up to a sample. The rig is left ready to run it. */
export async function replayTo(model: Model, sample: Sample): Promise<Rig> {
  const rig = build(model);
  for (const step of sample.trace.steps.slice(0, sample.index)) {
    applySeed(rig.dev, step);
    serve(rig, step.calls);
    await attempt(() => rig.dev[step.method](...argsOf(step)));
  }
  applySeed(rig.dev, sample.step);
  serve(rig, sample.step.calls);
  return rig;
}

export interface Prepared { sample: Sample; baseline: RawCall[] }
const prepared = new WeakMap<Sample, Prepared | null>();

/** Whether the driver accepts this sample and sends a request. */
export async function tryRun(cmd: Command, sample: Sample): Promise<Prepared | null> {
  if (prepared.has(sample)) return prepared.get(sample)!;
  const rig = await replayTo(cmd.model, sample);
  const r = typeof rig.dev[cmd.method] === 'function' ? await attempt(() => rig.dev[cmd.method](...argsOf(sample.step))) : { threw: true, result: undefined };
  const ok = !r.threw && rig.m.raw.length > 0 && (cmd.read || r.result === true);
  const out = ok ? { sample, baseline: rig.m.raw } : null;
  prepared.set(sample, out);
  return out;
}

/** First sample the driver accepts, or null. */
export async function prepare(cmd: Command): Promise<Prepared | null> {
  for (const s of cmd.samples.slice(0, 8)) {
    const p = await tryRun(cmd, s);
    if (p) return p;
  }
  return null;
}

/** A rig positioned just before an accepted invocation of `cmd`. */
export async function ready(cmd: Command, p?: Prepared | null): Promise<Rig & Prepared> {
  const prep = p ?? (await prepare(cmd));
  assert.ok(prep, `${cmd.method}(${JSON.stringify(cmd.samples[0].step.args)}) succeeded in ${cmd.samples[0].trace.id} but not here`);
  return { ...(await replayTo(cmd.model, prep.sample)), ...prep };
}

export const run = (rig: Rig, cmd: Command, sample: Sample): Promise<any> => rig.dev[cmd.method](...argsOf(sample.step));
