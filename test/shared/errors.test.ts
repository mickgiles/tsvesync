import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as E from '../../src/core/errors';
import { ERROR_CODES } from '../../src/generated/errorCodes';

const { ErrorTypes, getErrorInfo, isCritical, parseErrorCode, raiseApiErrors } = E;
const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const G = golden.errors;
const classes = E as unknown as Record<string, any>;
const challenge: E.TwoFactorChallenge = { bizToken: 'BIZ-SECRET', methods: ['email', 'otp'], email: 'u@example.com', accountId: 'ACC' };

describe('error lookup', () => {
  it('ErrorTypes match pyvesync', () => {
    for (const [k, v] of Object.entries(G.types)) assert.equal((ErrorTypes as Record<string, string>)[k], v, k);
  });

  it('resolves every code and its thousands family like pyvesync', () => {
    assert.ok(G.lookups.length >= Object.keys(G.table).length);
    for (const [code, hit, parsed, critical] of G.lookups) {
      assert.deepEqual(getErrorInfo(code), { ...G.table[hit], code: parsed }, `getErrorInfo(${JSON.stringify(code)})`);
      assert.equal(isCritical(code), critical, `isCritical(${JSON.stringify(code)})`);
    }
  });

  it('handles odd codes and messages like pyvesync', () => {
    for (const [code, msg, want] of G.edge) assert.deepEqual(getErrorInfo(code, msg), want, `getErrorInfo(${JSON.stringify(code)}, ${msg})`);
  });

  it('treats undefined as missing', () => {
    assert.deepEqual(getErrorInfo(undefined, undefined), getErrorInfo(null, null));
  });

  it('returns a fresh record on every lookup', () => {
    const a = getErrorInfo(-11300000);
    a.message = 'changed';
    a.deviceOnline = true;
    const b = getErrorInfo(-11300000);
    assert.equal(b.message, 'Device offline');
    assert.equal(b.deviceOnline, false);
  });
});

describe('parseErrorCode', () => {
  it('finds outer and nested codes like pyvesync', () => {
    for (const [resp, want] of G.parse) assert.deepEqual(parseErrorCode(resp), want, JSON.stringify(resp));
  });
});

describe('exceptions', () => {
  it('keep the pyvesync hierarchy', () => {
    for (const [name, bases] of Object.entries<string[]>(G.hierarchy)) {
      const cls = classes[name];
      assert.equal(typeof cls, 'function', name);
      for (const b of bases) assert.ok(cls.prototype instanceof classes[b], `${name} extends ${b}`);
      assert.ok(cls.prototype instanceof Error);
    }
  });

  it('carry their class name and cause', () => {
    const cause = new Error('root');
    const e = new E.VeSyncServerError('down', { cause });
    assert.equal(e.name, 'VeSyncServerError');
    assert.equal(e.cause, cause);
    assert.equal(new E.VeSyncTokenError('x', { cause }).cause, cause);
    assert.equal(new E.VeSyncError('x').name, 'VeSyncError');
  });

  it('use the pyvesync messages', () => {
    for (const name of ['VeSyncTokenError', 'VeSyncAPIResponseError', 'VeSyncAPIStatusCodeError']) {
      for (const [arg, want] of G.messages[name]) assert.equal(new classes[name](arg).message, want, `${name}(${arg})`);
    }
    assert.equal(new E.VeSyncTokenError().message, G.messages.VeSyncTokenError[0][1]);
    assert.equal(new E.VeSyncAPIResponseError().message, G.messages.VeSyncAPIResponseError[0][1]);
    assert.equal(new E.VeSyncAPIStatusCodeError().message, G.messages.VeSyncAPIStatusCodeError[0][1]);
    assert.equal(new E.VeSyncRateLimitError().message, G.messages.VeSyncRateLimitError);
    assert.equal(new E.VeSyncServerError('down').message, G.messages.VeSyncServerError);
    assert.equal(new E.VeSyncLoginError('nope').message, G.messages.VeSyncLoginError);
  });

  it('expose the HTTP status as a number', () => {
    assert.equal(new E.VeSyncAPIStatusCodeError('404').status, 404);
    assert.equal(new E.VeSyncAPIStatusCodeError(503).status, 503);
    assert.equal(new E.VeSyncAPIStatusCodeError().status, null);
  });

  it('record why a request was rate limited', () => {
    assert.equal(new E.VeSyncRateLimitError().reason, 'api');
    const e = new E.VeSyncRateLimitError('later', 'backoff');
    assert.equal(e.message, 'later');
    assert.equal(e.reason, 'backoff');
  });

  it('VeSyncTwoFactorRequiredError exposes the challenge without serializing it', () => {
    const e = new E.VeSyncTwoFactorRequiredError(challenge);
    assert.equal(e.message, G.messages.VeSyncTwoFactorRequiredError);
    assert.equal(e.name, 'VeSyncTwoFactorRequiredError');
    assert.equal(e.challenge, challenge);
    assert.deepEqual(e.methods, ['email', 'otp']);
    assert.equal(e.bizToken, 'BIZ-SECRET');
    assert.equal(e.email, 'u@example.com');
    assert.ok(!JSON.stringify(e).includes('BIZ-SECRET'));
    assert.ok(!Object.keys(e).includes('challenge'));
  });

  it('VeSyncTwoFactorError classifies every code like pyvesync', () => {
    const seen = new Set<string>();
    for (const [code, reason] of G.twoFactor) {
      const info = getErrorInfo(code);
      const e = new E.VeSyncTwoFactorError(info);
      assert.equal(e.reason, reason, info.name);
      assert.equal(e.code, code);
      assert.equal(e.message, info.message);
      seen.add(e.reason);
    }
    assert.deepEqual([...seen].sort(), [...G.twoFactorReasons].sort());
  });

  it('raiseApiErrors throws for the same categories as pyvesync', () => {
    for (const [code, want] of G.raise) {
      const info = getErrorInfo(code, 'why');
      if (!want) { assert.doesNotThrow(() => raiseApiErrors(info), String(code)); continue; }
      assert.throws(() => raiseApiErrors(info), (e: any) => {
        assert.equal(e.name, want[0]);
        // pyvesync appends its own issue tracker to server errors.
        assert.ok(want[1].startsWith(e.message) && e.message.length > 0, e.message);
        return true;
      });
    }
  });
});

// Ported from pyvesync tests/test_errors.py
describe('pyvesync test_errors', () => {
  it('inner code with null result and no msg', () => {
    const info = parseErrorCode({ traceId: 'TRACE_ID', code: 0, msg: 'request success', result: { traceId: 'TRACE_ID', code: -11300030, result: null } });
    assert.equal(info.errorType, ErrorTypes.DEVICE_OFFLINE);
    assert.equal(info.code, -11300030);
  });
  it('null outer code is unknown', () => {
    assert.equal(parseErrorCode({ traceId: 'TRACE_ID', code: null, msg: null }).errorType, ErrorTypes.UNKNOWN_ERROR);
  });
  it('non-numeric outer code is unknown', () => {
    const info = parseErrorCode({ traceId: 'TRACE_ID', code: 'abc', msg: 'oops' });
    assert.equal(info.errorType, ErrorTypes.UNKNOWN_ERROR);
    assert.ok(info.message.includes('oops'));
  });
  it('unknown code keeps code and msg', () => {
    const info = getErrorInfo(11923000, 'af_iot_bypass_end_cook');
    assert.equal(info.name, 'UNKNOWN');
    assert.equal(info.errorType, ErrorTypes.UNKNOWN_ERROR);
    assert.equal(info.code, 11923000);
    assert.ok(info.message.includes('af_iot_bypass_end_cook'));
  });
  it('unknown inner code from a bypassV2 response', () => {
    const info = parseErrorCode({
      traceId: 'TRACE_ID', code: 0, msg: 'request success',
      result: { traceId: 'TRACE_ID', code: 11923000, msg: 'af_iot_bypass_end_cook', result: {} },
    });
    assert.equal(info.name, 'UNKNOWN');
    assert.equal(info.code, 11923000);
    assert.ok(info.message.includes('af_iot_bypass_end_cook'));
  });
  it('unknown code without msg', () => {
    const info = getErrorInfo(11923000);
    assert.equal(info.code, 11923000);
    assert.equal(info.message, 'Unknown error');
  });
  it('non-numeric code keeps msg', () => {
    const info = getErrorInfo('abc', 'oops');
    assert.equal(info.name, 'UNKNOWN');
    assert.equal(info.code, null);
    assert.ok(info.message.includes('oops'));
  });
  it('known code matches on thousand', () => {
    const info = getErrorInfo(11910123, 'busy');
    assert.equal(info.name, 'BYPASS_LEFT_ZONE_COOKING');
    assert.equal(info.code, 11910123);
    assert.ok(info.message.endsWith(' - busy'));
  });

  const T = ErrorTypes;
  const codes: [number, string, string][] = [
    [-11265000, T.REQUEST_ERROR, 'LOGIN_AUTH_CODE_EXPIRED'],
    [-11265129, T.REQUEST_ERROR, 'LOGIN_AUTH_CODE_EXPIRED'],
    [-11257129, T.TWO_FACTOR_REQUIRED, 'REQUIRES_2FA_AUTHENTICATION'],
    [-11231000, T.TWO_FACTOR_ERROR, 'TFA_VERIFICATION_CODE_NOT_MATCH'],
    [-11256000, T.TWO_FACTOR_ERROR, 'TFA_AUTHENTICATION_TOO_FREQUENT'],
    [-11212000, T.TWO_FACTOR_ERROR, 'ACCOUNT_INCORRECT_VERIFICATION_CODE'],
    [-11213000, T.TWO_FACTOR_ERROR, 'ACCOUNT_TOO_MANY_ATTEMPTS'],
    [-11214000, T.TWO_FACTOR_ERROR, 'ACCOUNT_SEND_TEN_VERIFICATION_CODE'],
    [-11217000, T.TWO_FACTOR_ERROR, 'ACCOUNT_VERIFICATION_CODE_EXPIRED'],
    [-11247000, T.TWO_FACTOR_ERROR, 'ACCOUNT_LOCK'],
    [-11248000, T.TWO_FACTOR_ERROR, 'ACCOUNT_FROZEN'],
    [-11264000, T.TWO_FACTOR_ERROR, 'VERIFICATION_CODE_SEND_RESTRICTED'],
    [-11252000, T.BIZ_TOKEN_ERROR, 'BIZ_TOKEN_EXPIRED'],
    [-11253000, T.BIZ_TOKEN_ERROR, 'BIZ_TOKEN_INVALID'],
    [-11008129, T.BIZ_TOKEN_ERROR, 'INVALID_BIZ_TOKEN'],
  ];
  for (const [code, type, name] of codes) {
    it(`two-factor code ${code} reaches auth`, () => {
      const info = getErrorInfo(code);
      assert.deepEqual([info.code, info.errorType, info.name], [code, type, name]);
      raiseApiErrors(info);
    });
  }

  const reasons: [number, E.TwoFactorErrorReason][] = [
    [-11231000, 'invalid_code'], [-11212000, 'invalid_code'], [-11217000, 'code_expired'],
    [-11214000, 'send_limit'], [-11264000, 'send_limit'], [-11256000, 'too_many_attempts'],
    [-11213000, 'too_many_attempts'], [-11247000, 'account_locked'], [-11248000, 'account_locked'],
    [-11252000, 'challenge_expired'], [-11253000, 'challenge_expired'], [-11008000, 'challenge_expired'],
    [-11008129, 'challenge_expired'], [-1, 'unknown'],
  ];
  for (const [code, reason] of reasons) {
    it(`two-factor error ${code} is ${reason}`, () => {
      const info = getErrorInfo(code);
      const e = new E.VeSyncTwoFactorError(info);
      assert.equal(e.reason, reason);
      assert.equal(e.code, code);
      assert.equal(e.message, info.message);
    });
  }

  it('all two-factor errors have a reason', () => {
    const all = Object.entries(ERROR_CODES).filter(([, i]) => i.errorType === T.TWO_FACTOR_ERROR || i.errorType === T.BIZ_TOKEN_ERROR);
    assert.ok(all.length > 0);
    for (const [code] of all) assert.notEqual(new E.VeSyncTwoFactorError(getErrorInfo(code)).reason, 'unknown', code);
  });
  it('device is off message', () => {
    const info = getErrorInfo(11005000);
    assert.equal(info.name, 'BYPASS_DEVICE_IS_OFF');
    assert.equal(info.message, 'Device is off');
  });
  it('unknown lookup does not change the shared entry', () => {
    getErrorInfo(11923000, 'first');
    assert.ok(!getErrorInfo(11923000, 'second').message.includes('first'));
  });
});
