import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { performance } from 'node:perf_hooks';
import type { VeSyncBaseToggleDevice } from '../../src/core/base';
import { VeSyncRateLimitError, VeSyncServerError } from '../../src/core/errors';
import { RateLimiter } from '../../src/core/limiter';
import type { VeSync } from '../../src/core/manager';
import { unrefTimeout } from '../../src/core/transport';
import type { RateLimitOptions } from '../../src/core/types';
import { AUTH, AUTH_OK, DEVICE, DEVICES, type FakeApi, LOGIN, RATE_LIMIT, SUCCESS, TOKEN_ERROR, body, caught, deferred, deviceList, exact, freezeClock, item, loginOk, setup, sleep, status, tick } from './fake';

const limited = (rateLimit: RateLimitOptions) => {
  const t = setup({ rateLimit });
  t.api.handler = (r) => (r.path === DEVICES ? deviceList(item('cid-0001'), item('cid-0002'), item('cid-0003'), item('cid-0004')) : r.path === DEVICE ? status() : SUCCESS);
  return t;
};
const call = (m: VeSync) => m.callApi('/x', 'post', { token: m.token });
const reason = async (p: Promise<unknown>) => (await caught(p, VeSyncRateLimitError)).reason;

describe('rate limiting defaults', () => {
  it('does not limit and still counts', async () => {
    const { api, m } = setup();
    api.delay = true;
    api.handler = () => SUCCESS;
    await Promise.all(Array.from({ length: 20 }, () => call(m)));
    assert.equal(api.peak, 20);
    api.reply(RATE_LIMIT);
    assert.equal(await reason(call(m)), 'api');
    await call(m);
    assert.deepEqual(m.stats, { today: 22, total: 22, quota: null, backoffUntil: null });
  });
});

describe('spacing and concurrency', () => {
  let keepAlive: NodeJS.Timeout;
  beforeEach(() => { keepAlive = setInterval(() => {}, 1000); });
  afterEach(() => clearInterval(keepAlive));

  it('spaces concurrent requests with reserved slots', async () => {
    const { api, m } = limited({ minIntervalMs: 40 });
    const starts: number[] = [];
    const t0 = performance.now();
    api.handler = () => { starts.push(performance.now() - t0); return SUCCESS; };
    await Promise.all([call(m), call(m), call(m), call(m)]);
    assert.equal(starts.length, 4);
    starts.forEach((s, i) => assert.ok(s >= i * 40 - 5, `request ${i} started at ${s}`));
  });

  it('reserves successive slots', async () => {
    const c = freezeClock();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const l = new RateLimiter({ minIntervalMs: 100 });
      const order: number[] = [];
      const all = [0, 1, 2].map((i) => l.acquire().then((a) => { order.push(i); a.release(); }));
      await tick();
      assert.deepEqual(order, [0]);
      mock.timers.tick(100);
      await tick();
      assert.deepEqual(order, [0, 1]);
      mock.timers.tick(100);
      await Promise.all(all);
      assert.deepEqual(order, [0, 1, 2]);
    } finally { mock.timers.reset(); c.restore(); }
  });

  it('keeps spacing when the clock is set back', async () => {
    const c = freezeClock();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const l = new RateLimiter({ minIntervalMs: 100 });
      (await l.acquire()).release();
      c.advance(-3600);
      const order: number[] = [];
      const take = (i: number) => l.acquire().then((a) => { order.push(i); a.release(); });
      const all = [take(1), take(2)];
      await tick();
      assert.deepEqual(order, []);
      // Another jump while requests wait.
      c.advance(-3600);
      all.push(take(3));
      for (const i of [1, 2, 3]) {
        mock.timers.tick(100);
        await tick();
        assert.equal(order.at(-1), i);
      }
      await Promise.all(all);
      c.advance(1);
      (await l.acquire()).release();
    } finally { mock.timers.reset(); c.restore(); }
  });

  it('caps concurrency', async () => {
    const { api, m } = limited({ maxConcurrent: 2 });
    api.handler = async () => { await sleep(5); return SUCCESS; };
    await Promise.all(Array.from({ length: 7 }, () => call(m)));
    assert.equal(api.peak, 2);
    assert.equal(api.sent.length, 7);
  });

  it('bounds updateAllDevices', async () => {
    const { api, m } = limited({ maxConcurrent: 3 });
    await m.getDevices();
    api.handler = async () => { await sleep(5); return status(); };
    await m.updateAllDevices();
    assert.equal(api.peak, 3);
    assert.equal(api.count(DEVICE), 4);
  });

  it('releases slots after failures and during re-login', async () => {
    const { api, m } = limited({ maxConcurrent: 1 });
    api.reply(new Error('x'), TOKEN_ERROR, AUTH_OK, loginOk(), SUCCESS);
    await assert.rejects(call(m), VeSyncServerError);
    assert.deepEqual(await call(m), [SUCCESS, 200]);
    assert.equal(api.peak, 1);
  });

  it('combines spacing and concurrency', async () => {
    const { api, m } = limited({ maxConcurrent: 2, minIntervalMs: 15 });
    const t0 = performance.now();
    await Promise.all([call(m), call(m), call(m)]);
    assert.ok(performance.now() - t0 >= 25);
    assert.ok(api.peak <= 2);
  });

  it('rejects queued requests on close', async () => {
    for (const opts of [{ maxConcurrent: 1 }, { minIntervalMs: 60000 }]) {
      const { api, m } = limited(opts);
      const gate = deferred();
      api.handler = async () => { await gate.promise; return SUCCESS; };
      const first = call(m);
      const queued = [call(m), call(m)].map((p) => caught(p, VeSyncServerError, /closed/));
      await tick(3);
      m.close();
      await Promise.all(queued);
      gate.resolve();
      await first;
      assert.equal(api.sent.length, 1);
    }
  });

  it('clears pacing timers on close', async () => {
    const t = unrefTimeout(() => {}, 10);
    assert.equal(t.hasRef(), false);
    clearTimeout(t);
    const made: NodeJS.Timeout[] = [];
    const real = globalThis.setTimeout;
    const spy = mock.method(globalThis, 'setTimeout', ((fn: () => void, ms: number) => { const h = real(fn, ms); made.push(h); return h; }) as any);
    const cleared = mock.method(globalThis, 'clearTimeout');
    try {
      const { m } = limited({ minIntervalMs: 60000 });
      await call(m);
      const p = caught(call(m), VeSyncServerError);
      await tick(3);
      assert.equal(made.length, 1);
      m.close();
      await p;
      assert.ok(cleared.mock.calls.some((c) => c.arguments[0] === made[0]));
    } finally { spy.mock.restore(); cleared.mock.restore(); }
  });
});

describe('priority', () => {
  /** Start requests in the given order and record the order in which they are sent. */
  async function order(opts: RateLimitOptions, queue: string[]) {
    const { api, m } = limited(opts);
    const gate = deferred();
    api.handler = async (r) => { if (r.path === '/first') await gate.promise; return SUCCESS; };
    const send = (name: string) => {
      const go = () => m.callApi(`/${name}`, 'post', { token: m.token });
      return name.startsWith('bg') ? m.runInBackground(go) : go();
    };
    const all = ['first', ...queue].map(send);
    await tick(3);
    gate.resolve();
    await Promise.all(all);
    return api.paths.slice(1).map((p) => p.slice(1));
  }

  for (const [label, opts] of [['concurrency', { maxConcurrent: 1 }], ['spacing', { minIntervalMs: 10 }], ['a quota', { maxConcurrent: 1, dailyQuota: 100 }]] as [string, RateLimitOptions][]) {
    it(`foreground requests pass queued background requests (${label})`, async () => {
      assert.deepEqual(await order(opts, ['bg1', 'fg1', 'bg2', 'fg2', 'bg3', 'fg3']), ['fg1', 'fg2', 'fg3', 'bg1', 'bg2', 'bg3']);
      assert.deepEqual(await order(opts, ['fg1', 'bg1', 'bg2']), ['fg1', 'bg1', 'bg2']);
    });
  }

  it('a command passes device polls waiting in updateAllDevices', async () => {
    const { api, m } = limited({ maxConcurrent: 1 });
    await m.getDevices();
    api.sent = [];
    const gate = deferred();
    api.handler = async () => { await gate.promise; return status(); };
    const polling = m.updateAllDevices();
    await tick(3);
    const command = (m.devices.toArray()[3] as VeSyncBaseToggleDevice).turnOn();
    await tick(3);
    gate.resolve();
    await Promise.all([polling, command]);
    assert.deepEqual(api.sent.map((s) => s.json.payload.method === 'setSwitch'), [false, true, false, false, false]);
  });

  it('keeps the reserved spacing when reordering', async () => {
    const c = freezeClock();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const l = new RateLimiter({ minIntervalMs: 100 });
      (await l.acquire()).release();
      const seen: string[] = [];
      const take = (name: string, background: boolean) => l.acquire(background).then((a) => { seen.push(name); a.release(); });
      const all = [take('bg1', true), take('bg2', true), take('fg', false)];
      for (const want of [['fg'], ['fg', 'bg1'], ['fg', 'bg1', 'bg2']]) {
        mock.timers.tick(100);
        await tick();
        assert.deepEqual(seen, want);
      }
      await Promise.all(all);
    } finally { mock.timers.reset(); c.restore(); }
  });

  it('drops reordered requests on close and backoff', async () => {
    for (const opts of [{ maxConcurrent: 1 }, { minIntervalMs: 60000 }]) {
      for (const how of ['close', 'backoff']) {
        const l = new RateLimiter({ ...opts, backoffMs: 1000 });
        const a = await l.acquire();
        const waiting = [l.acquire(true), l.acquire(false)].map((p) => caught(p, how === 'close' ? VeSyncServerError : VeSyncRateLimitError));
        await tick();
        if (how === 'close') l.close();
        else l.report(a, true);
        await Promise.all(waiting);
        a.release();
        l.close();
      }
    }
  });
});

describe('backoff', () => {
  let c: ReturnType<typeof freezeClock>;
  beforeEach(() => { c = freezeClock(); });
  afterEach(() => c.restore());
  const pause = (m: VeSync) => (m.stats.backoffUntil ?? 0) - c.now * 1000;

  it('fails fast while backing off and doubles up to the cap', async () => {
    const { api, m } = limited({ backoffMs: 1000, maxBackoffMs: 3000 });
    api.handler = () => RATE_LIMIT;
    const pauses: number[] = [];
    for (let i = 0; i < 4; i++) {
      assert.equal(await reason(call(m)), 'api');
      pauses.push(pause(m));
      const sent = api.sent.length;
      assert.equal(await reason(call(m)), 'backoff');
      assert.equal(api.sent.length, sent);
      c.advance(pauses[i] / 1000);
      assert.equal(m.stats.backoffUntil, null);
    }
    assert.deepEqual(pauses, [1000, 2000, 3000, 3000]);
    assert.equal(m.stats.total, 4);
    api.reply(SUCCESS);
    await call(m);
    await reason(call(m));
    assert.equal(pause(m), 1000);
  });

  it('keeps the remaining pause when the clock is set back', async () => {
    const { api, m } = limited({ backoffMs: 10000 });
    api.reply(RATE_LIMIT);
    await reason(call(m));
    c.advance(4);
    assert.equal(pause(m), 6000);
    c.advance(-3600);
    await assert.rejects(call(m), exact(VeSyncRateLimitError, /for 6 s/));
    assert.equal(pause(m), 6000);
    c.advance(-3600);
    assert.equal(pause(m), 6000);
    c.advance(6);
    assert.equal(m.stats.backoffUntil, null);
    await call(m);
  });

  it('starts a full pause after the clock was set back', async () => {
    const l = new RateLimiter({ backoffMs: 1000 });
    const a = await l.acquire();
    c.advance(-3600);
    l.report(a, true);
    assert.equal(l.stats.backoffUntil, c.now * 1000 + 1000);
  });

  it('reacts to nested rate-limit codes', async () => {
    const { api, m } = limited({ backoffMs: 500 });
    api.reply(body(0, 'ok', { result: { code: -16906086 } }));
    await reason(call(m));
    assert.equal(pause(m), 500);
  });

  for (const code of [-16901086, -16903086]) {
    it(`backs off after ${code}`, async () => {
      const { api, m } = limited({ backoffMs: 500 });
      api.reply(body(code, 'request is too frequent, Please try again later', { result: null }));
      assert.equal(await reason(call(m)), 'api');
      assert.equal(pause(m), 500);
      assert.equal(await reason(call(m)), 'backoff');
    });
  }

  it('counts a burst of concurrent refusals once and drops queued requests', async () => {
    const { api, m } = limited({ backoffMs: 1000, maxConcurrent: 2 });
    api.delay = true;
    api.handler = () => RATE_LIMIT;
    const reasons = await Promise.all(Array.from({ length: 5 }, () => reason(call(m))));
    assert.deepEqual(reasons, ['api', 'api', 'backoff', 'backoff', 'backoff']);
    assert.equal(pause(m), 1000);
    c.advance(1);
    await reason(call(m));
    assert.equal(pause(m), 2000);
  });

  it('drops requests waiting for a slot', async () => {
    const { api, m } = limited({ backoffMs: 1000, minIntervalMs: 30000 });
    api.handler = async () => { await tick(3); return RATE_LIMIT; };
    assert.deepEqual(await Promise.all([reason(call(m)), reason(call(m))]), ['api', 'backoff']);
  });

  it('surfaces as a server error during login', async () => {
    const { api, m } = limited({ backoffMs: 1000 });
    api.reply(RATE_LIMIT);
    await reason(call(m));
    assert.ok((await caught(m.login(), VeSyncServerError)).cause instanceof VeSyncRateLimitError);
  });

  it('records skipped polls on devices', async () => {
    const { api, m, log } = limited({ backoffMs: 1000, maxConcurrent: 1 });
    await m.getDevices();
    api.handler = () => RATE_LIMIT;
    await m.updateAllDevices();
    assert.equal(api.count(DEVICE), 1);
    assert.deepEqual(m.devices.toArray().map((d) => d.lastResponse?.errorType), Array(4).fill('rate_limit_error'));
    assert.equal(log.at('error').length, 1);
  });
});

describe('daily quota', () => {
  let c: ReturnType<typeof freezeClock>;
  beforeEach(() => { c = freezeClock(); });
  afterEach(() => c.restore());
  const first = (m: VeSync) => m.devices.toArray()[0] as VeSyncBaseToggleDevice;
  const discover = async (api: FakeApi, m: VeSync) => { await m.getDevices(); api.sent = []; };

  it('refuses only background polling', async () => {
    const { api, m, log } = limited({ dailyQuota: 3 });
    await m.update();
    assert.deepEqual(api.paths, [DEVICES, DEVICE, DEVICE]);
    assert.deepEqual(m.stats, { today: 3, total: 3, quota: 3, backoffUntil: null });
    assert.equal(m.devices.toArray()[3].lastResponse?.name, 'QUOTA_EXCEEDED');
    assert.equal(await reason(m.update()), 'quota');
    assert.equal(await reason(first(m).update()), 'quota');
    assert.equal(await reason(m.runInBackground(() => m.getDevices())), 'quota');
    assert.equal(log.at('warn').filter((l) => l.includes('quota')).length, 1);
    assert.equal(await first(m).turnOn(), true);
    assert.equal(await m.getDevices(), true);
    assert.equal(m.stats.today, 5);
  });

  it('lets re-login through during a poll', async () => {
    const { api, m } = limited({ dailyQuota: 2 });
    await discover(api, m);
    api.reply(TOKEN_ERROR, AUTH_OK, loginOk());
    assert.equal(await reason(first(m).update()), 'quota');
    assert.deepEqual(api.paths, [DEVICE, AUTH, LOGIN]);
    assert.equal(m.enabled, true);
  });

  it('resets on the next day', async () => {
    const { m } = limited({ dailyQuota: 1 });
    await call(m);
    await reason(m.update());
    c.advance(86400);
    assert.deepEqual([m.stats.today, m.stats.total], [0, 1]);
    await m.update();
    assert.equal(m.stats.today, 1);
  });

  it('computes the quota from the device count', async () => {
    const { m } = limited({ dailyQuota: (n) => 10 + n });
    assert.equal(m.stats.quota, 10);
    await m.getDevices();
    assert.equal(m.stats.quota, 14);
  });

  it('enforces the quota for requests that waited in the queue', async () => {
    const { api, m } = limited({ dailyQuota: 2, maxConcurrent: 1 });
    await discover(api, m);
    await m.updateAllDevices();
    assert.equal(api.sent.length, 1);
  });

  it('ignores invalid options', async () => {
    const { m } = limited({ minIntervalMs: -5, maxConcurrent: NaN, backoffMs: 0, dailyQuota: Infinity });
    await m.update();
    assert.equal(m.stats.quota, null);
  });
});
