import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DEVICE_MAP } from '../../src/core/deviceMap';
import { VeSyncRateLimitError } from '../../src/core/errors';
import { clock, type Json } from '../../src/core/util';
import { drivers, VeSyncPedestalFan, VeSyncTowerFan, type VeSyncFanBase } from '../../src/devices/fan';
import { MockManager, v2 } from '../helpers/mock';

const TOWER = 'LTF-F422S-WUS';
const PEDESTAL = 'LPF-R432S-AEU';

/** Shape of a real LTF-F422S status. 780 is 78 °F. */
const TOWER_STATUS: Json = {
  powerSwitch: 1, workMode: 'advancedSleep', manualSpeedLevel: 12, fanSpeedLevel: 4,
  screenState: 0, screenSwitch: 1, oscillationSwitch: 1, oscillationState: 0, muteSwitch: 1, muteState: 1,
  timerRemain: 0, temperature: 780, humidity: 31, thermalComfort: 69, errorCode: 0, scheduleCount: 0, displayingType: 0,
  sleepPreference: { sleepPreferenceType: 'default', oscillationSwitch: 0, initFanSpeedLevel: 0, fallAsleepRemain: 0, autoChangeFanLevelSwitch: 1 },
};

const PEDESTAL_STATUS: Json = {
  powerSwitch: 1, workMode: 'eco', fanSpeedLevel: 5, scheduleCount: 0, timerRemain: 0, temperature: 779,
  muteState: 1, muteSwitch: 1, screenState: 1, screenSwitch: 1, errorCode: 0,
  horizontalOscillationState: 1, verticalOscillationState: 0, childLock: 0,
  oscillationCoordinate: { yaw: 20, pitch: 90 },
  oscillationRange: { left: 30, right: 55, top: 20, bottom: 120 },
  sleepPreference: { sleepPreferenceType: 'default', oscillationState: 1, initFanSpeedLevel: 0, fallAsleepRemain: 0 },
  highTemperatureReminderState: 1, highTemperature: 806,
};

const REJECTED = v2({}, 11000000);
const celsius = (f: number) => ((f - 32) * 5) / 9;
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-6, `${a} != ${b}`);

let m: MockManager;
const realNow = clock.now;
beforeEach(() => {
  m = new MockManager();
  clock.now = () => 1_800_000_000;
});
afterEach(() => { clock.now = realNow; });

async function poll(dev: VeSyncFanBase, status: Json): Promise<boolean> {
  m.reply(v2(status));
  const ok = await dev.update();
  m.calls = [];
  return ok;
}
async function tower(extra: Json = {}): Promise<VeSyncTowerFan> {
  const dev = m.device<VeSyncTowerFan>(TOWER);
  assert.equal(await poll(dev, { ...TOWER_STATUS, ...extra }), true);
  return dev;
}
async function pedestal(extra: Json = {}): Promise<VeSyncPedestalFan> {
  const dev = m.device<VeSyncPedestalFan>(PEDESTAL);
  assert.equal(await poll(dev, { ...PEDESTAL_STATUS, ...extra }), true);
  return dev;
}
async function sends(command: Promise<boolean>, method: string, data: Json): Promise<void> {
  assert.equal(await command, true);
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.payload, { method, source: 'APP', data });
  m.calls = [];
}
const level = (n: number) => ({ levelIdx: 0, levelType: 'wind', manualSpeedLevel: n });

describe('fans', () => {
  it('has a driver for every fan in the device map', () => {
    for (const e of DEVICE_MAP.filter((x) => x.productType === 'fan')) {
      assert.ok(drivers[e.className], e.className);
      for (const t of e.devTypes) assert.ok(m.device(t) instanceof drivers[e.className], t);
    }
    assert.ok(m.device('LTF-F422_WJP') instanceof VeSyncTowerFan);
    assert.ok(m.device('LTF-F422S-WEU') instanceof VeSyncTowerFan);
  });

  it('reports capabilities per model', () => {
    assert.deepEqual(m.device(TOWER).capabilities, {
      timer: false, display: true, childLock: false, oscillation: true, oscillationRange: false,
      verticalOscillation: false, horizontalOscillation: false, mute: true, temperature: true,
    });
    assert.deepEqual(m.device(PEDESTAL).capabilities, {
      timer: false, display: false, childLock: false, oscillation: false, oscillationRange: true,
      verticalOscillation: true, horizontalOscillation: true, mute: false, temperature: true,
    });
  });

  for (const [type, status, modeMethod] of [[TOWER, TOWER_STATUS, 'setTowerFanMode'], [PEDESTAL, PEDESTAL_STATUS, 'setFanMode']] as const) {
    describe(`${type} shared commands`, () => {
      const ready = async (extra: Json = {}) => {
        const dev = m.device<VeSyncFanBase>(type);
        assert.equal(await poll(dev, { ...status, ...extra }), true);
        return dev;
      };

      it('steps to the next level when setFanSpeed has no argument', async () => {
        const dev = await ready({ fanSpeedLevel: 4 });
        await sends(dev.setFanSpeed(), 'setLevel', level(5));
        assert.equal(dev.state.fanLevel, 5);
        await sends(dev.setFanSpeed(null), 'setLevel', level(6));
        dev.state.fanLevel = 12;
        await sends(dev.setFanSpeed(), 'setLevel', level(1));
        dev.state.fanLevel = 0;
        await sends(dev.setFanSpeed(), 'setLevel', level(1));
        assert.equal(dev.state.fanLevel, 1);
      });

      it('leaves turbo for normal mode after an accepted speed change', async () => {
        const dev = await ready({ workMode: 'turbo', fanSpeedLevel: 12 });
        assert.equal(dev.state.mode, 'turbo');
        await sends(dev.setFanSpeed(3), 'setLevel', level(3));
        assert.deepEqual([dev.state.mode, dev.state.fanLevel], ['normal', 3]);

        await sends(dev.setTurboMode(), modeMethod, { workMode: 'turbo' });
        await sends(dev.setFanSpeed(), 'setLevel', level(4));
        assert.deepEqual([dev.state.mode, dev.state.fanLevel], ['normal', 4]);

          await poll(dev, { ...status, workMode: 'turbo', fanSpeedLevel: 12 });
        assert.equal(dev.state.mode, 'turbo');
        await sends(dev.setFanSpeed(12), 'setLevel', level(12));
        assert.equal(dev.state.mode, 'normal');
      });

      it('stays in turbo when a speed change fails', async () => {
        const dev = await ready({ workMode: 'turbo', fanSpeedLevel: 12 });
        assert.equal(await dev.setFanSpeed(13), false);
        assert.equal(m.calls.length, 0);
        m.reply(REJECTED);
        assert.equal(await dev.setFanSpeed(3), false);
        m.reply({ code: -16906000, msg: 'request too frequent' });
        await assert.rejects(dev.setFanSpeed(3), VeSyncRateLimitError);
        assert.deepEqual([dev.state.mode, dev.state.fanLevel], ['turbo', 12]);
      });

      it('leaves every other mode alone after a speed change', async () => {
        const dev = m.device<VeSyncFanBase>(type);
        assert.equal(await dev.setFanSpeed(2), true);
        assert.equal(dev.state.mode, null);
        for (const [mode, wire] of Object.entries(dev.modes)) {
          if (mode === 'turbo') continue;
          await poll(dev, { ...status, workMode: wire });
          assert.equal(await dev.setFanSpeed(2), true);
          assert.equal(dev.state.mode, mode);
        }
      });

      it('rejects invalid levels and modes without a request', async () => {
        const dev = await ready();
        for (const bad of [-1, 0, 13, 1.5, NaN, Infinity]) assert.equal(await dev.setFanSpeed(bad), false);
        for (const bad of ['invalid', 'manual', 'advancedSleep', 'off', 'constructor']) assert.equal(await dev.setMode(bad), false);
        assert.equal(m.calls.length, 0);
      });

      it('maps modes in both directions', async () => {
        const dev = await ready({ workMode: 'advancedSleep' });
        assert.equal(dev.state.mode, 'sleep');
        await sends(dev.setTurboMode(), modeMethod, { workMode: 'turbo' });
        await sends(dev.setSleepMode(), modeMethod, { workMode: 'advancedSleep' });
        assert.equal(dev.state.mode, 'sleep');
        await poll(dev, { ...status, workMode: 'mystery' });
        assert.equal(dev.state.mode, null);
      });

      it('flips power without an argument', async () => {
        const dev = await ready();
        await sends(dev.toggleSwitch(), 'setSwitch', { powerSwitch: 0, switchIdx: 0 });
        await sends(dev.toggleSwitch(), 'setSwitch', { powerSwitch: 1, switchIdx: 0 });
        assert.equal(dev.isOn, true);
      });

      it('rejects incomplete status and keeps prior state', async () => {
        const dev = await ready();
        for (const bad of [{}, { ...status, temperature: null }, { ...status, powerSwitch: 0, workMode: undefined }]) {
          assert.equal(await poll(dev, bad), false);
          assert.equal(dev.state.deviceStatus, 'on');
        }
      });

      it('keeps state on rejection and propagates transport errors', async () => {
        const dev = await ready();
        const before = dev.state.toJSON();
        m.fallback = REJECTED;
        assert.equal(await dev.turnOff(), false);
        assert.equal(await dev.setMode('normal'), false);
        assert.equal(await dev.setFanSpeed(), false);
        assert.deepEqual(dev.state.toJSON(), before);
        m.reply({ code: -16906000, msg: 'request too frequent' });
        await assert.rejects(dev.turnOff(), VeSyncRateLimitError);
      });
    });
  }
});

describe('VeSyncTowerFan', () => {
  it('parses status', async () => {
    const dev = m.device<VeSyncTowerFan>(TOWER);
    assert.equal(dev.state.oscillationRange, null);
    m.reply(v2(TOWER_STATUS));
    assert.equal(await dev.update(), true);
    assert.equal(m.payload.method, 'getTowerFanStatus');
    const s = dev.state;
    assert.equal(s.mode, 'sleep');
    assert.equal(s.fanLevel, 4);
    assert.equal(s.fanSetLevel, 12);
    assert.equal(s.displayStatus, 'off');
    assert.equal(s.displaySetStatus, 'on');
    assert.equal(s.oscillationStatus, 'off');
    assert.equal(s.oscillationSetStatus, 'on');
    assert.equal(s.muteStatus, 'on');
    assert.equal(s.displayingType, 'off');
    assert.equal(s.sleepPreferenceType, 'default');
    assert.equal(s.sleepChangeFanLevel, 'on');
    assert.equal(s.childLock, null);
  });

  it('converts tenths of a degree Fahrenheit and keeps the raw value', async () => {
    const dev = m.device<VeSyncTowerFan>(TOWER);
    assert.equal(dev.state.temperatureCelsius, null);
    await poll(dev, TOWER_STATUS);
    assert.equal(dev.state.temperature, 780);
    near(dev.state.temperatureCelsius, 25.5555555556);
    for (const raw of ['780', ' +780 ', '320']) {
      await poll(dev, { ...TOWER_STATUS, temperature: raw });
      near(dev.state.temperatureCelsius, celsius(Number(raw) / 10));
    }
    assert.equal(dev.state.toJSON().temperatureCelsius, 0);
  });

  it('handles optional status fields', async () => {
    const dev = await tower({ displayingType: undefined, sleepPreference: undefined });
    assert.equal(dev.state.displayingType, 'unknown');
    assert.equal(dev.state.sleepPreferenceType, null);
  });

  it('stores the new level in both fields', async () => {
    const dev = await tower();
    await sends(dev.setFanSpeed(), 'setLevel', level(5));
    assert.equal(dev.state.fanLevel, 5);
    assert.equal(dev.state.fanSetLevel, 5);
  });

  it('updates both status and setting after a toggle', async () => {
    const dev = await tower();
    const s = dev.state;
    for (const on of [true, false]) {
      const want = on ? 'on' : 'off';
      await sends(dev.toggleOscillation(on), 'setOscillationSwitch', { oscillationSwitch: Number(on) });
      assert.deepEqual([s.oscillationStatus, s.oscillationSetStatus], [want, want]);
      await sends(dev.toggleDisplay(on), 'setDisplay', { screenSwitch: Number(on) });
      assert.deepEqual([s.displayStatus, s.displaySetStatus], [want, want]);
      await sends(dev.toggleMute(on), 'setMuteSwitch', { muteSwitch: Number(on) });
      assert.deepEqual([s.muteStatus, s.muteSetStatus], [want, want]);
      await sends(dev.toggleDisplayingType(on), 'setDisplayingType', { displayingType: Number(on) });
      assert.equal(s.displayingType, want);
    }
    m.fallback = REJECTED;
    assert.equal(await dev.turnOnDisplay(), false);
    assert.equal(s.displaySetStatus, 'off');
  });

  it('builds a timer from status', async () => {
    const dev = await tower({ timerRemain: 60 });
    assert.deepEqual(dev.state.timer?.toJSON(), { id: 1, timerDuration: 60, action: 'off', timeRemaining: 60, status: 'active' });
    await poll(dev, { ...TOWER_STATUS, powerSwitch: 0, timerRemain: 90 });
    assert.equal(dev.state.timer?.action, 'on');
    await sends(dev.clearTimer(), 'clearTimer', { id: 1 });
    assert.equal(dev.state.timer, null);
  });

  it('reads, sets and clears timers in seconds', async () => {
    const dev = await tower();
    assert.equal(await dev.clearTimer(), false);
    assert.equal(m.calls.length, 0);

    m.reply(v2({ timers: [{ id: 0, remain: 60, total: 3600, action: 'off' }] }));
    assert.equal(await dev.getTimer(), null);
    assert.deepEqual(m.payload, { method: 'getTimer', source: 'APP', data: {} });
    assert.equal(dev.state.timer?.timerDuration, 60);
    for (const empty of [{}, { timers: [] }, { timers: null }, { timers: [{ id: 3, remain: 10, action: 'on' }] }]) {
      m.reply(v2(empty));
      await dev.getTimer();
      assert.equal(dev.state.timer?.id, 0);
    }
    m.calls = [];
    await sends(dev.clearTimer(), 'clearTimer', { id: 0 });

    m.reply(v2({ id: 7 }));
    await sends(dev.setTimer(3600), 'setTimer', { action: 'off', total: 3600 });
    assert.equal(dev.state.timer?.id, 7);
    clock.now = () => 1_800_000_600;
    assert.equal(dev.state.timer?.timeRemaining, 3000);

    m.reply(v2({}));
    assert.equal(await dev.setTimer(100), false);
    assert.equal(dev.state.timer?.id, 7);
    m.calls = [];
    assert.equal(await dev.setTimer(100, 'toggle'), false);
    assert.equal(m.calls.length, 0);
  });

  it('offers no timer control but still sends the upstream requests', async () => {
    for (const type of [TOWER, 'LTF-F422S-KEU', 'LTF-F422S-WUSR', 'LTF-F422S-WJP', 'LTF-F422_WJP', 'LTF-F422S-WEU']) {
      const d = m.device(type);
      assert.equal(d.supportsTimer, false, type);
      assert.equal(d.supports('timer'), false, type);
    }
    // How a real LTF-F422S answers a method it does not have.
    const unknown = { traceId: '1', code: 0, msg: 'request success', result: { traceId: '1', code: -1 } };
    const dev = await tower();
    m.fallback = unknown;
    assert.equal(await dev.setTimer(3600), false);
    assert.deepEqual(m.payload, { method: 'setTimer', source: 'APP', data: { action: 'off', total: 3600 } });
    assert.equal(dev.lastResponse?.code, -1);
    assert.equal(dev.state.timer, null);

    await poll(dev, { ...TOWER_STATUS, timerRemain: 1800 });
    const t = await dev.refreshTimer();
    assert.equal(t?.timeRemaining, 1800);
    assert.equal(m.calls.length, 0);
    assert.equal(await dev.clearTimer(), false);
    assert.deepEqual(m.payload, { method: 'clearTimer', source: 'APP', data: { id: 1 } });
    assert.equal(await dev.getTimer(), null);
    assert.deepEqual(m.payload, { method: 'getTimer', source: 'APP', data: {} });
    assert.equal(dev.state.timer, t);
  });

  describe('refreshTimer()', () => {
    const at = (seconds: number) => { clock.now = () => 1_800_000_000 + seconds; };
    const read = async (dev: VeSyncTowerFan, timerRemain: number, extra: Json = {}) => {
      assert.equal(await poll(dev, { ...TOWER_STATUS, timerRemain, ...extra }), true);
      const t = await dev.refreshTimer();
      assert.equal(dev.state.timer, t);
      assert.equal(m.calls.length, 0, 'refreshTimer() sent a request');
      return t?.toJSON() ?? null;
    };
    const timer = (timerDuration: number, timeRemaining: number, action = 'off', id = 1) =>
      ({ id, timerDuration, action, timeRemaining, status: 'active' });

    it('finds, advances and clears the countdown in the status', async () => {
      const dev = m.device<VeSyncTowerFan>(TOWER);
      assert.equal(await dev.refreshTimer(), null);
      assert.equal(await read(dev, 0), null);
      assert.deepEqual(await read(dev, 1800), timer(1800, 1800));
      at(120);
      assert.deepEqual(await read(dev, 1678), timer(1800, 1678));
      at(240);
      assert.deepEqual(await read(dev, 1560), timer(1800, 1560));
      at(300);
      assert.deepEqual((await dev.refreshTimer())?.toJSON(), timer(1800, 1500));
      at(360);
      assert.equal(await read(dev, 0), null);
      assert.equal(await read(dev, -1), null);
    });

    it('keeps the id and action of a known timer', async () => {
      const dev = await tower();
      m.reply(v2({ id: 7 }));
      await sends(dev.setTimer(3600, 'on'), 'setTimer', { action: 'on', total: 3600 });
      // The zero countdown read before setTimer() is out of date.
      assert.deepEqual((await dev.refreshTimer())?.toJSON(), timer(3600, 3600, 'on', 7));
      at(120);
      assert.deepEqual(await read(dev, 3480), timer(3600, 3480, 'on', 7));
      await sends(dev.clearTimer(), 'clearTimer', { id: 7 });
      assert.equal(await dev.refreshTimer(), null);
    });

    it('replaces a known timer with a different countdown', async () => {
      const dev = await tower({ timerRemain: 600 });
      await dev.refreshTimer();
      assert.deepEqual(await read(dev, 3600), timer(3600, 3600));
      assert.deepEqual(await read(dev, 900, { powerSwitch: 0 }), timer(900, 900, 'on'));
    });

    it('applies the countdown however late it is called', async () => {
      const dev = await tower({ timerRemain: 1800 });
      await dev.refreshTimer();
      at(120);
      await poll(dev, { ...TOWER_STATUS, timerRemain: 1680 });
      at(300);
      assert.deepEqual((await dev.refreshTimer())?.toJSON(), timer(1800, 1500));
      await poll(dev, { ...TOWER_STATUS, timerRemain: 0 });
      assert.ok(dev.state.timer, 'update() alone keeps the timer, as pyvesync does');
      at(600);
      assert.equal(await dev.refreshTimer(), null);
      assert.equal(m.calls.length, 0);
    });

    it('keeps a running timer when the status read fails and drops an expired one', async () => {
      const dev = await tower({ timerRemain: 300 });
      const t = await dev.refreshTimer();
      m.reply(REJECTED);
      assert.equal(await dev.update(), false);
      const saved = dev.lastResponse;
      m.calls = [];
      assert.equal(await dev.refreshTimer(), t);
      assert.equal(dev.lastResponse, saved);
      at(300);
      assert.equal(await dev.refreshTimer(), null);
      assert.equal(dev.state.timer, null);
      assert.equal(m.calls.length, 0);
    });
  });

  it('refuses pedestal-only controls', async () => {
    const dev = await tower();
    assert.equal(await dev.turnOnVerticalOscillation(), false);
    assert.equal(await dev.setHorizontalOscillationRange({ left: 10, right: 20 }), false);
    assert.equal(m.calls.length, 0);
  });
});

describe('VeSyncPedestalFan', () => {
  it('parses status', async () => {
    const dev = m.device<VeSyncPedestalFan>(PEDESTAL);
    assert.deepEqual(dev.state.oscillationRange, { left: 0, right: 0, top: 0, bottom: 0 });
    assert.equal(dev.state.oscillationCoordinates, null);
    m.reply(v2(PEDESTAL_STATUS));
    assert.equal(await dev.update(), true);
    assert.equal(m.payload.method, 'getFanStatus');
    const s = dev.state;
    assert.equal(s.mode, 'eco');
    assert.equal(s.fanLevel, 5);
    assert.equal(s.fanSetLevel, null);
    assert.equal(s.childLock, false);
    assert.equal(s.muteSetStatus, 'on');
    assert.equal(s.displayStatus, 'on');
    assert.equal(s.horizontalOscillationStatus, 'on');
    assert.equal(s.verticalOscillationStatus, 'off');
    assert.equal(s.sleepOscillationSwitch, 'on');
    assert.deepEqual(s.oscillationCoordinates, { yaw: 20, pitch: 90 });
    assert.deepEqual(s.oscillationRange, { left: 30, right: 55, top: 20, bottom: 120 });

    await poll(dev, { ...PEDESTAL_STATUS, childLock: 1, oscillationCoordinate: null, oscillationRange: null });
    assert.equal(s.childLock, true);
    assert.equal(s.oscillationCoordinates, null);
    assert.deepEqual(s.oscillationRange, { left: 30, right: 55, top: 20, bottom: 120 });
  });

  it('converts degrees Fahrenheit', async () => {
    const dev = await pedestal({ temperature: 806 });
    assert.equal(dev.state.temperature, 80.6);
    near(dev.state.temperatureCelsius, 27);
    await poll(dev, { ...PEDESTAL_STATUS, temperature: 0 });
    assert.equal(dev.state.temperature, null);
    assert.equal(dev.state.temperatureCelsius, null);
  });

  it('reports oscillation when either axis is on', async () => {
    const dev = m.device<VeSyncPedestalFan>(PEDESTAL);
    assert.equal(dev.state.oscillationStatus, null);
    for (const [h, v, want] of [[0, 0, 'off'], [1, 0, 'on'], [0, 1, 'on'], [1, 1, 'on']] as const) {
      await poll(dev, { ...PEDESTAL_STATUS, horizontalOscillationState: h, verticalOscillationState: v });
      assert.equal(dev.state.oscillationStatus, want, `h=${h} v=${v}`);
    }
  });

  it('controls each axis separately', async () => {
    const dev = await pedestal();
    await sends(dev.turnOnVerticalOscillation(), 'setOscillationStatus', { verticalOscillationState: 1, actType: 'default' });
    await sends(dev.turnOffHorizontalOscillation(), 'setOscillationStatus', { horizontalOscillationState: 0, actType: 'default' });
    assert.equal(dev.state.oscillationStatus, 'on');
    await sends(dev.turnOffVerticalOscillation(), 'setOscillationStatus', { verticalOscillationState: 0, actType: 'default' });
    assert.equal(dev.state.oscillationStatus, 'off');
    assert.equal(await dev.turnOnOscillation(), false);
    assert.equal(m.calls.length, 0);
  });

  it('sets oscillation ranges', async () => {
    const dev = await pedestal();
    await sends(dev.setVerticalOscillationRange({ top: 40, bottom: 100 }), 'setOscillationStatus',
      { verticalOscillationState: 1, actType: 'default', top: 40, bottom: 100 });
    assert.equal(dev.state.verticalOscillationStatus, 'on');
    assert.deepEqual(dev.state.oscillationRange, { left: 30, right: 55, top: 40, bottom: 100 });
    await sends(dev.setHorizontalOscillationRange({ right: 80 }), 'setOscillationStatus',
      { horizontalOscillationState: 1, actType: 'default', left: 0, right: 80 });
    assert.deepEqual(dev.state.oscillationRange, { left: 0, right: 80, top: 40, bottom: 100 });
    await sends(dev.setVerticalOscillationRange(), 'setOscillationStatus',
      { verticalOscillationState: 1, actType: 'default', top: 0, bottom: 0 });
    assert.deepEqual(dev.state.oscillationRange, { left: 0, right: 80, top: 0, bottom: 0 });
  });

  it('keeps the oscillation range unless a range command succeeds', async () => {
    const dev = await pedestal();
    const before = { left: 30, right: 55, top: 20, bottom: 120 };
    assert.equal(await dev.turnOnVerticalOscillation(), true);
    assert.equal(await dev.turnOffHorizontalOscillation(), true);
    assert.equal(await dev.setHorizontalOscillationRange({ left: NaN, right: 60 }), false);
    m.fallback = REJECTED;
    assert.equal(await dev.setHorizontalOscillationRange({ left: 20, right: 60 }), false);
    assert.equal(await dev.setVerticalOscillationRange({ top: 10, bottom: 50 }), false);
    assert.deepEqual(dev.state.oscillationRange, before);

    m.fallback = v2();
    const held = dev.state.oscillationRange;
    assert.equal(await dev.setHorizontalOscillationRange({ left: 20, right: 60 }), true);
    assert.deepEqual(held, before);
    await poll(dev, PEDESTAL_STATUS);
    assert.deepEqual(dev.state.oscillationRange, before);
  });

  it('stores a range set before the first status read', async () => {
    const dev = m.device<VeSyncPedestalFan>(PEDESTAL);
    assert.equal(await dev.setVerticalOscillationRange({ top: 100, bottom: 20 }), true);
    assert.deepEqual(dev.state.oscillationRange, { left: 0, right: 0, top: 100, bottom: 20 });
    dev.state.oscillationRange = null;
    assert.equal(await dev.setHorizontalOscillationRange({ left: 10, right: 80 }), true);
    assert.equal(dev.state.oscillationRange, null);
  });

  it('refuses tower-only controls', async () => {
    const dev = await pedestal();
    assert.equal(await dev.setAutoMode(), false);
    assert.equal(await dev.turnOnDisplay(), false);
    assert.equal(await dev.turnOnMute(), false);
    assert.equal(await dev.setTimer(600), false);
    assert.equal(m.calls.length, 0);
  });
});
