import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { APP_VERSION } from '../../src/core/const';
import { DEVICE_MAP, type OutletMap } from '../../src/core/deviceMap';
import { VeSyncRateLimitError } from '../../src/core/errors';
import { VeSync } from '../../src/core/manager';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import { VeSyncOutlet, drivers, type EnergyHistory } from '../../src/devices/outlet';
import { VeSyncOutdoorPlug, VeSyncOutlet10A, VeSyncOutlet15A, VeSyncOutlet7A } from '../../src/devices/outlet/classic';
import { VeSyncBSDOGPlug, VeSyncESW10USA, VeSyncOutletWHOGPlug } from '../../src/devices/outlet/modern';
import {
  energyHistoryBounds, energyHistoryTotal, isKnownTimeZone, monthlyHistory, thingModelDailyEnergy, thingModelEnergyBounds,
} from '../../src/devices/outlet/energy';
import { parseEnergyResult, parseTimerListV1 } from '../../src/devices/outlet/models';
import { MockManager, fixture, v1, v2 } from '../helpers/mock';

const DAY = 86400;
const NOW = 1798804800; // 2027-01-01T12:00:00Z
const V1 = '/cloud/v1/deviceManaged/';
const V2 = '/cloud/v2/deviceManaged/bypassV2';
const BYPASS_HEADERS = { 'Content-Type': 'application/json; charset=UTF-8', 'User-Agent': 'okhttp/3.12.1' };
const LEGACY_HEADERS = { 'accept-language': 'en', accountId: 'sample_id', appVersion: APP_VERSION, 'content-type': 'application/json', tk: 'sample_tk', tz: 'America/New_York' };

const REJECTED = { traceId: '1', code: 11000000, msg: 'no', result: null };
const OFFLINE = { traceId: '1', code: -11300030, msg: 'offline', result: null };
const RATE_LIMITED = { traceId: '1', code: -16906000, msg: 'slow down', result: null };
const NO_RESULT = { traceId: '1', code: 0, msg: null };

let m: MockManager;
let now: number;
const realNow = clock.now;
beforeEach(() => {
  m = new MockManager();
  now = NOW;
  clock.now = () => now;
});
afterEach(() => { clock.now = realNow; });

const snap = (d: VeSyncOutlet): Json => JSON.parse(JSON.stringify(d.state.toJSON()));
const without = (o: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const history = (total: number | null = 1.5, infos: EnergyHistory['energyInfos'] = []): EnergyHistory =>
  ({ energyInfos: infos, energyConsumptionOfToday: null, costPerKWH: null, maxEnergy: null, totalEnergy: total });
const timer = (seconds = 600, id = 7, action = 'off') => new Timer({ timerDuration: seconds, action, id });

/** Build a driver with a modified device map entry. */
function custom(entry: string, patch: Partial<OutletMap>, extra: Json = {}): any {
  const config = DEVICE_MAP.find((e) => e.setupEntry === entry) as OutletMap;
  const details = normalizeDeviceDetails({ deviceType: config.devTypes[0] ?? entry, cid: 'CID', uuid: 'UUID', deviceName: 'Test', deviceStatus: 'on', connectionStatus: 'online', configModule: 'CM', ...extra })!;
  return new drivers[config.className](details, m, { ...config, ...patch } as never);
}

async function poll(d: VeSyncOutlet, body: Json | null): Promise<boolean> {
  m.reply(body);
  const ok = await d.update();
  return ok;
}

// ---- fixtures ----

const D7A = { deviceStatus: 'off', energy: 10, activeTime: 30, power: '1000:1000', voltage: '78000:78000' };
const D10A = { activeTime: 30, deviceStatus: 'off', connectionStatus: 'online', power: '20', voltage: '120', energy: 10 };
const D15A = {
  activeTime: 30, deviceStatus: 'off', connectionStatus: 'online', power: 20, voltage: 120, energy: 10,
  nightLightStatus: 'on', nightLightAutomode: 'auto', nightLightBrightness: 50,
};
const socket = (n: number, status: string, name = 'Socket') => ({ subDeviceNo: n, defaultName: `Socket ${n}`, subDeviceName: name, subDeviceStatus: status });
const DOUT = { activeTime: 30, deviceStatus: 'on', connectionStatus: 'online', power: 20, voltage: 120, energy: 10, subDevices: [socket(1, 'on'), socket(2, 'off')] };
const DWHOG = { enabled: false, voltage: 241.32, energy: 1.17, power: 347, current: 1.43, highestVoltage: 240, voltagePtStatus: true };
const DBSDOG = { powerSwitch_1: 0, realTimeVoltage: 230, realTimePower: 20, electricalEnergy: 10, voltageUpperThreshold: 280, protectionStatus: 'normal', currentUpperThreshold: 16 };
const D10 = { id: 0, enabled: false };

const ENERGY = {
  energyConsumptionOfToday: 1, costPerKWH: 0.5, maxEnergy: 0.7, totalEnergy: 2,
  energyInfos: [{ timestamp: 1742184000025, energyKWH: 0.0015, money: 0.01 }],
};
const YEAR = { ELECConsumeList: [{ month: '2022-11', ELECConsume: 0 }, { month: '2023-02', ELECConsume: 0.5 }, { month: '2023-10', ELECConsume: 0.0281 }] };
const T1 = { timerID: '42', counterTimer: '600', action: 'off', status: 'on', resetTime: '500' };

interface Model {
  type: string; cls: abstract new (...a: any[]) => VeSyncOutlet; extra?: Json;
  details: Json; ok: Json | null; bad: Json; malformed: Json[];
  caps: [timer: boolean, energy: boolean, history: boolean, nightlight: boolean];
  offlineOnError?: boolean;
  sent: (c: Json) => boolean;
}
const v1Sent = (c: Json) => c.body.status === 'on';
const v2Sent = (c: Json) => c.body.payload.data.enabled === true;

const MODELS: Model[] = [
  { type: 'wifi-switch-1.3', cls: VeSyncOutlet7A, details: D7A, ok: null, bad: { error: 11000000 }, malformed: [{}, without(D7A, 'power'), { ...D7A, energy: 'x' }], caps: [true, true, true, false], sent: (c) => c.path.endsWith('/on') },
  { type: 'ESW03-USA', cls: VeSyncOutlet10A, details: v1(D10A), ok: v1(), bad: REJECTED, malformed: [NO_RESULT, v1(null), v1(without(D10A, 'activeTime')), v1({ ...D10A, deviceStatus: 'weird' }), v1({ ...D10A, connectionStatus: 'weird' })], caps: [false, true, true, false], sent: v1Sent },
  { type: 'ESW15-USA', cls: VeSyncOutlet15A, details: v1(D15A), ok: v1(), bad: REJECTED, malformed: [NO_RESULT, v1(without(D15A, 'power')), v1({ ...D15A, nightLightBrightness: 'x' })], caps: [true, true, true, true], sent: v1Sent },
  { type: 'ESO15-TB', cls: VeSyncOutdoorPlug, extra: { subDeviceNo: 2 }, details: v1(DOUT), ok: v1(), bad: REJECTED, malformed: [NO_RESULT, v1(without(DOUT, 'energy')), v1({ ...DOUT, subDevices: [{ subDeviceNo: 2 }] })], caps: [true, true, true, false], sent: v1Sent },
  { type: 'WHOGPLUG', cls: VeSyncOutletWHOGPlug, details: v2(DWHOG), ok: v2(), bad: v2({}, 11000000), malformed: [NO_RESULT, v2({}), v2({ ...DWHOG, power: 'x' })], caps: [false, true, true, false], offlineOnError: true, sent: v2Sent },
  { type: 'BSDOG01', cls: VeSyncBSDOGPlug, details: v2(DBSDOG), ok: v2(), bad: v2({}, 11000000), malformed: [NO_RESULT, v2({}), v2({ ...DBSDOG, realTimePower: 'x' })], caps: [false, true, true, false], offlineOnError: true, sent: (c) => c.body.payload.data.powerSwitch_1 === 1 },
  { type: 'ESW10-USA', cls: VeSyncESW10USA, details: v2(D10), ok: v2(), bad: v2({}, 11000000), malformed: [NO_RESULT, v2({ id: 0 })], caps: [true, false, false, false], offlineOnError: true, sent: v2Sent },
];

describe('outlet drivers', () => {
  it('cover every outlet in the device map', () => {
    const entries = DEVICE_MAP.filter((e) => e.productType === 'outlet');
    assert.deepEqual(new Set(entries.map((e) => e.className)), new Set(Object.keys(drivers)));
    for (const e of entries) {
      for (const type of e.devTypes.length ? e.devTypes : ['WHOGPLUG']) {
        const d = m.device(type, { configModule: e.configModules[0] ?? 'CM' });
        assert.ok(d instanceof VeSyncOutlet);
        assert.equal(d.constructor.name, e.className);
      }
    }
  });

  it('route by config module and model family', () => {
    const cls = (type: string, configModule = 'CM') => m.device(type, { configModule }).constructor.name;
    assert.equal(cls('WHOGPLUG', 'WH_WFBO_OTL_S_WHOGPLUG_UN'), 'VeSyncBSDOGPlug');
    assert.equal(cls('BSDOG02', 'BS_WFBO_OTL_BSDOG02_UN'), 'VeSyncOutletWHOGPlug');
    assert.equal(cls('BSDOG02', 'BS_WFBO_OTL_S_BSDOG02_UN'), 'VeSyncBSDOGPlug');
    assert.equal(cls('wifi-switch-1.4'), 'VeSyncOutlet7A');
    assert.equal(cls('ESW10-EU'), 'VeSyncESW10USA');
    assert.equal(m.device('ESW01-USA').supportsEnergy, true);
    assert.equal(m.device('ESW15-USA-R').supportsNightlight, true);
    assert.ok(m.device('BSDOG01') instanceof VeSyncOutletWHOGPlug);
  });

  it('start with unknown readings', () => {
    const s = snap(m.device('ESW15-USA'));
    assert.deepEqual(s, {
      deviceStatus: 'on', connectionStatus: 'online', lastUpdateTs: null, activeTime: 0, timer: null,
      power: null, energy: null, voltage: null, current: null, nightlightStatus: null, nightlightBrightness: null,
      nightlightAutomode: null, weeklyHistory: null, monthlyHistory: null, yearlyHistory: null,
      voltageUpperThreshold: null, protectionStatus: null, currentUpperThreshold: null,
    });
  });
});

for (const model of MODELS) {
  describe(`${model.cls.name} (${model.type})`, () => {
    let d: VeSyncOutlet;
    beforeEach(() => { d = m.device(model.type, model.extra); });

    it('reports capabilities', () => {
      assert.ok(d instanceof model.cls);
      const [t, energy, energyHistory, nightlight] = model.caps;
      assert.deepEqual(d.capabilities, { timer: t, energy, energyHistory, nightlight });
      assert.equal(d.supportsEnergy, energy);
      assert.equal(d.supportsEnergyHistory, energyHistory);
      assert.equal(d.supportsNightlight, nightlight);
      assert.equal(d.supports('nightlight'), nightlight);
    });

    it('update() makes one status read', async () => {
      assert.equal(await poll(d, model.details), true);
      assert.equal(m.calls.length, 1);
      assert.equal(d.state.deviceStatus, 'off');
      assert.equal(d.state.connectionStatus, 'online');
      assert.equal(d.lastSuccessTs, NOW);
    });

    it('keeps state when the status read fails', async () => {
      await poll(d, model.details);
      const before = without(snap(d), 'lastUpdateTs', 'connectionStatus');
      for (const body of [model.bad, null, ...model.malformed]) {
        assert.equal(await poll(d, body), false, JSON.stringify(body));
        assert.deepEqual(without(snap(d), 'lastUpdateTs', 'connectionStatus'), before);
        assert.equal(d.state.connectionStatus, model.offlineOnError ? 'offline' : 'online');
      }
      for (const body of model.malformed) {
        await poll(d, body);
        assert.equal(d.lastResponse?.errorType, 'bad_response');
      }
      assert.equal(await poll(d, model.details), true);
      assert.equal(d.state.connectionStatus, 'online');
    });

    it('marks the device offline', async () => {
      assert.equal(await poll(d, model.cls === VeSyncOutlet7A ? { error: 4041004 } : OFFLINE), false);
      assert.equal(d.isOnline, false);
    });

    it('switches power', async () => {
      m.fallback = model.ok;
      d.state.connectionStatus = 'offline';
      assert.equal(await d.turnOff(), true);
      assert.equal(d.isOn, false);
      assert.equal(model.sent(m.last), false);
      assert.equal(d.isOnline, true);
      assert.equal(await d.turnOn(), true);
      assert.equal(d.isOn, true);
      assert.equal(model.sent(m.last), true);
      assert.equal(await d.toggleSwitch(), true);
      assert.equal(d.isOn, false);
      assert.equal(await d.toggleSwitch(null), true);
      assert.equal(d.isOn, true);
      d.state.deviceStatus = 'unknown';
      assert.equal(await d.toggleSwitch(), true);
      assert.equal(d.isOn, true);
    });

    it('keeps power state when a switch is rejected', async () => {
      m.reply(model.bad);
      assert.equal(await d.turnOff(), false);
      assert.equal(d.state.deviceStatus, 'on');
      assert.notEqual(d.lastResponse?.code, 0);
    });

    it('propagates transport errors', async () => {
      m.fallback = RATE_LIMITED;
      await assert.rejects(d.getDetails(), VeSyncRateLimitError);
      await assert.rejects(d.turnOff(), VeSyncRateLimitError);
      assert.equal(d.state.deviceStatus, 'on');
      if (d.supportsEnergyHistory) await assert.rejects(d.updateEnergy(), VeSyncRateLimitError);
      if (d.supportsTimer) {
        await assert.rejects(d.getTimer(), VeSyncRateLimitError);
        await assert.rejects(d.setTimer(60), VeSyncRateLimitError);
        d.state.timer = timer();
        await assert.rejects(d.clearTimer(), VeSyncRateLimitError);
        assert.ok(d.state.timer);
      }
    });

    if (!model.caps[3]) {
      it('refuses nightlight commands', async () => {
        assert.equal(await d.setNightlightState('on'), false);
        assert.equal(await d.turnOnNightlight(), false);
        assert.equal(await d.turnOffNightlight(), false);
        assert.equal(await d.setNightlightAuto(), false);
        assert.equal(m.calls.length, 0);
      });
    }
    if (!model.caps[0]) {
      it('refuses timer commands', async () => {
        assert.equal(await d.setTimer(60), false);
        assert.equal(await d.getTimer(), null);
        assert.equal(await d.clearTimer(), false);
        assert.equal(m.calls.length, 0);
      });
    }
    if (!model.caps[2]) {
      it('makes no energy requests', async () => {
        await d.getWeeklyEnergy();
        await d.getMonthlyEnergy();
        await d.getYearlyEnergy();
        await d.updateEnergy();
        await (d as any).getEnergyHistory('week');
        assert.equal(m.calls.length, 0);
        assert.equal(d.state.weeklyHistory, null);
      });
    }
  });
}

describe('capability edge cases', () => {
  it('needs a uuid for classic history only', () => {
    assert.equal(m.device('ESW15-USA', { uuid: null }).capabilities.energyHistory, false);
    assert.equal(m.device('ESW15-USA', { uuid: null }).supportsEnergyHistory, true);
    assert.equal(m.device('WHOGPLUG', { uuid: null }).capabilities.energyHistory, true);
    assert.equal(m.device('BSDOG01', { uuid: null }).capabilities.energyHistory, true);
  });
  it('needs intervals and an implementation', () => {
    assert.equal(custom('ESW03', { energyIntervals: [] }).capabilities.energyHistory, false);
    assert.equal(custom('ESW03', { features: ['energy_history'] }).capabilities.energyHistory, false);
    assert.equal(custom('ESW03', { features: ['nightlight'], nightlightModes: ['on'] }).capabilities.nightlight, false);
    assert.equal(custom('ESW15-USA', { nightlightModes: [] }).capabilities.nightlight, false);
    assert.equal(custom('ESW03', { features: ['energy_monitor'] }).capabilities.energy, true);
  });
  it('base nightlight setter refuses even with the feature', async () => {
    const d = custom('ESW03', { features: ['nightlight'] });
    assert.equal(await d.turnOnNightlight(), false);
    assert.equal(m.calls.length, 0);
  });
});

describe('classic energy history', () => {
  let d: VeSyncOutlet;
  beforeEach(() => { d = m.device('ESW03-USA'); });

  it('sends the history request and stores each period', async () => {
    m.fallback = v1({ ...ENERGY, currency: 'USD' });
    await d.updateEnergy();
    assert.deepEqual(m.calls.map((c) => c.path), ['Week', 'Month', 'Year'].map((p) => `/cloud/v1/device/getLast${p}Energy`));
    assert.deepEqual(m.calls[0], {
      path: '/cloud/v1/device/getLastWeekEnergy', method: 'post', headers: BYPASS_HEADERS,
      body: {
        acceptLanguage: 'en', appVersion: APP_VERSION, accountID: 'sample_id', method: 'getLastWeekEnergy', phoneBrand: 'pyvesync',
        phoneOS: 'Android', timeZone: 'America/New_York', token: 'sample_tk', traceId: String(NOW), userCountryCode: 'US',
        debugMode: false, homeTimeZone: 'America/New_York', uuid: 'UUID',
      },
    });
    for (const h of [d.state.weeklyHistory, d.state.monthlyHistory, d.state.yearlyHistory]) assert.deepEqual(h, ENERGY);
  });

  it('fills absent optional fields with null', async () => {
    m.reply(v1({ energyInfos: [{ timestamp: '5', energy: '0.25' }] }));
    await d.getWeeklyEnergy();
    assert.deepEqual(d.state.weeklyHistory, history(null, [{ timestamp: 5, energyKWH: 0.25, money: null }]));
  });

  it('prefers the `energy` alias', () => {
    assert.equal(parseEnergyResult({ energyInfos: [{ timestamp: 1, energy: 2, energyKWH: 3 }] })?.energyInfos[0].energyKWH, 2);
    assert.equal(parseEnergyResult({ energyInfos: [{ timestamp: 1, energy: null, energyKWH: 3 }] }), null);
    assert.equal(parseEnergyResult({ energyInfos: [null] }), null);
    assert.equal(parseEnergyResult(null), null);
  });

  it('keeps prior history on errors and malformed responses', async () => {
    const prior = history();
    d.state.weeklyHistory = prior;
    m.reply(REJECTED, null);
    await d.getWeeklyEnergy();
    await d.getWeeklyEnergy();
    assert.equal(d.state.weeklyHistory, prior);
    for (const body of [NO_RESULT, v1(null), v1({}), v1({ energyInfos: null }), v1({ energyInfos: [{ timestamp: 1 }] }), v1({ ...ENERGY, totalEnergy: 'x' })]) {
      m.reply(body);
      await d.getWeeklyEnergy();
      assert.equal(d.state.weeklyHistory, prior);
      assert.equal(d.lastResponse?.errorType, 'bad_response');
    }
  });

  it('continues with later periods after a malformed one', async () => {
    m.reply(v1({}), v1(ENERGY), v1(ENERGY));
    await d.updateEnergy();
    assert.equal(d.state.weeklyHistory, null);
    assert.deepEqual(d.state.monthlyHistory, ENERGY);
    assert.deepEqual(d.state.yearlyHistory, ENERGY);
  });

  it('skips the request when uuid is null', async () => {
    for (const type of ['wifi-switch-1.3', 'ESW03-USA', 'ESW15-USA', 'ESO15-TB']) {
      const dev = m.device(type, { uuid: null });
      await dev.updateEnergy();
      assert.equal(dev.state.weeklyHistory, null);
    }
    assert.equal(m.calls.length, 0);
  });

  it('honors the configured intervals', async () => {
    const dev = custom('ESW03', { energyIntervals: ['month', 'decade'] });
    m.fallback = v1(ENERGY);
    await dev.updateEnergy();
    await dev.getEnergyHistory('decade');
    assert.deepEqual(m.calls.map((c) => c.body!.method), ['getLastMonthEnergy']);
  });

  it('serializes history', () => {
    const s = d.state;
    const dumps = [() => s.weeklyHistoryToJson(), () => s.monthlyHistoryToJson(), () => s.annualHistoryToJson()];
    for (const f of dumps) assert.equal(f(), null);
    s.weeklyHistory = history(1);
    s.monthlyHistory = history(2);
    s.yearlyHistory = history(3);
    assert.deepEqual(dumps.map((f) => JSON.parse(f()!).totalEnergy), [1, 2, 3]);
    const none = m.device('ESW10-USA').state;
    none.weeklyHistory = history();
    assert.equal(none.weeklyHistoryToJson(), null);
  });
});

describe('VeSyncOutlet7A', () => {
  let d: VeSyncOutlet7A;
  beforeEach(() => { d = m.device('wifi-switch-1.3'); });
  const status = (code: number, body: unknown = null) => m.queue.push({ body, status: code });

  it('reads details', async () => {
    d.state.connectionStatus = 'offline';
    await poll(d, D7A);
    assert.deepEqual(m.last, {
      path: '/v1/device/CID/detail', method: 'get', body: null,
      headers: { ...BYPASS_HEADERS, tz: 'America/New_York', tk: 'sample_tk', accountid: 'sample_id' },
    });
    assert.deepEqual([d.state.power, d.state.voltage, d.state.energy, d.state.activeTime, d.state.connectionStatus], [1, 120, 10, 30, 'online']);
    assert.equal(d.lastResponse?.code, 0);
  });

  it('decodes hex and plain readings', () => {
    const cases: [string | number, number][] = [
      ['1000:1000', 1], ['78000:78000', 120], ['0x1000:1000', 1], ['1_000:1000', 1], [' 1000 :1000', 1], ['-1000:2000', 0.5],
      ['1000:1000:5', 1], ['+ff:0', 0.03], ['60:0', 0.01], ['a0:0', 0.02], ['12.5', 12.5], [' 12.5 ', 12.5], [7.25, 7.25], [0, 0],
      ['12zz:1000', 0], [':1000', 0], ['1000:', 0], ['abc', 0], ['', 0], ['0x10', 0],
    ];
    for (const [input, want] of cases) assert.equal(VeSyncOutlet7A.parseEnergyDetail(input), want, String(input));
  });

  it('reads unusable readings as 0', async () => {
    assert.equal(await poll(d, { ...D7A, power: null, voltage: 'n/a' }), true);
    assert.deepEqual([d.state.power, d.state.voltage], [0, 0]);
  });

  it('treats any error key as failure', async () => {
    assert.equal(await poll(d, { ...D7A, error: 'nope' }), false);
    assert.equal(d.state.power, null);
    m.reply({ error: 0 });
    assert.equal(await d.turnOff(), false);
    assert.equal(d.isOn, true);
  });

  it('switches over the legacy endpoint', async () => {
    m.reply(null);
    assert.equal(await d.turnOff(), true);
    assert.deepEqual(m.last, { path: '/v1/wifi-switch-1.3/CID/status/off', method: 'put', body: null, headers: LEGACY_HEADERS });
    assert.equal(d.lastResponse?.code, 0);
    status(500);
    assert.equal(await d.turnOn(), false);
    assert.equal(d.isOn, false);
  });

  it('sets and clears a timer', async () => {
    m.reply({ timerID: '99' });
    assert.equal(await d.setTimer(300), true);
    assert.deepEqual(m.last, {
      path: '/v2/device/CID/timer', method: 'post', headers: LEGACY_HEADERS,
      body: { action: 'off', counterTimer: 300, timerStatus: 'start', conflictAwayIds: [], conflictScheduleIds: [], conflictTimerIds: [] },
    });
    assert.deepEqual(d.state.timer?.toJSON(), { id: 99, timerDuration: 300, action: 'off', timeRemaining: 300, status: 'active' });
    status(404);
    assert.equal(await d.clearTimer(), false);
    assert.ok(d.state.timer);
    m.reply(null);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual([m.last.path, m.last.method], ['/v2/device/CID/timer/99', 'delete']);
    assert.equal(d.state.timer, null);
    assert.equal(await d.clearTimer(), false);
    assert.equal(m.calls.length, 3);
  });

  it('defaults the timer action to on when off', async () => {
    d.state.deviceStatus = 'off';
    m.reply({ timerID: 5 });
    assert.equal(await d.setTimer(60, null), true);
    assert.equal(m.last.body!.action, 'on');
  });

  it('keeps the timer when setting fails', async () => {
    const prior = (d.state.timer = timer());
    for (const body of [null, { error: 11000000 }, { error: 'x' }, {}, { timerID: '' }, { timerID: '', conflictTimerIds: ['3'] }, { timerID: 'abc' }]) {
      m.reply(body);
      assert.equal(await d.setTimer(60, 'on'), false, JSON.stringify(body));
      assert.equal(d.state.timer, prior);
      assert.notEqual(d.lastResponse?.code, 0);
    }
    status(400, { timerID: '1' });
    assert.equal(await d.setTimer(60), false);
    assert.equal(d.state.timer, prior);
  });

  it('keeps the timer when the transport drops the list', async () => {
    m.reply({ timerID: '99' });
    assert.equal(await d.setTimer(300), true);
    const t = d.state.timer;
    for (const body of [[{ timerID: '99', counterTimer: 300, action: 'off', timerStatus: 'start' }], [], null, {}, { error: 11000000 }]) {
      m.reply(body);
      assert.equal(await d.getTimer(), null);
      assert.deepEqual(m.last, { path: '/v2/device/CID/timer', method: 'get', body: null, headers: LEGACY_HEADERS });
      assert.equal(d.state.timer, t, JSON.stringify(body));
    }
    m.reply(null);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual([m.last.path, m.last.method], ['/v2/device/CID/timer/99', 'delete']);

    m.reply(null);
    assert.equal(await d.getTimer(), null);
    assert.equal(d.state.timer, null);
    d.state.timer = timer(60);
    now += 61;
    m.reply(null);
    await d.getTimer();
    assert.equal(d.state.timer, null);
  });

  it('can still clear a timer after getTimer() through a real client', async () => {
    const sent: string[] = [];
    const client = new VeSync({
      terminalId: '2terminal',
      transport: async (req) => {
        const path = new URL(req.url).pathname;
        sent.push(`${req.method.toLowerCase()} ${path}`);
        if (path.endsWith('/devices')) return { status: 200, body: v1({ list: [{ deviceType: 'wifi-switch-1.3', cid: 'CID', deviceStatus: 'on', connectionStatus: 'online' }] }) };
        if (req.method.toLowerCase() === 'post') return { status: 200, body: { timerID: '123' } };
        if (req.method.toLowerCase() === 'get') return { status: 200, body: [{ timerID: '123', counterTimer: 600, action: 'off', timerStatus: 'start' }] };
        return { status: 200, body: null };
      },
    });
    try {
      client.setCredentials({ token: 'token', accountId: 'account', countryCode: 'US', region: 'US' });
      await client.getDevices();
      const [outlet] = client.devices.outlets;
      assert.equal(await outlet.setTimer(600), true);
      await outlet.getTimer();
      assert.equal(outlet.state.timer?.id, 123);
      assert.equal(await outlet.clearTimer(), true);
      assert.equal(sent[sent.length - 1], 'delete /v2/device/CID/timer/123');
    } finally {
      client.close();
    }
  });

  it('refreshTimer() keeps the local timer until it expires', async () => {
    assert.equal(await d.refreshTimer(), null);
    const t = (d.state.timer = timer(60));
    assert.equal(await d.refreshTimer(), t);
    now += 61;
    assert.equal(await d.refreshTimer(), null);
    assert.equal(d.state.timer, null);
    assert.equal(m.calls.length, 0);
  });

  it('parses a list if a transport delivers one', async () => {
    const read = async (body: unknown, code = 200) => {
      d.state.timer = timer();
      m.callApi = async () => [body as Json, code];
      assert.equal(await d.getTimer(), null);
      return (d.state.timer as Timer | null)?.toJSON() ?? null;
    };
    const item = { timerID: '3', counterTimer: 100, action: 'on', timerStatus: 'on' };
    assert.deepEqual(await read([item]), { id: 3, timerDuration: 100, action: 'on', timeRemaining: 100, status: 'active' });
    assert.equal((await read([{ ...item, timerStatus: 'off' }]))?.status, 'paused');
    assert.equal(await read([]), null);
    for (const body of [{ a: 1 }, [{}], [{ ...item, timerID: 'x' }]]) assert.equal((await read(body))?.id, 7, JSON.stringify(body));
    assert.equal(d.lastResponse?.errorType, 'bad_response');
    assert.equal((await read([item], 500))?.id, 7);
  });
});

describe('VeSyncOutlet10A', () => {
  let d: VeSyncOutlet;
  beforeEach(() => { d = m.device('ESW01-EU'); });

  it('reads details and coerces strings', async () => {
    await poll(d, v1({ ...D10A, connectionStatus: 'offline' }));
    assert.equal(m.last.path, `${V1}deviceDetail`);
    assert.equal(m.last.body!.method, 'deviceDetail');
    assert.deepEqual([d.state.power, d.state.voltage, d.state.energy, d.state.connectionStatus], [20, 120, 10, 'offline']);
    assert.equal(d.state.activeTime, 0);
  });

  it('defaults missing readings to 0', async () => {
    assert.equal(await poll(d, v1({ activeTime: 1, deviceStatus: 'on', connectionStatus: 'online' })), true);
    assert.deepEqual([d.state.power, d.state.voltage, d.state.energy], [0, 0, 0]);
  });

  it('sends deviceStatus', async () => {
    m.reply({ code: 0, msg: null });
    assert.equal(await d.turnOff(), true);
    assert.equal(m.last.path, `${V1}deviceStatus`);
    assert.equal(m.last.body!.method, 'deviceStatus');
    assert.equal(m.last.body!.status, 'off');
    assert.equal(m.last.body!.uuid, 'UUID');
  });
});

describe('VeSyncOutlet15A', () => {
  let d: VeSyncOutlet;
  beforeEach(() => { d = m.device('ESW15-USA'); });

  it('reads details', async () => {
    await poll(d, v1(D15A));
    const s = d.state;
    assert.deepEqual([s.power, s.voltage, s.energy, s.activeTime], [20, 120, 10, 30]);
    assert.deepEqual([s.nightlightStatus, s.nightlightAutomode, s.nightlightBrightness], ['on', 'auto', 50]);
    await poll(d, v1(without(D15A, 'energy', 'nightLightStatus', 'nightLightAutomode', 'nightLightBrightness')));
    assert.deepEqual([s.energy, s.nightlightStatus, s.nightlightAutomode, s.nightlightBrightness], [0, null, null, null]);
  });

  it('reads nightlight automode under the recorded spelling first', async () => {
    const recorded: Json = fixture('pyvesync/devices.json')['ESW15-USA'].details;
    assert.equal(typeof recorded.result.nightLightAutomode, 'string');
    assert.equal(await poll(d, recorded), true);
    assert.equal(d.state.nightlightAutomode, recorded.result.nightLightAutomode);

    const bare = without(D15A, 'nightLightAutomode');
    const cases: [Json, string | null][] = [
      [{ nightLightAutomode: 'manual' }, 'manual'],
      [{ nightLightAutoMode: 'auto' }, 'auto'],
      [{ nightLightAutomode: 'manual', nightLightAutoMode: 'auto' }, 'manual'],
      [{ nightLightAutomode: null, nightLightAutoMode: 'auto' }, 'auto'],
      [{ nightLightAutomode: null }, null],
    ];
    for (const [fields, want] of cases) {
      assert.equal(await poll(d, v1({ ...bare, ...fields })), true);
      assert.equal(d.state.nightlightAutomode, want, JSON.stringify(fields));
    }
  });

  it('sets nightlight modes', async () => {
    m.fallback = v1();
    assert.deepEqual(d.nightlightModes, ['on', 'off', 'auto']);
    const cases: [() => Promise<boolean>, string][] = [
      [() => d.turnOnNightlight(), 'on'], [() => d.turnOffNightlight(), 'off'],
      [() => d.setNightlightAuto(), 'auto'], [() => d.setNightlightState('ON'), 'on'],
    ];
    for (const [run, mode] of cases) {
      d.state.connectionStatus = 'offline';
      assert.equal(await run(), true);
      assert.equal(m.last.path, `${V1}outletNightLightCtl`);
      assert.equal(m.last.body!.method, 'outletNightLightCtl');
      assert.equal(m.last.body!.mode, mode);
      assert.equal(d.state.nightlightStatus, mode);
      assert.equal(d.isOnline, true);
    }
  });

  it('rejects invalid nightlight modes and keeps state on rejection', async () => {
    d.state.nightlightStatus = 'off';
    for (const mode of ['dim', '', 'manual', null, 5]) assert.equal(await d.setNightlightState(mode as string), false);
    assert.equal(m.calls.length, 0);
    m.reply(REJECTED);
    assert.equal(await d.turnOnNightlight(), false);
    assert.equal(d.state.nightlightStatus, 'off');
  });

  it('drops a timer the server no longer has', async () => {
    d.state.timer = timer();
    m.reply(v1(null, -11500000));
    assert.equal(await d.clearTimer(), false);
    assert.equal(d.state.timer, null);
  });
});

describe('VeSyncOutdoorPlug', () => {
  it('applies the state of its own socket, matched by number', async () => {
    const a = m.device('ESO15-TB', { subDeviceNo: 1, deviceStatus: 'off' });
    const b = m.device('ESO15-TB', { subDeviceNo: '2', deviceStatus: 'on' });
    m.fallback = v1(DOUT);
    await a.getDetails();
    await b.getDetails();
    assert.deepEqual([a.state.deviceStatus, b.state.deviceStatus], ['on', 'off']);
    assert.notEqual(a.id, b.id);
    assert.deepEqual([b.state.power, b.state.voltage, b.state.energy, b.state.activeTime], [20, 120, 10, 30]);
  });

  it('leaves state alone when no socket matches', async () => {
    for (const subDeviceNo of [3, null]) {
      const d = m.device('ESO15-TB', { subDeviceNo, deviceStatus: 'off' });
      assert.equal(await poll(d, v1({ ...DOUT, connectionStatus: 'offline' })), true);
      assert.equal(d.state.deviceStatus, 'off');
      assert.equal(d.state.connectionStatus, 'offline');
    }
  });

  it('addresses the socket in commands', async () => {
    const d = m.device('ESO15-TB', { subDeviceNo: 2 });
    m.reply(v1(), v1({ timers: [T1] }), v1({ timerID: '8' }));
    await d.turnOff();
    assert.equal(m.last.body!.switchNo, '2');
    await d.getTimer();
    assert.equal(m.last.body!.switchNo, '2');
    await d.setTimer(60, 'on');
    assert.equal(m.last.body!.switchNo, 2);
    m.reply(v1(null, -11500000));
    assert.equal(await d.clearTimer(), false);
    assert.ok(d.state.timer);
  });

  it('handles a missing socket number', async () => {
    const d = m.device('ESO15-TB');
    assert.equal(await d.turnOff(), false);
    assert.equal(m.calls.length, 0);
    m.reply(v1({ timers: [] }), v1({ timerID: '8' }));
    await d.getTimer();
    await d.setTimer(60);
    for (const c of m.calls) assert.equal('switchNo' in c.body!, false);
  });
});

describe('timer input validation', () => {
  for (const type of ['wifi-switch-1.3', 'ESW15-USA', 'ESO15-TB', 'ESW10-USA']) {
    it(`${type} rejects invalid input without a request`, async () => {
      const d = m.device(type, { subDeviceNo: 1 });
      for (const action of ['invalid_value', 'ON', '', 1]) assert.equal(await d.setTimer(60, action), false);
      for (const duration of [NaN, Infinity, '60', null]) assert.equal(await d.setTimer(duration, 'on'), false);
      assert.equal(await d.clearTimer(), false);
      assert.equal(m.calls.length, 0);
      assert.equal(d.state.timer, null);
    });
  }
});

for (const type of ['ESW15-USA', 'ESO15-TB']) {
  describe(`${type} cloud timers`, () => {
    let d: VeSyncOutlet;
    beforeEach(() => { d = m.device(type, { subDeviceNo: 1 }); });

    it('reads the first timer', async () => {
      m.reply(v1({ timers: [T1, { ...T1, timerID: '43' }] }));
      assert.equal(await d.getTimer(), null);
      assert.equal(m.last.path, `${V1}timer/getTimers`);
      assert.equal(m.last.body!.method, 'getTimers');
      assert.deepEqual(d.state.timer?.toJSON(), { id: 42, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });
    });

    it('reads a single timer object', async () => {
      const single = { timerId: '42', ...T1, status: '1', uuid: 'u' };
      for (const timers of [single, { ...single, counterTime: '600' }]) {
        d.state.timer = timer();
        m.reply(v1({ timers }));
        assert.equal(await d.getTimer(), null);
        assert.deepEqual(d.state.timer?.toJSON(), { id: 42, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });
      }
      m.reply(v1());
      assert.equal(await d.clearTimer(), true);
      assert.equal(m.last.body!.timerId, '42');
    });

    it('refreshTimer() returns the timer and survives failures', async () => {
      m.reply(v1({ timers: [T1] }), REJECTED, v1({ timers: [{ ...without(T1, 'counterTimer'), counterTime: '600', uuid: 'u' }] }), v1({ timers: [] }));
      const t = await d.refreshTimer();
      assert.equal(t?.id, 42);
      assert.equal(await d.refreshTimer(), t);
      assert.equal(await d.refreshTimer(), t);
      assert.equal(await d.refreshTimer(), null);
    });

    it('clears state when no timer is listed', async () => {
      for (const result of [{ timers: [] }, { timers: null }, {}, { timers: {} }, { timers: { timerID: '42' } }, { timers: [{}] }]) {
        d.state.timer = timer();
        m.reply(v1(result));
        await d.getTimer();
        assert.equal(d.state.timer, null);
      }
    });

    it('keeps state when the read fails', async () => {
      const prior = (d.state.timer = timer());
      const other = { ...without(T1, 'counterTimer'), counterTime: '600', uuid: 'u' };
      for (const body of [REJECTED, NO_RESULT, v1({ timers: [other] }), v1({ timers: [{ ...T1, counterTimer: 'x' }] }), v1({ timers: other }), v1({ timers: { ...T1, counterTimer: 'x' } }), v1({ timers: [{ ...T1, timerID: 'x' }] })]) {
        m.reply(body);
        assert.equal(await d.getTimer(), null);
        assert.equal(d.state.timer, prior);
      }
      assert.equal(d.lastResponse?.errorType, 'bad_response');
    });

    it('sets timers with valid actions', async () => {
      m.fallback = v1({ timerID: '77' });
      const cases: [string, string | undefined, string][] = [['on', undefined, 'off'], ['off', undefined, 'on'], ['unknown', undefined, 'off'], ['on', 'on', 'on'], ['off', 'off', 'off']];
      for (const [state, action, want] of cases) {
        d.state.deviceStatus = state;
        assert.equal(await d.setTimer(900, action), true);
        assert.equal(m.last.path, `${V1}timer/addTimer`);
        assert.equal(m.last.body!.method, 'addTimer');
        assert.equal(m.last.body!.counterTime, '900');
        assert.equal(m.last.body!.action, want);
        assert.deepEqual([d.state.timer?.id, d.state.timer?.timerDuration, d.state.timer?.action], [77, 900, want]);
      }
    });

    it('keeps state when setting fails', async () => {
      const prior = (d.state.timer = timer());
      for (const body of [REJECTED, NO_RESULT, v1({}), v1({ timerID: '' })]) {
        m.reply(body);
        assert.equal(await d.setTimer(60), false);
        assert.equal(d.state.timer, prior);
      }
    });

    it('clears a running timer', async () => {
      const prior = (d.state.timer = timer());
      m.reply(REJECTED, v1());
      assert.equal(await d.clearTimer(), false);
      assert.equal(d.state.timer, prior);
      assert.equal(await d.clearTimer(), true);
      assert.equal(m.last.path, `${V1}timer/deleteTimer`);
      assert.equal(m.last.body!.method, 'deleteTimer');
      assert.equal(m.last.body!.timerId, '7');
      assert.equal(d.state.timer, null);
    });

    it('forgets an expired timer without a request', async () => {
      d.state.timer = timer(60);
      now += 61;
      assert.equal(await d.clearTimer(), true);
      assert.equal(d.state.timer, null);
      assert.equal(m.calls.length, 0);
    });
  });
}

it('resolves the v1 timer union in order', () => {
  const both = { ...T1, counterTime: '5', uuid: 'u' };
  assert.equal(parseTimerListV1([both]), 'other');
  assert.deepEqual(parseTimerListV1([{ ...T1, counterTime: '5' }]), [T1]);
  assert.equal(parseTimerListV1('x'), null);
  assert.deepEqual(parseTimerListV1(both), [T1]);
  assert.equal(parseTimerListV1(without(both, 'counterTimer')), 'other');
  assert.equal(parseTimerListV1({}), null);
});

describe('energy windows', () => {
  const WEEK = 6 * DAY;
  // [zone, now, toDay, startTs] computed with pyvesync.
  const cases: [string, number, number, number][] = [
    ['Europe/Berlin', 1697702400, 1697673600, 1697148000],
    ['Europe/Berlin', 1697668200, 1697587200, 1697148000], // 00:30 in DST
    ['Europe/Berlin', 1697670000, 1697673600, 1697148000], // 01:00 in DST
    ['Europe/Berlin', 1701387000, 1701388800, 1700866800],
    ['America/New_York', 1697767200, 1697673600, 1697169600],
    ['Australia/Sydney', 1768397400, 1768348800, 1767877200],
    ['Australia/Lord_Howe', 1768396500, 1768348800, 1767877200],
    ['Asia/Kolkata', 1780252800, 1780272000, 1779733800],
    ['Pacific/Kiritimati', 1780222200, 1780272000, 1779703200],
    ['Europe/Dublin', 1782862200, 1782777600, 1782342000],
    ['America/Santiago', 1788706800, 1788652800, 1788148800], // midnight skipped
    ['America/Havana', 1741536000, 1741478400, 1740978000],
    ['America/Havana', 1762102800, 1762041600, 1761537600], // midnight repeated
    ['Asia/Beirut', 1774774800, 1774742400, 1774216800],
    ['America/New_York', 1772985600, 1772928000, 1772427600],
    ['America/New_York', 1793552400, 1793491200, 1792987200],
    ['America/New_York', 1772946000, 1772928000, 1772427600],
  ];
  for (const [zone, ts, toDay, start] of cases) {
    it(`${zone} @ ${ts}`, () => {
      assert.deepEqual(energyHistoryBounds(ts + 0.75, WEEK, zone), [toDay - WEEK, toDay]);
      assert.deepEqual(thingModelEnergyBounds(ts + 0.75, 7, zone), [start, ts]);
      assert.deepEqual(thingModelEnergyBounds(ts, 30, zone), [start - 23 * DAY, ts]);
    });
  }

  it('falls back to UTC for unknown zones', () => {
    for (const z of ['Not/A_Zone', '', undefined, null]) {
      assert.equal(isKnownTimeZone(z), false);
      assert.deepEqual(energyHistoryBounds(NOW, WEEK, z as string), [1798761600 - WEEK, 1798761600]);
      assert.deepEqual(thingModelEnergyBounds(NOW, 1, z as string), [1798761600, NOW]);
    }
    assert.equal(isKnownTimeZone('Europe/Oslo'), true);
  });

  it('matches the WYSMTOD16A capture', () => {
    assert.deepEqual(thingModelEnergyBounds(1715280855, 7, 'Europe/Oslo'), [1714687200, 1715280855]);
    assert.deepEqual(thingModelEnergyBounds(1715280855, 30, 'Europe/Oslo'), [1712700000, 1715280855]);
  });

  it('rounds totals to four places', () => {
    const total = (...v: number[]) => energyHistoryTotal(v.map((energyKWH) => ({ timestamp: 0, energyKWH, money: null })));
    assert.equal(total(), 0);
    assert.equal(total(0.1, 0.2), 0.3);
    assert.equal(total(0.06002924054861, 0.03776630222797, 0.00002495583819, 0.00038652237961), 0.0982);
    assert.equal(total(0.03125), 0.0312); // exact tie rounds to even
  });

  it('buckets hourly records by day', () => {
    const mid = 1715205600;
    const rec = (recordTimeStamp: number, electricalEnergy: number) => ({ recordTimeStamp, electricalEnergy });
    const h = thingModelDailyEnergy([rec(mid + 3600, 2), rec(mid + 5 * DAY, 1), rec(mid, 4), rec(mid - DAY, 8), rec(mid - WEEK + 1, 16), rec(mid - WEEK, 32)], mid, 7);
    assert.deepEqual(h.energyInfos.map((i) => i.energyKWH), [3, 4, 8, 0, 0, 0, 16]);
    assert.deepEqual(h.energyInfos.map((i) => i.timestamp), [0, 1, 2, 3, 4, 5, 6].map((n) => mid - n * DAY));
    assert.equal(h.totalEnergy, 31);
    assert.deepEqual(thingModelDailyEnergy([], mid, 1), history(0, [{ timestamp: mid, energyKWH: 0, money: null }]));
  });

  it('stamps months at their last second', () => {
    const at = (month: string) => (monthlyHistory([{ month, ELECConsume: 1 }]) as EnergyHistory).energyInfos[0].timestamp;
    assert.equal(at('2022-11'), 1669852799);
    assert.equal(at('2022-12'), 1672531199);
    assert.equal(at('2023-02'), 1677628799);
    assert.equal(at('2024-02'), Date.UTC(2024, 1, 29, 23, 59, 59) / 1000);
    assert.equal(at('0050-01'), -60586617601);
    for (const month of ['2023/11', '2023-13', '2023-00', '2023-01-01', 'x-01', '2023-x', '0-01', '10000-01', '']) {
      assert.deepEqual(monthlyHistory([{ month, ELECConsume: 1 }]), { invalidMonth: month });
    }
  });
});

describe('VeSyncOutletWHOGPlug', () => {
  let d: VeSyncOutlet;
  beforeEach(() => { d = m.device('WHOGPLUG'); });

  it('reads details', async () => {
    await poll(d, v2(DWHOG));
    assert.equal(m.last.path, V2);
    assert.deepEqual(m.payload, { data: {}, method: 'getOutletStatus', source: 'APP' });
    const s = d.state;
    assert.deepEqual([s.voltage, s.power, s.energy, s.current, s.voltageUpperThreshold, s.protectionStatus, s.currentUpperThreshold], [241.32, 347, 1.17, 1.43, 240, 'on', null]);
    await poll(d, v2({ enabled: true }));
    assert.deepEqual([s.deviceStatus, s.voltage, s.power, s.energy, s.current, s.voltageUpperThreshold, s.protectionStatus], ['on', null, null, null, null, null, 'off']);
  });

  it('switches with setSwitch', async () => {
    await d.turnOff();
    assert.deepEqual(m.payload, { data: { id: 0, enabled: false }, method: 'setSwitch', source: 'APP' });
  });

  it('requests day-aligned windows in the manager time zone', async () => {
    m.timeZone = 'Europe/Berlin';
    now = 1697702400;
    m.fallback = v2({ energyInfos: [{ timestamp: 1697673600, energy: 0.06002 }, { timestamp: 1697587200, energy: 0.03777 }], total: 2 });
    await d.getWeeklyEnergy();
    assert.deepEqual(m.payload, { data: { fromDay: 1697155200, toDay: 1697673600 }, method: 'getEnergyHistory', source: 'APP' });
    await d.getMonthlyEnergy();
    assert.deepEqual(m.payload.data, { fromDay: 1695168000, toDay: 1697673600 });
    const want = history(0.0978, [{ timestamp: 1697673600, energyKWH: 0.06002, money: null }, { timestamp: 1697587200, energyKWH: 0.03777, money: null }]);
    assert.deepEqual(d.state.weeklyHistory, want);
    assert.deepEqual(d.state.monthlyHistory, want);
  });

  it('uses UTC for an unknown zone and totals empty history as 0', async () => {
    m.timeZone = 'Not/A_Zone';
    now = 1798761600 + 60;
    m.reply(v2({ energyInfos: [], total: 0 }));
    await d.getWeeklyEnergy();
    assert.equal(m.payload.data.toDay, 1798761600);
    assert.equal(m.last.body!.timeZone, 'Not/A_Zone');
    assert.deepEqual(d.state.weeklyHistory, history(0));
  });

  it('keeps prior history on failure', async () => {
    const prior = (d.state.weeklyHistory = history());
    for (const body of [REJECTED, null, v2({}, 11000000), v2({}), v2({ energyInfos: [{ timestamp: 1 }] })]) {
      m.reply(body);
      await d.getWeeklyEnergy();
      assert.equal(d.state.weeklyHistory, prior);
    }
    assert.equal(d.lastResponse?.errorType, 'bad_response');
  });
});

for (const entry of ['WHOGPLUG', 'BSDOG01']) {
  describe(`${entry} yearly history`, () => {
    let d: any;
    beforeEach(() => { d = m.device(entry); });

    it('reads monthly totals', async () => {
      m.reply(v1(YEAR));
      await d.getYearlyEnergy();
      assert.equal(m.last.path, '/cloud/v1/outlet/getELECConsumePerMonthLastYear');
      assert.deepEqual(m.last.headers, BYPASS_HEADERS);
      assert.deepEqual(m.last.body, {
        acceptLanguage: 'en', accountID: 'sample_id', appVersion: APP_VERSION, cid: 'CID', configModule: 'CM', debugMode: false,
        method: 'getELECConsumePerMonthLastYear', phoneBrand: 'pyvesync', phoneOS: 'Android', traceId: String(NOW),
        timeZone: 'America/New_York', token: 'sample_tk', userCountryCode: 'US', deviceId: 'CID', configModel: 'CM', subDeviceNo: 0,
      });
      assert.deepEqual(d.state.yearlyHistory, history(0.5281, [
        { timestamp: 1669852799, energyKWH: 0, money: null },
        { timestamp: 1677628799, energyKWH: 0.5, money: null },
        { timestamp: 1698796799, energyKWH: 0.0281, money: null },
      ]));
    });

    it('works without a uuid', async () => {
      const dev = m.device(entry, { uuid: null });
      m.reply(v1({ ELECConsumeList: [] }));
      await dev.getYearlyEnergy();
      assert.deepEqual(dev.state.yearlyHistory, history(0));
    });

    it('keeps prior history when anything is malformed', async () => {
      const prior = (d.state.yearlyHistory = history());
      const good = YEAR.ELECConsumeList[0];
      const rows = ['2023-10', null, { ELECConsume: 1 }, { month: '2023-11' }, { month: '2023-11', ELECConsume: null },
        { month: '2023-11', ELECConsume: 'n/a' }, { month: null, ELECConsume: 1 }, { month: '2023/11', ELECConsume: 1 }, { month: '2023-13', ELECConsume: 1 }];
      for (const result of [null, 'error', { ELECConsumeList: null }, ...rows.map((r) => ({ ELECConsumeList: [good, r] }))]) {
        m.reply(v1(result));
        await d.getYearlyEnergy();
        assert.equal(d.state.yearlyHistory, prior);
        assert.equal(d.lastResponse?.errorType, 'bad_response');
      }
      m.reply(REJECTED);
      await d.getYearlyEnergy();
      assert.equal(d.state.yearlyHistory, prior);
    });

    it('routes and guards intervals', async () => {
      m.reply(v1(YEAR));
      await d.getEnergyHistory('year');
      assert.equal(m.last.path, '/cloud/v1/outlet/getELECConsumePerMonthLastYear');
      await d.getEnergyHistory('decade');
      await custom(entry, { energyIntervals: ['decade'] }).getEnergyHistory('decade');
      const off = custom(entry, { features: ['energy_monitor'] });
      await off.getEnergyHistory('week');
      await off.getYearlyEnergy();
      await off.updateEnergy();
      assert.equal(m.calls.length, 1);
    });
  });
}

describe('VeSyncBSDOGPlug', () => {
  let d: VeSyncOutlet;
  beforeEach(() => { d = m.device('WYSMTOD16A'); });

  it('reads properties', async () => {
    await poll(d, v2(DBSDOG));
    assert.deepEqual(m.payload, {
      method: 'getProperty', source: 'APP',
      data: { properties: ['powerSwitch_1', 'realTimeVoltage', 'realTimePower', 'electricalEnergy', 'protectionStatus', 'voltageUpperThreshold', 'currentUpperThreshold', 'scheduleNum'] },
    });
    const s = d.state;
    assert.deepEqual([s.voltage, s.power, s.energy, s.current, s.voltageUpperThreshold, s.protectionStatus, s.currentUpperThreshold], [230, 20, 10, null, 280, 'normal', 16]);
    await poll(d, v2({ powerSwitch_1: 1, realTimeVoltage: 243.3, realTimePower: 0 }));
    assert.deepEqual([s.deviceStatus, s.voltage, s.power, s.energy, s.voltageUpperThreshold, s.protectionStatus, s.currentUpperThreshold], ['on', 243.3, 0, null, null, null, null]);
    await poll(d, v2({ powerSwitch_1: 5 }));
    assert.equal(s.deviceStatus, 'unknown');
  });

  it('switches with setProperty', async () => {
    await d.turnOff();
    assert.deepEqual(m.payload, { data: { powerSwitch_1: 0 }, method: 'setProperty', source: 'APP', subDeviceNo: 0 });
  });

  it('sums hourly records from getELECConsumeByPeriod', async () => {
    m.timeZone = 'Europe/Oslo';
    now = 1715280855.5;
    const mid = 1715205600;
    m.fallback = v1({ ELECConsumeList: [
      { recordTimeStamp: 1714687200, electricalEnergy: 0.08 },
      { recordTimeStamp: 1714690800, electricalEnergy: 0.05 },
      { recordTimeStamp: mid + 3600, electricalEnergy: 0.07 },
    ] });
    await d.getWeeklyEnergy();
    assert.equal(m.last.path, '/iot/api/energy/v1/getELECConsumeByPeriod');
    assert.deepEqual(m.last.headers, BYPASS_HEADERS);
    const { traceId, ...body } = m.last.body!;
    assert.match(traceId, /^APPmina1715280855-\d{5}$/);
    assert.deepEqual(body, {
      acceptLanguage: 'en', accountID: 'sample_id', cid: 'CID', configModule: 'CM', debugMode: false, method: 'getELECConsumeByPeriod',
      timeZone: 'Europe/Oslo', token: 'sample_tk', userCountryCode: 'US', deviceId: 'CID', configModel: 'CM',
      startTs: 1714687200, endTs: 1715280855, subDeviceNo: 0, clientInfo: 'pyvesync', clientType: 'vesyncApp',
      clientVersion: `VeSync ${APP_VERSION}`, osInfo: 'Android', terminalId: '2terminal',
    });
    assert.deepEqual(d.state.weeklyHistory!.energyInfos.map((i) => i.energyKWH), [0.07, 0, 0, 0, 0, 0, 0.05]);
    assert.equal(d.state.weeklyHistory!.totalEnergy, 0.12);
    await d.getMonthlyEnergy();
    assert.equal(m.last.body!.startTs, 1712700000);
    assert.equal(d.state.monthlyHistory!.energyInfos.length, 30);
    assert.equal(d.state.monthlyHistory!.energyInfos[7].energyKWH, 0.08);
    assert.equal(d.state.monthlyHistory!.totalEnergy, 0.2);
  });

  it('keeps prior history on failure', async () => {
    const prior = (d.state.weeklyHistory = history());
    for (const body of [null, REJECTED, v1({}), v1(null), v1({ ELECConsumeList: null }), v1({ ELECConsumeList: [{ recordTimeStamp: 1 }] })]) {
      m.reply(body);
      await d.getWeeklyEnergy();
      assert.equal(d.state.weeklyHistory, prior);
    }
    assert.equal(d.lastResponse?.errorType, 'bad_response');
  });
});

describe('VeSyncESW10USA', () => {
  let d: VeSyncOutlet;
  const item = { id: 1, remain: 500, total: 600, action: 'off' };
  beforeEach(() => { d = m.device('ESW10-USA'); });

  it('reads and sets power', async () => {
    await poll(d, v2({ id: 0, enabled: true }));
    assert.deepEqual(m.payload, { data: { id: 0 }, method: 'getSwitch', source: 'APP' });
    assert.equal(d.isOn, true);
    await d.turnOff();
    assert.deepEqual(m.payload, { data: { id: 0, enabled: false }, method: 'setSwitch', source: 'APP' });
  });

  it('logs an offline answer at debug level', async () => {
    const lines: string[] = [];
    const at = (level: string) => (msg: string) => { lines.push(`${level} ${msg}`); };
    m.logger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
    for (let i = 0; i < 3; i++) assert.equal(await poll(d, OFFLINE), false);
    assert.equal(d.isOnline, false);
    assert.deepEqual(lines.filter((l) => !l.startsWith('debug ')), []);
    assert.equal(lines.filter((l) => l === 'debug Test: error getting details').length, 3);
  });

  it('reads the timer', async () => {
    m.reply(v2({ timers: [item, { ...item, id: 2 }] }));
    const t = await d.getTimer();
    assert.equal(m.payload.method, 'getTimer');
    assert.equal(t, d.state.timer);
    assert.deepEqual(t?.toJSON(), { id: 1, timerDuration: 500, action: 'off', timeRemaining: 500, status: 'active' });
    for (const body of [REJECTED, v2({ timers: [{ id: 1 }] })]) {
      m.reply(body);
      assert.equal(await d.getTimer(), null);
      assert.equal(d.state.timer, t);
    }
    for (const result of [{ timers: [] }, { timers: null }, {}]) {
      d.state.timer = timer();
      m.reply(v2(result));
      assert.equal(await d.getTimer(), null);
      assert.equal(d.state.timer, null);
    }
  });

  it('sets the timer', async () => {
    for (const body of [REJECTED, v2({})]) {
      m.reply(body);
      assert.equal(await d.setTimer(600), false);
      assert.equal(d.state.timer, null);
    }
    m.reply(v2({ id: 1 }), v2({ id: 1 }));
    assert.equal(await d.setTimer(600), true);
    assert.deepEqual(m.payload, { data: { action: 'off', total: 600 }, method: 'addTimer', source: 'APP' });
    assert.deepEqual(d.state.timer?.toJSON(), { id: 1, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });
    assert.equal(await d.setTimer(60, 'on'), true);
    assert.equal(d.state.timer?.action, 'on');
  });

  it('clears the timer', async () => {
    const prior = (d.state.timer = timer(60, 1));
    m.reply(REJECTED, v2());
    assert.equal(await d.clearTimer(), false);
    assert.equal(d.state.timer, prior);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual(m.payload, { data: { id: 1 }, method: 'delTimer', source: 'APP' });
    assert.equal(d.state.timer, null);
    d.state.timer = timer(60, 1);
    now += 60;
    m.calls = [];
    assert.equal(await d.clearTimer(), true);
    assert.equal(d.state.timer, null);
    assert.equal(m.calls.length, 0);
  });
});
