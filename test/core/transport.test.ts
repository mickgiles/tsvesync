import assert from 'node:assert/strict';
import { type IncomingHttpHeaders, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { VeSyncAPIStatusCodeError, VeSyncInvalidCredentialsError, VeSyncRateLimitError, VeSyncServerError, VeSyncTokenError } from '../../src/core/errors';
import { VeSync } from '../../src/core/manager';
import { fetchTransport } from '../../src/core/transport';
import type { VeSyncOptions } from '../../src/core/types';
import { DEVICE, Reply, SUCCESS, body, caught, deviceList, session, setup } from './fake';

describe('callApi', () => {
  it('returns body and status', async () => {
    const { api, m } = setup();
    const inner = { traceId: 'T', code: 0, msg: 'ok', result: { traceId: 'T', code: -11300030, result: null } };
    api.reply(SUCCESS, inner, null, [1, 2] as any, 'text' as any);
    assert.deepEqual(await m.callApi(DEVICE, 'post', { a: 1 }), [SUCCESS, 200]);
    assert.deepEqual(await m.callApi(DEVICE, 'post', { a: 1 }), [inner, 200]);
    for (let i = 0; i < 3; i++) assert.deepEqual(await m.callApi(DEVICE, 'post'), [null, 200]);
    assert.equal(api.sent[0].url, `https://smartapi.vesync.com${DEVICE}`);
    assert.equal(api.sent[0].timeoutMs, 15000);
    assert.equal(api.last.body, null);
  });

  for (const s of [201, 204, 301, 400, 404, 429, 500, 503]) {
    it(`maps HTTP ${s} to VeSyncAPIStatusCodeError`, async () => {
      const { api, m, log } = setup();
      api.reply(new Reply(s, SUCCESS));
      assert.equal((await caught(m.callApi(DEVICE, 'get'), VeSyncAPIStatusCodeError)).status, s);
      assert.match(log.problems[0], new RegExp(`Status Code ${s}`));
    });
  }

  for (const [code, cls] of [[-11003000, VeSyncRateLimitError], [-16906086, VeSyncRateLimitError], [-16903086, VeSyncRateLimitError], [-16901086, VeSyncRateLimitError], [-11102000, VeSyncServerError], [77777777, VeSyncServerError], [-11201000, VeSyncInvalidCredentialsError], [-11001000, VeSyncTokenError]] as [number, any][]) {
    it(`maps code ${code} to ${cls.name}`, async () => {
      const { api, m } = setup();
      api.reply(body(code, 'x'), body(0, 'ok', { result: { code } }));
      await assert.rejects(m.callApi(DEVICE, 'post', {}), cls);
      await assert.rejects(m.callApi(DEVICE, 'post', {}), cls);
    });
  }

  it('maps transport failures to VeSyncServerError', async () => {
    const { api, m } = setup();
    const err = new Error('Cannot connect to host');
    const timeout = Object.assign(new Error(''), { name: 'TimeoutError' });
    api.reply(err, timeout, new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }));
    const e = await caught(m.callApi(DEVICE, 'get'), VeSyncServerError, /Cannot connect to host/);
    assert.equal(e.cause, err);
    await caught(m.callApi(DEVICE, 'get'), VeSyncServerError, /TimeoutError/);
    await caught(m.callApi(DEVICE, 'get'), VeSyncServerError, /ECONNREFUSED/);
  });

  it('honors apiUrl and timeoutMs', async () => {
    const { api, m } = setup({ apiUrl: 'http://localhost:9999/', timeoutMs: 1234 });
    api.reply(SUCCESS);
    await m.callApi('/x', 'post', {});
    assert.deepEqual([api.last.url, api.last.timeoutMs], ['http://localhost:9999/x', 1234]);
  });

  it('keeps clients independent', async () => {
    const a = setup();
    const b = setup();
    b.m.setCredentials(session({ countryCode: 'DE', region: 'EU' }));
    a.api.reply(SUCCESS);
    b.api.reply(SUCCESS);
    await Promise.all([a.m.callApi('/x', 'get'), b.m.callApi('/x', 'get')]);
    assert.deepEqual([a.api.last.host, b.api.last.host], ['smartapi.vesync.com', 'smartapi.vesync.eu']);
  });

  it('rejects requests after close', async () => {
    const { api, m } = setup();
    m.close();
    m.close();
    await caught(m.callApi('/x', 'get'), VeSyncServerError, /closed/);
    await caught(m.login(), VeSyncServerError, /closed/);
    assert.equal(api.sent.length, 0);
  });
});

describe('fetch transport', () => {
  let server: Server;
  let url: string;
  let seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let respond: { status: number; body: string; hang?: 'headers' | 'body' } = { status: 200, body: '{}' };

  before(async () => {
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (d) => (data += d));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: data });
        if (respond.hang === 'headers') return;
        res.writeHead(respond.status);
        if (respond.hang === 'body') { res.write('{'); return; }
        res.end(respond.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => { server.closeAllConnections(); server.close(); });

  const client = (o: VeSyncOptions = {}) => {
    seen = [];
    respond = { status: 200, body: JSON.stringify(SUCCESS) };
    const m = new VeSync({ apiUrl: url, ...o });
    m.setCredentials(session());
    return m;
  };

  it('posts JSON with a default content type', async () => {
    const m = client();
    assert.deepEqual(await m.callApi('/a', 'post', { hello: 'wörld' }), [SUCCESS, 200]);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(seen[0].body), { hello: 'wörld' });
  });

  it('keeps caller headers', async () => {
    const m = client();
    respond.body = JSON.stringify(deviceList());
    assert.equal(await m.getDevices(), true);
    assert.equal(seen[0].url, '/cloud/v1/deviceManaged/devices');
    assert.equal(seen[0].headers['content-type'], 'application/json; charset=UTF-8');
    assert.equal(seen[0].headers['user-agent'], 'okhttp/3.12.1');
    await m.callApi('/b', 'put', { a: 1 }, { 'content-type': 'application/json', tk: 'x' });
    assert.equal(seen[1].headers['content-type'], 'application/json');
    assert.equal(seen[1].headers.tk, 'x');
  });

  it('sends bodiless requests', async () => {
    const m = client();
    await m.callApi('/c', 'get', null, { tk: 'x' });
    await m.callApi('/d', 'delete');
    assert.deepEqual(seen.map((s) => [s.method, s.body, s.headers['content-type']]), [['GET', '', undefined], ['DELETE', '', undefined]]);
  });

  it('returns null for non-JSON and empty bodies', async () => {
    const m = client();
    respond.body = '<html>';
    assert.deepEqual(await m.callApi('/a', 'get'), [null, 200]);
    respond.body = '';
    assert.deepEqual(await m.callApi('/a', 'get'), [null, 200]);
  });

  it('maps status codes', async () => {
    const m = client();
    respond = { status: 502, body: 'bad gateway' };
    assert.equal((await caught(m.callApi('/a', 'get'), VeSyncAPIStatusCodeError)).status, 502);
  });

  for (const hang of ['headers', 'body'] as const) {
    it(`times out waiting for ${hang}`, async () => {
      const m = client({ timeoutMs: 50 });
      respond.hang = hang;
      const e = await caught(m.callApi('/a', 'get'), VeSyncServerError, /timed out after 50 ms/);
      assert.equal((e.cause as Error).name, 'TimeoutError');
    });
  }

  it('maps refused connections', async () => {
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as AddressInfo).port;
    await new Promise((r) => s.close(r));
    const m = new VeSync({ apiUrl: `http://127.0.0.1:${port}` });
    await caught(m.callApi('/a', 'get'), VeSyncServerError, /ECONNREFUSED/);
  });

  it('aborts in-flight requests on close', async () => {
    const m = client();
    respond.hang = 'headers';
    const p = m.callApi('/a', 'get');
    while (!seen.length) await new Promise((r) => setTimeout(r, 5));
    m.close();
    await caught(p, VeSyncServerError, /closed/);
  });

  it('works standalone', async () => {
    respond = { status: 200, body: '[1]' };
    assert.deepEqual(await fetchTransport({ url, method: 'get', headers: {}, body: null, timeoutMs: 1000 }), { status: 200, body: [1] });
  });
});
