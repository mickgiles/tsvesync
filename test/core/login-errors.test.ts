import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  type LoginErrorReason, VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncTokenError, VeSyncTwoFactorError,
} from '../../src/core/errors';
import type { VeSync } from '../../src/core/manager';
import type { Json } from '../../src/core/util';
import {
  AUTH, AUTH_OK, type Answer, BAD_PASSWORD, CHALLENGE, DEVICE, DEVICES, LOGIN, NEW, OLD, SERVER_ERROR, SUCCESS, TOKEN_ERROR,
  body, caught, crossRegion, deviceBody, deviceList, exact, exchangeError, freezeClock, item, loginOk, session, setup, verified,
} from './fake';

const LOCKED = body(-11247000, 'locked');
const CONFLICT = body(-11261022, 'access region conflict error.', { module: null, stacktrace: null, result: null });
const HOUR = 3600;

const call = (m: VeSync, token = m.token) => m.callApi(DEVICE, 'post', deviceBody(token));

/** The login error behind a failed automatic re-login. */
async function causeOf(p: Promise<unknown>, re?: RegExp): Promise<VeSyncLoginError> {
  const e = await caught(p, VeSyncTokenError, re);
  assert.equal(e.cause?.constructor, VeSyncLoginError);
  return e.cause as VeSyncLoginError;
}

const cases: [number, LoginErrorReason | null][] = [
  [-11247000, 'account_locked'], [-11247129, 'account_locked'], [-11248000, 'account_locked'],
  [-11213000, 'too_many_attempts'], [-11213129, 'too_many_attempts'], [-11256000, 'too_many_attempts'],
  [-11200000, 'invalid_format'], [-11200129, 'invalid_format'],
  [-11261022, 'region_conflict'], [-11261000, 'region_conflict'], [-11261999, 'region_conflict'],
  [-1, null], [-11231000, null], [-11252000, null], [-11265129, null], [-11260999, null], [-11262000, null], [11261022, null],
];

describe('login error code and reason', () => {
  for (const [code, reason] of cases) {
    it(`classifies ${code} as ${reason} at both login steps`, async () => {
      for (const answers of [[body(code, 'no')], [AUTH_OK, exchangeError(code)]] as Answer[][]) {
        const { api, m } = setup({}, false);
        api.reply(...answers);
        const e = await caught(m.login(), VeSyncLoginError);
        assert.equal(e.constructor, VeSyncLoginError);
        assert.deepEqual([e.code, e.reason], [code, reason]);
        assert.equal(api.sent.length, answers.length);
        assert.equal(m.authStopReason, null);
      }
    });
  }

  it('keeps the pyvesync messages for known codes', async () => {
    const { api, m } = setup({}, false);
    api.reply(LOCKED, AUTH_OK, exchangeError(-11213000));
    await assert.rejects(m.login(), exact(VeSyncLoginError, /^Authentication failed - Account locked \(locked\)$/));
    await assert.rejects(m.login(), exact(VeSyncLoginError, /^Login failed - Too many attempts \(Login failed\)$/));
  });

  it('defaults to null and derives the reason from a code', async () => {
    const plain = new VeSyncLoginError('x');
    assert.deepEqual([plain.code, plain.reason, 'cause' in plain], [null, null, false]);
    const derived = new VeSyncLoginError('x', { code: -11247000 });
    assert.deepEqual([derived.code, derived.reason], [-11247000, 'account_locked']);
    assert.equal(new VeSyncLoginError('x', { code: -11247000, reason: null }).reason, null);
    const cause = new Error('root');
    const given = new VeSyncLoginError('x', { cause, reason: 'invalid_format' });
    assert.deepEqual([given.code, given.reason, given.cause], [null, 'invalid_format', cause]);
    const local = await caught(setup({ password: '' }, false).m.login(), VeSyncLoginError);
    assert.deepEqual([local.code, local.reason], [null, null]);
  });

  it('reads string codes and ignores missing or non-numeric ones', async () => {
    const { api, m } = setup({}, false);
    api.reply({ code: '-11247000', msg: 'locked' }, { msg: 'odd' }, { code: 'abc', msg: 'odd' }, AUTH_OK, { code: 'abc', msg: 'odd' });
    const e = await caught(m.login(), VeSyncLoginError);
    assert.deepEqual([e.code, e.reason], [-11247000, 'account_locked']);
    for (let i = 0; i < 3; i++) {
      const odd = await caught(m.login(), VeSyncLoginError);
      assert.deepEqual([odd.code, odd.reason], [null, null]);
    }
  });

  it('attaches the code to other login failures', async () => {
    const { api, m } = setup({}, false);
    api.reply(BAD_PASSWORD, TOKEN_ERROR, AUTH_OK, crossRegion(), crossRegion(), crossRegion(), crossRegion());
    const bad = await caught(m.login(), VeSyncInvalidCredentialsError);
    assert.deepEqual([bad.code, bad.reason], [-11201000, null]);
    const wrapped = await caught(m.login(), VeSyncLoginError, /Unexpected error/);
    assert.deepEqual([wrapped.code, wrapped.reason], [-11001000, null]);
    assert.equal((await caught(m.login(), VeSyncLoginError, /too many region changes/)).code, -11260022);
  });

  it('classifies failures during two-factor login', async () => {
    const { api, m } = setup({}, false);
    api.reply(CHALLENGE, LOCKED, body(-11200000, 'bad'), verified(), LOCKED);
    await assert.rejects(m.login());
    const tfa = await caught(m.completeTwoFactorLogin('123456', 'otp'), VeSyncTwoFactorError);
    assert.deepEqual([tfa.code, tfa.reason], [-11247000, 'account_locked']);
    const format = await caught(m.completeTwoFactorLogin('123456', 'otp'), VeSyncLoginError);
    assert.deepEqual([format.constructor, format.code, format.reason], [VeSyncLoginError, -11200000, 'invalid_format']);
    const locked = await caught(m.completeTwoFactorLogin('123456', 'otp'), VeSyncLoginError);
    assert.deepEqual([locked.constructor, locked.code, locked.reason], [VeSyncLoginError, -11247000, 'account_locked']);
  });
});

describe('region conflict', () => {
  for (const twoFactor of [false, true]) {
    it(`asks for countryCode (${twoFactor ? '2fa' : 'password'})`, async () => {
      const { api, m } = setup({}, false);
      if (twoFactor) {
        api.reply(CHALLENGE);
        await assert.rejects(m.login());
      }
      api.reply(twoFactor ? verified() : AUTH_OK, CONFLICT);
      const e = await caught(twoFactor ? m.completeTwoFactorLogin('123456', 'otp') : m.login(), VeSyncLoginError);
      assert.equal(e.constructor, VeSyncLoginError);
      assert.deepEqual([e.code, e.reason], [-11261022, 'region_conflict']);
      assert.match(e.message, /^Login failed - .*access region conflict error.*countryCode/);
      assert.equal(api.count(LOGIN), 1);
      assert.deepEqual([m.currentRegion, m.countryCode, m.isAuthenticated], ['US', 'US', false]);
    });
  }

  it('asks for countryCode when the first step reports it', async () => {
    const { api, m } = setup({}, false);
    api.reply(body(-11261022, null));
    await assert.rejects(m.login(), exact(VeSyncLoginError, /^Authentication failed - .*countryCode/));
  });
});

describe('automatic re-login after a lockout', () => {
  let c: ReturnType<typeof freezeClock>;
  beforeEach(() => { c = freezeClock(); });
  afterEach(() => c.restore());

  for (const [code, reason] of cases.filter(([, r]) => r === 'account_locked' || r === 'too_many_attempts')) {
    it(`pauses for an hour after ${code}`, async () => {
      const { api, m, log } = setup();
      api.reply(TOKEN_ERROR, body(code, 'no'));
      const first = await causeOf(call(m), /Re-authentication failed/);
      assert.deepEqual([first.code, first.reason], [code, reason]);
      assert.deepEqual([m.enabled, m.token, m.authStopReason], [true, OLD, null]);
      assert.equal(log.problems.length, 1);
      assert.match(log.problems[0], /paused for 60 minutes/);

      api.handler = (r) => (r.path === AUTH ? AUTH_OK : r.path === LOGIN ? loginOk() : r.json.token === NEW ? SUCCESS : TOKEN_ERROR);
      c.advance(HOUR - 1);
      assert.equal(await causeOf(call(m), /paused/), first);
      assert.equal(api.count(AUTH), 1);
      assert.equal(log.problems.length, 1);
      c.advance(1);
      assert.deepEqual(await call(m), [SUCCESS, 200]);
      assert.deepEqual([api.count(AUTH), m.token], [2, NEW]);
    });
  }

  it('tries once an hour while polling', async () => {
    const { api, m } = setup();
    api.handler = (r) => (r.path === AUTH ? LOCKED : TOKEN_ERROR);
    for (let i = 0; i < 90; i++) {
      assert.equal((await causeOf(m.update())).reason, 'account_locked');
      c.advance(120);
    }
    assert.deepEqual([api.count(DEVICES), api.count(AUTH)], [90, 3]);
  });

  it('pauses after a lockout at the token exchange', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, AUTH_OK, exchangeError(-11248000), TOKEN_ERROR);
    await causeOf(call(m));
    assert.equal((await causeOf(call(m), /paused/)).reason, 'account_locked');
    assert.equal(api.count(AUTH), 1);
  });

  it('gives every concurrent caller the cause', async () => {
    const { api, m, log } = setup();
    api.reply(deviceList(item('cid-0001'), item('cid-0002')));
    await m.getDevices();
    api.delay = true;
    api.handler = (r) => (r.path === AUTH ? LOCKED : TOKEN_ERROR);
    const causes = await Promise.all([causeOf(call(m)), causeOf(call(m)), causeOf(call(m))]);
    assert.ok(causes.every((e) => e.reason === 'account_locked'));
    await m.updateAllDevices();
    assert.equal(api.count(AUTH), 1);
    assert.equal(log.problems.length, 1);
    for (const d of m.devices) assert.equal(d.lastResponse?.errorType, 'token_error');
  });

  for (const failure of [body(-11200000), CONFLICT, body(-1), SERVER_ERROR] as Json[]) {
    it(`does not pause after ${failure.code}`, async () => {
      const { api, m } = setup();
      api.reply(TOKEN_ERROR, failure, TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
      await assert.rejects(call(m), VeSyncTokenError);
      assert.deepEqual(await call(m), [SUCCESS, 200]);
    });
  }

  it('returns to normal retries once the lockout is over', async () => {
    const { api, m, log } = setup();
    api.reply(TOKEN_ERROR, LOCKED, TOKEN_ERROR, SERVER_ERROR, TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
    await causeOf(call(m));
    c.advance(HOUR);
    await assert.rejects(call(m), exact(VeSyncTokenError, /Re-authentication failed/));
    assert.equal(log.at('info').filter((l) => l.startsWith('Re-login failed')).length, 1);
    assert.deepEqual(await call(m), [SUCCESS, 200]);
  });

  it('never blocks explicit logins and honors a lockout they hit', async () => {
    const { api, m } = setup();
    api.reply(LOCKED, TOKEN_ERROR, SERVER_ERROR, TOKEN_ERROR, AUTH_OK, loginOk(), TOKEN_ERROR, AUTH_OK, loginOk('after'), SUCCESS);
    await assert.rejects(m.reauthenticate(), exact(VeSyncLoginError));
    await causeOf(call(m), /paused/);
    await assert.rejects(m.reauthenticate());
    await causeOf(call(m), /paused/);
    assert.equal(await m.login(), true);
    assert.deepEqual(await call(m), [SUCCESS, 200]);
    assert.equal(m.token, 'after');
  });

  it('resumes after new credentials', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, LOCKED, TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
    await causeOf(call(m));
    m.setCredentials(session({ token: 'manual' }));
    assert.deepEqual(await call(m), [SUCCESS, 200]);
  });

  it('ignores a lockout for credentials replaced meanwhile', async () => {
    const { api, m } = setup();
    api.handler = (r) => {
      if (r.path !== AUTH) return TOKEN_ERROR;
      m.setCredentials(session({ token: NEW }));
      return LOCKED;
    };
    assert.equal((await causeOf(call(m))).reason, null);
    api.handler = null;
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk('after'), SUCCESS);
    assert.deepEqual(await call(m), [SUCCESS, 200]);
  });

  it('still ends when the clock is set back', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, LOCKED, TOKEN_ERROR, TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
    await causeOf(call(m));
    c.advance(-86400);
    await causeOf(call(m), /paused/);
    c.advance(HOUR);
    assert.deepEqual(await call(m), [SUCCESS, 200]);
  });
});
