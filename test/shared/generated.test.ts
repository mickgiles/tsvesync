import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { UNKNOWN_ERROR_CODE } from '../../src/core/const';
import { ErrorTypes } from '../../src/core/errors';
import { GENERATED_DEVICE_MAP, PYVESYNC_COMMIT, PYVESYNC_VERSION } from '../../src/generated/deviceMap';
import * as enums from '../../src/generated/enums';
import { ERROR_CODES } from '../../src/generated/errorCodes';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));

describe('generated tables', () => {
  it('come from the same pyvesync as the golden values', () => {
    const hint = 'regenerate with tools/pyvesync/gen_static.py and gen_shared_golden.py';
    assert.match(PYVESYNC_VERSION, /^\d+\.\d+\.\d+/);
    assert.equal(PYVESYNC_VERSION, golden.pyvesyncVersion, hint);
    assert.equal(PYVESYNC_COMMIT, golden.commit, hint);
  });
});

describe('GENERATED_DEVICE_MAP', () => {
  it('lists the pyvesync entries in lookup order', () => {
    assert.deepEqual(GENERATED_DEVICE_MAP.map((e) => e.setupEntry), golden.deviceMap.entries.map((e: any) => e.setupEntry));
  });
  for (const want of golden.deviceMap.entries) {
    it(`${want.setupEntry} matches pyvesync`, () => {
      assert.deepEqual(GENERATED_DEVICE_MAP.find((e) => e.setupEntry === want.setupEntry), want);
    });
  }
});

describe('ERROR_CODES', () => {
  const table = golden.errors.table;
  it('has exactly the pyvesync codes', () => assert.deepEqual(Object.keys(ERROR_CODES).sort(), Object.keys(table).sort()));
  it('matches pyvesync entry by entry', () => {
    for (const [code, e] of Object.entries(ERROR_CODES)) {
      const full = { criticalError: false, operationalError: false, deviceOnline: true, code: null, ...e };
      assert.deepEqual(full, table[code], code);
    }
  });
  it('is well formed', () => {
    const types = new Set<string>(Object.values(ErrorTypes));
    assert.equal(ERROR_CODES[UNKNOWN_ERROR_CODE].name, 'UNKNOWN');
    assert.ok(!('0' in ERROR_CODES));
    for (const [code, e] of Object.entries(ERROR_CODES)) {
      assert.equal(String(Number(code)), code);
      assert.ok(types.has(e.errorType) && e.errorType !== 'success', code);
      assert.match(e.name, /^[A-Z0-9_]+$/);
      assert.ok(e.message.length > 0, code);
    }
  });
});

describe('enums', () => {
  const actual = enums as unknown as Record<string, Record<string, string | number>>;
  it('exports exactly the pyvesync enums', () => assert.deepEqual(Object.keys(actual).sort(), Object.keys(golden.const.enums).sort()));
  it('matches pyvesync member by member', () => {
    for (const [name, want] of Object.entries(golden.const.enums)) assert.deepEqual(actual[name], want, name);
  });
  it('each enum is non-empty and of one type', () => {
    for (const [name, e] of Object.entries(actual)) {
      const kinds = new Set(Object.values(e).map((v) => typeof v));
      assert.equal(kinds.size, 1, name);
      assert.ok(kinds.has('string') || kinds.has('number'), name);
    }
  });
});

describe('license', () => {
  it('ships the pyvesync copyright notice', () => {
    const root = process.env.TSVESYNC_ROOT ?? process.cwd();
    const text = readFileSync(join(root, 'LICENSE'), 'utf8');
    assert.match(text, /Copyright \(c\) 2024 Mick Giles/);
    const at = text.indexOf('Copyright (c) 2019 Mark Perdue');
    assert.ok(at >= 0, 'pyvesync copyright notice missing');
    assert.match(text.slice(at), /The above copyright notice and this permission notice shall be included/);
    assert.ok(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).files.includes('LICENSE'));
  });
});
