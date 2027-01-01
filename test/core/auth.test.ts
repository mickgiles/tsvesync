import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import {
  VeSyncAPIResponseError, VeSyncAPIStatusCodeError, VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncRateLimitError,
  VeSyncServerError, VeSyncTokenError, VeSyncTwoFactorError, VeSyncTwoFactorRequiredError,
} from '../../src/core/errors';
import { VeSync } from '../../src/core/manager';
import type { Json } from '../../src/core/util';
import {
  caught, exact, ACCOUNT, AUTH, AUTH_OK, type Answer, BAD_PASSWORD, CHALLENGE, DEVICE, DEVICES, EMAIL, EU, LOGIN, MemStore, NEW, OLD, PASS, RATE_LIMIT,
  Reply, SERVER_ERROR, SUCCESS, TERMINAL, TOKEN_ERROR, TRUST, TRUST_OK, US, USER, VERIFY, authContext, body, challenge, crossRegion, deferred,
  deviceList, emailSent, exchangeError, freezeClock, item, loginBody, loginOk, noTrace, NOW, session, setup, status, tick, verified,
} from './fake';

async function challenged(changes: Json = {}, opts = {}) {
  const t = setup(opts, false);
  t.api.reply(challenge(changes));
  const error = await caught(t.m.login(), VeSyncTwoFactorRequiredError);
  return { ...t, error };
}

describe('credentials', () => {
  for (const [cc, stored, region] of [[undefined, 'US', 'US'], ['DE', 'DE', 'EU'], ['JP', 'JP', 'US'], ['ca', 'CA', 'US'], ['MX', 'MX', 'US'], ['', 'US', 'US']] as const) {
    it(`maps country ${cc} to ${region}`, () => {
      const m = new VeSync({ username: 'u', password: 'p', countryCode: cc });
      assert.equal(m.countryCode, stored);
      assert.equal(m.currentRegion, region);
    });
  }

  it('starts unauthenticated', () => {
    const m = new VeSync({ username: 'u', password: 'p' });
    assert.equal(m.isAuthenticated, false);
    assert.equal(m.enabled, false);
    assert.equal(m.token, '');
    assert.equal(m.accountId, '');
    assert.equal(m.getSession(), null);
    assert.equal(m.pendingTwoFactor, null);
    assert.equal(m.newBackupCode, null);
    assert.equal(m.authStopReason, null);
    assert.equal(m.phoneBrand, 'tsvesync');
    assert.equal(m.redact, true);
  });

  it('sets and clears credentials', async () => {
    const m = new VeSync({ username: 'u', password: 'p' });
    m.setCredentials({ token: 'tk_123', accountId: 'acct_456', countryCode: 'de', region: 'EU' });
    assert.deepEqual([m.isAuthenticated, m.enabled, m.token, m.accountId, m.countryCode, m.currentRegion], [true, true, 'tk_123', 'acct_456', 'DE', 'EU']);
    assert.deepEqual(m.getSession(), { token: 'tk_123', accountId: 'acct_456', countryCode: 'DE', region: 'EU', terminalId: m.terminalId, username: 'u', issuedAt: null, expiresAt: null });
    await m.clearCredentials();
    assert.deepEqual([m.isAuthenticated, m.enabled, m.getSession()], [false, false, null]);
    assert.throws(() => m.setCredentials({ token: '', accountId: 'a', countryCode: 'US', region: 'US' }), VeSyncLoginError);
  });

  it('derives a stable terminal id', () => {
    const a = new VeSync({}).terminalId;
    assert.match(a, /^2[0-9a-f]{32}$/);
    assert.equal(new VeSync({}).terminalId, a);
  });

  it('keeps secrets out of inspection and serialization', () => {
    const { m } = setup();
    for (const out of [inspect(m, { depth: 10, showHidden: false }), JSON.stringify(m)]) {
      for (const s of [PASS, OLD, USER]) assert.ok(!out.includes(s), out);
    }
  });
});

describe('login', () => {
  it('sends both requests and stores credentials', async () => {
    const c = freezeClock();
    try {
      const { api, m } = setup({ timeZone: 'Europe/Berlin' }, false);
      api.reply(AUTH_OK, loginOk(OLD));
      assert.equal(await m.login(), true);
      assert.deepEqual(api.sent.map((r) => [r.method, r.host, r.path]), [['post', US, AUTH], ['post', US, LOGIN]]);
      assert.deepEqual(api.sent.map((r) => r.headers), [{}, {}]);
      assert.equal(api.sent[0].json.traceId, `APP${TERMINAL.slice(-5, -1)}${NOW}-00001`);
      assert.equal(api.sent[1].json.traceId, `APP${TERMINAL.slice(-5, -1)}${NOW}-00002`);
      assert.deepEqual(noTrace(api.sent[0].json), {
        ...authContext(), email: USER, method: 'authByPWDOrOTM', password: createHash('md5').update(PASS).digest('hex'), authProtocolType: 'generic',
      });
      assert.deepEqual(noTrace(api.sent[1].json), loginBody());
      assert.deepEqual([m.token, m.accountId, m.enabled, m.isAuthenticated], [OLD, ACCOUNT, true, true]);
    } finally { c.restore(); }
  });

  it('sends the client name', async () => {
    const { api, m } = setup({ clientName: 'Homebridge' }, false);
    api.reply(AUTH_OK, loginOk(), deviceList());
    await m.login();
    await m.getDevices();
    assert.deepEqual(api.sent.map((r) => r.json.clientInfo ?? r.json.phoneBrand), ['Homebridge', 'Homebridge', 'Homebridge']);
  });

  for (const opts of [{ username: '', password: '' }, { username: USER, password: '' }, { username: undefined, password: PASS }]) {
    it(`requires credentials ${JSON.stringify(opts)}`, async () => {
      const { api, m } = setup(opts, false);
      await assert.rejects(m.login(), exact(VeSyncLoginError, /No valid authentication/));
      assert.equal(api.sent.length, 0);
    });
  }
  it('rejects non-string credentials', async () => {
    await assert.rejects(setup({ username: 5 as any }, false).m.login(), exact(VeSyncLoginError, /Username/));
    await assert.rejects(setup({ password: 5 as any }, false).m.login(), exact(VeSyncLoginError, /Password/));
  });

  it('sends the current country', async () => {
    const a = setup({ countryCode: 'de' }, false);
    const b = setup({}, false);
    b.m.setCredentials(session({ countryCode: 'de', region: 'EU' }));
    const c = setup({ sessionStore: new MemStore(session({ countryCode: 'DE', region: 'EU', username: USER })) }, false);
    await c.m.connect();
    for (const { api, m } of [a, b, c]) {
      api.reply(AUTH_OK, loginOk());
      await m.login();
      assert.deepEqual(api.sent.map((r) => [r.host, r.json.userCountryCode]), [[EU, 'DE'], [EU, 'DE']]);
    }
  });

  it('reuses the country learned at login', async () => {
    const { api, m } = setup({}, false);
    api.reply(AUTH_OK, crossRegion(), loginOk(NEW, { countryCode: 'DE' }), AUTH_OK, loginOk(NEW, { countryCode: 'AT' }), AUTH_OK, loginOk(NEW, { countryCode: 'AT' }));
    await m.login();
    await m.login();
    await m.reauthenticate();
    assert.deepEqual(api.sent.map((r) => [r.host, r.json.userCountryCode]), [[US, 'US'], [US, 'US'], [EU, 'DE'], [EU, 'DE'], [EU, 'DE'], [EU, 'AT'], [EU, 'AT']]);
  });

  const failures: [string, Answer[], any, RegExp?][] = [
    ['wrong password', [{ code: -11201000, msg: 'success' }], VeSyncInvalidCredentialsError],
    ['wrong password variant', [body(-11201022)], VeSyncInvalidCredentialsError],
    ['unknown account', [body(-11202129)], VeSyncInvalidCredentialsError],
    ['auth error code', [body(-1, 'Bad request')], VeSyncLoginError, /^Authentication failed - Unknown error \(Bad request\)$/],
    ['legacy-only credential code', [body(-11000129, null)], VeSyncLoginError, /^Authentication failed - Unknown error$/],
    ['auth empty response', [null], VeSyncAPIResponseError, /Error receiving response/],
    ['auth token error', [TOKEN_ERROR], VeSyncLoginError, /Unexpected error during login/],
    ['auth server error', [SERVER_ERROR], VeSyncServerError],
    ['auth locked', [body(-11247000, 'locked')], VeSyncLoginError, /Account locked \(locked\)/],
    ['auth wrong result', [loginOk()], VeSyncAPIResponseError, /Invalid authentication response format/],
    ['auth null result', [body(0, 'ok', { result: null })], VeSyncAPIResponseError],
    ['auth missing code', [verified({ authorizeCode: null })], VeSyncAPIResponseError, /Missing authorization code/],
    ['auth numeric code', [verified({ authorizeCode: 5 })], VeSyncAPIResponseError],
    ['exchange error code', [AUTH_OK, exchangeError(-1)], VeSyncLoginError, /^Login failed - Unknown error \(Login failed\)$/],
    ['exchange legacy cross-region code', [AUTH_OK, exchangeError(-11261022)], VeSyncLoginError, /Login failed/],
    ['exchange token error', [AUTH_OK, TOKEN_ERROR], VeSyncLoginError],
    ['exchange bad password', [AUTH_OK, BAD_PASSWORD], VeSyncInvalidCredentialsError],
    ['exchange server error', [AUTH_OK, exchangeError(-11102000)], VeSyncServerError],
    ['exchange empty response', [AUTH_OK, null], VeSyncAPIResponseError, /Error receiving response/],
    ['exchange missing result', [AUTH_OK, SUCCESS], VeSyncAPIResponseError, /Error parsing login response/],
    ['exchange null result', [AUTH_OK, body(0, 'ok', { result: null })], VeSyncLoginError, /Invalid login response format/],
    ['exchange wrong result', [AUTH_OK, AUTH_OK], VeSyncAPIResponseError, /Invalid login response format/],
    ['exchange null token', [AUTH_OK, loginOk(NEW, { token: null })], VeSyncAPIResponseError, /Missing token/],
  ];
  for (const [name, answers, cls, re] of failures) {
    it(`raises without retrying: ${name}`, async () => {
      const { api, m } = setup({}, false);
      api.reply(...answers);
      await assert.rejects(m.login(), exact(cls, re));
      assert.equal(api.sent.length, answers.length);
      assert.equal(m.enabled, false);
      assert.equal(m.isAuthenticated, false);
    });
  }

  it('maps connection errors to VeSyncServerError', async () => {
    const { api, m } = setup({}, false);
    api.reply(new Error('Cannot connect'));
    await assert.rejects(m.login(), exact(VeSyncServerError, /Cannot connect/));
    assert.equal(api.sent.length, 1);
  });

  for (const [answers, cause, re] of [
    [[new Reply(503)], VeSyncAPIStatusCodeError, /status code 503/],
    [[RATE_LIMIT], VeSyncRateLimitError, /rate limit/],
    [[AUTH_OK, new Reply(503)], VeSyncAPIStatusCodeError, /status code 503/],
    [[AUTH_OK, body(-16906086)], VeSyncRateLimitError, /rate limit/],
  ] as [Answer[], any, RegExp][]) {
    it(`maps refusal at step ${answers.length} (${cause.name}) to VeSyncServerError`, async () => {
      const { api, m } = setup({}, false);
      api.reply(...answers);
      const e = await caught(m.login(), VeSyncServerError, re);
      assert.ok(e.cause instanceof cause);
      assert.equal(api.sent.length, answers.length);
    });
  }

  it('follows a cross-region redirect', async () => {
    const { api, m } = setup({}, false);
    api.reply(AUTH_OK, crossRegion(), loginOk(NEW, { countryCode: 'DE', currentRegion: 'EU' }));
    assert.equal(await m.login(), true);
    assert.deepEqual(api.sent.map((r) => [r.host, r.path]), [[US, AUTH], [US, LOGIN], [EU, LOGIN]]);
    assert.deepEqual(noTrace(api.sent[2].json), loginBody('DE', { bizToken: 'BIZ_TOKEN', regionChange: 'lastRegion' }));
    assert.deepEqual([m.currentRegion, m.countryCode, m.token], ['EU', 'DE', NEW]);
  });

  it('follows several redirects but stops after three', async () => {
    const back = crossRegion({ currentRegion: 'US', countryCode: 'US', bizToken: 'B2' });
    const a = setup({}, false);
    a.api.reply(AUTH_OK, crossRegion(), back, crossRegion(), loginOk());
    assert.equal(await a.m.login(), true);
    assert.equal(a.api.sent[3].json.bizToken, 'B2');
    const b = setup({}, false);
    b.api.reply(AUTH_OK, crossRegion(), back, crossRegion(), back, loginOk());
    await assert.rejects(b.m.login(), exact(VeSyncLoginError, /too many region changes/));
    assert.equal(b.api.count(LOGIN), 4);
  });

  it('rejects an unknown redirect region and keeps the current one', async () => {
    const { api, m } = setup({}, false);
    api.reply(AUTH_OK, crossRegion({ currentRegion: 'XX' }));
    await assert.rejects(m.login(), exact(VeSyncLoginError, /Unknown region/));
    assert.deepEqual([m.currentRegion, m.countryCode], ['US', 'US']);
  });

  it('serializes concurrent logins', async () => {
    const { api, m } = setup({}, false);
    api.delay = true;
    api.reply(AUTH_OK, loginOk('t1'), AUTH_OK, loginOk('t2'));
    assert.deepEqual(await Promise.all([m.login(), m.login()]), [true, true]);
    assert.deepEqual(api.paths, [AUTH, LOGIN, AUTH, LOGIN]);
    assert.equal(m.token, 't2');
  });

  it('keeps working after a failed queued login', async () => {
    const { api, m } = setup({}, false);
    api.reply(BAD_PASSWORD, AUTH_OK, loginOk());
    const [a, b] = await Promise.allSettled([m.login(), m.login()]);
    assert.equal(a.status, 'rejected');
    assert.equal(b.status, 'fulfilled');
  });
});

describe('two-factor login', () => {
  it('pauses with a challenge', async () => {
    const { api, m, error } = await challenged();
    assert.deepEqual(api.paths, [AUTH]);
    assert.equal(m.enabled, false);
    assert.equal(m.getSession(), null);
    assert.equal(m.authStopReason, 'two_factor_required');
    assert.equal(error.challenge, m.pendingTwoFactor);
    assert.equal(error.challenge.accountId, null);
    assert.equal(error.bizToken, 'CHALLENGE_TOKEN');
    assert.equal(error.email, USER);
    assert.deepEqual(error.methods, ['email', 'otp', 'backupCode']);
    for (const out of [String(error), inspect(error), inspect(error.challenge), JSON.stringify(error.challenge), JSON.stringify(error)]) {
      assert.ok(!out.includes('CHALLENGE_TOKEN') && !out.includes(USER), out);
    }
  });

  for (const [method, wire, key, code] of [[undefined, 'email', 'emailCode', '012345'], ['otp', 'otp', 'otpCode', '001234'], ['backupCode', 'backupCode', 'backupCode', '09817263']] as const) {
    it(`verifies with ${wire}`, async () => {
      const { api, m } = await challenged({}, { countryCode: 'DE' });
      const ctx = { ...authContext('DE'), bizToken: 'CHALLENGE_TOKEN' };
      if (wire === 'email') {
        api.reply(emailSent());
        assert.equal(await m.sendTwoFactorEmailCode(), null);
        assert.deepEqual(api.paths, [AUTH, EMAIL]);
        assert.deepEqual(noTrace(api.last.json), { ...ctx, method: 'sendVerifyEmailCodeNoAuth', email: USER, bizType: 'verify2fa' });
      }
      const backup = wire === 'backupCode' ? '50736284' : null;
      api.reply(verified({ newBackupCode: backup }), loginOk());
      assert.equal(await m.completeTwoFactorLogin(` ${code} `, method), true);
      assert.deepEqual(api.paths.slice(-2), [VERIFY, LOGIN]);
      assert.ok(api.sent.every((r) => r.method === 'post' && r.host === EU));
      assert.deepEqual(noTrace(api.sent.at(-2)!.json), { ...ctx, method: 'authBy2fa', mfaMethod: wire, [key]: code });
      assert.deepEqual(noTrace(api.last.json), loginBody('DE'));
      assert.deepEqual([m.token, m.enabled, m.pendingTwoFactor, m.newBackupCode, m.authStopReason], [NEW, true, null, backup, null]);
      assert.ok(!JSON.stringify(m.getSession()).includes('50736284'));
      await assert.rejects(m.completeTwoFactorLogin(code, method), VeSyncLoginError);
      assert.equal(m.enabled, true);
    });
  }

  it('trusts the terminal after verification', async () => {
    const { api, m } = await challenged();
    api.reply(verified(), loginOk(NEW, { countryCode: 'JP' }), TRUST_OK);
    await m.completeTwoFactorLogin('012345', 'otp');
    assert.equal(await m.setDeviceTrust(true), true);
    assert.deepEqual(api.paths, [AUTH, VERIFY, LOGIN, TRUST]);
    assert.deepEqual(noTrace(api.last.json), { ...authContext('JP'), accountID: ACCOUNT, token: NEW, deviceId: TERMINAL, method: 'trustOrRevokeDevice', trustStatus: 1 });
  });

  it('keeps the login when trust fails', async () => {
    const { api, m } = await challenged();
    api.reply(verified(), loginOk(), body(-1, null));
    await m.completeTwoFactorLogin('012345', 'otp');
    await assert.rejects(m.setDeviceTrust(true), VeSyncAPIResponseError);
    assert.deepEqual([m.enabled, m.token, m.pendingTwoFactor], [true, NEW, null]);
  });

  it('re-authenticates during trust and keeps the backup code', async () => {
    const { api, m } = await challenged();
    api.reply(verified({ newBackupCode: '50736284' }), loginOk(OLD), TOKEN_ERROR, AUTH_OK, loginOk(), TRUST_OK);
    await m.completeTwoFactorLogin('09817263', 'backupCode');
    assert.equal(await m.setDeviceTrust(true), true);
    assert.deepEqual(api.paths, [AUTH, VERIFY, LOGIN, TRUST, AUTH, LOGIN, TRUST]);
    assert.deepEqual(api.last.json, { ...api.sent[3].json, token: NEW });
    assert.equal(m.newBackupCode, '50736284');
  });

  it('keeps the backup code when trust needs another challenge', async () => {
    const { api, m } = await challenged();
    api.reply(verified({ newBackupCode: '50736284' }), loginOk(), TOKEN_ERROR, CHALLENGE);
    await m.completeTwoFactorLogin('09817263', 'backupCode');
    const e = await caught(m.setDeviceTrust(true), VeSyncTwoFactorRequiredError);
    assert.equal(m.pendingTwoFactor, e.challenge);
    assert.equal(m.enabled, false);
    assert.equal(m.newBackupCode, '50736284');
  });

  it('returns the email destination and follows redirects', async () => {
    const { api, m } = await challenged();
    api.reply(emailSent(USER), verified(), crossRegion(), loginOk());
    assert.equal(await m.sendTwoFactorEmailCode(), USER);
    await m.completeTwoFactorLogin('012345', 'email');
    assert.deepEqual(api.paths, [AUTH, EMAIL, VERIFY, LOGIN, LOGIN]);
    assert.equal(api.last.host, EU);
    assert.deepEqual(noTrace(api.last.json), loginBody('DE', { bizToken: 'BIZ_TOKEN', regionChange: 'lastRegion' }));
  });

  it('rejects invalid input locally', async () => {
    const fresh = setup({}, false);
    await assert.rejects(fresh.m.sendTwoFactorEmailCode(), exact(VeSyncLoginError, /No pending/));
    await assert.rejects(fresh.m.completeTwoFactorLogin('012345'), exact(VeSyncLoginError, /No pending/));
    const { api, m, error } = await challenged({ mfaMethodList: ['unknown', 'otp', 'otp'] });
    assert.deepEqual(error.methods, ['otp']);
    await assert.rejects(m.sendTwoFactorEmailCode(), exact(VeSyncLoginError, /unavailable/));
    for (const [code, method] of [['123', 'email'], ['123', 'other'], [' ', null], [123, 'otp']] as any[]) {
      await assert.rejects(m.completeTwoFactorLogin(code, method), exact(VeSyncLoginError));
    }
    await m.clearCredentials();
    assert.equal(m.pendingTwoFactor, null);
    assert.deepEqual(api.paths, [AUTH]);
  });

  for (const changes of [{ bizToken: null }, { bizToken: ' ' }, { bizToken: true }, { mfaMethodList: [] }, { mfaMethodList: null }, { mfaMethodList: ['unknown'] }, { mfaMethodList: { email: null } }]) {
    it(`rejects unusable challenge ${JSON.stringify(changes)}`, async () => {
      const { api, m } = setup({}, false);
      api.reply(challenge(changes));
      await assert.rejects(m.login(), exact(VeSyncAPIResponseError));
      assert.equal(m.pendingTwoFactor, null);
    });
  }

  for (const code of [-11231000, -11212000, -11217000]) {
    it(`allows retry after ${code}`, async () => {
      const { api, m, error } = await challenged();
      api.reply(body(code, ''), verified(), loginOk());
      const e = await caught(m.completeTwoFactorLogin('012345', 'otp'), VeSyncTwoFactorError);
      assert.equal(e.code, code);
      assert.ok(!e.message.endsWith(' - '));
      assert.equal(m.pendingTwoFactor, error.challenge);
      assert.equal(await m.completeTwoFactorLogin('123456', 'otp'), true);
      assert.equal(api.sent.at(-2)!.json.otpCode, '123456');
    });
  }

  for (const code of [-11252000, -11253000, -11008129]) {
    for (const email of [true, false]) {
      it(`drops the challenge on ${code} (${email ? 'email' : 'verify'})`, async () => {
        const { api, m } = await challenged();
        api.reply(body(code, 'the token is invalid'));
        const e = await caught(email ? m.sendTwoFactorEmailCode() : m.completeTwoFactorLogin('123456'), VeSyncTwoFactorError);
        assert.deepEqual([e.code, e.reason, m.pendingTwoFactor], [code, 'challenge_expired', null]);
        assert.deepEqual(api.paths, [AUTH, email ? EMAIL : VERIFY]);
      });
    }
  }

  for (const code of [-11214000, -11264000]) {
    it(`can switch to otp after ${code}`, async () => {
      const { api, m } = await challenged();
      api.reply(body(code), verified(), loginOk());
      assert.equal((await caught(m.sendTwoFactorEmailCode(), VeSyncTwoFactorError)).reason, 'send_limit');
      assert.equal(await m.completeTwoFactorLogin('123456', 'otp'), true);
    });
  }

  it('discards an old challenge on a fresh login', async () => {
    const { api, m } = await challenged();
    api.reply(null);
    await assert.rejects(m.login(), VeSyncAPIResponseError);
    assert.equal(m.pendingTwoFactor, null);
    await assert.rejects(m.completeTwoFactorLogin('012345'), VeSyncLoginError);
    assert.deepEqual(api.paths, [AUTH, AUTH]);
  });

  for (const how of ['clear', 'login', 'set']) {
    it(`clears the backup code on ${how}`, async () => {
      const { api, m } = await challenged();
      api.reply(verified({ newBackupCode: '50736284' }), loginOk(), CHALLENGE);
      await m.completeTwoFactorLogin('09817263', 'backupCode');
      assert.equal(m.newBackupCode, '50736284');
      if (how === 'clear') await m.clearCredentials();
      else if (how === 'login') await assert.rejects(m.login(), VeSyncTwoFactorRequiredError);
      else m.setCredentials(session());
      assert.equal(m.newBackupCode, null);
    });
  }

  for (const [field, value] of [['accountID', null], ['authorizeCode', null], ['authorizeCode', '  ']] as const) {
    it(`rejects incomplete authorization ${field}=${JSON.stringify(value)}`, async () => {
      const { api, m } = await challenged();
      api.reply(verified({ [field]: value }));
      await assert.rejects(m.completeTwoFactorLogin('123456'), VeSyncAPIResponseError);
      assert.ok(!api.paths.includes(LOGIN));
    });
  }

  for (const field of ['authorizeCode', 'accountID']) {
    it(`keeps the backup code when ${field} is missing`, async () => {
      const { api, m } = await challenged();
      const v = verified({ newBackupCode: '50736284' });
      delete v.result[field];
      api.reply(v);
      await assert.rejects(m.completeTwoFactorLogin('09817263', 'backupCode'), VeSyncAPIResponseError);
      assert.deepEqual([m.pendingTwoFactor, m.newBackupCode], [null, '50736284']);
    });
  }

  it('resets the re-login budget after verification', async () => {
    const c = freezeClock();
    try {
      const { api, m } = setup();
      for (let i = 0; i < 2; i++) {
        api.reply(TOKEN_ERROR, AUTH_OK, loginOk(`t${i}`), SUCCESS);
        await m.callApi(DEVICE, 'post', { token: m.token });
      }
      api.reply(TOKEN_ERROR, CHALLENGE, verified(), loginOk(), TOKEN_ERROR, AUTH_OK, loginOk('after'), deviceList(item()), status());
      await assert.rejects(m.getDevices(), VeSyncTwoFactorRequiredError);
      await m.completeTwoFactorLogin('123456', 'otp');
      await m.update();
      assert.deepEqual(api.paths.slice(-2), [DEVICES, DEVICE]);
      assert.equal(m.token, 'after');
    } finally { c.restore(); }
  });

  for (const [answer, loginErr, updateErr] of [[BAD_PASSWORD, VeSyncInvalidCredentialsError, VeSyncInvalidCredentialsError], [null, VeSyncAPIResponseError, VeSyncLoginError], [SERVER_ERROR, VeSyncServerError, VeSyncLoginError]] as [Answer, any, any][]) {
    it(`keeps update() raising after a failed fresh login (${loginErr.name})`, async () => {
      const { api, m } = await challenged();
      api.reply(answer);
      await assert.rejects(m.login(), exact(loginErr));
      assert.deepEqual([m.pendingTwoFactor, m.enabled], [null, false]);
      await assert.rejects(m.update(), exact(updateErr));
      assert.deepEqual(api.paths, [AUTH, AUTH]);
      api.reply(AUTH_OK, loginOk(), deviceList(item()), status());
      await m.login();
      await m.update();
      assert.deepEqual(api.paths.slice(-2), [DEVICES, DEVICE]);
    });
  }

  it('clears the challenge when credentials are replaced', async () => {
    const store = new MemStore();
    const { api, m } = await challenged({}, { sessionStore: store });
    m.setCredentials(session());
    assert.deepEqual([m.pendingTwoFactor, m.enabled, m.authStopReason], [null, true, null]);
    api.reply(CHALLENGE, deviceList(item()), status());
    await assert.rejects(m.login(), VeSyncTwoFactorRequiredError);
    store.data = session({ token: 'from-cli', username: USER });
    assert.equal(await m.connect(), true);
    assert.deepEqual([m.pendingTwoFactor, m.enabled, m.token], [null, true, 'from-cli']);
    await m.update();
    assert.deepEqual(api.paths.slice(-2), [DEVICES, DEVICE]);
  });

  for (const automatic of [true, false]) {
    for (const rejected of [AUTH, LOGIN]) {
      it(`ignores a stale rejection at ${rejected.split('/').pop()} (${automatic ? 'auto' : 'manual'})`, async () => {
        const { api, m } = setup();
        api.handler = (r) => {
          if (r.path === DEVICES) return TOKEN_ERROR;
          if (r.path !== rejected) return AUTH_OK;
          m.setCredentials(session({ token: NEW, accountId: 'replacement' }));
          return BAD_PASSWORD;
        };
        if (automatic) assert.ok((await caught(m.getDevices(), VeSyncTokenError)).cause instanceof VeSyncLoginError);
        else await assert.rejects(m.login(), exact(VeSyncLoginError, /credentials changed/));
        assert.deepEqual([m.token, m.enabled, m.authStopReason], [NEW, true, null]);
      });
    }
  }

  it('abandons verification when credentials are cleared mid-flight', async () => {
    const { api, m } = await challenged();
    api.reply(verified({ newBackupCode: '50736284' }));
    api.handler = () => { void m.clearCredentials(); return loginOk(); };
    await assert.rejects(m.completeTwoFactorLogin('09817263', 'backupCode'), exact(VeSyncLoginError, /credentials changed/));
    await assert.rejects(m.setDeviceTrust(true), exact(VeSyncLoginError, /Not logged in/));
    assert.deepEqual([m.enabled, m.isAuthenticated, m.pendingTwoFactor, m.newBackupCode], [false, false, null, null]);
  });

  for (const [answer, cls] of [[exchangeError(-11102000), VeSyncServerError], [body(0, 'ok', { result: null }), VeSyncAPIResponseError], [exchangeError(-11260022), VeSyncAPIResponseError]] as [Json, any][]) {
    it(`retires the challenge when exchange fails (${answer.code})`, async () => {
      const { api, m } = await challenged();
      api.reply(verified({ newBackupCode: '50736284' }), answer);
      await assert.rejects(m.completeTwoFactorLogin('09817263', 'backupCode'), exact(cls));
      assert.deepEqual([m.pendingTwoFactor, m.newBackupCode, m.enabled, m.currentRegion], [null, '50736284', false, 'US']);
      await assert.rejects(m.update(), exact(VeSyncLoginError));
      api.reply(AUTH_OK, loginOk());
      assert.equal(await m.login(), true);
    });
  }

  for (const twoFactor of [true, false]) {
    it(`reports exchange errors without a result (${twoFactor ? '2fa' : 'password'})`, async () => {
      for (const [answer, re] of [[body(-11265129, 'login temporary auth code expired', { result: null }), /^Login failed - Login authorization code expired/], [body(-1, 'exchange refused', { result: null }), /^Login failed - .*exchange refused/]] as [Json, RegExp][]) {
        const { api, m } = twoFactor ? await challenged() : setup({}, false);
        api.reply(twoFactor ? verified() : AUTH_OK, answer);
        await assert.rejects(twoFactor ? m.completeTwoFactorLogin('012345', 'otp') : m.login(), exact(VeSyncLoginError, re));
      }
    });
  }

  for (const [method, key, code, sent] of [['otp', 'otpCode', ' 012 345 ', '012345'], ['email', 'emailCode', '012\u00a0345', '012345'], ['backupCode', 'backupCode', ' 0981 7263 ', '09817263']]) {
    it(`strips spaces from ${method} codes`, async () => {
      const { api, m } = await challenged();
      api.reply(verified(), loginOk());
      await m.completeTwoFactorLogin(code, method);
      assert.equal(api.sent.at(-2)!.json[key], sent);
    });
  }

  for (const twoFactor of [true, false]) {
    it(`leaves no stored session when cleared during save (${twoFactor ? '2fa' : 'reauth'})`, async () => {
      const store = new MemStore();
      const { api, m } = twoFactor ? await challenged({}, { sessionStore: store }) : setup({ sessionStore: store });
      api.reply(twoFactor ? verified() : AUTH_OK, loginOk());
      const gate = deferred();
      store.gate = gate.promise;
      const p = twoFactor ? m.completeTwoFactorLogin('012345', 'otp') : m.reauthenticate();
      await tick(10);
      assert.equal(m.enabled, true);
      const cleared = m.clearCredentials();
      gate.resolve();
      await assert.rejects(p, exact(VeSyncLoginError, /credentials changed/));
      await cleared;
      assert.deepEqual([store.data, m.enabled, m.isAuthenticated], [null, false, false]);
    });
  }

  for (const result of [null, {}]) {
    it(`accepts email result ${JSON.stringify(result)}`, async () => {
      const { api, m } = await challenged();
      api.reply(body(0, 'ok', { result }));
      assert.equal(await m.sendTwoFactorEmailCode(), null);
    });
  }

  it('rejects a malformed email response', async () => {
    const { api, m } = await challenged();
    api.reply(body(0, 'ok', { result: 'x' }));
    await assert.rejects(m.sendTwoFactorEmailCode(), exact(VeSyncAPIResponseError, /Invalid email verification response/));
  });

  it('propagates transport errors from 2FA calls unchanged', async () => {
    const { api, m, error } = await challenged();
    api.reply(body(-11231000, 'wrong code'), CHALLENGE, TOKEN_ERROR, RATE_LIMIT, new Reply(502));
    await assert.rejects(m.completeTwoFactorLogin('000000', 'otp'), exact(VeSyncTwoFactorError, /wrong code/));
    await assert.rejects(m.completeTwoFactorLogin('000000', 'otp'), exact(VeSyncLoginError));
    assert.equal(m.pendingTwoFactor, error.challenge);
    await assert.rejects(m.sendTwoFactorEmailCode(), exact(VeSyncTokenError));
    await assert.rejects(m.completeTwoFactorLogin('000000'), exact(VeSyncRateLimitError));
    await assert.rejects(m.completeTwoFactorLogin('000000'), exact(VeSyncAPIStatusCodeError));
    assert.equal(api.count(AUTH), 1);
  });
});

describe('device trust', () => {
  for (const [trusted, value] of [[true, 1], [false, 0], [undefined, 1]] as const) {
    it(`sends trustStatus ${value}`, async () => {
      const { api, m } = setup();
      api.reply(TRUST_OK);
      assert.equal(await m.setDeviceTrust(trusted), true);
      assert.deepEqual(api.paths, [TRUST]);
      assert.deepEqual([api.last.json.deviceId, api.last.json.trustStatus], [TERMINAL, value]);
    });
  }

  it('revokes another device', async () => {
    const { api, m } = setup();
    api.reply(TRUST_OK);
    await m.setDeviceTrust(false, ' dev-1 ');
    assert.deepEqual([api.last.json.deviceId, api.last.json.terminalId, api.last.json.trustStatus], ['dev-1', TERMINAL, 0]);
  });

  it('validates input', async () => {
    await assert.rejects(setup({}, false).m.setDeviceTrust(), exact(VeSyncLoginError));
    const { api, m } = setup();
    for (const [t, d] of [[1, undefined], ['false', undefined], [true, ''], [true, '   '], [false, 1]] as any[]) {
      await assert.rejects(m.setDeviceTrust(t, d), exact(VeSyncLoginError));
    }
    assert.equal(api.sent.length, 0);
  });

  for (const [answer, cls] of [[CHALLENGE, VeSyncTwoFactorRequiredError], [BAD_PASSWORD, VeSyncInvalidCredentialsError]] as [Json, any][]) {
    it(`stops when re-login raises ${cls.name}`, async () => {
      const { api, m } = setup();
      api.reply(TOKEN_ERROR, answer);
      await assert.rejects(m.setDeviceTrust(), exact(cls));
      assert.deepEqual(api.paths, [TRUST, AUTH]);
      assert.equal(m.enabled, false);
    });
  }

  for (const [answer, cls] of [[null, VeSyncAPIResponseError], [{ code: false }, VeSyncAPIResponseError], [{ ...TRUST_OK, code: false }, VeSyncAPIResponseError], [{ ...TRUST_OK, code: '0' }, VeSyncAPIResponseError], [{ code: 0, result: null }, VeSyncAPIResponseError], [body(-1, null), VeSyncAPIResponseError], [SERVER_ERROR, VeSyncServerError]] as [Answer, any][]) {
    it(`rejects ${JSON.stringify(answer)}`, async () => {
      const { api, m } = setup();
      api.reply(answer);
      await assert.rejects(m.setDeviceTrust(), exact(cls));
      assert.deepEqual(api.paths, [TRUST]);
    });
  }
});

describe('reauthenticate', () => {
  it('keeps credentials until login succeeds and saves the new token', async () => {
    const store = new MemStore();
    const { api, m } = setup({ sessionStore: store });
    const seen: string[] = [];
    api.handler = (r) => { seen.push(m.token); return r.path === AUTH ? AUTH_OK : loginOk(); };
    assert.equal(await m.reauthenticate(), true);
    assert.deepEqual(seen, [OLD, OLD]);
    assert.equal(store.data.token, NEW);
  });

  it('keeps old credentials on failure', async () => {
    const { api, m } = setup();
    api.reply(null);
    await assert.rejects(m.reauthenticate(), VeSyncAPIResponseError);
    assert.deepEqual([m.token, m.enabled], [OLD, true]);
  });

  for (const [answer, cls, reason] of [[CHALLENGE, VeSyncTwoFactorRequiredError, 'two_factor_required'], [BAD_PASSWORD, VeSyncInvalidCredentialsError, 'auth_error']] as [Json, any, string][]) {
    it(`stops with ${reason}`, async () => {
      const { api, m } = setup();
      api.reply(answer);
      await assert.rejects(m.reauthenticate(), exact(cls));
      assert.deepEqual([m.enabled, m.authStopReason], [false, reason]);
      await assert.rejects(m.update(), exact(cls));
    });
  }

  it('retires a previous challenge', async () => {
    const { api, m } = await challenged();
    api.reply(null);
    await assert.rejects(m.reauthenticate(), VeSyncAPIResponseError);
    await assert.rejects(m.update(), exact(VeSyncLoginError, /challenge ended/));
  });
});
