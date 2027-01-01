import assert from 'node:assert/strict';
import { describe } from 'node:test';
import { VeSyncError, VeSyncRateLimitError } from '../../src/core/errors';
import { isDict, type Json } from '../../src/core/util';
import {
  FAMILIES, OFFLINE_CODE, attempt, build, caseId, caseRunner, describeError, envelope, errorBody, freezeClock, loaded,
  modelsOf, nanPaths, rawState, snapshot, statusFields, transportError, unserializable, type KnownIssues, type Model, type Rig,
} from '../helpers/devices';

// Known bugs, run as todo. Keys: `<check> <className> <model> [<detail>]`; `*` and `{a,b}` allowed. Delete when fixed.
const KNOWN_ISSUES: KnownIssues = {};

const check = caseRunner(KNOWN_ISSUES);
freezeClock();

/** Values of the wrong type for a status field. */
function wrongValues(v: unknown): unknown[] {
  if (typeof v === 'number') return ['abc', {}, [1, 2], null];
  if (typeof v === 'boolean') return ['abc', { x: 1 }, [], null];
  if (typeof v === 'string') return [12345, {}, [], null, 'abc'];
  if (Array.isArray(v)) return ['abc', {}, [null], [{}], null];
  if (isDict(v)) return ['abc', [], {}, null];
  return [{}, [], 'abc'];
}

const ENVELOPES: [string, Json | null][] = [
  ['null', null],
  ['{}', {}],
  ['{code:0}', { code: 0 }],
  ['{code:0,result:null}', { code: 0, result: null }],
  ['{code:0,result:{code:0,result:[]}}', { code: 0, result: { code: 0, result: [] } }],
  ['{code:0,result:[]}', { code: 0, result: [] }],
  ['{code:0,result:"x"}', { code: 0, result: 'x' }],
  ['{code:0,result:{}}', { code: 0, result: {} }],
  ['{code:0,result:{code:0,result:{}}}', { code: 0, result: { code: 0, result: {} } }],
  ['{code:"x",result:5}', { code: 'x', result: 5 }],
];

function mutate(model: Model, fn: (fields: Json) => void): Json {
  const body = structuredClone(model.details);
  fn(statusFields(body));
  return body;
}

/** Feed bodies to update() and collect crashes and NaN left in state. */
async function feed(model: Model, cases: [string, Json | null][]): Promise<string[]> {
  const problems: string[] = [];
  let rig: Rig = await loaded(model);
  for (const [label, body] of cases) {
    rig.m.answer(body);
    const r = await attempt(() => rig.dev.update());
    let bad = false;
    if (r.threw && !(r.error instanceof VeSyncError)) { problems.push(`${label}: threw ${describeError(r.error)}`); bad = true; }
    else if (!r.threw && typeof r.result !== 'boolean') { problems.push(`${label}: update() resolved ${String(r.result)}`); bad = true; }
    let nan: string[] = [];
    try { nan = nanPaths(rawState(rig.dev)); } catch (e) { problems.push(`${label}: reading state threw ${describeError(e)}`); bad = true; }
    if (nan.length) { problems.push(`${label}: NaN in ${nan.join(', ')}`); bad = true; }
    if (bad) rig = await loaded(model);
  }
  return problems;
}

const report = (problems: string[]) => {
  if (problems.length) assert.fail(`\n${problems.slice(0, 15).join('\n')}${problems.length > 15 ? `\n... ${problems.length - 15} more` : ''}`);
};

for (const family of FAMILIES) {
  describe(`status: ${family}`, () => {
    for (const model of modelsOf(family)) {
      const c = (id: string, name: string, fn: () => unknown) => check(caseId(id, model), `${model.model}: ${name}`, fn);

      c('update', 'update() succeeds on the fixture', async () => {
        const { m, dev } = build(model);
        m.answer(model.details);
        assert.equal(await dev.update(), true, JSON.stringify(dev.lastResponse));
        assert.equal(dev.lastResponse?.code, 0);
        assert.equal(dev.isOnline, true);
        assert.ok(dev.lastSuccessTs > 0);
        assert.deepEqual(nanPaths(rawState(dev)), []);
      });

      c('json', 'toJSON(true) is serializable and hides the cid', async () => {
        const { dev } = await loaded(model);
        const json = dev.toJSON(true);
        assert.deepEqual(unserializable(json, 'json'), []);
        const text = JSON.stringify(json);
        assert.ok(!text.includes(dev.cid), 'cid leaked');
        assert.ok(!text.includes(dev.deviceName), 'device name leaked');
        assert.equal(dev.toJSON().cid, dev.cid);
        assert.equal(JSON.parse(text).model, dev.deviceType);
      });

      c('caps', 'capabilities are booleans', async () => {
        for (const { dev } of [build(model), await loaded(model)]) {
          const caps = dev.capabilities;
          assert.ok(isDict(caps) && Object.keys(caps).length > 0);
          for (const [k, v] of Object.entries(caps)) {
            assert.equal(typeof v, 'boolean', `${k} is ${String(v)}`);
            assert.equal(dev.supports(k), v);
          }
          assert.equal(dev.supports('noSuchCapability'), false);
        }
      });

      c('idempotent', 'a second identical update changes nothing', async () => {
        const { m, dev } = await loaded(model);
        const first = snapshot(dev);
        const caps = { ...dev.capabilities };
        m.answer(model.details);
        assert.equal(await dev.update(), true);
        assert.deepEqual(snapshot(dev), first);
        assert.deepEqual({ ...dev.capabilities }, caps);
      });

      c('envelope', 'malformed envelopes are handled', async () => {
        report(await feed(model, [...ENVELOPES, ['empty status', envelope(model, {})]]));
        // The same bodies on a device that has never been read.
        for (const [label, body] of ENVELOPES) {
          const { m, dev } = build(model);
          m.answer(body);
          const r = await attempt(() => dev.update());
          assert.ok(!r.threw || r.error instanceof VeSyncError, `${label} on a fresh device: ${describeError(r.error)}`);
          assert.deepEqual(nanPaths(rawState(dev)), [], label);
        }
      });

      c('allwrong', 'a status with every field of the wrong type is handled', async () => {
        const cases: [string, Json][] = [];
        for (const v of ['abc', null, {}, [], -1, true, '']) {
          cases.push([`all fields = ${JSON.stringify(v)}`, mutate(model, (f) => { for (const k of Object.keys(f)) f[k] = v; })]);
        }
        cases.push(['all fields wrong', mutate(model, (f) => { for (const k of Object.keys(f)) f[k] = wrongValues(f[k])[0]; })]);
        report(await feed(model, cases));
      });

      c('deleted', 'each status field can be missing', async () => {
        const keys = Object.keys(statusFields(model.details));
        report(await feed(model, keys.map((k) => [`without ${k}`, mutate(model, (f) => { delete f[k]; })])));
      });

      c('wrongtype', 'each status field can have the wrong type', async () => {
        const fields = statusFields(model.details);
        const cases: [string, Json][] = [];
        for (const [k, v] of Object.entries(fields)) {
          for (const w of wrongValues(v)) cases.push([`${k} = ${JSON.stringify(w)}`, mutate(model, (f) => { f[k] = w; })]);
          // One level down, for nested objects and list items.
          const nested = isDict(v) ? v : Array.isArray(v) && isDict(v[0]) ? v[0] : null;
          if (!nested) continue;
          const inner = (f: Json): Json => (Array.isArray(f[k]) ? f[k][0] : f[k]);
          for (const [nk, nv] of Object.entries(nested)) {
            cases.push([`without ${k}.${nk}`, mutate(model, (f) => { delete inner(f)[nk]; })]);
            for (const w of wrongValues(nv).slice(0, 2)) cases.push([`${k}.${nk} = ${JSON.stringify(w)}`, mutate(model, (f) => { inner(f)[nk] = w; })]);
          }
        }
        report(await feed(model, cases));
      });

      c('offline', 'an offline code marks the device offline', async () => {
        const { m, dev } = await loaded(model);
        m.answer(errorBody(model, OFFLINE_CODE, 'device offline'));
        assert.equal(await dev.update(), false);
        assert.equal(dev.state.connectionStatus, 'offline');
        assert.equal(dev.isOnline, false);
        if (dev.isDualChamber) assert.equal(dev.stateChamber2.connectionStatus, 'offline');
        m.answer(model.details);
        assert.equal(await dev.update(), true);
        assert.equal(dev.isOnline, true);
      });

      c('transport', 'transport errors propagate', async () => {
        const { m, dev } = await loaded(model);
        for (const err of [transportError(), new VeSyncRateLimitError()]) {
          m.reset();
          m.failWith = err;
          await assert.rejects(dev.update(), (e) => e === err);
          await assert.rejects(dev.getDetails(), (e) => e === err);
        }
      });
    }
  });
}
