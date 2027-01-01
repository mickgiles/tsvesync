import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { isDict, type Json } from '../../src/core/util';
import {
  FAMILIES, argsOf, attempt, caseId, caseRunner, commandsOf, describeError, freezeClock, modelsOf, opOf, prepare,
  rawState, ready, reject, replayTo, run, serve, snapshot, transportError, tryRun, unserializable,
  type Command, type KnownIssues, type Prepared, type RawCall, type Step,
} from '../helpers/devices';

// Known bugs, run as todo. Keys: `<check> <className> <model> [<detail>]`; `*` and `{a,b}` allowed. Delete when fixed.
const KNOWN_ISSUES: KnownIssues = {};

/** Commands pyvesync sends and tsvesync refuses on purpose, keyed `<className> <method>`. */
const REFUSED: Record<string, string> = {
  'VeSyncAirSprout setSleepMode': 'Sprout Air has no sleep mode (docs/divergences/purifier-core.md)',
};

const check = caseRunner(KNOWN_ISSUES);
freezeClock();

const IGNORED = ['lastUpdateTs', 'connectionStatus'];
const BAD_INPUTS: [string, () => unknown][] = [
  ['NaN', () => NaN], ['Infinity', () => Infinity], ['-1e9', () => -1e9], ['1e9', () => 1e9],
  ["''", () => ''], ["'bogus'", () => 'bogus'], ['{}', () => ({})],
];

function changed(a: Json, b: Json): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !isDeepStrictEqual(a[k], b[k]))
    .map((k) => `${k}: ${JSON.stringify(a[k])} -> ${JSON.stringify(b[k])}`);
}

const report = (problems: string[], max = 20) => {
  if (problems.length) assert.fail(`\n${problems.slice(0, max).join('\n')}${problems.length > max ? `\n... ${problems.length - max} more` : ''}`);
};

// ---- invalid input ----

type Slot = (string | number)[];
const isScalar = (v: unknown) => typeof v === 'number' || typeof v === 'string';

/** Numeric and string parameters of a recorded call. Keyword-only parameters live in the trailing options object. */
function slotsOf(step: Step): Slot[] {
  const out: Slot[] = [];
  const args = step.args ?? [];
  args.forEach((a, i) => { if (isScalar(a)) out.push([i]); });
  for (const [k, v] of Object.entries(step.kwargs ?? {})) if (isScalar(v)) out.push([args.length, k]);
  return out;
}

function withInput(step: Step, slot: Slot, value: unknown): any[] {
  const args = argsOf(step);
  if (slot.length === 1) args[slot[0] as number] = value;
  else args[slot[0] as number][slot[1]] = value;
  return args;
}

const GARBAGE_TEXT = /\bNaN\b|\bInfinity\b|\bundefined\b|^null$|\[object Object\]/;

/**
 * Values in a request body that look like unvalidated input leaking through: non-finite numbers, their
 * string forms, and null or undefined where the valid request (`base`) had a value.
 */
function garbage(v: unknown, base: unknown, path: string, out: string[]): void {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) out.push(`${path} = ${String(v)}`);
  } else if (v === null || v === undefined) {
    if (base !== null && base !== undefined) out.push(`${path} = ${String(v)}`);
  } else if (typeof v === 'string') {
    if (GARBAGE_TEXT.test(v) && v !== base) out.push(`${path} = ${JSON.stringify(v)}`);
  } else if (Array.isArray(v)) {
    v.forEach((x, i) => garbage(x, Array.isArray(base) ? (base[i] ?? base[0]) : undefined, `${path}[${i}]`, out));
  } else if (isDict(v)) {
    const b: Json = isDict(base) ? base : {};
    for (const [k, x] of Object.entries(v)) {
      garbage(x, b[k], `${path}.${k}`, out);
    }
  }
}

function wireGarbage(calls: RawCall[], baseline: RawCall[]): string[] {
  const out: string[] = [];
  calls.forEach((c, i) => {
    const base = baseline.find((b) => opOf(b) === opOf(c)) ?? baseline[i];
    if (GARBAGE_TEXT.test(c.path)) out.push(`path ${c.path}`);
    if (c.body) garbage(c.body, base && opOf(base) === opOf(c) ? base.body : undefined, 'body', out);
  });
  return out;
}

/** One accepted sample per distinct parameter. */
async function fuzzTargets(cmd: Command): Promise<{ prep: Prepared; slot: Slot }[]> {
  const seen = new Set<string>();
  const out: { prep: Prepared; slot: Slot }[] = [];
  let tried = 0;
  for (const sample of cmd.samples) {
    const fresh = slotsOf(sample.step).filter((s) => !seen.has(s.join('.')));
    if (!fresh.length) continue;
    if (++tried > 12) break;
    const prep = await tryRun(cmd, sample);
    if (!prep) continue;
    for (const slot of fresh) { seen.add(slot.join('.')); out.push({ prep, slot }); }
  }
  return out;
}

const CHECKS: { id: string; name: string; run: (cmd: Command) => Promise<void> }[] = [
  {
    id: 'accept', name: 'accepted commands leave serializable state',
    run: async (cmd) => {
      const rig = await ready(cmd);
      const result = await run(rig, cmd, rig.sample);
      if (!cmd.read) assert.equal(result, true);
      assert.ok(rig.m.calls.length > 0);
      assert.deepEqual(unserializable(rawState(rig.dev)), []);
      assert.deepEqual(unserializable(rig.dev.toJSON(true), 'json'), []);
    },
  },
  {
    id: 'reject', name: 'rejected commands return false and keep state',
    run: async (cmd) => {
      const rig = await ready(cmd);
      const before = snapshot(rig.dev, IGNORED);
      reject(rig);
      const result = await run(rig, cmd, rig.sample);
      assert.ok(rig.m.calls.length > 0, 'no request sent');
      if (cmd.read) assert.ok(!result, `resolved ${JSON.stringify(result)}`);
      else assert.equal(result, false);
      assert.deepEqual(changed(before, snapshot(rig.dev, IGNORED)), []);
    },
  },
  {
    id: 'transport', name: 'transport errors propagate',
    run: async (cmd) => {
      const rig = await ready(cmd);
      const err = transportError();
      rig.m.reset();
      rig.m.failWith = err;
      await assert.rejects(async () => run(rig, cmd, rig.sample), (e) => e === err);
    },
  },
  {
    id: 'invalid', name: 'invalid input neither throws nor leaks onto the wire',
    run: async (cmd) => {
      if (cmd.read) return;
      const problems: string[] = [];
      for (const { prep, slot } of await fuzzTargets(cmd)) {
        let rig = await replayTo(cmd.model, prep.sample);
        for (const [label, make] of BAD_INPUTS) {
          serve(rig, prep.sample.step.calls);
          const r = await attempt(() => rig.dev[cmd.method](...withInput(prep.sample.step, slot, make())));
          const where = `arg ${slot.join('.')} = ${label}`;
          if (r.threw) problems.push(`${where}: threw ${describeError(r.error)}`);
          const leaks = wireGarbage(rig.m.raw, prep.baseline);
          if (leaks.length) problems.push(`${where}: sent ${leaks.join(', ')}`);
          if (r.threw || rig.m.raw.length) rig = await replayTo(cmd.model, prep.sample);
        }
      }
      report(problems);
    },
  },
];

async function verifyAll(fn: (cmd: Command) => Promise<void>, id: string, commands: Command[], max?: number): Promise<void> {
  const problems: string[] = [];
  for (const cmd of commands) {
    if (cmd.optional && !(await prepare(cmd))) continue;
    const r = await attempt(() => fn(cmd));
    if (r.threw) problems.push(`${caseId(id, cmd.model, cmd.method)}: ${r.error instanceof Error ? r.error.message.trim() : String(r.error)}`);
  }
  report(problems, max);
}

// Commands are checked together per model. Those named by a known issue run in one todo case per entry.
const listed = new Map<string, { id: string; fn: (cmd: Command) => Promise<void>; commands: Command[]; sample: string }>();

for (const family of FAMILIES) {
  describe(`commands: ${family}`, () => {
    for (const model of modelsOf(family)) {
      const refused = (cmd: Command) => REFUSED[`${model.className} ${cmd.method}`];
      for (const cmd of commandsOf(model).filter(refused)) {
        it(`${model.model}: ${cmd.method} is refused on purpose: ${refused(cmd)}`, async () => {
          const rig = await replayTo(model, cmd.samples[0]);
          assert.equal(await run(rig, cmd, cmd.samples[0]), false);
          assert.equal(rig.m.calls.length, 0);
        });
      }
      const commands = commandsOf(model).filter((cmd) => !refused(cmd));
      check(caseId('commands', model), `${model.model}: has commands to exercise`, () => assert.ok(commands.length > 0));

      for (const { id, name, run: fn } of CHECKS) {
        const rest: Command[] = [];
        for (const cmd of commands) {
          const cid = caseId(id, model, cmd.method);
          const key = check.known(cid);
          if (!key) { rest.push(cmd); continue; }
          const group = listed.get(key) ?? { id, fn, commands: [], sample: cid };
          group.commands.push(cmd);
          listed.set(key, group);
        }
        check(caseId(id, model), `${model.model}: ${name}`, () => verifyAll(fn, id, rest));
      }
    }
  });
}

if (listed.size) {
  describe('commands: known issues', () => {
    for (const [key, g] of listed) check(g.sample, `${key} (${g.commands.length} cases)`, () => verifyAll(g.fn, g.id, g.commands, 3));
  });
}
