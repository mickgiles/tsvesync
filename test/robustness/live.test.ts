import assert from 'node:assert/strict';
import { afterEach, describe } from 'node:test';
import { Timer, VeSync, type HttpRequest, type Transport } from '../../src/index';
import type { Json } from '../../src/core/util';
import { caseRunner, freezeClock, nanPaths, rawState, type KnownIssues } from '../helpers/devices';
import { fixture } from '../helpers/mock';

// Replays anonymized responses captured from a real VeSync account.

// Known bugs, run as todo. Keys are case ids such as `live firmware`. Delete when fixed.
const KNOWN_ISSUES: KnownIssues = {};

const check = caseRunner(KNOWN_ISSUES);
freezeClock(1798829000);

interface Entry { path: string; method: string; op: string | null; cid: string | null; uuid: string | null; response: Json }
const CAPTURE: Entry[] = fixture('live/account.json');

const keyOf = (e: Omit<Entry, 'response'>) => [e.method, e.path, e.op, e.cid, e.uuid].join(' ');

function identify(req: HttpRequest): Omit<Entry, 'response'> {
  let path = new URL(req.url).pathname;
  const body = req.body ?? {};
  let cid: string | null = body.cid ?? body.deviceId ?? null;
  const inPath = /\/v1\/device\/([^/]+)\//.exec(path)?.[1];
  if (!cid && inPath) {
    cid = inPath;
    path = path.replace(inPath, '{cid}');
  }
  return { path, method: req.method.toLowerCase(), op: body.payload?.method ?? null, cid, uuid: body.uuid ?? null };
}

const clients: VeSync[] = [];
afterEach(() => { while (clients.length) clients.pop()!.close(); });

/** A client wired to the capture. `edit` may alter responses before they are served. */
function replay(edit?: (e: Entry) => void) {
  const entries = structuredClone(CAPTURE);
  if (edit) entries.forEach(edit);
  const byKey = new Map<string, Entry[]>();
  for (const e of entries) byKey.set(keyOf(e), [...(byKey.get(keyOf(e)) ?? []), e]);
  const served = new Map<string, number>();
  const requests: HttpRequest[] = [];
  const misses: string[] = [];

  const transport: Transport = async (req) => {
    requests.push(req);
    const key = keyOf(identify(req));
    const list = byKey.get(key);
    if (!list) {
      misses.push(key);
      return { status: 404, body: null };
    }
    const n = served.get(key) ?? 0;
    served.set(key, n + 1);
    return { status: 200, body: structuredClone(list[Math.min(n, list.length - 1)].response) };
  };
  const client = new VeSync({ transport, terminalId: '2replayterminal', timeZone: 'America/Chicago' });
  clients.push(client);
  client.setCredentials({ token: 'replay-token', accountId: 'replay-account', countryCode: 'US', region: 'US' });
  const dev = (id: string): any => {
    const d = client.devices.get(id);
    assert.ok(d, `device ${id} not found`);
    return d;
  };
  return { client, dev, requests, misses, served };
}

async function discovered(edit?: (e: Entry) => void) {
  const r = replay(edit);
  assert.equal(await r.client.getDevices(), true);
  return r;
}

async function updated(edit?: (e: Entry) => void) {
  const r = await discovered(edit);
  for (const d of r.client.devices) assert.equal(await d.update(), true, d.id);
  return r;
}

function expectState(dev: any, want: Json): void {
  const got = Object.fromEntries(Object.keys(want).map((k) => [k, dev.state[k]]));
  assert.deepEqual(got, want, `${dev.id} (${dev.deviceType})`);
}

const EXPECTED: Record<string, { type: string; driver: string; state: Json }> = {
  'cid-2': {
    type: 'LUH-A601S-WUSB', driver: 'VeSyncHumid200300S',
    state: {
      deviceStatus: 'off', mode: 'manual', humidity: 50, targetHumidity: 45, mistLevel: 1, mistVirtualLevel: 1,
      automaticStop: true, autoStopTargetReached: true, displayStatus: 'off', displaySetStatus: 'on',
      waterLacks: false, waterTankLifted: false, nightlightBrightness: 0, nightlightStatus: 'off',
    },
  },
  'cid-8': {
    type: 'Core300S', driver: 'VeSyncAirBypass',
    state: {
      deviceStatus: 'on', mode: 'auto', fanLevel: 2, fanSetLevel: 2, filterLife: 48, pm25: 1, airQualityLevel: 1, airQualityString: 'excellent',
      childLock: false, displayStatus: 'on', displaySetStatus: 'on', displayForever: true, autoPreferenceType: 'default',
    },
  },
  'cid-12': {
    type: 'Core200S', driver: 'VeSyncAirBypass',
    state: { deviceStatus: 'off', mode: 'sleep', fanLevel: 1, fanSetLevel: 1, filterLife: 82, childLock: false, displayStatus: 'on', displaySetStatus: 'off', nightlightStatus: 'off', pm25: null },
  },
  'cid-16': {
    type: 'Core200S', driver: 'VeSyncAirBypass',
    state: { deviceStatus: 'on', mode: 'manual', fanLevel: 1, fanSetLevel: 1, filterLife: 70, childLock: false, displaySetStatus: 'on', nightlightStatus: 'off' },
  },
  'cid-20_1': { type: 'ESO15-TB', driver: 'VeSyncOutdoorPlug', state: { deviceStatus: 'off', power: 0, voltage: 0, energy: 0.1406, activeTime: 1143 } },
  'cid-20_2': { type: 'ESO15-TB', driver: 'VeSyncOutdoorPlug', state: { deviceStatus: 'off', power: 0, voltage: 0, energy: 0.1406, activeTime: 1143 } },
  'cid-24': { type: 'ESW03-USA', driver: 'VeSyncOutlet10A', state: { deviceStatus: 'off', power: 0, voltage: 0, energy: 0 } },
  'cid-27': { type: 'ESW03-USA', driver: 'VeSyncOutlet10A', state: { deviceStatus: 'off', power: 0, voltage: 0, energy: 0 } },
  // power "9056:8104" and voltage "7a31f:7a24d", decoded as (a + b) / 8192.
  'cid-30': { type: 'wifi-switch-1.3', driver: 'VeSyncOutlet7A', state: { deviceStatus: 'on', power: 8.54, voltage: 122.17, energy: 2.3219, activeTime: 10043 } },
  // This unit reports plain "0" instead of a hex pair.
  'cid-33': { type: 'wifi-switch-1.3', driver: 'VeSyncOutlet7A', state: { deviceStatus: 'on', power: 0, voltage: 0, energy: 23.9124, activeTime: 1899315 } },
};

const WEEKLY: Record<string, { total: number; today: number; max: number; first: number }> = {
  'cid-20_1': { total: 0.8181, today: 0, max: 0.1419, first: 0.1114 },
  'cid-20_2': { total: 0.8181, today: 0, max: 0.1419, first: 0.1114 },
  'cid-24': { total: 0.4039, today: 0.0935, max: 0.3104, first: 0 },
  'cid-27': { total: 7.5027, today: 0, max: 1.304, first: 1.0213 },
  'cid-30': { total: 2.1949, today: 0.1917, max: 0.3388, first: 0.3388 },
  'cid-33': { total: 0, today: 0, max: 0, first: 0 },
};

const FIRMWARE: Record<string, string> = {
  'cid-2': '1.3.01', 'cid-8': '1.1.12', 'cid-12': '2.0.01', 'cid-16': '2.0.01', 'cid-20_1': '1.1.28', 'cid-20_2': '1.1.28',
  'cid-24': '1.1.30', 'cid-27': '1.1.30', 'cid-30': '2.125', 'cid-33': '2.125',
};

const near = (got: number, want: number, label: string) => assert.ok(Math.abs(got - want) < 1e-6, `${label}: ${got} != ${want}`);

describe('live capture replay', () => {
  check('live discovery', 'discovers 10 devices and 1 unsupported', async () => {
    const { client, dev, requests, misses } = await discovered();
    assert.equal(client.isAuthenticated, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body!.token, 'replay-token');
    assert.equal(requests[0].body!.accountID, 'replay-account');
    assert.equal(client.devices.size, 10);
    assert.deepEqual(client.devices.toArray().map((d) => d.id), Object.keys(EXPECTED));
    for (const [id, want] of Object.entries(EXPECTED)) {
      assert.equal(dev(id).deviceType, want.type);
      assert.equal(dev(id).config.className, want.driver);
    }
    assert.deepEqual(client.unsupportedDevices, [{ deviceType: 'CMT-R161S', deviceName: 'Device-5', configModule: 'VS_BT_MTM_R161SP_ONL_US' }]);
    assert.deepEqual([client.devices.humidifiers.length, client.devices.airPurifiers.length, client.devices.outlets.length], [1, 3, 6]);
    assert.equal(dev('cid-20_2').subDeviceNo, 2);
    assert.deepEqual(misses, []);
  });

  check('live rediscovery', 'a second discovery keeps the same instances', async () => {
    const { client } = await discovered();
    const before = client.devices.toArray();
    assert.equal(await client.getDevices(), true);
    client.devices.toArray().forEach((d, i) => assert.equal(d, before[i]));
    assert.equal(client.unsupportedDevices.length, 1);
  });

  for (const [id, want] of Object.entries(EXPECTED)) {
    check(`live state ${want.driver} ${id}`, `${id} (${want.type}) updates to the expected state`, async () => {
      const { dev, misses } = await discovered();
      const d = dev(id);
      assert.equal(await d.update(), true, JSON.stringify(d.lastResponse));
      assert.equal(d.isOnline, true);
      assert.equal(d.isOn, want.state.deviceStatus === 'on');
      expectState(d, want.state);
      assert.deepEqual(nanPaths(rawState(d)), []);
      assert.ok(!JSON.stringify(d.toJSON(true)).includes(d.cid));
      assert.deepEqual(misses, []);
    });
  }

  check('live updateAll', 'client.update() refreshes every device', async () => {
    const { client, misses } = replay();
    await client.update();
    assert.equal(client.devices.size, 10);
    for (const d of client.devices) {
      assert.equal(d.lastResponse?.code, 0, d.id);
      expectState(d, EXPECTED[d.id].state);
    }
    assert.deepEqual(misses, []);
  });

  check('live sockets', 'outdoor sockets follow their own status', async () => {
    const { dev } = await updated((e) => {
      if (e.cid === 'cid-20' && e.path.endsWith('deviceDetail')) e.response.result.subDevices[1].subDeviceStatus = 'on';
    });
    assert.equal(dev('cid-20_1').isOn, false);
    assert.equal(dev('cid-20_2').isOn, true);
  });

  check('live timers', 'no timers are running and stale ones are cleared', async () => {
    const { client, requests, misses } = await discovered();
    const timed = client.devices.toArray().filter((d) => d.supportsTimer);
    assert.deepEqual(timed.map((d) => d.id), ['cid-2', 'cid-8', 'cid-12', 'cid-16', 'cid-20_1', 'cid-20_2', 'cid-30', 'cid-33']);
    for (const d of timed) {
      if (d.config.className !== 'VeSyncOutlet7A') {
        d.state.timer = new Timer({ id: 9, timerDuration: 600, action: 'off' });
        // Known from an earlier read, so it does not count as a timer just set here.
        (d as any)._seenTimer = d.state.timer;
      }
      await d.update();
    }
    const sent = requests.length;
    for (const d of timed) {
      const saved = d.lastResponse;
      assert.equal(await d.refreshTimer(), null, d.id);
      assert.equal(d.state.timer, null, d.id);
      assert.equal(d.lastResponse, saved, d.id);
    }
    // The two 7A outlets cannot read timers remotely, and the Core300S reports its countdown in the status.
    assert.equal(requests.length - sent, 5);
    assert.deepEqual(requests.filter((r) => r.url.endsWith('/timer/getTimers')).map((r) => r.body!.switchNo), ['1', '2']);
    assert.deepEqual(misses, []);
  });

  check('live timers active', 'running timers in the same envelopes are read', async () => {
    const { dev } = await updated((e) => {
      if (e.op === 'getPurifierStatus' && e.cid === 'cid-8') e.response.result.result.extension.timer_remain = 1200;
      if (e.op === 'getTimer') e.response.result.result.timers = [{ id: 4, remain: 1200, total: 1800, action: 'off' }];
      if (e.path.endsWith('/timer/getTimers')) e.response.result.timers = [{ timerID: '5', counterTimer: '900', action: 'on', status: 'on', resetTime: '600' }];
    });
    for (const id of ['cid-2', 'cid-8']) {
      assert.deepEqual((await dev(id).refreshTimer()).toJSON(), { id: 4, timerDuration: 1800, action: 'off', timeRemaining: 1200, status: 'active' });
    }
    const t = await dev('cid-20_1').refreshTimer();
    assert.deepEqual([t.id, t.timerDuration, t.action], [5, 900, 'on']);
  });

  check('live energy', 'weekly energy history is read for every outlet', async () => {
    const { client, dev, misses } = await discovered();
    assert.deepEqual(client.devices.toArray().filter((d) => d.supports('energyHistory')).map((d) => d.id), Object.keys(WEEKLY));
    for (const [id, want] of Object.entries(WEEKLY)) {
      const d = dev(id);
      await d.getWeeklyEnergy();
      const w = d.state.weeklyHistory;
      assert.ok(w, `${id}: ${JSON.stringify(d.lastResponse)}`);
      assert.equal(w.energyInfos.length, 7, id);
      near(w.totalEnergy, want.total, `${id} total`);
      near(w.energyConsumptionOfToday, want.today, `${id} today`);
      near(w.maxEnergy, want.max, `${id} max`);
      near(w.energyInfos[0].energyKWH, want.first, `${id} first day`);
      near(w.energyInfos.reduce((s: number, i: Json) => s + i.energyKWH, 0), want.total, `${id} sum`);
      assert.equal(w.costPerKWH, 0);
      assert.ok(w.energyInfos[0].timestamp > 1.7e12, 'timestamps are milliseconds');
      assert.deepEqual(JSON.parse(d.state.weeklyHistoryToJson()), w);
    }
    assert.deepEqual(misses, []);
  });

  check('live firmware', 'firmware versions come from the main firmware entry', async () => {
    const { client, dev, requests } = await discovered();
    assert.equal(dev('cid-30').currentFirmVersion, '2.125');
    assert.equal(dev('cid-2').currentFirmVersion, null);
    assert.equal(await client.checkFirmware(), true);
    assert.deepEqual([...new Set(requests[requests.length - 1].body!.cidList)], [...new Set(client.devices.toArray().map((d) => d.cid))]);
    for (const [id, version] of Object.entries(FIRMWARE)) {
      const d = dev(id);
      assert.deepEqual([d.currentFirmVersion, d.latestFirmVersion, d.firmwareUpdate], [version, version, false], id);
    }
  });

  check('live firmware update', 'a newer main firmware is flagged', async () => {
    const { client, dev } = await discovered((e) => {
      if (!e.path.endsWith('getFirmwareUpdateInfoList')) return;
      const item = e.response.result.cidFwInfoList.find((i: Json) => i.deviceCid === 'cid-8');
      item.firmUpdateInfos.find((f: Json) => f.isMainFw).latestVersion = '1.1.13';
    });
    assert.equal(await client.checkFirmware(), true);
    assert.equal(dev('cid-8').firmwareUpdate, true);
    assert.equal(dev('cid-8').latestFirmVersion, '1.1.13');
    assert.equal(dev('cid-12').firmwareUpdate, false);
  });

  check('live full', 'the recorded session replays request for request', async () => {
    const { client, requests, misses } = await discovered();
    for (const d of client.devices.toArray() as any[]) {
      assert.equal(await d.update(), true);
      if (d.supportsTimer) await d.refreshTimer();
      if (d.supports('energyHistory')) await d.getWeeklyEnergy();
    }
    assert.equal(await client.checkFirmware(), true);
    assert.deepEqual(misses, []);
    // The capture predates reading the Core300S countdown from its status.
    const expected = CAPTURE.filter((e) => !(e.op === 'getTimer' && e.cid === 'cid-8'));
    assert.deepEqual(requests.map((r) => keyOf(identify(r))), expected.map(keyOf));
    assert.equal(client.stats.total, expected.length);
  });
});
