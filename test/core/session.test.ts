import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { defaultTerminalId } from '../../src/core/const';
import { VeSyncLoginError } from '../../src/core/errors';
import { FileSessionStore } from '../../src/core/manager';
import type { Session } from '../../src/core/types';
import { AUTH, AUTH_OK, BAD_PASSWORD, CHALLENGE, LOGIN, MemStore, NEW, OLD, TERMINAL, USER, jwt, loginOk, session, setup, verified } from './fake';

const full = (extra: Partial<Session> = {}): Session => ({ ...session(), terminalId: 'stored-terminal', username: USER, issuedAt: null, expiresAt: null, ...extra });

describe('FileSessionStore', () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tsvesync-')); file = join(dir, 'session.json'); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const mode = () => statSync(file).mode & 0o777;

  it('round-trips with mode 0600', async () => {
    const store = new FileSessionStore(file);
    assert.equal(await store.load(), null);
    assert.equal(await store.loadTerminalId(), null);
    await store.save(full());
    assert.deepEqual(await new FileSessionStore(file).load(), full());
    if (process.platform !== 'win32') assert.equal(mode(), 0o600);
    assert.deepEqual(readdirSync(dir), ['session.json']);
  });

  it('tightens permissions of an existing file', { skip: process.platform === 'win32' }, async () => {
    writeFileSync(file, '{}', { mode: 0o644 });
    await new FileSessionStore(file).save(full());
    assert.equal(mode(), 0o600);
  });

  it('creates missing directories', async () => {
    const store = new FileSessionStore(join(dir, 'a', 'b', 's.json'));
    await store.save(full());
    assert.deepEqual(await store.load(), full());
  });

  it('serializes writes in call order, across instances', async () => {
    const a = new FileSessionStore(file);
    const b = new FileSessionStore(file);
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) ops.push((i % 2 ? a : b).save(full({ token: `t${i}` })));
    const read = a.load();
    await Promise.all(ops);
    assert.equal((await read)?.token, 't19');
    await Promise.all([a.save(full()), b.clear()]);
    assert.equal(await a.load(), null);
    assert.deepEqual(readdirSync(dir), ['session.json']);
  });

  it('remembers the terminal id across clear()', async () => {
    await new FileSessionStore(file).save(full());
    await new FileSessionStore(file).clear();
    const again = new FileSessionStore(file);
    assert.equal(await again.load(), null);
    assert.equal(await again.loadTerminalId(), 'stored-terminal');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { terminalId: 'stored-terminal' });
    if (process.platform !== 'win32') assert.equal(mode(), 0o600);
    await again.clear();
    assert.equal(await again.loadTerminalId(), 'stored-terminal');
    await again.save(session());
    assert.equal((await again.load())?.terminalId, 'stored-terminal');
  });

  it('removes the file on clear when there is no terminal id', async () => {
    const store = new FileSessionStore(file);
    await store.clear();
    await store.save(session());
    await store.clear();
    assert.equal(existsSync(file), false);
  });

  for (const content of ['not json', '', '[]', 'null', '{"token":"tk"}', '{"token":"","accountId":"a"}']) {
    it(`ignores invalid content ${JSON.stringify(content)}`, async () => {
      writeFileSync(file, content);
      assert.equal(await new FileSessionStore(file).load(), null);
    });
  }

  it('rejects saving an incomplete session and recovers from write errors', async () => {
    const store = new FileSessionStore(file);
    await assert.rejects(store.save({ ...session(), token: '' }), TypeError);
    writeFileSync(file, 'x');
    const blocked = new FileSessionStore(join(file, 'child.json'));
    await assert.rejects(blocked.save(full()));
    await assert.rejects(blocked.save(full()));
    assert.deepEqual(readdirSync(dir), ['session.json']);
  });

  it('reads 1.x session files', async () => {
    const token = jwt({ iat: 1700000000, exp: 1800000000 });
    writeFileSync(file, JSON.stringify({ token, accountId: '123', countryCode: 'de', region: 'EU', apiBaseUrl: 'https://smartapi.vesync.eu', authFlowUsed: 'new', terminalId: '2legacy', appId: 'random', issuedAt: 1700000000, expiresAt: 1800000000000, lastValidatedAt: 1700000000000, username: USER }));
    assert.deepEqual(await new FileSessionStore(file).load(), { token, accountId: '123', countryCode: 'DE', region: 'EU', terminalId: '2legacy', username: USER, issuedAt: 1700000000, expiresAt: 1800000000 });
  });

  for (const [raw, country, region] of [
    [{ region: 'CA' }, 'CA', 'US'],
    [{ region: 'US', countryCode: null }, 'US', 'US'],
    [{ countryCode: 'FR' }, 'FR', 'EU'],
    [{ apiBaseUrl: 'https://smartapi.vesync.eu/' }, 'EU', 'EU'],
    [{ apiBaseUrl: 'https://custom.example' }, 'US', 'US'],
    [{ countryCode: 'AU', region: 'US' }, 'AU', 'US'],
  ] as [object, string, string][]) {
    it(`normalizes 1.x region ${JSON.stringify(raw)}`, async () => {
      writeFileSync(file, JSON.stringify({ token: 't', accountId: 42, ...raw }));
      const s = await new FileSessionStore(file).load();
      assert.deepEqual([s?.accountId, s?.countryCode, s?.region], ['42', country, region]);
    });
  }

  it('reads pyvesync credential files', async () => {
    writeFileSync(file, JSON.stringify({ token: 't', account_id: 'a', country_code: 'gb', current_region: 'eu' }));
    const s = await new FileSessionStore(file).load();
    assert.deepEqual([s?.accountId, s?.countryCode, s?.region], ['a', 'GB', 'EU']);
  });

  it('persists through the manager across restarts and logout', async () => {
    const a = setup({ terminalId: 'first-terminal', sessionStore: new FileSessionStore(file) }, false);
    a.api.reply(AUTH_OK, loginOk());
    await a.m.connect();
    const b = setup({ terminalId: undefined, sessionStore: new FileSessionStore(file) }, false);
    assert.equal(await b.m.connect(), true);
    assert.deepEqual([b.m.token, b.m.terminalId, b.api.sent.length], [NEW, 'first-terminal', 0]);
    await b.m.clearCredentials();
    const c = setup({ terminalId: undefined, sessionStore: new FileSessionStore(file) }, false);
    c.api.reply(AUTH_OK, loginOk());
    await c.m.connect();
    assert.equal(c.api.sent[0].json.terminalId, 'first-terminal');
  });

  it('uses the configured country for a 1.x file without one', async () => {
    writeFileSync(file, JSON.stringify({ token: 't', accountId: 'a', region: 'EU', apiBaseUrl: 'https://smartapi.vesync.eu', username: USER }));
    const { m } = setup({ countryCode: 'DE', sessionStore: new FileSessionStore(file) }, false);
    await m.connect();
    assert.deepEqual([m.countryCode, m.currentRegion], ['DE', 'EU']);
  });
});

describe('connect', () => {
  it('restores a session for the same user', async () => {
    const store = new MemStore(full({ username: USER.toUpperCase(), countryCode: 'DE', region: 'EU' }));
    const { api, m } = setup({ terminalId: undefined, sessionStore: store }, false);
    assert.equal(await m.connect(), true);
    assert.deepEqual([m.token, m.enabled, m.countryCode, m.currentRegion, m.terminalId], [OLD, true, 'DE', 'EU', 'stored-terminal']);
    assert.equal(api.sent.length, 0);
    assert.equal(store.saves, 0);
  });

  for (const username of ['other@example.com', undefined]) {
    it(`logs in instead when the stored user is ${username}`, async () => {
      const store = new MemStore(full({ username }));
      const { api, m, log } = setup({ terminalId: undefined, sessionStore: store }, false);
      api.reply(AUTH_OK, loginOk());
      assert.equal(await m.connect(), true);
      assert.deepEqual(api.paths, [AUTH, LOGIN]);
      assert.equal(api.sent[0].json.terminalId, 'stored-terminal');
      assert.deepEqual([store.data.token, store.data.username], [NEW, USER]);
      assert.ok(!log.text.includes('other@example.com'));
    });
  }

  it('restores any session when no user is configured', async () => {
    const { m } = setup({ username: undefined, password: undefined, sessionStore: new MemStore(full()) }, false);
    assert.equal(await m.connect(), true);
    assert.equal(m.getSession()?.username, USER);
  });

  it('fails without a session or credentials', async () => {
    const { m } = setup({ username: undefined, password: undefined, sessionStore: new MemStore() }, false);
    await assert.rejects(m.connect(), VeSyncLoginError);
  });

  it('logs in without a store and is idempotent', async () => {
    const { api, m } = setup({}, false);
    api.reply(AUTH_OK, loginOk());
    assert.deepEqual(await Promise.all([m.connect(), m.connect()]), [true, true]);
    assert.equal(await m.connect(), true);
    assert.deepEqual(api.paths, [AUTH, LOGIN]);
  });

  it('does not restore the token that was just rejected', async () => {
    const store = new MemStore(full());
    const { api, m } = setup({ sessionStore: store }, false);
    await m.connect();
    api.reply(CHALLENGE, AUTH_OK, loginOk());
    await assert.rejects(m.reauthenticate());
    assert.equal(await m.connect(), true);
    assert.equal(m.token, NEW);
  });

  it('prefers an explicit terminal id', async () => {
    const { m } = setup({ sessionStore: new MemStore(full()) }, false);
    await m.connect();
    assert.equal(m.terminalId, TERMINAL);
  });

  it('adopts the remembered terminal id on a direct login', async () => {
    const store = Object.assign(new MemStore(), { loadTerminalId: async () => 'remembered' });
    const { api, m } = setup({ terminalId: undefined, sessionStore: store }, false);
    assert.equal(m.terminalId, defaultTerminalId());
    api.reply(AUTH_OK, loginOk());
    await m.login();
    assert.equal(api.sent[0].json.terminalId, 'remembered');
    assert.equal(store.data.terminalId, 'remembered');
  });

  it('accepts a 1.x session from a custom store', async () => {
    const { m } = setup({ countryCode: 'JP', sessionStore: new MemStore({ token: 't', accountId: 'a', region: 'JP', countryCode: null, username: USER }) }, false);
    await m.connect();
    assert.deepEqual([m.token, m.countryCode, m.currentRegion], ['t', 'JP', 'US']);
  });

  it('survives store failures', async () => {
    const boom = async () => { throw new Error('disk on fire'); };
    const { api, m, log } = setup({ sessionStore: { load: boom, save: boom, clear: boom } }, false);
    api.reply(AUTH_OK, loginOk());
    assert.equal(await m.connect(), true);
    await m.clearCredentials();
    assert.equal(log.at('warn').length, 3);
  });
});

describe('onSessionChange', () => {
  it('fires for new sessions and on clear', async () => {
    const token = jwt({ iat: 1700000000, exp: 1800000000000 });
    const seen: (Session | null)[] = [];
    const { api, m } = setup({ onSessionChange: (s) => seen.push(s) }, false);
    api.reply(BAD_PASSWORD, AUTH_OK, loginOk(token), CHALLENGE, verified(), loginOk());
    await assert.rejects(m.login());
    await m.login();
    assert.deepEqual(seen[0], { token, accountId: 'sample_id', countryCode: 'US', region: 'US', terminalId: TERMINAL, username: USER, issuedAt: 1700000000, expiresAt: 1800000000 });
    await assert.rejects(m.reauthenticate());
    await m.completeTwoFactorLogin('123456');
    await m.clearCredentials();
    assert.deepEqual(seen.map((s) => s?.token ?? null), [token, NEW, null]);
  });

  it('ignores listener errors', async () => {
    for (const cb of [() => { throw new Error('x'); }, async () => { throw new Error('y'); }]) {
      const { api, m, log } = setup({ onSessionChange: cb }, false);
      api.reply(AUTH_OK, loginOk());
      assert.equal(await m.login(), true);
      await new Promise((r) => setImmediate(r));
      assert.match(log.at('warn')[0], /onSessionChange failed/);
    }
  });

  it('tolerates undecodable tokens', () => {
    const { m } = setup();
    m.setCredentials(session({ token: 'a.!!!.c' }));
    assert.deepEqual([m.getSession()?.issuedAt, m.getSession()?.expiresAt], [null, null]);
  });
});
