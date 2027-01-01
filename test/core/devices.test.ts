import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { VeSyncBaseDevice } from '../../src/core/base';
import { DeviceContainer } from '../../src/core/container';
import { VeSyncAPIResponseError, VeSyncError, VeSyncServerError, VeSyncTokenError } from '../../src/core/errors';
import { VeSync } from '../../src/core/manager';
import type { Json } from '../../src/core/util';
import { createDevice } from '../../src/devices';
import {
  ACCOUNT, DEHUM, DEVICE, DEVICES, FIRMWARE, type FakeApi, FakeDevice, NOW, OLD, RATE_LIMIT, Reply, SERVER_ERROR, body, caught, deferred,
  deviceList, exact, freezeClock, installFakeDrivers, item, session, setup, sleep, status, tick,
} from './fake';

let fake: ReturnType<typeof installFakeDrivers>;
before(() => { fake = installFakeDrivers(); });
after(() => fake.restore());
beforeEach(() => { FakeDevice.built = 0; FakeDevice.onBuild = FakeDevice.onUpdate = null; });

const outlet = (cid: string, extra: Json = {}) => item(cid, { deviceType: fake.types.outlet, ...extra });
async function load(api: FakeApi, m: VeSync, ...items: Json[]): Promise<VeSyncBaseDevice[]> {
  api.reply(deviceList(...items));
  assert.equal(await m.getDevices(), true);
  api.sent = [];
  return m.devices.toArray();
}

describe('discovery', () => {
  it('sends the device list request', async () => {
    const c = freezeClock();
    try {
      const { api, m } = setup({ timeZone: 'Europe/Berlin' });
      api.reply(deviceList(item()));
      assert.equal(await m.getDevices(), true);
      assert.equal(api.last.path, DEVICES);
      assert.equal(api.last.method, 'post');
      assert.deepEqual(api.last.headers, { 'Content-Type': 'application/json; charset=UTF-8', 'User-Agent': 'okhttp/3.12.1' });
      assert.deepEqual(api.last.json, {
        token: OLD, accountID: ACCOUNT, timeZone: 'Europe/Berlin', method: 'devices', pageNo: 1, pageSize: 100,
        appVersion: '5.6.60', phoneBrand: 'tsvesync', phoneOS: 'Android', acceptLanguage: 'en', traceId: String(NOW),
      });
      assert.equal(m.devices.dehumidifiers.length, 1);
    } finally { c.restore(); }
  });

  it('returns false before login', async () => {
    const { api, m } = setup({}, false);
    assert.equal(await m.getDevices(), false);
    assert.equal(api.sent.length, 0);
  });

  it('treats an empty list as success', async () => {
    const { api, m } = setup();
    await load(api, m);
    await load(api, m, item());
    await load(api, m);
    assert.equal(m.devices.size, 0);
  });

  it('keeps instances, adds new ones, drops stale ones and refreshes names', async () => {
    const { api, m } = setup();
    const [a, b] = await load(api, m, outlet('one'), outlet('two'));
    assert.equal(FakeDevice.built, 2);
    await load(api, m, outlet('one'), outlet('two'));
    assert.equal(FakeDevice.built, 2);
    const now = await load(api, m, outlet('one', { deviceName: 'Renamed' }), outlet('three'));
    assert.equal(FakeDevice.built, 3);
    assert.equal(now[0], a);
    assert.equal(a.deviceName, 'Renamed');
    assert.deepEqual(now.map((d) => d.cid), ['one', 'three']);
    assert.ok(!now.includes(b));
  });

  it('keys sub-devices by cid and subDeviceNo', async () => {
    const { api, m } = setup();
    const [s1, s2] = await load(api, m, outlet('out', { subDeviceNo: 1 }), outlet('out', { subDeviceNo: 2 }));
    assert.deepEqual([s1.id, s2.id], ['out_1', 'out_2']);
    const left = await load(api, m, outlet('out', { subDeviceNo: 2 }));
    assert.deepEqual(left.map((d) => d.id), ['out_2']);
    assert.equal(left[0], s2);
  });

  it('ignores duplicate entries', async () => {
    const { api, m } = setup();
    await load(api, m, outlet('one'), outlet('one'));
    assert.equal(FakeDevice.built, 1);
  });

  it('records unsupported devices', async () => {
    const { api, m } = setup();
    const unknown = item('u1', { deviceName: 'Air Fryer Grill', deviceType: 'AG500-CS', type: 'SKA', configModule: 'WiFiBTOnboardingNotify_Oven_AG500-CS_US' });
    await load(api, m, unknown, item(), item('u2', { deviceName: 'X', deviceType: 'LAP-NOPE', configModule: 'nope' }));
    assert.equal(m.devices.size, 1);
    assert.deepEqual(m.unsupportedDevices, [
      { deviceType: 'AG500-CS', deviceName: 'Air Fryer Grill', configModule: 'WiFiBTOnboardingNotify_Oven_AG500-CS_US' },
      { deviceType: 'LAP-NOPE', deviceName: 'X', configModule: 'nope' },
    ]);
    await load(api, m, item());
    assert.deepEqual(m.unsupportedDevices, []);
  });

  it('skips a device whose driver rejects it', async () => {
    const { api, m, log } = setup();
    FakeDevice.onBuild = (d) => { if (d.cid === 'bad') throw new VeSyncError('WiFi_XX not found in PID map'); };
    await load(api, m, outlet('bad'), outlet('good'));
    assert.deepEqual(m.devices.toArray().map((d) => d.cid), ['good']);
    assert.match(log.at('warn')[0], /WiFi_XX/);
    assert.equal(m.unsupportedDevices.length, 1);
  });

  it('warns once per skipped device and keeps listing it', async () => {
    const { api, m, log } = setup();
    let attempts = 0;
    FakeDevice.onBuild = (d) => {
      if (d.cid !== 'bad') return;
      attempts++;
      throw new VeSyncError('WiFi_XX not found in PID map');
    };
    const bad = outlet('bad', { deviceName: 'Fryer' });
    for (let i = 0; i < 3; i++) await load(api, m, bad, outlet('good'));
    assert.equal(attempts, 3);
    assert.equal(m.unsupportedDevices.length, 1);
    const skipped = (level: string) => log.at(level).filter((l) => l.startsWith('Skipping device'));
    assert.equal(skipped('warn').length, 1);
    assert.deepEqual(skipped('debug'), [skipped('warn')[0], skipped('warn')[0]]);

    // Another device, or another socket of the same one, gets its own warning.
    const socket = outlet('bad', { deviceName: 'Fryer', subDeviceNo: 2 });
    await load(api, m, bad, socket);
    await load(api, m, bad, socket);
    assert.equal(skipped('warn').length, 2);
    assert.equal(m.unsupportedDevices.length, 2);

    FakeDevice.onBuild = null;
    assert.equal((await load(api, m, bad)).length, 1);
    assert.deepEqual(m.unsupportedDevices, []);
  });

  it('flattens deviceProp and falls back to uuid or macID', async () => {
    const { api, m } = setup();
    const [a, b] = await load(api, m,
      item('x', { cid: null, uuid: 'the-uuid', connectionStatus: 'offline', deviceStatus: 'off', currentFirmVersion: '1.2', deviceProp: { powerSwitch: 1, connectionStatus: 'online', wifiMac: 'aa:bb' } }),
      item('y', { cid: null, uuid: null, macID: 'the-mac' }));
    assert.deepEqual([a.cid, a.macId, a.isOnline, a.isOn, a.currentFirmVersion, a.connectionType], ['the-uuid', 'aa:bb', true, true, '1.2', 'wifi']);
    assert.equal(b.cid, 'the-mac');
  });

  it('accepts sparse entries', async () => {
    const { api, m } = setup();
    api.reply({ code: 0, result: { list: [{ deviceType: DEHUM, cid: 'c', type: null }] } });
    assert.equal(await m.getDevices(), true);
    assert.equal(m.devices.size, 1);
  });

  const page = { total: 1, pageSize: 100, pageNo: 1 };
  for (const result of [null, [], '', 0, false, {}, { ...page, list: null }, { ...page, list: [5] }, { ...page, list: [{ deviceType: 'CAF-DC111S-AEU' }] }, { ...page, list: [item(), { cid: 'z' }] }]) {
    it(`rejects malformed result ${JSON.stringify(result).slice(0, 50)}`, async () => {
      const { api, m } = setup();
      await load(api, m, item('keep'));
      api.reply({ ...deviceList(), result });
      await assert.rejects(m.getDevices(), exact(VeSyncAPIResponseError, /Invalid device list response/));
      assert.equal(m.devices.size, 1);
    });
  }

  it('reports other discovery failures', async () => {
    const { api, m } = setup();
    api.reply(body(), null, body(987654, 'list refused', { result: null }), SERVER_ERROR, { result: { list: [] } });
    await assert.rejects(m.getDevices(), exact(VeSyncAPIResponseError, /Invalid device list response/));
    await assert.rejects(m.getDevices(), exact(VeSyncAPIResponseError, /Error receiving response/));
    await assert.rejects(m.getDevices(), exact(VeSyncAPIResponseError, /list refused/));
    await assert.rejects(m.getDevices(), exact(VeSyncServerError));
    await assert.rejects(m.getDevices(), exact(VeSyncAPIResponseError));
  });

  it('tracks the listed connection status separately', async () => {
    const { api, m } = setup();
    const [a] = await load(api, m, item('a', { connectionStatus: 'offline' }));
    await load(api, m, item('a'));
    assert.deepEqual([a.isOnline, a.listedConnectionStatus], [false, 'online']);
  });
});

describe('DeviceContainer', () => {
  const make = () => {
    const { m } = setup();
    ['Living Room', 'Bedroom Fan', 'Basement Fan', 'Lamp', 'Light'].forEach((n, i) => m.devices.add(createDevice(outlet(`c${i}`, { deviceName: n }), m)!));
    return m.devices;
  };

  it('finds devices by name', () => {
    const c = make();
    for (const q of ['living room', 'LIVING ROOM', 'Living-Room', 'livingroom', ' living_room ']) assert.equal(c.getByName(q, true)?.deviceName, 'Living Room');
    for (const n of ['Bedroom Fan', 'Basement Fan', 'Lamp', 'Light']) assert.equal(c.getByName(n.toLowerCase(), true)?.deviceName, n);
    assert.equal(c.getByName('Kitchen', true), undefined);
    assert.equal(c.getByName('', true), undefined);
    assert.equal(c.getByName('Living Room')?.deviceName, 'Living Room');
    assert.equal(c.getByName('living room'), undefined);
  });

  it('adds, removes and iterates', () => {
    const c = make();
    const d = c.get('c0')!;
    c.add(d);
    assert.deepEqual([c.size, c.length, [...c].length], [5, 5, 5]);
    assert.ok(c.has('c0') && c.deviceExists('c0') && !c.deviceExists('c0', 1));
    assert.equal(new DeviceContainer(c).size, 5);
    assert.equal(c.remove(d), true);
    assert.equal(c.remove('c1'), true);
    assert.equal(c.remove('c1'), false);
    assert.equal(c.removeByCid('c2'), true);
    assert.equal(c.removeByCid('c2'), false);
    assert.deepEqual(c.removeStaleDevices([{ cid: 'c3', subDeviceNo: null }]).map((x) => x.cid), ['c4']);
    c.clear();
    assert.equal(c.size, 0);
  });

  it('groups by product type', async () => {
    const { api, m } = setup();
    await load(api, m, item('dehum'), ...Object.entries(fake.types).map(([t, deviceType]) => item(t, { deviceType })));
    const c = m.devices;
    const groups = { purifier: c.airPurifiers, humidifier: c.humidifiers, fan: c.fans, bulb: c.bulbs, outlet: c.outlets, switch: c.switches, thermostat: c.thermostats, 'air fryer': c.airFryers };
    for (const [t, list] of Object.entries(groups)) assert.deepEqual(list.map((d) => d.cid), [t]);
    assert.deepEqual(c.dehumidifiers.map((d) => d.cid), ['dehum']);
  });
});

describe('polling', () => {
  it('updates devices concurrently', async () => {
    const { api, m } = setup();
    const devs = await load(api, m, item('a'), item('b'), item('c'));
    const gate = deferred();
    api.handler = async () => { await gate.promise; return status(); };
    const p = m.updateAllDevices();
    await tick(5);
    assert.equal(api.active, 3);
    gate.resolve();
    await p;
    for (const d of devs) assert.equal(d.lastResponse?.code, 0);
  });

  it('honors pollFilter', async () => {
    const { api, m, log } = setup({ pollFilter: (d) => { if (d.cid === 'c') throw new Error('bad filter'); return d.cid !== 'b'; } });
    await load(api, m, item('a'), item('b'), item('c'));
    api.handler = () => status();
    await m.updateAllDevices();
    assert.deepEqual(api.sent.map((r) => r.json.cid), ['a']);
    assert.match(log.problems[0], /bad filter/);
  });

  it('polls offline devices by default', async () => {
    const { api, m } = setup();
    await load(api, m, item('a', { connectionStatus: 'offline' }));
    api.reply(status());
    await m.updateAllDevices();
    assert.equal(api.sent.length, 1);
  });

  it('isolates failures and records them', async () => {
    const { api, m, log } = setup();
    const devs = await load(api, m, ...['ok', 'net', 'http', 'rate', 'srv', 'boom'].map((c) => outlet(c)));
    FakeDevice.onUpdate = (d) => { if (d.cid === 'boom') throw new Error('boom'); };
    const answers: Json = { ok: status(), net: new Error('ECONNRESET'), http: new Reply(503), rate: RATE_LIMIT, srv: SERVER_ERROR };
    api.handler = (r) => answers[r.json.cid];
    await m.updateAllDevices();
    assert.deepEqual(devs.map((d) => [d.lastResponse?.errorType, d.lastResponse?.code]), [
      ['success', 0], ['server_error', null], ['server_error', null], ['rate_limit_error', -11003000], ['server_error', -11102000], ['unknown_error', null],
    ]);
    assert.match(devs[1].lastResponse!.message, /ECONNRESET/);
    assert.match(devs[2].lastResponse!.message, /503/);
    assert.equal(devs[1].isOnline, true);
    assert.equal(log.at('error').filter((l) => l.includes('updating device')).length, 5);
    assert.ok(log.text.includes('Unexpected error updating device: boom'));
  });

  it('records failures of direct polls', async () => {
    const { api, m } = setup();
    const [d] = await load(api, m, item());
    api.reply(new Error('down'));
    await assert.rejects(d.update(), VeSyncServerError);
    assert.equal(d.lastResponse?.name, 'CONNECTION_ERROR');
    assert.ok(!Object.keys(d).includes('update'));
  });

  it('does nothing without devices', async () => {
    const { api, m } = setup();
    await m.updateAllDevices();
    assert.equal(api.sent.length, 0);
  });

  it('update() discovers then polls', async () => {
    const { api, m } = setup();
    api.reply(deviceList(item()), status());
    await m.update();
    assert.deepEqual(api.paths, [DEVICES, DEVICE]);
    assert.equal(m.devices.dehumidifiers[0].state.humidity, 55);
  });

  it('update() rejects when discovery fails', async () => {
    const { api, m } = setup();
    await load(api, m, item());
    api.reply(body(987654, 'nope'));
    await assert.rejects(m.update(), VeSyncAPIResponseError);
    assert.deepEqual(api.paths, [DEVICES]);
  });

  it('update() returns quietly when logged out', async () => {
    const { api, m, log } = setup({}, false);
    await m.update();
    assert.equal(api.sent.length, 0);
    assert.deepEqual(log.problems, ['Not logged in to VeSync']);
  });

  it('waits for every device before rethrowing', async () => {
    const { api, m } = setup();
    const devs = await load(api, m, outlet('a'), outlet('b'));
    api.handler = async (r) => {
      if (r.path !== DEVICE) return body(-11201000);
      if (r.json.cid === 'a') return body(-11001000);
      await sleep(10);
      return status();
    };
    await assert.rejects(m.updateAllDevices(), VeSyncError);
    assert.equal(devs[1].lastResponse?.code, 0);
    assert.equal(devs[0].lastResponse?.errorType, 'auth_error');
  });
});

describe('checkFirmware', () => {
  const fw = (cid: string, versions: [string, string, boolean, string?][], extra: Json = {}): Json => ({
    deviceCid: cid, deviceName: cid, code: 0, msg: null,
    firmUpdateInfos: versions.map(([pluginName, cur, isMainFw, latest]) => ({ currentVersion: cur, latestVersion: latest ?? cur, releaseNotes: '', pluginName, isMainFw })), ...extra,
  });
  const resp = (...items: Json[]) => ({ traceId: 'T', code: 0, msg: 'request success', result: { cidFwInfoList: items } });

  it('sends online cids and stores versions', async () => {
    const c = freezeClock();
    try {
      const { api, m } = setup({ timeZone: 'Europe/Berlin' });
      m.setCredentials(session({ countryCode: 'DE', region: 'EU' }));
      const [a, b, off, d] = await load(api, m, item('a'), item('b'), item('c', { connectionStatus: 'offline' }), item('d'));
      api.reply(resp(fw('a', [['mainFw', '2.0.00', true, '2.1.00']]), fw('b', [['mcuFw', '1.0.10', false], ['mainFw', '2.0.02', true], ['x', '9', false]]), fw('d', [['p', '1', false], ['q', '2', false]])));
      assert.equal(await m.checkFirmware(), true);
      assert.equal(api.last.path, FIRMWARE);
      assert.deepEqual(api.last.headers, {});
      assert.deepEqual(api.last.json, {
        accountID: ACCOUNT, timeZone: 'Europe/Berlin', token: OLD, userCountryCode: 'DE', cidList: ['a', 'b', 'd'], acceptLanguage: 'en',
        traceId: String(NOW), appVersion: '5.6.60', phoneBrand: 'tsvesync', phoneOS: 'Android', method: 'getFirmwareUpdateInfoList', debugMode: false,
      });
      assert.deepEqual([a.currentFirmVersion, a.latestFirmVersion, a.firmwareUpdate], ['2.0.00', '2.1.00', true]);
      assert.deepEqual([b.currentFirmVersion, b.firmwareUpdate, off.currentFirmVersion, d.currentFirmVersion], ['2.0.02', false, null, '2']);
    } finally { c.restore(); }
  });

  it('sends nothing without online devices', async () => {
    const { api, m, log } = setup();
    assert.equal(await m.checkFirmware(), false);
    await load(api, m, item('a', { connectionStatus: 'offline' }));
    assert.equal(await m.checkFirmware(), false);
    assert.equal(api.sent.length, 0);
    assert.ok(log.text.includes('No online devices to check firmware for'));
  });

  it('handles errors and empty results', async () => {
    const { api, m, log } = setup();
    const [a, b] = await load(api, m, item('a'), item('b'));
    api.reply(body(-11300030, 'device offline'), resp(), resp(fw('a', [['mainFw', '2.0.00', true]]), fw('b', [], { code: -11300030, msg: 'device offline' })), null, body(0, 'ok', { result: {} }), body(-11001000));
    assert.equal(await m.checkFirmware(), false);
    assert.match(log.problems[0], /Error in firmware update response.*device offline/);
    assert.equal(await m.checkFirmware(), false);
    assert.equal(await m.checkFirmware(), true);
    assert.deepEqual([a.currentFirmVersion, b.currentFirmVersion, b.latestFirmVersion], ['2.0.00', null, null]);
    await caught(m.checkFirmware(), VeSyncAPIResponseError, /Error receiving response/);
    await caught(m.checkFirmware(), VeSyncAPIResponseError, /Invalid firmware/);
    api.reply(SERVER_ERROR);
    await caught(m.checkFirmware(), VeSyncTokenError);
  });
});

describe('time zone', () => {
  for (const tz of ['America/New_York', 'Etc/GMT+5', 'America/Port-au-Prince', 'UTC', 'Asia/Kolkata', 'America/Argentina/Buenos_Aires']) {
    it(`accepts ${tz}`, () => {
      const { m, log } = setup({ timeZone: tz });
      assert.equal(m.timeZone, tz);
      assert.deepEqual(log.problems, []);
    });
  }
  for (const tz of ['Mars/Olympus', 'not a zone', '+05:00', 42 as any]) {
    it(`falls back for ${tz}`, () => {
      const { m, log } = setup({ timeZone: tz });
      assert.equal(m.timeZone, 'America/New_York');
      assert.match(log.at('warn')[0], /Invalid time zone/);
    });
  }
  it('defaults silently', () => {
    const { m, log } = setup({ timeZone: '' });
    assert.equal(m.timeZone, 'America/New_York');
    assert.deepEqual(log.problems, []);
  });
});
