import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type Logger, REDACTED, consoleLogger, redactData, redactText, redactValue, redactingLogger, silentLogger } from '../../src/core/logger';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const G = golden.logs;
const LEVELS = ['debug', 'info', 'warn', 'error'] as const;

// From pyvesync tests/test_logs.py
const SENSITIVE_BODY: Record<string, string> = {
  email: 'user@example.com', token: 'sample_tk', authorizeCode: 'sample_auth_code', bizToken: 'sample_challenge',
  verifiedEmail: 'verified@example.com', otpCode: '012345', emailCode: '654321', backupCode: '09817263',
  newBackupCode: '50736284', accountID: 'sample_id', cid: 'sample_cid', uuid: 'sample_uuid',
  deviceId: 'sample_device_id', terminalId: 'sample_terminal_id', nickName: 'sample_nickname',
};

function recorder() {
  const lines: [string, string, unknown[]][] = [];
  const at = (level: string) => (m: string, ...a: unknown[]) => { lines.push([level, m, a]); };
  const logger: Logger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  return { lines, logger };
}

/** Every value pyvesync hides must be hidden here too; tsvesync may hide more. */
function assertCovered(got: any, want: any, path = '$'): void {
  if (want !== null && typeof want === 'object') {
    for (const k of Object.keys(want)) assertCovered(got?.[k], want[k], `${path}.${k}`);
  } else if (want === REDACTED || got !== REDACTED) assert.equal(got, want, path);
}

describe('redactValue', () => {
  it('uses the pyvesync placeholder', () => assert.equal(REDACTED, golden.const.constants.DEVICE_JSON_REDACTED_VALUE));
  it('matches LibraryLogger.redact_value', () => {
    for (const [v, want] of G.values) assert.equal(redactValue(v), want);
    for (const [v, want] of G.valuesOff) assert.equal(redactValue(v, false), want);
    assert.equal(redactValue(undefined), undefined);
  });
});

describe('redactData', () => {
  it('hides everything pyvesync hides', () => {
    for (const [body, want] of G.bodies) assertCovered(redactData(body), want, JSON.stringify(body).slice(0, 60));
  });

  for (const [key, value] of Object.entries(SENSITIVE_BODY)) {
    it(`redacts ${key}`, () => {
      const out = redactData(SENSITIVE_BODY) as Record<string, string>;
      assert.equal(out[key], REDACTED);
      assert.ok(!JSON.stringify(out).includes(value));
    });
  }

  for (const value of ['ABCD 1234', 'AB"CD 1234', 'AB\\']) {
    it(`redacts the whole value ${value}`, () => {
      assert.deepEqual(redactData({ backupCode: value, method: 'authBy2fa' }), { backupCode: REDACTED, method: 'authBy2fa' });
    });
  }

  it('keeps values when redaction is off', () => assert.deepEqual(redactData(SENSITIVE_BODY, false), SENSITIVE_BODY));

  it('keeps harmless protocol fields', () => {
    const body = { method: 'bypassV2', traceId: '1', configModule: 'CM', code: 0, msg: 'ok', timeZone: 'UTC', payload: { data: { powerSwitch: 1 } } };
    assert.deepEqual(redactData(body), body);
  });

  it('hides non-string secrets and extra identifiers', () => {
    const out = redactData({ accountID: 12345, cidList: ['a', 'b'], password: 'p', account_id: 'x', wifiMac: 'm', username: 'u' }) as any;
    for (const [k, v] of Object.entries(out)) assert.equal(v, REDACTED, k);
  });

  it('copies deeply without touching the input', () => {
    const src = { list: [{ token: 't', n: [1, { cid: 'c' }] }] };
    const out = redactData(src) as any;
    assert.deepEqual(out, { list: [{ token: REDACTED, n: [1, { cid: REDACTED }] }] });
    assert.equal(src.list[0].token, 't');
    assert.notEqual(out.list[0].n, src.list[0].n);
  });

  it('passes primitives through and flattens errors', () => {
    for (const v of [null, undefined, 3, 'text', false]) assert.equal(redactData(v), v);
    assert.equal(redactData(new TypeError('bad')), 'TypeError: bad');
  });

  it('stops on very deep or circular data', () => {
    const loop: any = { token: 'secret' };
    loop.self = loop;
    const text = JSON.stringify(redactData(loop));
    assert.ok(!text.includes('secret'));
    assert.ok(text.includes('[depth]'));
  });
});

describe('redactText', () => {
  it('hides quoted sensitive fields in JSON text', () => {
    for (const [body, want] of G.bodies) {
      for (const indent of [0, 2]) assertCovered(JSON.parse(redactText(JSON.stringify(body, null, indent))), want);
    }
  });
  for (const value of ['ABCD 1234', 'AB"CD 1234', 'AB\\']) {
    it(`redacts the whole value ${value}`, () => {
      const out = redactText(JSON.stringify({ backupCode: value, method: 'authBy2fa' }));
      assert.deepEqual(JSON.parse(out), { backupCode: REDACTED, method: 'authBy2fa' });
    });
  }
  it('handles other quoting styles', () => {
    assert.equal(redactText("{'token': 'abc'}"), `{'token': '${REDACTED}'}`);
    assert.equal(redactText("{ token: 'abc' }"), `{ token: '${REDACTED}' }`);
    assert.equal(redactText('password="abc"'), `password="${REDACTED}"`);
  });
  it('leaves other text alone', () => {
    for (const t of ['plain text', 'ratio 1:2', '{"method":"x"}', '{"token":""}']) assert.equal(redactText(t), t);
    assert.equal(redactText('{"token":"abc"}', false), '{"token":"abc"}');
  });
});

describe('loggers', () => {
  it('silentLogger accepts every level', () => {
    for (const l of LEVELS) assert.equal(silentLogger[l]('m', 1), undefined);
  });

  for (const debug of [false, true]) {
    it(`consoleLogger forwards to console (debug ${debug})`, (t) => {
      const mocks = Object.fromEntries(LEVELS.map((l) => [l, t.mock.method(console, l, () => {})]));
      const log = debug ? consoleLogger(true) : consoleLogger();
      for (const l of LEVELS) log[l](`msg-${l}`, 7);
      for (const l of LEVELS) {
        const calls = mocks[l].mock.calls;
        if (l === 'debug' && !debug) { assert.equal(calls.length, 0); continue; }
        assert.equal(calls.length, 1);
        assert.ok(String(calls[0].arguments[0]).includes(`msg-${l}`));
        assert.equal(calls[0].arguments[1], 7);
      }
    });
  }
});

describe('redactingLogger', () => {
  it('redacts on every level and follows the switch', () => {
    const { lines, logger } = recorder();
    let on = true;
    const log = redactingLogger(logger, () => on);
    const arg = { token: 'abc' };
    for (const l of LEVELS) log[l]('{"cid":"c1"}', arg, '{"uuid":"u1"}', new Error('{"tk":"t1"}'), 5);
    assert.deepEqual(lines, LEVELS.map((l) => [l, `{"cid":"${REDACTED}"}`, [{ token: REDACTED }, `{"uuid":"${REDACTED}"}`, `Error: {"tk":"${REDACTED}"}`, 5]]));
    on = false;
    lines.length = 0;
    for (const l of LEVELS) log[l]('{"cid":"c1"}', arg);
    assert.deepEqual(lines, LEVELS.map((l) => [l, '{"cid":"c1"}', [arg]]));
    assert.equal(lines[0][2][0], arg);
  });

  it('applies an extra scrubber to all text', () => {
    const { lines, logger } = recorder();
    const log = redactingLogger(logger, () => true, (s) => s.split('hunter2').join('***'));
    log.info('pw hunter2', 'hunter2', { a: ['x hunter2', 3, null], b: { c: 'hunter2' }, token: 'hunter2' });
    assert.deepEqual(lines, [['info', 'pw ***', ['***', { a: ['x ***', 3, null], b: { c: '***' }, token: REDACTED }]]]);
  });
});
