import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { Color } from '../../src/core/colors';
import { DEVICE_MAP, getDeviceConfigOfType } from '../../src/core/deviceMap';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import {
  BulbState, VeSyncBulb, VeSyncBulbESL100, VeSyncBulbESL100CW, VeSyncBulbESL100MC, VeSyncBulbValcenoA19MC, drivers,
} from '../../src/devices/bulb';
import { MockManager, v1, v2 } from '../helpers/mock';

const V1 = '/cloud/v1/deviceManaged/';
const V2 = '/cloud/v2/deviceManaged/bypassV2';
const REJECT = { traceId: '1', code: -11004000, msg: 'error', result: null };
const OFFLINE = { traceId: '1', code: -11300030, msg: 'device offline', result: null };
const RATE_LIMIT = { traceId: '1', code: -16906000, msg: 'request too frequent', result: null };
const BAD_PERCENTS: any[] = [-1, 100.5, 101, NaN, Infinity, 'abc', true, {}];
const BAD_RGB: [number, number, number][] = [[256, 0, 0], [0, -1, 0], [0, 0, NaN]];
const BAD_HSV: [number, number, number][] = [[361, 50, 50], [-1, 50, 50], [10, 101, 50], [10, 50, -1]];

const ESL100 = { deviceName: 'Dimmable', name: 'Dimmable', brightNess: '60', deviceStatus: 'on', activeTime: 5, connectionStatus: 'online' };
const CW = { action: 'on', brightness: 60, colorTempe: 50 };
const MC = { action: 'on', brightness: 100, colorMode: 'color', speed: 0, red: 50, green: 100, blue: 225 };
const VAL = { enabled: 'on', colorMode: 'hsv', brightness: 60, colorTemp: 50, hue: 5000, saturation: 5000, value: 80 };
const VAL_EMPTY = { force: 0, brightness: '', colorTemp: '', colorMode: '', hue: '', saturation: '', value: '' };

const ENVELOPE = ['acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule', 'debugMode', 'method', 'phoneBrand',
  'phoneOS', 'traceId', 'timeZone', 'token', 'userCountryCode', 'deviceId', 'configModel', 'uuid'];
const extra = (m: MockManager): Json => Object.fromEntries(Object.entries(m.last.body!).filter(([k]) => !ENVELOPE.includes(k)));
const snap = (d: VeSyncBulb): Json => {
  const { lastUpdateTs: _ts, ...rest } = JSON.parse(JSON.stringify(d.state));
  return rest;
};

async function load<T extends VeSyncBulb>(type: string, details: Json, ok: Json = v1()): Promise<{ m: MockManager; d: T }> {
  const m = new MockManager();
  m.fallback = ok;
  const d = m.device<T>(type);
  m.reply(details);
  assert.equal(await d.update(), true);
  m.calls = [];
  return { m, d };
}

/** Each command is refused by the device and leaves state alone. */
async function assertRejected(m: MockManager, d: VeSyncBulb, commands: (() => Promise<boolean>)[], reply: Json | null = REJECT) {
  for (const [i, run] of commands.entries()) {
    const before = snap(d);
    m.calls = [];
    m.reply(reply);
    assert.equal(await run(), false, `command ${i}`);
    assert.equal(m.calls.length, 1, `command ${i} sent`);
    assert.deepEqual(snap(d), before, `command ${i} state`);
  }
}

async function assertInvalid(m: MockManager, d: VeSyncBulb, commands: (() => Promise<boolean>)[]) {
  for (const [i, run] of commands.entries()) {
    const before = snap(d);
    m.calls = [];
    assert.equal(await run(), false, `command ${i}`);
    assert.equal(m.calls.length, 0, `command ${i} not sent`);
    assert.deepEqual(snap(d), before, `command ${i} state`);
  }
}

const realNow = clock.now;
beforeEach(() => { clock.now = () => 1_800_000_000; });
afterEach(() => { clock.now = realNow; });

describe('bulb registry and capabilities', () => {
  const table: [string, abstract new (...args: any[]) => VeSyncBulb, Json][] = [
    ['ESL100', VeSyncBulbESL100, { timer: true, brightness: true, colorTemp: false, color: false }],
    ['ESL100CW', VeSyncBulbESL100CW, { timer: true, brightness: true, colorTemp: true, color: false }],
    ['ESL100MC', VeSyncBulbESL100MC, { timer: false, brightness: true, colorTemp: false, color: true }],
    ['XYD0001', VeSyncBulbValcenoA19MC, { timer: false, brightness: true, colorTemp: true, color: true }],
  ];
  it('has a driver for every bulb in the device map', () => {
    const entries = DEVICE_MAP.filter((e) => e.productType === 'bulb');
    assert.deepEqual(entries.map((e) => e.setupEntry).sort(), table.map(([t]) => t).sort());
    for (const e of entries) assert.ok(drivers[e.className], e.className);
  });
  for (const [type, cls, caps] of table) {
    it(`${type} reports its capabilities`, () => {
      const d = new MockManager().device<VeSyncBulb>(type);
      assert.ok(d instanceof cls);
      assert.deepEqual(d.capabilities, caps);
      for (const [k, v] of Object.entries(caps)) assert.equal(d.supports(k), v);
      assert.equal(d.supportsBrightness, caps.brightness);
      assert.equal(d.supportsColorTemp, caps.colorTemp);
      assert.equal(d.supportsMulticolor, caps.color);
      assert.deepEqual(d.state.colorModes, caps.color ? ['white', 'color'] : ['white']);
    });
  }
});

describe('VeSyncBulb base', () => {
  class Bare extends VeSyncBulb {
    async getDetails() {}
    async toggleSwitch() { return false; }
  }
  const details = normalizeDeviceDetails({ deviceType: 'XYD0001', cid: 'c' })!;
  const config = getDeviceConfigOfType('bulb', 'XYD0001')!;

  it('refuses every unimplemented command and claims no capabilities', async () => {
    const m = new MockManager();
    const d = new Bare(details, m, config);
    assert.equal(d.supportsBrightness, true);
    assert.deepEqual(d.capabilities, { timer: false, brightness: false, colorTemp: false, color: false });
    await assertInvalid(m, d, [
      () => d.setHsv(1, 2, 3), () => d.setRgb(1, 2, 3), () => d.setBrightness(5), () => d.setLevel(5),
      () => d.setColorTemp(5), () => d.setWhiteMode(), () => d.setColorMode('white'),
    ]);
  });

  it('keeps color, hsv and rgb in step', () => {
    const s = new BulbState(details, config);
    assert.deepEqual([s.color, s.hsv, s.rgb], [null, null, null]);
    s.rgb = { red: 255, green: 0, blue: 0 };
    assert.deepEqual(s.hsv, { hue: 0, saturation: 100, value: 100 });
    s.hsv = { hue: 120, saturation: 50, value: 80 };
    assert.deepEqual(s.rgb, { red: 102, green: 204, blue: 102 });
    s.hsv = null;
    assert.equal(s.color, null);
    s.color = Color.fromRgb(1, 2, 3);
    assert.deepEqual(s.rgb, { red: 1, green: 2, blue: 3 });
    s.rgb = null;
    assert.equal(s.color, null);
  });

  it('validates stored brightness and color temperature', () => {
    const s = new BulbState(details, config);
    assert.equal(s.colorTempKelvin, null);
    s.brightness = 0;
    assert.equal(s.brightness, 0);
    s.brightness = 101;
    assert.equal(s.brightness, null);
    s.colorTemp = 0;
    assert.equal(s.colorTempKelvin, 2700);
    s.colorTemp = 100;
    assert.equal(s.colorTempKelvin, 6500);
    s.colorTemp = 150;
    assert.equal(s.colorTemp, 100);
  });

  it('ignores values for features the bulb lacks', () => {
    const s = new BulbState(details, { ...config, features: [] });
    s.brightness = 50;
    s.colorTemp = 50;
    assert.deepEqual([s.brightness, s.colorTemp, s.colorTempKelvin], [null, null, null]);
  });

  it('converts colors like pyvesync', () => {
    const rgbCases: [number[], number[]][] = [
      [[50, 100, 225], [222, 77, 88]], [[10, 120, 240], [211, 95, 94]], [[200, 30, 90], [338, 85, 78]],
      [[128, 128, 128], [0, 0, 50]], [[0, 0, 0], [0, 0, 0]],
    ];
    for (const [[r, g, b], want] of rgbCases) assert.deepEqual(Object.values(Color.fromRgb(r, g, b)!.hsv), want);
    const hsvCases: [number[], number[]][] = [
      [[200, 50, 100], [128, 212, 255]], [[300, 100, 50], [128, 0, 128]], [[360, 100, 100], [255, 0, 0]],
    ];
    for (const [[h, s, v], want] of hsvCases) assert.deepEqual(Object.values(Color.fromHsv(h, s, v)!.rgb), want);
  });
});

describe('VeSyncBulbESL100', () => {
  const make = (over: Json = {}) => load<VeSyncBulbESL100>('ESL100', v1({ ...ESL100, ...over }));

  it('reads details', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncBulbESL100>('ESL100');
    m.reply(v1({ ...ESL100, deviceStatus: 'off', connectionStatus: 'offline' }));
    await d.getDetails();
    assert.equal(m.last.path, `${V1}deviceDetail`);
    assert.equal(m.last.body!.method, 'deviceDetail');
    assert.equal(m.last.body!.uuid, 'UUID');
    assert.deepEqual([d.state.brightness, d.state.deviceStatus, d.state.connectionStatus], [60, 'off', 'offline']);
  });

  it('applies defaults to partial details', async () => {
    const { m, d } = await make();
    m.reply(v1({ deviceName: null, name: null, brightNess: null, activeTime: null }));
    await d.getDetails();
    assert.deepEqual([d.state.brightness, d.state.deviceStatus, d.state.connectionStatus], [0, 'off', 'offline']);
    m.reply(v1({ ...ESL100, brightNess: 250 }));
    await d.getDetails();
    assert.equal(d.state.brightness, null);
  });

  it('goes offline on a failed or malformed poll', async () => {
    const { name: _n, ...missing } = ESL100;
    for (const reply of [REJECT, null, { code: 0 }, v1(missing), v1({ ...ESL100, brightNess: 'x' })]) {
      const { m, d } = await make();
      m.reply(reply);
      assert.equal(await d.update(), false);
      assert.equal(d.state.connectionStatus, 'offline');
      assert.equal(d.state.brightness, 60);
    }
  });

  it('switches power', async () => {
    const { m, d } = await make();
    assert.equal(await d.toggleSwitch(), true);
    assert.equal(m.last.path, `${V1}smartBulbPowerSwitchCtl`);
    assert.deepEqual(extra(m), { status: 'off' });
    assert.equal(d.isOn, false);
    assert.equal(await d.toggleSwitch(null), true);
    assert.equal(d.isOn, true);
    assert.equal(await d.turnOff(), true);
    d.state.deviceStatus = 'unknown';
    await d.toggleSwitch();
    assert.equal(d.isOn, true);
  });

  it('sets brightness as an integer', async () => {
    const { m, d } = await make({ deviceStatus: 'off' });
    assert.equal(await d.setBrightness(60), true);
    assert.equal(m.last.path, `${V1}smartBulbBrightnessCtl`);
    assert.deepEqual(extra(m), { brightNess: 60, status: 'on' });
    assert.equal(d.isOn, true);
    for (const [input, want] of [[0, 0], [100, 100], [42.9, 42], [1, 1], ['30', 30]] as [any, number][]) {
      assert.equal(await d.setBrightness(input), true);
      assert.equal(m.last.body!.brightNess, want);
      assert.equal(d.state.brightness, want);
    }
    assert.equal(await d.setLevel(20), true);
    assert.equal(m.last.body!.brightNess, 20);
  });

  it('skips only a brightness that is already set', async () => {
    const { m, d } = await make({ brightNess: 1 });
    assert.equal(await d.setBrightness(1), true);
    assert.equal(m.calls.length, 0);
    await d.setBrightness(50);
    assert.equal(await d.setBrightness(1), true);
    assert.equal(m.calls.length, 2);
    assert.equal(d.state.brightness, 1);
  });

  it('handles invalid input, rejection and transport errors', async () => {
    const { m, d } = await make();
    await assertInvalid(m, d, [...BAD_PERCENTS, null].map((v) => () => d.setBrightness(v)));
    await assertInvalid(m, d, [() => d.setHsv(1, 1, 1), () => d.setRgb(1, 1, 1), () => d.setColorTemp(5), () => d.setWhiteMode()]);
    await assertRejected(m, d, [() => d.turnOff(), () => d.setBrightness(10)]);
    m.reply(RATE_LIMIT);
    await assert.rejects(d.turnOff(), { name: 'VeSyncRateLimitError' });
    m.reply(OFFLINE);
    assert.equal(await d.turnOff(), false);
    assert.equal(d.isOnline, false);
  });

  it('refuses brightness when the model is not dimmable', async () => {
    const m = new MockManager();
    const config = { ...getDeviceConfigOfType('bulb', 'ESL100')!, features: [] };
    const d = new VeSyncBulbESL100(normalizeDeviceDetails({ deviceType: 'ESL100', cid: 'c' })!, m, config);
    assert.equal(d.capabilities.brightness, false);
    await assertInvalid(m, d, [() => d.setBrightness(10)]);
  });
});

describe('VeSyncBulbESL100CW', () => {
  const make = (over: Json = {}) => load<VeSyncBulbESL100CW>('ESL100CW', v1({ light: { ...CW, ...over } }));
  const light = (m: MockManager) => m.last.body!.jsonCmd.light;

  it('reads details', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncBulbESL100CW>('ESL100CW', { connectionStatus: 'offline' });
    m.reply(v1({ light: { ...CW, action: 'off' } }));
    await d.getDetails();
    assert.equal(m.last.path, `${V1}bypass`);
    assert.deepEqual(extra(m), { jsonCmd: { getLightStatus: 'get' } });
    assert.deepEqual([d.state.deviceStatus, d.state.connectionStatus, d.state.brightness, d.state.colorTemp, d.state.colorTempKelvin],
      ['off', 'online', 60, 50, 4600]);
  });

  it('applies defaults to partial details', async () => {
    const { m, d } = await make({ action: 'off' });
    m.reply(v1({ light: { brightness: null } }));
    await d.getDetails();
    assert.deepEqual([d.state.deviceStatus, d.state.brightness, d.state.colorTemp], ['on', null, 0]);
    m.reply(v1({ light: { ...CW, colorTempe: 400 } }));
    await d.getDetails();
    assert.equal(d.state.colorTemp, 0);
  });

  it('goes offline on a failed or malformed poll', async () => {
    for (const reply of [REJECT, v1({}), v1({ light: { action: 'on' } }), v1({ light: { ...CW, colorTempe: null } })]) {
      const { m, d } = await make();
      m.reply(reply);
      assert.equal(await d.update(), false);
      assert.equal(d.state.connectionStatus, 'offline');
      assert.equal(d.state.colorTemp, 50);
    }
  });

  it('switches power', async () => {
    const { m, d } = await make();
    assert.equal(await d.toggleSwitch(), true);
    assert.deepEqual(extra(m), { jsonCmd: { light: { action: 'off' } } });
    assert.equal(await d.toggleSwitch(), true);
    assert.equal(d.isOn, true);
    assert.equal(await d.toggleSwitch(false), true);
    assert.equal(d.isOn, false);
  });

  it('sets brightness and color temperature together', async () => {
    const { m, d } = await make();
    assert.equal(await d.setBrightness(0), true);
    assert.deepEqual(light(m), { colorTempe: 50, brightness: 0, action: 'on' });
    assert.equal(await d.setColorTemp(100), true);
    assert.deepEqual(light(m), { colorTempe: 100, brightness: 0, action: 'on' });
    assert.equal(await d.setStatus(100, 0), true);
    assert.deepEqual([d.state.brightness, d.state.colorTemp], [100, 0]);
    assert.equal(await d.setLevel(33.7), true);
    assert.equal(d.state.brightness, 33);
    assert.equal(await d.setColorTemp(20.5), true);
    assert.equal(light(m).colorTempe, 20);
    assert.equal(d.state.colorTemp, 20.5);
  });

  it('skips redundant changes only while on', async () => {
    const { m, d } = await make();
    assert.equal(await d.setStatus(), true);
    assert.equal(await d.setStatus(60, 50), true);
    assert.equal(m.calls.length, 0);
    d.state.deviceStatus = 'off';
    assert.equal(await d.setStatus(null, null), true);
    assert.equal(m.calls.length, 1);
    assert.equal(d.isOn, true);
  });

  it('defaults unknown values to 100', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncBulbESL100CW>('ESL100CW');
    assert.equal(await d.setStatus(), true);
    assert.deepEqual(light(m), { colorTempe: 100, brightness: 100, action: 'on' });
  });

  it('handles invalid input and rejection', async () => {
    const { m, d } = await make();
    await assertInvalid(m, d, BAD_PERCENTS.flatMap((v) => [() => d.setBrightness(v), () => d.setColorTemp(v), () => d.setStatus(10, v)]));
    await assertRejected(m, d, [() => d.turnOff(), () => d.setBrightness(10), () => d.setColorTemp(10), () => d.setStatus(10, 10)]);
  });
});

describe('bulb timers', () => {
  const A = { timerID: '77', counterTime: '600', action: 'off', status: '1', resetTime: '500', uuid: 'u' };
  const B = { timerID: '77', counterTimer: '600', action: 'off', status: '1', resetTime: '500' };
  const cases: [string, Json, Json][] = [['ESL100', v1(ESL100), B], ['ESL100CW', v1({ light: CW }), A]];

  for (const [type, details, item] of cases) {
    describe(type, () => {
      it('sets, reads and clears a timer', async () => {
        const { m, d } = await load(type, details);
        m.reply(v1({ timerID: '77' }));
        assert.equal(await d.setTimer(600), true);
        assert.equal(m.last.path, `${V1}timer/addTimer`);
        assert.equal(m.last.body!.method, 'addTimer');
        assert.deepEqual(extra(m), { action: 'off', counterTime: '600', status: '1' });
        assert.deepEqual(d.state.timer!.toJSON(), { id: 77, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });

        m.reply(v1({ timers: [{ ...item, timerID: '78', action: 'on' }, item] }));
        assert.equal(await d.getTimer(), null);
        assert.equal(m.last.path, `${V1}timer/getTimers`);
        assert.equal(m.last.body!.method, 'getTimers');
        assert.deepEqual(extra(m), {});
        assert.deepEqual([d.state.timer!.id, d.state.timer!.action], [78, 'on']);

        assert.equal(await d.clearTimer(), true);
        assert.equal(m.last.path, `${V1}timer/deleteTimer`);
        assert.equal(m.last.body!.method, 'deleteTimer');
        assert.deepEqual(extra(m), { timerId: '78', status: '1' });
        assert.equal(d.state.timer, null);
      });

      it('reads a single timer object', async () => {
        const { m, d } = await load(type, details);
        m.reply(v1({ timers: item }));
        assert.equal(await d.getTimer(), null);
        assert.deepEqual(d.state.timer!.toJSON(), { id: 77, timerDuration: 600, action: 'off', timeRemaining: 600, status: 'active' });
      });

      it('defaults the action to on while off', async () => {
        const { m, d } = await load(type, details);
        d.state.deviceStatus = 'off';
        m.reply(v1({ timerID: 5 }), v1({ timerID: '6' }));
        await d.setTimer(60);
        assert.equal(d.state.timer!.action, 'on');
        await d.setTimer(60, 'off');
        assert.equal(d.state.timer!.action, 'off');
      });

      it('handles invalid input and rejection', async () => {
        const { m, d } = await load(type, details);
        await assertInvalid(m, d, [
          () => d.setTimer(60, 'toggle'), () => d.setTimer(NaN), () => d.setTimer('60' as any), () => d.clearTimer(),
        ]);
        await assertRejected(m, d, [() => d.setTimer(60)]);
        await assertRejected(m, d, [() => d.setTimer(60)], v1({}));
        await assertRejected(m, d, [() => d.setTimer(60)], v1({ timerID: 'abc' }));
        assert.equal(d.lastResponse!.name, 'INVALID_RESPONSE');
        d.state.timer = new Timer({ timerDuration: 100, action: 'on', id: 9 });
        await assertRejected(m, d, [() => d.clearTimer()]);
        for (const reply of [REJECT, null, v1({ timers: [{ ...item, timerID: 'abc' }] }), v1({ timers: { ...item, timerID: 'abc' } })]) {
          m.reply(reply);
          assert.equal(await d.getTimer(), null);
          assert.equal(d.state.timer!.id, 9);
        }
      });

      it('handles an empty timer list', async () => {
        for (const timers of [[], null, undefined, [{}], {}, { timerID: '77' }, 'x']) {
          const { m, d } = await load(type, details);
          d.state.timer = new Timer({ timerDuration: 100, action: 'on', id: 9 });
          m.reply(v1({ timers }));
          await d.getTimer();
          assert.equal(d.state.timer?.id ?? null, type === 'ESL100' ? null : 9);
        }
      });
    });
  }

  it('accepts either timer shape on ESL100 and only counterTime on ESL100CW', async () => {
    const a = await load('ESL100', v1(ESL100));
    a.m.reply(v1({ timers: [A] }));
    await a.d.getTimer();
    assert.equal(a.d.state.timer!.timerDuration, 600);
    const b = await load('ESL100CW', v1({ light: CW }));
    b.m.reply(v1({ timers: [B] }));
    await b.d.getTimer();
    assert.equal(b.d.state.timer, null);
  });

  it('keeps and cancels an ESL100 timer in the captured response shape', async () => {
    // Recorded from a real ESL100 in pyvesync.log (pyvesync commit a81423a).
    const captured = { timerId: '1001', timerID: '1001', counterTimer: '3590', action: 'on', status: '1', uuid: 'u', resetTime: '3600' };
    const { m, d } = await load('ESL100', v1({ ...ESL100, deviceStatus: 'off' }));
    m.reply(v1({ timerID: '1001', conflictAwayIds: [], conflictScheduleIds: [], conflictTimerIds: [] }));
    assert.equal(await d.setTimer(3600), true);
    m.reply(v1({ timers: captured }));
    assert.deepEqual((await d.refreshTimer())?.toJSON(), { id: 1001, timerDuration: 3590, action: 'on', timeRemaining: 3590, status: 'active' });
    m.reply(v1(null));
    assert.equal(await d.clearTimer(), true);
    assert.equal(m.last.path, `${V1}timer/deleteTimer`);
    assert.deepEqual(extra(m), { timerId: '1001', status: '1' });

    // A timer set elsewhere, then gone.
    m.reply(v1({ timers: { ...captured, counterTime: '3590' } }), v1({ timers: null }));
    assert.equal((await d.refreshTimer())?.id, 1001);
    assert.equal(await d.refreshTimer(), null);
  });
});

describe('VeSyncBulbESL100MC', () => {
  const make = (over: Json = {}) => load<VeSyncBulbESL100MC>('ESL100MC', v2({ ...MC, ...over }), v2());
  const colorCmd = (red: number, green: number, blue: number) =>
    ({ action: 'on', speed: 0, brightness: 100, red, green, blue, colorMode: 'color' });
  const whiteCmd = (brightness: number) => ({ action: 'on', speed: 0, brightness, red: 0, green: 0, blue: 0, colorMode: 'white' });

  it('reads details including power', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncBulbESL100MC>('ESL100MC');
    m.reply(v2({ ...MC, action: 'off', brightness: 40 }));
    await d.getDetails();
    assert.equal(m.last.path, V2);
    assert.deepEqual(m.payload, { data: {}, method: 'getLightStatus', source: 'APP' });
    assert.deepEqual([d.state.deviceStatus, d.state.brightness, d.state.colorMode], ['off', 40, 'color']);
    assert.deepEqual(d.state.rgb, { red: 50, green: 100, blue: 225 });
    assert.deepEqual(d.state.hsv, { hue: 222, saturation: 77, value: 88 });
    m.reply(v2(MC));
    await d.getDetails();
    assert.equal(d.isOn, true);
    m.reply(v2({ ...MC, action: 'blink' }));
    await d.getDetails();
    assert.equal(d.state.deviceStatus, 'on');
  });

  it('applies defaults and drops invalid readings', async () => {
    const { m, d } = await make();
    m.reply(v2({ action: 'on', colorMode: 'white' }));
    await d.getDetails();
    assert.equal(d.state.brightness, 0);
    assert.deepEqual(d.state.rgb, { red: 0, green: 0, blue: 0 });
    m.reply(v2({ ...MC, red: 300, brightness: 200 }));
    await d.getDetails();
    assert.deepEqual([d.state.color, d.state.brightness], [null, null]);
  });

  it('keeps state on a failed or malformed poll', async () => {
    const { action: _a, ...missing } = MC;
    for (const reply of [REJECT, v2(MC, 11000000), { code: 0 }, v2(missing)]) {
      const { m, d } = await make();
      const before = snap(d);
      m.reply(reply);
      assert.equal(await d.update(), false);
      assert.deepEqual(snap(d), before);
    }
  });

  it('switches power', async () => {
    const { m, d } = await make();
    assert.equal(await d.toggleSwitch(), true);
    assert.deepEqual(m.payload, { data: { id: 0, enabled: false }, method: 'setSwitch', source: 'APP' });
    assert.equal(await d.toggleSwitch(), true);
    assert.equal(d.isOn, true);
    assert.equal(await d.turnOff(), true);
    assert.equal(d.isOn, false);
  });

  it('sends a new color while on and skips only an identical one', async () => {
    const { m, d } = await make();
    assert.equal(await d.setRgb(50, 100, 225), true);
    assert.equal(m.calls.length, 0);
    assert.equal(await d.setRgb(50, 100, 224.9), true);
    assert.equal(m.payload.method, 'setLightStatus');
    assert.deepEqual(m.payload.data, colorCmd(50, 100, 224));
    assert.equal(await d.setHsv(120, 50, 80), true);
    assert.deepEqual(m.payload.data, colorCmd(102, 204, 102));
    assert.equal(await d.setStatus(30, 0, 255, 0), true);
    assert.deepEqual(m.payload.data, colorCmd(0, 255, 0));
    assert.equal(d.state.brightness, 100);
    await d.turnOff();
    assert.equal(await d.setRgb(0, 255, 0), true);
    assert.equal(m.calls.length, 5);
    assert.equal(d.isOn, true);
  });

  it('switches between white and color even when values match', async () => {
    const { m, d } = await make();
    assert.equal(await d.setWhiteMode(), true);
    assert.deepEqual(m.payload.data, whiteCmd(100));
    assert.equal(d.state.colorMode, 'white');
    assert.equal(await d.setWhiteMode(), true);
    assert.equal(m.calls.length, 1);
    assert.equal(await d.setRgb(50, 100, 225), true);
    assert.deepEqual(m.payload.data, colorCmd(50, 100, 225));
    assert.equal(d.state.colorMode, 'color');
  });

  it('sets white brightness', async () => {
    const { m, d } = await make();
    for (const [input, want] of [[0, 0], [100, 100], [55.5, 55]]) {
      assert.equal(await d.setBrightness(input), true);
      assert.deepEqual(m.payload.data, whiteCmd(want));
      assert.deepEqual([d.state.brightness, d.state.colorMode], [want, 'white']);
    }
    assert.equal(await d.setStatus(20, 255), true);
    assert.deepEqual(m.payload.data, whiteCmd(20));
  });

  it('handles invalid input and rejection', async () => {
    const { m, d } = await make();
    await assertInvalid(m, d, [
      ...BAD_PERCENTS.flatMap((v) => [() => d.setBrightness(v), () => d.setLevel(v)]),
      ...BAD_RGB.flatMap((c) => [() => d.setRgb(...c), () => d.setStatus(50, ...c)]),
      ...BAD_HSV.map((c) => () => d.setHsv(...c)),
      () => d.setStatus(), () => d.setStatus(null, 10, 10), () => d.setColorTemp(10), () => d.setColorMode('white'),
    ]);
    const commands = [() => d.turnOff(), () => d.setBrightness(10), () => d.setRgb(1, 2, 3), () => d.setHsv(10, 20, 30),
      () => d.setWhiteMode(), () => d.setLevel(20)];
    await assertRejected(m, d, commands);
    await assertRejected(m, d, commands, v2({}, 11000000));
  });

  describe('setLevel', () => {
    it('dims through the HSV value in color mode', async () => {
      const { m, d } = await make({ red: 255, green: 0, blue: 0 });
      assert.equal(await d.setLevel(40), true);
      assert.deepEqual(m.payload.data, colorCmd(102, 0, 0));
      assert.equal(d.state.colorMode, 'color');
      assert.deepEqual(d.state.hsv, { hue: 0, saturation: 100, value: 40 });
      assert.equal(await d.setLevel(40.6), true);
      assert.equal(m.calls.length, 1);
      assert.equal(await d.setLevel(100), true);
      assert.deepEqual(m.payload.data, colorCmd(255, 0, 0));
    });

    it('does not drift over repeated changes', async () => {
      const { m, d } = await make({ red: 255, green: 97, blue: 31 });
      for (const level of [3, 0, 17, 1, 100]) assert.equal(await d.setLevel(level), true);
      assert.deepEqual(m.payload.data, colorCmd(255, 97, 31));
      await d.setRgb(0, 0, 255);
      await d.setLevel(20);
      assert.deepEqual(m.payload.data, colorCmd(0, 0, 51));
    });

    it('turns the bulb on and brightens black as neutral white', async () => {
      const { m, d } = await make({ action: 'off', red: 0, green: 0, blue: 0 });
      assert.equal(await d.setLevel(60), true);
      assert.deepEqual(m.payload.data, colorCmd(153, 153, 153));
      assert.equal(d.isOn, true);
    });

    it('falls back to setBrightness outside color mode', async () => {
      const white = await make({ colorMode: 'white' });
      assert.equal(await white.d.setLevel(30), true);
      assert.deepEqual(white.m.payload.data, whiteCmd(30));
      const unknown = await make({ red: 999 });
      assert.equal(await unknown.d.setLevel(30), true);
      assert.deepEqual(unknown.m.payload.data, whiteCmd(30));
    });

    it('level reports the value setLevel controls', async () => {
      assert.equal(new MockManager().device<VeSyncBulb>('ESL100MC').level, null);
      const { m, d } = await make({ red: 255, green: 97, blue: 31, brightness: 70 });
      assert.deepEqual([d.level, d.state.brightness], [100, 70]);
      for (let level = 0; level <= 100; level++) {
        assert.equal(await d.setLevel(level), true);
        assert.equal(d.level, level);
      }
      await d.setBrightness(25);
      assert.deepEqual([d.state.colorMode, d.level], ['white', 25]);
      await d.setLevel(35);
      assert.equal(d.level, 35);
      m.reply(v2({ ...MC, red: 999, brightness: 45 }));
      await d.getDetails();
      assert.deepEqual([d.state.colorMode, d.level], ['color', 45]);
    });
  });
});

describe('bulb level', () => {
  it('is the brightness on bulbs whose setLevel uses setBrightness', async () => {
    const cases: [string, Json, (level: number) => Json][] = [
      ['ESL100', v1(ESL100), () => v1()],
      ['ESL100CW', v1({ light: CW }), () => v1()],
      ['XYD0001', v2(VAL), (brightness) => v2({ ...VAL, brightness })],
    ];
    for (const [type, details, reply] of cases) {
      assert.equal(new MockManager().device<VeSyncBulb>(type).level, null, type);
      const { m, d } = await load(type, details);
      assert.equal(d.level, 60, type);
      for (const level of [0, 35, 100]) {
        m.reply(reply(level));
        assert.equal(await d.setLevel(level), true);
        assert.equal(d.level, level, type);
      }
      m.reply(REJECT);
      assert.equal(await d.setLevel(10), false);
      assert.equal(d.level, 100, type);
    }
  });
});

describe('VeSyncBulbValcenoA19MC', () => {
  const make = (over: Json = {}) => load<VeSyncBulbValcenoA19MC>('XYD0001', v2({ ...VAL, ...over }), v2(VAL));

  it('reads details with its own envelope', async () => {
    const m = new MockManager();
    const d = m.device<VeSyncBulbValcenoA19MC>('XYD0001', { deviceRegion: 'EU' });
    m.reply(v2({ ...VAL, enabled: 'off', hue: 6166.67, saturation: 7700, value: 88 }));
    await d.getDetails();
    assert.equal(m.last.path, V2);
    assert.deepEqual(m.payload, { method: 'getLightStatusV2', source: 'APP', data: {} });
    assert.deepEqual(Object.keys(m.last.body!).sort(), ['acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule',
      'debugMode', 'deviceRegion', 'method', 'payload', 'phoneBrand', 'phoneOS', 'timeZone', 'token', 'traceId']);
    assert.equal(m.last.body!.deviceRegion, 'EU');
    assert.deepEqual([d.state.deviceStatus, d.state.brightness, d.state.colorTemp, d.state.colorMode], ['off', 60, 50, 'hsv']);
    assert.deepEqual(d.state.hsv, { hue: 222, saturation: 77, value: 88 });
  });

  it('reads back every hue it sends', async () => {
    const { m, d } = await make();
    m.fallback = (c) => {
      const { hue, saturation, brightness } = c.body!.payload.data;
      return v2({ ...VAL, hue, saturation, brightness, value: brightness });
    };
    for (let hue = 0; hue <= 360; hue++) {
      assert.equal(await d.setHsv(hue, 50, 80), true);
      assert.equal(d.state.hsv!.hue, hue);
    }
    assert.deepEqual(d.state.rgb, Color.fromHsv(360, 50, 80)!.rgb);
  });

  it('rounds hue to the nearest degree and still rejects out-of-range hues', async () => {
    const { m, d } = await make();
    const cases: [number, number | null][] = [[0, 0], [13, 0], [14, 1], [5555, 200], [9999, 360], [10000, 360], [10001, null], [-1, null]];
    for (const [hue, want] of cases) {
      m.reply(v2({ ...VAL, hue }));
      await d.getDetails();
      assert.equal(d.state.hsv?.hue ?? null, want, String(hue));
    }
  });

  it('applies defaults and drops invalid readings', async () => {
    const { m, d } = await make();
    m.reply({ traceId: '1', code: 0, msg: null, result: { result: {} } });
    await d.getDetails();
    assert.deepEqual([d.state.deviceStatus, d.state.brightness, d.state.colorTemp, d.state.colorMode], ['off', 0, 0, '']);
    m.reply(v2({ ...VAL, hue: 20000 }));
    await d.getDetails();
    assert.equal(d.state.color, null);
  });

  it('keeps state on a failed or malformed poll', async () => {
    for (const reply of [REJECT, v2(VAL, 11000000), { traceId: '1', code: 0, msg: null }, v1({ code: 0 }), v2({ ...VAL, hue: 'x' })]) {
      const { m, d } = await make();
      const before = snap(d);
      m.reply(reply);
      assert.equal(await d.update(), false);
      assert.deepEqual(snap(d), before);
    }
  });

  it('switches power', async () => {
    const { m, d } = await make();
    assert.equal(await d.toggleSwitch(), true);
    assert.deepEqual(m.payload, { method: 'setSwitch', source: 'APP', data: { id: 0, enabled: false } });
    assert.equal(await d.toggleSwitch(), true);
    assert.equal(await d.turnOn(), true);
    assert.equal(m.calls.length, 3);
    assert.equal(d.isOn, true);
  });

  it('scales HSV and applies the returned status', async () => {
    const { m, d } = await make({ enabled: 'off' });
    m.reply(v2({ ...VAL, hue: 5555, saturation: 5000, value: 100, brightness: 100 }));
    assert.equal(await d.setHsv(200, 50, 100), true);
    assert.equal(m.payload.method, 'setLightStatusV2');
    assert.deepEqual(m.payload.data, { ...VAL_EMPTY, force: 1, colorMode: 'hsv', hue: 5555, saturation: 5000, brightness: 100 });
    assert.deepEqual([d.isOn, d.state.brightness], [true, 100]);
    assert.deepEqual(d.state.hsv, { hue: 200, saturation: 50, value: 100 });
    await d.setHsv(360, 100, 0);
    assert.deepEqual(m.payload.data, { ...VAL_EMPTY, force: 1, colorMode: 'hsv', hue: 10000, saturation: 10000, brightness: 0 });
    await d.setRgb(0, 0, 255);
    assert.deepEqual(m.payload.data, { ...VAL_EMPTY, force: 1, colorMode: 'hsv', hue: 6666, saturation: 10000, brightness: 100 });
  });

  it('sends the HSV value as brightness and reads it back from value', async () => {
    const { m, d } = await make({ brightness: 100, value: 100 });
    // The bulb ignores `value` in a request and reports the brightness it took in both fields.
    const bulb: Json = { ...VAL, brightness: 100, value: 100 };
    m.fallback = (c) => {
      for (const [k, v] of Object.entries(c.body!.payload.data)) if (v !== '' && k !== 'force' && k !== 'value') bulb[k] = v;
      bulb.value = bulb.brightness;
      return v2(bulb);
    };
    const cases: [() => Promise<boolean>, number][] = [
      [() => d.setHsv(120, 100, 20), 20],
      [() => d.setRgb(64, 0, 0), 25],
      [() => d.setStatus({ colorHue: 200, colorSaturation: 50, colorValue: 40.7 }), 40],
      [() => d.setHsv(0, 0, 0), 0],
    ];
    for (const [run, want] of cases) {
      assert.equal(await run(), true);
      assert.deepEqual([m.payload.data.brightness, m.payload.data.value], [want, '']);
      assert.deepEqual([d.state.hsv!.value, d.state.brightness, d.level], [want, want, want]);
    }
    m.reply(v2({ ...VAL, brightness: 70, value: 55 }));
    await d.setHsv(10, 10, 70);
    assert.deepEqual([d.state.hsv!.value, d.state.brightness], [55, 70]);
  });

  it('builds brightness, white and combined commands', async () => {
    const { m, d } = await make();
    const white = { ...VAL_EMPTY, force: 1, colorMode: 'white' };
    const cases: [() => Promise<boolean>, Json][] = [
      [() => d.setBrightness(0), { ...VAL_EMPTY, brightness: 0 }],
      [() => d.setLevel(45.8), { ...VAL_EMPTY, brightness: 45 }],
      [() => d.setColorTemp(100), { ...white, colorTemp: 100 }],
      [() => d.setWhiteMode(), white],
      [() => d.setColorMode('white'), white],
      [() => d.setStatus({ brightness: 30, colorTemp: 0 }), { ...white, brightness: 30, colorTemp: 0 }],
      [() => d.setStatus({ colorMode: 'white', colorTemp: 500 }), white],
      [() => d.setStatus({ brightness: 30, colorTemp: 500 }), { ...VAL_EMPTY, brightness: 30 }],
      [() => d.setStatus({ brightness: 30, colorHue: 0, colorSaturation: 0, colorValue: 50 }),
        { ...VAL_EMPTY, force: 1, colorMode: 'hsv', hue: 0, saturation: 0, brightness: 50 }],
    ];
    for (const [run, want] of cases) {
      assert.equal(await run(), true);
      assert.deepEqual(m.payload.data, want);
    }
  });

  it('handles invalid input and rejection', async () => {
    const { m, d } = await make();
    await assertInvalid(m, d, [
      ...BAD_PERCENTS.flatMap((v) => [() => d.setBrightness(v), () => d.setColorTemp(v)]),
      ...BAD_RGB.map((c) => () => d.setRgb(...c)),
      ...BAD_HSV.flatMap(([h, s, v]) => [() => d.setHsv(h, s, v),
        () => d.setStatus({ brightness: 10, colorHue: h, colorSaturation: s, colorValue: v })]),
      () => d.setStatus(), () => d.setStatus(null as any), () => d.setColorMode('color'), () => d.setColorMode('hsv'),
      () => d.setColorMode('disco'), () => d.setStatus({ colorMode: 'rgb', brightness: 10 }),
      () => d.setColorHue(100), () => d.setColorSaturation(50), () => d.setColorValue(50),
    ]);
    const commands = [() => d.turnOff(), () => d.setBrightness(10), () => d.setColorTemp(10), () => d.setHsv(1, 2, 3),
      () => d.setRgb(1, 2, 3), () => d.setWhiteMode(), () => d.setStatus({ brightness: 5 })];
    await assertRejected(m, d, commands);
    await assertRejected(m, d, commands, v2({}, 11000000));
    await assertRejected(m, d, commands.slice(1), v1({ code: 0 }));
    assert.equal(d.lastResponse!.name, 'INVALID_RESPONSE');
  });
});
