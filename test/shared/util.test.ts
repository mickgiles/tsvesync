import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type FieldType, type Schema, bumpLevel, calculateHex, clock, hasKey, inRange, isDict, isNil, isPercent, isValidHsv,
  isValidRgb, kelvinToPercent, keyForValue, md5, nowSeconds, nullable, omitNil, opt, parseModel, percentToKelvin,
  pyRound, req, toFloat, toInt, truthy,
} from '../../src/core/util';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const G = golden.util;
const realNow = clock.now;
afterEach(() => { clock.now = realNow; });

/** Python ints have no negative zero. */
const z = (v: unknown) => (Object.is(v, -0) ? 0 : v);
const each = <T extends unknown[]>(cases: T[], fn: (c: T) => [unknown, unknown]) => {
  assert.ok(cases.length > 0);
  for (const c of cases) {
    const [got, want] = fn(c);
    assert.deepEqual(z(got), want, `case ${JSON.stringify(c)}`);
  }
};

describe('type guards', () => {
  it('isDict accepts plain objects only', () => {
    assert.equal(isDict({}), true);
    assert.equal(isDict({ a: 1 }), true);
    for (const v of [null, undefined, [], [1], 'x', 1, true]) assert.equal(isDict(v), false);
  });
  it('isNil matches null and undefined only', () => {
    assert.equal(isNil(null), true);
    assert.equal(isNil(undefined), true);
    for (const v of [0, '', false, NaN, [], {}]) assert.equal(isNil(v), false);
  });
  it('hasKey checks own string keys', () => {
    const o = { a: 1, b: undefined };
    assert.equal(hasKey(o, 'a'), true);
    assert.equal(hasKey(o, 'b'), true);
    for (const k of ['c', 'toString', '__proto__', 'constructor', 1, null, undefined, {}]) assert.equal(hasKey(o, k), false);
  });
  it('omitNil drops null and undefined and keeps falsy values', () => {
    const src = { a: 0, b: '', c: false, d: null, e: undefined, f: { g: null } };
    assert.deepEqual(omitNil(src), { a: 0, b: '', c: false, f: { g: null } });
    assert.equal('d' in src, true);
    assert.deepEqual(omitNil({}), {});
  });
});

describe('clock', () => {
  it('defaults to wall time in seconds', () => {
    const before = Date.now() / 1000;
    const now = clock.now();
    assert.ok(now >= before && now <= Date.now() / 1000);
  });
  it('nowSeconds truncates like int(time.time())', () => {
    clock.now = () => 1700000000.999;
    assert.equal(nowSeconds(), 1700000000);
  });
});

describe('Python conversions', () => {
  it('md5 matches Helpers.hash_password', () => each<any[]>(G.md5, ([v, w]) => [md5(v), w]));
  it('toInt matches int()', () => each<any[]>(G.toInt, ([v, w]) => [toInt(v), w]));
  it('toFloat matches float()', () => each<any[]>(G.toFloat, ([v, w]) => [toFloat(v), w]));
  it('truthy matches bool()', () => each<any[]>(G.truthy, ([v, w]) => [truthy(v), w]));
  it('handles values JSON cannot carry', () => {
    assert.equal(toInt(undefined), null);
    assert.equal(toFloat(undefined), null);
    for (const v of [NaN, Infinity, -Infinity]) assert.equal(toInt(v), null);
    assert.equal(toFloat(Infinity), Infinity);
    assert.ok(Number.isNaN(toFloat(NaN)));
    assert.equal(truthy(undefined), false);
    assert.equal(truthy(new Date(0)), true);
  });
});

describe('pyRound', () => {
  it('matches Python round()', () => each<any[]>(G.round, ([v, d, w]) => [pyRound(v, d), w]));
  it('rounds ties to even', () => {
    assert.deepEqual([0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5].map((v) => pyRound(v)), [0, 2, 2, 4, 0, -2, -2]);
    assert.equal(pyRound(0.125, 2), 0.12);
    assert.equal(pyRound(0.375, 2), 0.38);
  });
  it('uses the exact binary value', () => {
    assert.equal(pyRound(2.675, 2), 2.67);
    assert.equal(pyRound(1.005, 2), 1);
    assert.equal(pyRound(0.49999999999999994), 0);
  });
  it('never returns negative zero', () => {
    assert.ok(Object.is(pyRound(-0.2), 0));
    assert.ok(Object.is(pyRound(-0), 0));
  });
  it('passes non-finite values through', () => {
    assert.ok(Number.isNaN(pyRound(NaN)));
    assert.equal(pyRound(Infinity), Infinity);
    assert.equal(pyRound(-Infinity, 2), -Infinity);
  });
});

describe('validators and converters', () => {
  it('inRange matches Validators.validate_range', () => each<any[]>(G.inRange, ([v, lo, hi, w]) => [inRange(v, lo, hi), w]));
  it('isPercent matches validate_zero_to_hundred', () => each<any[]>(G.isPercent, ([v, w]) => [isPercent(v), w]));
  it('isValidHsv matches validate_hsv', () => each<any[]>(G.isValidHsv, ([v, w]) => [isValidHsv(v[0], v[1], v[2]), w]));
  it('isValidRgb matches validate_rgb', () => each<any[]>(G.isValidRgb, ([v, w]) => [isValidRgb(v[0], v[1], v[2]), w]));
  it('rejects non-finite and missing values', () => {
    for (const v of [NaN, Infinity, -Infinity, undefined]) assert.equal(isPercent(v), false);
  });
  it('kelvinToPercent matches Converters', () => each<any[]>(G.kelvinToPercent, ([v, w]) => [kelvinToPercent(v), w]));
  it('percentToKelvin matches Converters', () => each<any[]>(G.percentToKelvin, ([v, w]) => [percentToKelvin(v), w]));
});

describe('Helpers', () => {
  it('bumpLevel matches Helpers.bump_level', () => each<any[]>(G.bumpLevel, ([v, l, w]) => [bumpLevel(v, l), w]));
  it('bumpLevel treats undefined as missing', () => assert.equal(bumpLevel(undefined, [3, 4]), 3));
  it('keyForValue matches Helpers.get_key', () => each<any[]>(G.keyForValue, ([t, v, d, w]) => [keyForValue(t, v, d), w]));
  it('keyForValue defaults to null', () => assert.equal(keyForValue({ a: 1 }, 2), null));
  it('calculateHex matches Helpers.calculate_hex', () => each<any[]>(G.calculateHex, ([v, w]) => [calculateHex(v), w]));
  it('decodes the upstream 7A samples', () => {
    assert.equal(calculateHex('78000:78000'), 120);
    assert.equal(calculateHex('1000:1000'), 1);
  });
});

describe('parseModel', () => {
  const Inner: Schema = { a: 'int', b: opt('str') };
  const types: Record<string, FieldType> = { listOfInt: ['int'], inner: Inner };
  for (const [name, cases] of Object.entries<any[][]>(G.coerce)) {
    it(`coerces ${name} like mashumaro`, () => {
      const schema = { v: types[name] ?? (name as FieldType) };
      each(cases, ([v, ok, w]) => [parseModel(schema, { v }), ok ? { v: w } : null]);
    });
  }

  const Model: Schema = {
    count: 'int', ratio: 'float', label: 'str', flag: 'bool', maybe: nullable('int'), aliased: req('int', 'wireName'),
    anything: req('any', 'anyThing'), extra: opt('dict', {}), items: opt('list', []), numbers: opt(['int'], []),
    inner: opt(Inner), inners: opt([Inner], []), level: opt('int', 3), mode: opt('str', 'auto'),
    enabled: opt('bool', true), note: opt('str'), other: opt('int', null, 'otherName'),
  };
  it('parses whole models like mashumaro', () => each<any[]>(G.model, ([data, w]) => [parseModel(Model, data), w]));

  it('rejects input that is not an object', () => {
    for (const v of [null, undefined, [], 'x', 3]) assert.equal(parseModel({}, v), null);
    assert.deepEqual(parseModel({}, { ignored: 1 }), {});
  });
  it('treats undefined as missing', () => {
    assert.equal(parseModel({ a: 'int' }, { a: undefined }), null);
    assert.deepEqual(parseModel({ a: opt('int', 4) }, { a: undefined }), { a: 4 });
  });
  it('ignores inherited keys', () => {
    assert.equal(parseModel({ toString: 'any' } as Schema, {}), null);
  });
  it('gives each result its own copy of a default', () => {
    const schema = { a: opt('list', []), b: opt('dict', { n: [] }) };
    const first = parseModel(schema, {})!;
    first.a.push(1);
    first.b.n.push(1);
    assert.deepEqual(parseModel(schema, {}), { a: [], b: { n: [] } });
  });
  it('supports nested lists and aliased nullable fields', () => {
    assert.deepEqual(parseModel({ a: [['int']] }, { a: [['1'], [2]] }), { a: [[1], [2]] });
    assert.deepEqual(parseModel({ a: nullable('int', 'b') }, { b: null }), { a: null });
    assert.equal(parseModel({ a: nullable('int', 'b') }, { a: 1 }), null);
  });
  it('keeps a nested schema with a key named type', () => {
    assert.deepEqual(parseModel({ a: { type: 'str' } }, { a: { type: 'x' } }), { a: { type: 'x' } });
  });
});

describe('pyRound extremes', () => {
  it('returns very large values unchanged', () => {
    assert.equal(pyRound(1e21), 1e21);
    assert.equal(pyRound(-1.5e300, 2), -1.5e300);
  });
});
