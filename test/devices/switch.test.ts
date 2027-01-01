import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { Color } from '../../src/core/colors';
import { DEVICE_MAP, getDeviceConfigOfType } from '../../src/core/deviceMap';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import { VeSyncDimmerSwitch, VeSyncSwitch, VeSyncWallSwitch, drivers } from '../../src/devices/switch';
import { MockManager, v1 } from '../helpers/mock';

const V1 = '/cloud/v1/deviceManaged/';
const REJECT = { traceId: '1', code: -11004000, msg: 'error', result: null };
const OFFLINE = { traceId: '1', code: -11300030, msg: 'device offline', result: null };
const RATE_LIMIT = { traceId: '1', code: -16906000, msg: 'request too frequent', result: null };

const WALL = { deviceStatus: 'on', activeTime: 12, deviceName: 'Switch', connectionStatus: 'online' };
const DIMMER = {
  deviceStatus: 'on', activeTime: 12, devicename: 'Dimmer', indicatorlightStatus: 'on', startMode: null, brightness: '70',
  rgbStatus: 'on', rgbValue: { red: 50, green: 100, blue: 225 }, timer: null, schedule: null, deviceImg: 'img',
  connectionStatus: 'online',
};

const ENVELOPE = ['acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule', 'debugMode', 'method', 'phoneBrand',
  'phoneOS', 'traceId', 'timeZone', 'token', 'userCountryCode', 'deviceId', 'configModel', 'uuid'];

function assertSent(m: MockManager, endpoint: string, data: Json, method = endpoint) {
  assert.equal(m.last.path, V1 + endpoint);
  assert.equal(m.last.method, 'post');
  const body = m.last.body!;
  assert.equal(body.method, method);
  for (const k of ENVELOPE) assert.ok(k in body, k);
  assert.deepEqual(Object.fromEntries(Object.entries(body).filter(([k]) => !ENVELOPE.includes(k))), data);
}
const snap = (d: VeSyncSwitch): Json => {
  const { lastUpdateTs: _ts, ...rest } = JSON.parse(JSON.stringify(d.state));
  return rest;
};

async function load<T extends VeSyncSwitch>(type: string, details: Json): Promise<{ m: MockManager; d: T }> {
  const m = new MockManager();
  m.fallback = v1();
  const d = m.device<T>(type);
  m.reply(v1(details));
  assert.equal(await d.update(), true);
  m.calls = [];
  return { m, d };
}

async function assertRejected(m: MockManager, d: VeSyncSwitch, commands: (() => Promise<boolean>)[], reply: Json | null = REJECT) {
  for (const [i, run] of commands.entries()) {
    const before = snap(d);
    m.calls = [];
    m.reply(reply);
    assert.equal(await run(), false, `command ${i}`);
    assert.equal(m.calls.length, 1, `command ${i} sent`);
    assert.deepEqual(snap(d), before, `command ${i} state`);
  }
}

async function assertInvalid(m: MockManager, d: VeSyncSwitch, commands: (() => Promise<boolean>)[]) {
  for (const [i, run] of commands.entries()) {
    const before = snap(d);
    m.calls = [];
    assert.equal(await run(), false, `command ${i}`);
    assert.equal(m.calls.length, 0, `command ${i} not sent`);
    assert.deepEqual(snap(d), before, `command ${i} state`);
  }
}

async function assertPollIgnored(m: MockManager, d: VeSyncSwitch, replies: (Json | null)[]) {
  for (const reply of replies) {
    const before = snap(d);
    m.reply(reply);
    assert.equal(await d.update(), false, JSON.stringify(reply));
    assert.deepEqual(snap(d), before);
  }
}

const realNow = clock.now;
beforeEach(() => { clock.now = () => 1_800_000_000; });
afterEach(() => { clock.now = realNow; });

describe('switch registry and capabilities', () => {
  it('has a driver for every switch in the device map', () => {
    const entries = DEVICE_MAP.filter((e) => e.productType === 'switch');
    assert.deepEqual(entries.map((e) => e.setupEntry).sort(), ['ESWD16', 'ESWL01', 'ESWL03']);
    for (const e of entries) assert.ok(drivers[e.className], e.className);
  });

  for (const [type, dimmer] of [['ESWL01', false], ['ESWL03', false], ['ESWD16', true]] as const) {
    it(`${type} reports its capabilities`, () => {
      const d = new MockManager().device<VeSyncSwitch>(type);
      assert.ok(d instanceof (dimmer ? VeSyncDimmerSwitch : VeSyncWallSwitch));
      const caps = { timer: true, brightness: dimmer, indicatorLight: dimmer, backlightColor: dimmer };
      assert.deepEqual(d.capabilities, caps);
      for (const [k, v] of Object.entries(caps)) assert.equal(d.supports(k), v);
      assert.deepEqual([d.supportsDimmable, d.supportsIndicatorLight, d.supportsBacklightColor, d.supportsBacklight],
        [dimmer, dimmer, dimmer, false]);
      assert.deepEqual(snap(d), {
        deviceStatus: 'on', connectionStatus: 'online', activeTime: 0, timer: null, brightness: null, backlightStatus: null,
        indicatorStatus: null, backlightRgb: null, backlightHsv: null, backlightColor: null,
      });
    });
  }
});

describe('VeSyncSwitch base', () => {
  class Bare extends VeSyncSwitch {
    async getDetails() {}
    async toggleSwitch() { return false; }
  }
  it('refuses unimplemented commands and claims no capabilities', async () => {
    const m = new MockManager();
    const config = getDeviceConfigOfType('switch', 'ESWD16')!;
    const d = new Bare(normalizeDeviceDetails({ deviceType: 'ESWD16', cid: 'c' })!, m, { ...config, features: [...config.features, 'backlight'] });
    assert.equal(d.supportsBacklight, true);
    assert.deepEqual(d.capabilities, { timer: false, brightness: false, indicatorLight: false, backlightColor: false });
    await assertInvalid(m, d, [
      () => d.toggleIndicatorLight(), () => d.turnOnIndicatorLight(), () => d.turnOffIndicatorLight(),
      () => d.setBacklightStatus(true), () => d.turnOnRgbBacklight(), () => d.turnOffRgbBacklight(),
      () => d.setBacklightColor(1, 2, 3), () => d.setBrightness(10),
    ]);
  });
});

describe('VeSyncWallSwitch', () => {
  const make = (over: Json = {}) => load<VeSyncWallSwitch>('ESWL01', { ...WALL, ...over });

  it('reads details', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncWallSwitch>('ESWL01');
    m.reply(v1({ ...WALL, deviceStatus: 'off', connectionStatus: 'offline', activeTime: '30' }));
    await d.getDetails();
    assertSent(m, 'deviceDetail', {});
    assert.deepEqual([d.state.deviceStatus, d.state.connectionStatus, d.state.activeTime], ['off', 'offline', 30]);
  });

  it('ignores failed, malformed and mismatched polls', async () => {
    const { m, d } = await make();
    const { activeTime: _a, ...missing } = WALL;
    await assertPollIgnored(m, d, [
      REJECT, null, { traceId: '1', code: 0, msg: null }, { code: 0, result: WALL }, v1(null), v1({}), v1(missing), v1(DIMMER),
    ]);
  });

  it('switches power', async () => {
    const { m, d } = await make();
    assert.equal(await d.toggleSwitch(), true);
    assertSent(m, 'deviceStatus', { status: 'off', switchNo: 0 });
    assert.equal(d.isOn, false);
    assert.equal(await d.toggleSwitch(null), true);
    assert.equal(d.isOn, true);
    assert.equal(await d.turnOff(), true);
    assert.equal(await d.turnOn(), true);
    assertSent(m, 'deviceStatus', { status: 'on', switchNo: 0 });
  });

  it('handles rejection, transport errors and unsupported commands', async () => {
    const { m, d } = await make();
    await assertRejected(m, d, [() => d.turnOff()]);
    await assertInvalid(m, d, [() => d.setBrightness(10), () => d.turnOnIndicatorLight(), () => d.setBacklightColor(1, 2, 3)]);
    d.state.backlightColor = Color.fromRgb(1, 2, 3);
    assert.equal(d.state.backlightColor, null);
    m.reply(RATE_LIMIT);
    await assert.rejects(d.turnOff(), { name: 'VeSyncRateLimitError' });
    m.reply(OFFLINE);
    assert.equal(await d.turnOff(), false);
    assert.equal(d.isOnline, false);
  });
});

describe('VeSyncDimmerSwitch', () => {
  const make = (over: Json = {}) => load<VeSyncDimmerSwitch>('ESWD16', { ...DIMMER, ...over });

  it('reads details', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncDimmerSwitch>('ESWD16');
    m.reply(v1({ ...DIMMER, deviceStatus: 'off', connectionStatus: 'offline', rgbStatus: 'off' }));
    await d.getDetails();
    assertSent(m, 'deviceDetail', {});
    const s = d.state;
    assert.deepEqual([s.deviceStatus, s.connectionStatus, s.activeTime, s.brightness, s.backlightStatus, s.indicatorStatus],
      ['off', 'offline', 12, 70, 'off', 'on']);
    assert.deepEqual(s.backlightRgb, { red: 50, green: 100, blue: 225 });
    assert.deepEqual(s.backlightHsv, { hue: 222, saturation: 77, value: 88 });
  });

  it('applies defaults and drops an invalid color', async () => {
    const { activeTime: _a, timer: _t, schedule: _s, deviceImg: _i, ...minimal } = DIMMER;
    const { d } = await load<VeSyncDimmerSwitch>('ESWD16', { ...minimal, rgbValue: { red: 300, green: 0, blue: 0 } });
    assert.equal(d.state.activeTime, 0);
    assert.equal(d.state.backlightColor, null);
  });

  it('ignores failed and malformed polls', async () => {
    const { m, d } = await make();
    const { devicename: _n, ...missing } = DIMMER;
    await assertPollIgnored(m, d, [
      REJECT, null, { code: 0, result: DIMMER }, v1(missing), v1(WALL), v1({ ...DIMMER, rgbValue: null }),
      v1({ ...DIMMER, brightness: 'high' }),
    ]);
  });

  it('switches power', async () => {
    const { m, d } = await make();
    assert.equal(await d.toggleSwitch(), true);
    assertSent(m, 'dimmerPowerSwitchCtl', { status: 'off' });
    assert.equal(await d.toggleSwitch(), true);
    assertSent(m, 'dimmerPowerSwitchCtl', { status: 'on' });
    assert.equal(await d.toggleSwitch(false), true);
    assert.equal(d.isOn, false);
  });

  it('switches the indicator light', async () => {
    const { m, d } = await make();
    const steps: [() => Promise<boolean>, string][] = [
      [() => d.toggleIndicatorLight(), 'off'], [() => d.toggleIndicatorLight(), 'on'],
      [() => d.turnOffIndicatorLight(), 'off'], [() => d.turnOnIndicatorLight(), 'on'], [() => d.toggleIndicatorLight(false), 'off'],
    ];
    for (const [run, status] of steps) {
      assert.equal(await run(), true);
      assertSent(m, 'dimmerIndicatorLightCtl', { status });
      assert.equal(d.state.indicatorStatus, status);
    }
  });

  it('controls the backlight', async () => {
    const { m, d } = await make({ deviceStatus: 'off' });
    assert.equal(await d.turnOffRgbBacklight(), true);
    assertSent(m, 'dimmerRgbValueCtl', { status: 'off' });
    assert.deepEqual([d.state.backlightStatus, d.state.deviceStatus], ['off', 'off']);
    assert.deepEqual(d.state.backlightRgb, { red: 50, green: 100, blue: 225 });
    assert.equal(await d.turnOnRgbBacklight(), true);
    assertSent(m, 'dimmerRgbValueCtl', { status: 'on' });
    assert.equal(await d.setBacklightColor(255, 0, 10.9), true);
    assertSent(m, 'dimmerRgbValueCtl', { status: 'on', rgbValue: { red: 255, green: 0, blue: 10 } });
    assert.deepEqual(d.state.backlightRgb, { red: 255, green: 0, blue: 10 });
    assert.equal(await d.setBacklightStatus(false, 0, 255, 0), true);
    assertSent(m, 'dimmerRgbValueCtl', { status: 'off', rgbValue: { red: 0, green: 255, blue: 0 } });
    assert.equal(await d.setBacklightStatus(true, 5), true);
    assertSent(m, 'dimmerRgbValueCtl', { status: 'on' });
  });

  it('leaves the power state alone when controlling the backlight', async () => {
    for (const deviceStatus of ['off', 'on']) {
      const { m, d } = await make({ deviceStatus, connectionStatus: 'offline' });
      const steps: [() => Promise<boolean>, string][] = [
        [() => d.turnOffRgbBacklight(), 'off'], [() => d.turnOnRgbBacklight(), 'on'],
        [() => d.setBacklightStatus(false), 'off'], [() => d.setBacklightColor(255, 0, 0), 'on'],
        [() => d.setBacklightStatus(false, 0, 255, 0), 'off'],
      ];
      for (const [run, status] of steps) {
        assert.equal(await run(), true);
        assert.deepEqual([d.state.backlightStatus, d.state.deviceStatus, d.state.connectionStatus], [status, deviceStatus, 'online']);
      }
      // Commands that read the power state see the real one.
      assert.equal(await d.toggleSwitch(), true);
      assertSent(m, 'dimmerPowerSwitchCtl', { status: deviceStatus === 'off' ? 'on' : 'off' });
    }
  });

  it('sends brightness as a string', async () => {
    const { m, d } = await make({ deviceStatus: 'off' });
    for (const [input, wire, stored] of [[0, '0', 0], [100, '100', 100], [50.5, '50.5', 50.5], ['40', '40', 40]] as [any, string, number][]) {
      assert.equal(await d.setBrightness(input), true);
      assertSent(m, 'dimmerBrightnessCtl', { brightness: wire });
      assert.equal(d.state.brightness, stored);
      assert.equal(d.isOn, true);
    }
  });

  it('handles invalid input and rejection', async () => {
    const { m, d } = await make();
    const bad: any[] = [-1, 101, NaN, Infinity, 'abc', null, true];
    await assertInvalid(m, d, [
      ...bad.map((v) => () => d.setBrightness(v)),
      () => d.setBacklightColor(256, 0, 0), () => d.setBacklightColor(0, -1, 0), () => d.setBacklightStatus(true, 0, 0, NaN),
    ]);
    await assertRejected(m, d, [
      () => d.turnOff(), () => d.turnOffIndicatorLight(), () => d.turnOffRgbBacklight(),
      () => d.setBacklightColor(1, 2, 3), () => d.setBrightness(10),
    ]);
  });
});

describe('switch timers', () => {
  const A = { timerID: '77', counterTime: '600', action: 'off', status: '1', resetTime: '500', uuid: 'u' };
  const B = { timerID: '77', counterTimer: '600', action: 'off', status: '1', resetTime: '500' };
  const cases: [string, Json, Json, Json, Json][] = [
    ['ESWL01', WALL, B, A, {}],
    ['ESWD16', DIMMER, A, B, { status: '1' }],
  ];

  for (const [type, details, item, other, more] of cases) {
    describe(type, () => {
      it('sets, reads and clears a timer', async () => {
        const { m, d } = await load(type, details);
        m.reply(v1({ timerID: '77' }));
        assert.equal(await d.setTimer(600), true);
        assertSent(m, 'timer/addTimer', { action: 'off', counterTime: '600', ...more }, 'addTimer');
        assert.deepEqual(d.state.timer!.toJSON(), { id: 77, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });

        m.reply(v1({ timers: [{ ...item, timerID: '78', action: 'on' }, item] }));
        assert.equal(await d.getTimer(), null);
        assertSent(m, 'timer/getTimers', {}, 'getTimers');
        assert.deepEqual([d.state.timer!.id, d.state.timer!.action], [78, 'on']);

        assert.equal(await d.clearTimer(), true);
        assertSent(m, 'timer/deleteTimer', { timerId: '78', ...more }, 'deleteTimer');
        assert.equal(d.state.timer, null);
      });

      it('reads a single timer object', async () => {
        const { m, d } = await load(type, details);
        m.reply(v1({ timers: { timerId: '77', ...item, uuid: 'u' } }));
        assert.equal(await d.getTimer(), null);
        assert.deepEqual(d.state.timer!.toJSON(), { id: 77, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });
        assert.equal(await d.clearTimer(), true);
        assertSent(m, 'timer/deleteTimer', { timerId: '77', ...more }, 'deleteTimer');
      });

      it('defaults the action to on while off and stores whole seconds', async () => {
        const { m, d } = await load(type, { ...details, deviceStatus: 'off' });
        m.reply(v1({ timerID: 5 }), v1({ timerID: '6' }));
        await d.setTimer(60.5);
        assert.equal(m.last.body!.counterTime, '60.5');
        assert.deepEqual([d.state.timer!.action, d.state.timer!.timerDuration], ['on', 60]);
        await d.setTimer(60, 'off');
        assert.equal(d.state.timer!.action, 'off');
      });

      it('handles invalid input and rejection', async () => {
        const { m, d } = await load(type, details);
        await assertInvalid(m, d, [
          () => d.setTimer(60, 'toggle'), () => d.setTimer(NaN), () => d.setTimer('60' as any), () => d.clearTimer(),
        ]);
        await assertRejected(m, d, [() => d.setTimer(60)]);
        await assertRejected(m, d, [() => d.setTimer(60)], null);
        await assertRejected(m, d, [() => d.setTimer(60)], v1({}));
        await assertRejected(m, d, [() => d.setTimer(60)], v1({ timerID: 'abc' }));
        assert.equal(d.lastResponse!.name, 'INVALID_RESPONSE');
        d.state.timer = new Timer({ timerDuration: 100, action: 'on', id: 9 });
        await assertRejected(m, d, [() => d.clearTimer()]);
      });

      it('keeps the known timer when a read yields nothing usable', async () => {
        const { m, d } = await load(type, details);
        d.state.timer = new Timer({ timerDuration: 100, action: 'on', id: 9 });
        const lists = [[], null, undefined, [{}], {}, other, [other], [{ ...item, timerID: 'abc' }], { ...item, timerID: 'abc' }];
        for (const reply of [REJECT, null, ...lists.map((timers) => v1({ timers }))]) {
          m.reply(reply);
          assert.equal(await d.getTimer(), null);
          assert.equal(d.state.timer!.id, 9);
        }
      });
    });
  }

  it('reads a single object with both keys as counterTimer', async () => {
    const { m, d } = await load('ESWL01', WALL);
    m.reply(v1({ timers: { ...B, counterTime: '500', uuid: 'u' } }));
    assert.equal((await d.refreshTimer())?.timerDuration, 600);
  });
});
