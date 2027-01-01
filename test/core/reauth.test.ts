import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { VeSyncAPIResponseError, VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncTokenError, VeSyncTwoFactorError, VeSyncTwoFactorRequiredError } from '../../src/core/errors';
import type { VeSync } from '../../src/core/manager';
import type { Json } from '../../src/core/util';
import {
  ACCOUNT, AUTH, AUTH_OK, BAD_PASSWORD, CHALLENGE, DEVICE, DEVICES, EU, type FakeApi, LOGIN, MemStore, NEW, OLD, Reply, SERVER_ERROR, SUCCESS,
  TOKEN_ERROR, US, USER, VERIFY, body, caught, crossRegion, deferred, deviceBody, deviceList, exact, freezeClock, item, loginOk, session, setup, status, verified,
} from './fake';

const call = (m: VeSync, token = m.token) => m.callApi(DEVICE, 'post', deviceBody(token));

async function withDevices(api: FakeApi, m: VeSync, n = 2) {
  api.reply(deviceList(...Array.from({ length: n }, (_, i) => item(`cid-000${i}`))));
  await m.getDevices();
  api.sent = [];
}

describe('re-login after a rejected token', () => {
  let c: ReturnType<typeof freezeClock>;
  beforeEach(() => { c = freezeClock(); });
  afterEach(() => c.restore());

  it('retries once with the new token', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk(), deviceList());
    assert.equal(await m.getDevices(), true);
    assert.deepEqual(api.paths, [DEVICES, AUTH, LOGIN, DEVICES]);
    assert.equal(api.sent[0].json.token, OLD);
    assert.deepEqual(api.sent[3].json, { ...api.sent[0].json, token: NEW });
    assert.deepEqual(api.sent[3].headers, api.sent[0].headers);
  });

  it('recognizes token error variants and nested token errors', async () => {
    const { api, m } = setup();
    api.reply(body(-11001022), AUTH_OK, loginOk('a'), SUCCESS, body(0, 'ok', { result: { code: -11001000 } }), AUTH_OK, loginOk('b'), SUCCESS);
    await call(m);
    await call(m);
    assert.equal(m.token, 'b');
  });

  it('ignores codes and statuses pyvesync does not treat as token errors', async () => {
    const { api, m } = setup();
    api.reply(body(4001004, 'token expired'), body(-11012022, 'token has expired'), new Reply(401, TOKEN_ERROR));
    await call(m);
    await call(m);
    await assert.rejects(call(m));
    assert.equal(api.count(AUTH), 0);
  });

  it('does not log in proactively for an expired JWT', async () => {
    const { api, m } = setup();
    m.setCredentials(session({ token: `x.${Buffer.from('{"exp":1000}').toString('base64url')}.y` }));
    api.reply(deviceList());
    await m.getDevices();
    assert.deepEqual(api.paths, [DEVICES]);
  });

  it('uses the token from each re-login on device requests', async () => {
    const { api, m } = setup();
    await withDevices(api, m, 1);
    const d = m.devices.toArray()[0];
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk('tk_1'), status(), status(), TOKEN_ERROR, AUTH_OK, loginOk('tk_2'), status());
    for (let i = 0; i < 3; i++) assert.equal(await d.update(), true);
    assert.deepEqual(api.sent.filter((r) => r.path === DEVICE).map((r) => r.json.token), [OLD, 'tk_1', 'tk_1', 'tk_1', 'tk_2']);
  });

  it('keeps method and headers on retry', async () => {
    const { api, m } = setup();
    const headers = { 'accept-language': 'en', accountId: ACCOUNT, tk: OLD, tz: 'America/New_York' };
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
    assert.deepEqual(await m.callApi('/v1/device/sample-cid/detail', 'get', null, headers), [SUCCESS, 200]);
    assert.equal(api.last.method, 'get');
    assert.equal(api.last.body, null);
    assert.deepEqual(api.last.headers, { ...headers, tk: NEW });
    assert.equal(headers.tk, OLD);
  });

  it('does not re-login for requests without a token', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, TOKEN_ERROR);
    await assert.rejects(m.callApi(DEVICE, 'post', { token: '' }), VeSyncTokenError);
    await assert.rejects(m.callApi(DEVICE, 'get'), VeSyncTokenError);
    assert.equal(api.count(AUTH), 0);
  });

  it('gives up when the retry is rejected', async () => {
    const { api, m, log } = setup();
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk(), TOKEN_ERROR);
    await assert.rejects(call(m), VeSyncTokenError);
    assert.deepEqual(api.paths, [DEVICE, AUTH, LOGIN, DEVICE]);
    assert.equal(log.problems.length, 1);
  });

  it('logs one line for retries rejected after the same login', async () => {
    const { api, m, log } = setup();
    api.delay = true;
    api.handler = (r) => (r.path === AUTH ? AUTH_OK : r.path === LOGIN ? loginOk() : TOKEN_ERROR);
    const res = await Promise.allSettled([call(m, OLD), call(m, OLD), call(m, OLD)]);
    assert.ok(res.every((r) => r.status === 'rejected' && r.reason instanceof VeSyncTokenError));
    assert.equal(api.count(LOGIN), 1);
    assert.equal(log.problems.length, 1);
    assert.match(log.problems[0], /new token/);
  });

  it('retries a late rejection without another login', async () => {
    const { api, m } = setup();
    const gate = deferred();
    let n = 0;
    api.handler = async (r) => {
      if (r.path === AUTH) return AUTH_OK;
      if (r.path === LOGIN) return loginOk();
      if (r.json.token === NEW) return SUCCESS;
      if (n++ === 0) await gate.promise;
      return TOKEN_ERROR;
    };
    const late = call(m, OLD);
    await call(m, OLD);
    gate.resolve();
    assert.deepEqual(await late, [SUCCESS, 200]);
    assert.equal(api.count(LOGIN), 1);
  });

  it('logs a rejected retry separately after an explicit login', async () => {
    const { api, m, log } = setup();
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk(), TOKEN_ERROR, AUTH_OK, loginOk('tk_login'), TOKEN_ERROR, TOKEN_ERROR);
    await assert.rejects(call(m, OLD), VeSyncTokenError);
    await m.login();
    await assert.rejects(call(m, OLD), VeSyncTokenError);
    assert.equal(api.last.json.token, 'tk_login');
    assert.equal(api.count(LOGIN), 2);
    assert.equal(log.problems.length, 2);
  });

  it('caps re-logins at three per 300 seconds', async () => {
    const { api, m, log } = setup();
    for (let i = 0; i < 3; i++) {
      api.reply(TOKEN_ERROR, AUTH_OK, loginOk(), TOKEN_ERROR);
      await assert.rejects(call(m), VeSyncTokenError);
    }
    api.reply(TOKEN_ERROR, TOKEN_ERROR);
    await assert.rejects(call(m), exact(VeSyncTokenError, /Re-login limit reached/));
    c.advance(300);
    await assert.rejects(call(m), exact(VeSyncTokenError, /Re-login limit reached/));
    assert.equal(api.count(LOGIN), 3);
    assert.equal(log.problems.filter((p) => p.includes('Re-login limit reached')).length, 1);
    assert.equal(m.enabled, true);
    c.advance(1);
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk('final'), SUCCESS);
    assert.deepEqual(await call(m), [SUCCESS, 200]);
    assert.equal(api.count(LOGIN), 4);
  });

  for (const issued of [NEW, OLD]) {
    it(`shares one login across concurrent rejections (${issued})`, async () => {
      const { api, m } = setup();
      api.delay = true;
      let loggedIn = false;
      api.handler = (r) => {
        if (r.path === AUTH) return AUTH_OK;
        if (r.path === LOGIN) { loggedIn = true; return loginOk(issued); }
        return loggedIn && r.json.token === issued ? SUCCESS : TOKEN_ERROR;
      };
      const res = await Promise.all(Array.from({ length: 5 }, () => call(m, OLD)));
      for (const r of res) assert.deepEqual(r, [SUCCESS, 200]);
      assert.equal(api.count(LOGIN), 1);
      assert.equal(m.enabled, true);
    });
  }

  it('shares one failed login', async () => {
    const { api, m, log } = setup();
    api.delay = true;
    api.handler = (r) => (r.path === AUTH ? null : TOKEN_ERROR);
    const res = await Promise.allSettled(Array.from({ length: 5 }, () => call(m, OLD)));
    const errors = res.map((r) => (r as PromiseRejectedResult).reason);
    assert.equal(api.count(AUTH), 1);
    assert.ok(errors.every((e) => e instanceof VeSyncTokenError));
    const causes = errors.filter((e) => e.cause).map((e) => e.cause);
    assert.equal(causes.length, 1);
    assert.ok(causes[0] instanceof VeSyncAPIResponseError);
    assert.equal(log.at('info').filter((l) => l.startsWith('Re-login failed')).length, 1);
    assert.deepEqual(log.problems, []);
  });

  for (const code of [-11201000, -11202000]) {
    it(`stops after ${code} until login succeeds`, async () => {
      const { api, m } = setup();
      api.reply(TOKEN_ERROR, body(code, 'Invalid credentials'), TOKEN_ERROR, AUTH_OK, loginOk(), TOKEN_ERROR, AUTH_OK, loginOk('tk_after'), SUCCESS);
      await assert.rejects(call(m), VeSyncInvalidCredentialsError);
      await assert.rejects(call(m), VeSyncInvalidCredentialsError);
      assert.equal(api.count(AUTH), 1);
      assert.deepEqual([m.enabled, m.authStopReason], [false, 'auth_error']);
      await assert.rejects(m.update(), exact(VeSyncInvalidCredentialsError, /login\(\)/));
      assert.equal(api.sent.length, 3);
      await m.login();
      assert.equal(m.authStopReason, null);
      assert.deepEqual(await call(m), [SUCCESS, 200]);
      assert.equal(api.count(AUTH), 3);
    });
  }

  it('does not overlap with an explicit login', async () => {
    const { api, m } = setup();
    api.delay = true;
    let auths = 0;
    api.handler = (r) => {
      if (r.path === AUTH) return ++auths === 1 ? AUTH_OK : BAD_PASSWORD;
      if (r.path === LOGIN) return loginOk();
      return r.json.token === NEW ? SUCCESS : TOKEN_ERROR;
    };
    const [res, ok] = await Promise.all([call(m, OLD), m.login()]);
    assert.deepEqual([res, ok, auths, m.enabled, m.token], [[SUCCESS, 200], true, 1, true, NEW]);
  });

  for (const failure of [SERVER_ERROR, new Reply(503), new Error('offline'), body(-1)]) {
    it(`keeps the session after a transient failure (${JSON.stringify(failure)})`, async () => {
      const store = new MemStore(session({ username: USER }));
      const changes: unknown[] = [];
      const { api, m } = setup({ sessionStore: store, onSessionChange: (s) => changes.push(s) }, false);
      await m.connect();
      api.reply(TOKEN_ERROR, failure, TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
      await assert.rejects(call(m), VeSyncTokenError);
      assert.deepEqual([m.enabled, m.token, m.authStopReason, store.data.token, changes.length], [true, OLD, null, OLD, 0]);
      assert.deepEqual(await call(m), [SUCCESS, 200]);
      assert.deepEqual([store.data.token, changes.length, m.enabled], [NEW, 1, true]);
    });
  }

  it('reports a token error when there is no password to re-login with', async () => {
    const { api, m } = setup({ password: undefined });
    api.reply(TOKEN_ERROR);
    const e = await caught(call(m), VeSyncTokenError);
    assert.ok(e.cause instanceof VeSyncLoginError);
    assert.equal(m.enabled, true);
  });

  it('reuses the learned country on automatic re-login', async () => {
    const { api, m } = setup({}, false);
    api.reply(AUTH_OK, crossRegion(), loginOk(OLD, { countryCode: 'DE' }), TOKEN_ERROR, AUTH_OK, loginOk(NEW, { countryCode: 'DE' }), SUCCESS);
    await m.login();
    await call(m);
    assert.deepEqual(api.sent.slice(4, 6).map((r) => [r.host, r.json.userCountryCode]), [[EU, 'DE'], [EU, 'DE']]);
  });

  it('retries on the new host after a cross-region re-login', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, AUTH_OK, crossRegion(), loginOk(), SUCCESS);
    await call(m);
    assert.deepEqual(api.sent.map((r) => [r.host, r.path]), [[US, DEVICE], [US, AUTH], [US, LOGIN], [EU, LOGIN], [EU, DEVICE]]);
    assert.equal(api.last.json.token, NEW);
  });

  it('stops for 2FA until verified', async () => {
    const store = new MemStore(session({ accountId: 'previous_id', username: USER }));
    const { api, m, log } = setup({ sessionStore: store }, false);
    await m.connect();
    api.reply(TOKEN_ERROR, CHALLENGE, TOKEN_ERROR, verified(), loginOk(), deviceList(item()), status());
    for (const fn of [() => m.getDevices(), () => m.update(), () => m.getDevices()]) {
      assert.equal((await caught(fn(), VeSyncTwoFactorRequiredError)).challenge, m.pendingTwoFactor);
    }
    assert.deepEqual(api.paths, [DEVICES, AUTH, DEVICES]);
    assert.equal(log.problems.length, 1);
    assert.deepEqual([m.enabled, m.token, m.accountId, store.data.token, m.authStopReason], [false, OLD, 'previous_id', OLD, 'two_factor_required']);
    await m.completeTwoFactorLogin('123456', 'otp');
    assert.deepEqual(store.data, m.getSession());
    await m.update();
    assert.equal(api.last.json.token, NEW);
  });

  it('needs a fresh login after an expired re-login challenge', async () => {
    const { api, m } = setup();
    api.reply(TOKEN_ERROR, CHALLENGE, body(-11008129));
    await assert.rejects(m.getDevices(), VeSyncTwoFactorRequiredError);
    await assert.rejects(m.completeTwoFactorLogin('012345'), VeSyncTwoFactorError);
    await assert.rejects(m.update(), exact(VeSyncLoginError));
    assert.deepEqual(api.paths, [DEVICES, AUTH, VERIFY]);
  });

  for (const [answer, cls] of [[CHALLENGE, VeSyncTwoFactorRequiredError], [BAD_PASSWORD, VeSyncInvalidCredentialsError], [SERVER_ERROR, null]] as [Json, any][]) {
    it(`handles ${answer.code} during concurrent device updates`, async () => {
      const { api, m, log } = setup();
      await withDevices(api, m);
      api.delay = true;
      api.handler = (r) => (r.path === AUTH ? answer : TOKEN_ERROR);
      if (cls) {
        const e = await caught(m.updateAllDevices(), cls);
        if (e instanceof VeSyncTwoFactorRequiredError) assert.equal(e.challenge, m.pendingTwoFactor);
        assert.equal(log.problems.length, 1);
      } else {
        await m.updateAllDevices();
        assert.deepEqual(log.problems, []);
        assert.equal(log.at('info').filter((l) => l.startsWith('Re-login failed')).length, 1);
      }
      assert.deepEqual(api.paths, [DEVICE, DEVICE, AUTH]);
      for (const d of m.devices) assert.ok(d.lastResponse && d.lastResponse.code !== 0);
    });
  }

  it('does not raise for a credential code in a device response', async () => {
    const { api, m, log } = setup();
    await withDevices(api, m, 1);
    api.reply(BAD_PASSWORD);
    await m.updateAllDevices();
    assert.equal(m.enabled, true);
    assert.equal(log.problems.length, 1);
    assert.match(log.problems[0], /^Error updating device/);
    assert.equal(m.devices.toArray()[0].lastResponse?.code, -11201000);
  });

  it('fails with a token error if credentials are cleared before the retry', async () => {
    const { api, m } = setup({ onSessionChange: (s) => { if (s) void m.clearCredentials(); } });
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk());
    await assert.rejects(call(m), VeSyncTokenError);
    assert.deepEqual(api.paths, [DEVICE, AUTH, LOGIN]);
  });

  it('does not log in again when credentials were cleared during the request', async () => {
    const store = new MemStore(session({ username: USER }));
    const changes: unknown[] = [];
    const { api, m } = setup({ sessionStore: store, onSessionChange: (s) => changes.push(s) }, false);
    await m.connect();
    const gate = deferred();
    api.handler = async (r) => {
      if (r.path === AUTH) return AUTH_OK;
      if (r.path === LOGIN) return loginOk();
      await gate.promise;
      return TOKEN_ERROR;
    };
    const pending = assert.rejects(m.getDevices(), exact(VeSyncTokenError, /Credentials were cleared/));
    await m.clearCredentials();
    gate.resolve();
    await pending;
    assert.deepEqual(api.paths, [DEVICES]);
    assert.deepEqual([m.isAuthenticated, m.enabled, store.data, changes], [false, false, null, [null]]);
  });

  it('does not log in again when credentials were cleared while waiting for another login', async () => {
    const { api, m } = setup();
    const gate = deferred();
    api.handler = async (r) => {
      if (r.path !== AUTH) return TOKEN_ERROR;
      await gate.promise;
      return AUTH_OK;
    };
    const first = assert.rejects(call(m, OLD), VeSyncTokenError);
    const second = assert.rejects(call(m, OLD), exact(VeSyncTokenError, /Credentials were cleared/));
    while (!api.count(AUTH)) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await m.clearCredentials();
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(api.paths, [DEVICE, DEVICE, AUTH]);
    assert.equal(m.isAuthenticated, false);
  });

  it('uses credentials set after clearing during the request', async () => {
    const { api, m } = setup();
    api.handler = async (r) => {
      if (r.json.token === NEW) return SUCCESS;
      await m.clearCredentials();
      m.setCredentials(session({ token: NEW }));
      return TOKEN_ERROR;
    };
    assert.deepEqual(await call(m), [SUCCESS, 200]);
    assert.deepEqual(api.paths, [DEVICE, DEVICE]);
  });
});
