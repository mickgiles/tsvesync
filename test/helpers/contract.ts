import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { Color } from '../../src/core/colors';
import { Timer } from '../../src/core/timer';
import { clock, isDict, type Json } from '../../src/core/util';
import { inContractScope } from './contract-scope';
import { MockManager, ROOT, fixture } from './mock';

/** An intentional divergence applied to one trace. `trace: null` skips it. */
export interface Correction {
  reason: string;
  trace: Json | null;
  /**
   * Drop the harness's leniency for this trace: numbers must match exactly (time fields too),
   * a recorded `VeSync*` error must be thrown under the same name, and any other recorded
   * error must resolve to a falsy value.
   */
  strict?: boolean;
}

export interface ContractOptions {
  /** Rewrite expectations for an intentional divergence. Return null when the trace is unaffected. */
  correct?: (trace: Json) => Correction | null;
  /** Only run traces whose setupEntry or className is listed. */
  only?: readonly string[];
  /** Intentional divergences. Each needs a reason and an entry in docs/divergences/. */
  skip?: { match: RegExp; reason: string }[];
  /** State or capability keys excluded from comparison, with a reason. */
  ignore?: Record<string, string>;
  /** Rewrite a recorded call before comparing, for intentional divergences. */
  adjustCall?: (call: Json, trace: Json, step: Json) => Json;
  /** Convert recorded arguments or seed values. */
  decode?: (value: any, key: string) => any;
  /** Normalize an actual state value before comparing. */
  encode?: (value: any, key: string) => any;
  /** Second state object for dual-chamber devices. Defaults to dev.stateChamber2. */
  chamber2?: (dev: any) => any;
  /** Primary state object. Defaults to dev.state. */
  state?: (dev: any) => any;
  /** Absolute tolerance for numbers. */
  tolerance?: number;
}

const VOLATILE: Record<string, string> = { traceId: '<traceId>', terminalId: '<terminalId>', mobileId: '<mobileId>', mobileID: '<mobileId>' };

function scrub(v: any, expected: any): any {
  if (Array.isArray(v)) return v.map((x, i) => scrub(x, expected?.[i]));
  if (!isDict(v)) return v;
  const out: Json = {};
  for (const [k, x] of Object.entries(v)) out[k] = VOLATILE[k] && expected?.[k] === VOLATILE[k] ? VOLATILE[k] : scrub(x, expected?.[k]);
  return out;
}

const plain = (v: any): any => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const lower = (h: Json | null) => (h ? Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])) : {});

/**
 * Collect the differences between two values. `tol` null means exact comparison.
 * Time fields get no extra slack: the recorder and this harness both freeze the clock.
 */
export function diff(actual: any, expected: any, path: string, tol: number | null, out: string[]): void {
  if (tol !== null && typeof actual === 'number' && typeof expected === 'number') {
    if (Math.abs(actual - expected) > tol) out.push(`${path}: got ${actual}, want ${expected}`);
    return;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) { out.push(`${path}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`); return; }
    expected.forEach((e, i) => diff(actual[i], e, `${path}[${i}]`, tol, out));
    return;
  }
  if (isDict(actual) && isDict(expected)) {
    for (const k of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
      if (k === '__type' && tol !== null) continue;
      if (!(k in actual)) out.push(`${path}.${k}: missing, want ${JSON.stringify(expected[k])}`);
      else if (!(k in expected)) out.push(`${path}.${k}: unexpected ${JSON.stringify(actual[k])}`);
      else diff(actual[k], expected[k], `${path}.${k}`, tol, out);
    }
    return;
  }
  if (actual !== expected) out.push(`${path}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

function decodeDefault(v: any, key: string): any {
  if (!isDict(v)) return v;
  if (key === 'timer' || v.__type === 'Timer') {
    const t = new Timer({ timerDuration: v.timerDuration, action: v.action, id: v.id, remaining: v.timeRemaining });
    if (v.status === 'paused') t.pause();
    if (v.status === 'done') t.end();
    return t;
  }
  if (isDict(v.hsv) && isDict(v.rgb)) {
    const c = new Color(v.rgb as any);
    Object.assign(c, { hsv: { ...v.hsv }, rgb: { ...v.rgb } });
    return c;
  }
  return v;
}

// ---- Helpers for `correct` hooks ----

/** Deep equality of two values in their serialized form. */
export const sameValue = (a: unknown, b: unknown): boolean => isDeepStrictEqual(plain(a), plain(b));

/** Run `fn` with the clock frozen at `now`, for building expected timers. */
export function atTime<T>(now: number, fn: () => T): T {
  const real = clock.now;
  clock.now = () => now;
  try { return fn(); } finally { clock.now = real; }
}

/** True when `fixed` expects different initial state, calls, outcomes or state than `recorded`. */
export function traceDiffers(recorded: Json, fixed: Json): boolean {
  const a: Json = { ...recorded.initialState };
  const b: Json = { ...fixed.initialState };
  const check = () => Object.keys({ ...a, ...b }).some((k) => !sameValue(a[k], b[k]));
  if (check()) return true;
  return (recorded.steps as Json[]).some((step, i) => {
    const other: Json = fixed.steps[i];
    Object.assign(a, step.seed?.state, step.state);
    Object.assign(b, other.seed?.state, other.state);
    return check() || !sameValue(step.calls, other.calls) || !sameValue(step.result, other.result) || !sameValue(step.error, other.error);
  });
}

/**
 * Build a `correct` hook from a function that edits a copy of the trace in place.
 * Traces whose expectations come out unchanged are left alone.
 */
export function rewriteTrace(reason: string, edit: (trace: Json) => void, opts: { strict?: boolean } = {}): (trace: Json) => Correction | null {
  return (recorded) => {
    const trace = structuredClone(recorded);
    edit(trace);
    return traceDiffers(recorded, trace) ? { reason, trace, ...opts } : null;
  };
}

/** Replay recorded pyvesync traces against the TypeScript drivers. */
export function contractSuite(family: string, opts: ContractOptions = {}): void {
  const file = `pyvesync/${family}.json`;
  const tol = opts.tolerance ?? 1e-6;
  const ignore = opts.ignore ?? {};
  const decode = (v: any, k: string) => (opts.decode ? opts.decode(v, k) : undefined) ?? decodeDefault(v, k);
  const encode = (v: any, k: string) => plain(opts.encode ? (opts.encode(v, k) ?? v) : v);

  describe(`pyvesync contract: ${family}`, () => {
    if (!existsSync(join(ROOT, 'test/fixtures', file))) {
      it('fixtures exist', () => assert.fail(`missing ${file}`));
      return;
    }
    const data = fixture(file);
    const traces: Json[] = data.traces.filter((t: Json) => inContractScope(t, opts.only));
    const filter = process.env.TRACE ? new RegExp(process.env.TRACE) : null;

    it('has traces', () => assert.ok(traces.length > 0));
    for (const recorded of traces) {
      if (filter && !filter.test(recorded.id)) continue;
      const fix = opts.correct?.(recorded) ?? null;
      const skipped = opts.skip?.find((s) => s.match.test(recorded.id)) ?? (fix && !fix.trace ? fix : undefined);
      const trace = fix?.trace ?? recorded;
      const strict = Boolean(fix?.trace && fix.strict);
      const slack = strict ? null : tol;
      it(fix?.trace ? `${trace.id} [adjusted: ${fix.reason}]` : trace.id, { skip: skipped?.reason }, async () => {
        const realNow = clock.now;
        try {
          const m = new MockManager();
          const { region, ...mgr } = { ...data.manager, ...trace.manager };
          Object.assign(m, mgr, { currentRegion: region ?? 'US' });
          m.raise = trace.raises ?? data.raises ?? false;
          m.fallback = (c) => { throw new Error(`unexpected call ${c.method} ${c.path} ${JSON.stringify(c.body?.payload ?? c.body)}`); };
          if (trace.steps[0]) clock.now = () => trace.steps[0].now;
          const dev: any = m.device(trace.device);
          const errors: string[] = [];

          const compare = (target: any, expected: Json, label: string) => {
            for (const [k, want] of Object.entries(expected)) {
              if (k in ignore) continue;
              if (!(k in target)) { errors.push(`${label}.${k}: not implemented`); continue; }
              diff(encode(target[k], k), want, `${label}.${k}`, slack, errors);
            }
          };
          compare(dev, trace.capabilities ?? {}, 'device');
          const st = opts.state ? opts.state(dev) : dev.state;
          const st2 = trace.initialStateChamber2 ? (opts.chamber2 ? opts.chamber2(dev) : dev.stateChamber2) : null;
          compare(st, trace.initialState ?? {}, 'initial');
          if (trace.initialStateChamber2) { if (st2) compare(st2, trace.initialStateChamber2, 'initial2'); else errors.push('stateChamber2: not implemented'); }
          const expected2: Json = { ...trace.initialStateChamber2 };
          if (errors.length) assert.fail(errors.join('\n'));

          const expectedState: Json = { ...trace.initialState };
          for (const [i, step] of (trace.steps as Json[]).entries()) {
            clock.now = () => step.now;
            for (const [k, v] of Object.entries(step.seed?.device ?? {})) dev[k] = decode(v, k);
            for (const [k, v] of Object.entries(step.seed?.state ?? {})) {
              expectedState[k] = v;
              if (!(k in ignore)) { try { st[k] = decode(v, k); } catch { /* read-only getter */ } }
            }
            for (const [k, v] of Object.entries(step.seed?.stateChamber2 ?? {})) {
              expected2[k] = v;
              if (!(k in ignore)) { try { st2[k] = decode(v, k); } catch { /* read-only getter */ } }
            }
            const label = `step ${i} ${step.method}(${(step.args ?? []).map((a: any) => JSON.stringify(a)).join(', ')})`;
            if (typeof dev[step.method] !== 'function') assert.fail(`${label}: method not implemented`);
            m.calls = [];
            m.queue = step.calls.map((c: Json) => ({ body: c.response, status: c.status }));
            const args = (step.args ?? []).map((a: any) => decode(a, 'arg'));
            if (step.kwargs) args.push(step.kwargs);
            let result: any;
            let error: string | undefined;
            let detail = '';
            try { result = await dev[step.method](...args); } catch (e: any) { error = e?.name ?? 'Error'; detail = String(e?.stack ?? e).split('\n').slice(0, 3).join(' '); }

            if (step.error && strict) {
              if (String(step.error).startsWith('VeSync')) {
                if (error !== step.error) errors.push(`expected ${step.error}, got ${error ? detail : JSON.stringify(plain(result))}`);
              } else if (error) errors.push(`expected a falsy result for ${step.error}, threw ${detail}`);
              else if (result) errors.push(`expected ${step.error}, got ${JSON.stringify(plain(result))}`);
            } else if (step.error) {
              // Python-internal failures (KeyError, MissingField...) may surface as a falsy result here.
              if (!error && (String(step.error).startsWith('VeSync') || (result && result !== false))) errors.push(`expected ${step.error}, got ${JSON.stringify(plain(result))}`);
            } else if (error) errors.push(`threw ${detail}`);
            else if (step.method !== 'update' && step.method !== 'getDetails') diff(encode(result, 'result'), step.result ?? null, 'result', slack, errors);

            if (m.calls.length !== step.calls.length) errors.push(`made ${m.calls.length} calls, want ${step.calls.length}: ${step.calls.map((c: Json) => c.body?.payload?.method ?? c.path).join(', ')}`);
            step.calls.forEach((raw: Json, j: number) => {
              const want = opts.adjustCall ? opts.adjustCall(structuredClone(raw), trace, step) : raw;
              const got = m.calls[j];
              if (!got) return;
              diff(got.path, want.path, `call[${j}].path`, 0, errors);
              diff(got.method, String(want.method).toLowerCase(), `call[${j}].method`, 0, errors);
              diff(lower(got.headers), lower(want.headers), `call[${j}].headers`, 0, errors);
              diff(scrub(got.body, want.body), want.body ?? null, `call[${j}].body`, slack, errors);
            });
            Object.assign(expectedState, step.state ?? {});
            compare(st, expectedState, 'state');
            if (st2) { Object.assign(expected2, step.stateChamber2 ?? {}); compare(st2, expected2, 'state2'); }
            if (errors.length) assert.fail(`${label}\n  ${errors.join('\n  ')}`);
          }
        } finally {
          clock.now = realNow;
        }
      });
    }
  });
}
