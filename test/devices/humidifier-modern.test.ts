import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { VeSyncRateLimitError } from '../../src/core/errors';
import { DEVICE_MAP, getDeviceConfigOfType, type HumidifierMap } from '../../src/core/deviceMap';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import type { AutoStopBand, VeSyncHumidifier } from '../../src/devices/humidifier/base';
import { VeSyncLV600S, VeSyncSproutHumid, VeSyncSuperior6000S, drivers } from '../../src/devices/humidifier/drivers-modern';
import { MockManager, v2 } from '../helpers/mock';

const COMMON = {
  powerSwitch: 1, humidity: 42, targetHumidity: 55, virtualLevel: 7, mistLevel: 2, workMode: 'manual',
  waterLacksState: 0, waterTankLifted: 0, autoStopSwitch: 0, autoStopState: 0, screenSwitch: 1, screenState: 1,
};
const DRYING = { dryingLevel: 2, autoDryingSwitch: 1, dryingState: 1, dryingRemain: 1800 };
const SUPERIOR = {
  ...COMMON, scheduleCount: 0, timerRemain: 0, errorCode: 0, autoPreference: 1, childLockSwitch: 0,
  filterLifePercent: 85, temperature: 725, dryingMode: DRYING,
};
const SPROUT = {
  ...COMMON, virtualLevel: 2, mistLevel: 2, autoModePreference: 1, autoPreference: 4, waterShortageDryingSwitch: 1,
  childLockSwitch: 1, filterLifePercent: 90, hepaFilterLifePercent: 78, temperature: 700, lampSwitch: 0, lampType: 1,
  dumpedState: 0, roomSize: 242, supportLampAct: 1, lastDryingCompletedTime: 1764685402, afterDryLastHumidityTime: 1764651910,
  sensorContent: { selfSensorMac: 'aa:bb', selfSenorBattery: 100, selfSensorStatus: 'on' },
  breathingLamp: { breathingLampSwitch: 1, colorTemperature: 2700, timeInterval: 10, brightnessStart: 5, brightnessEnd: 50 },
  guardingInfo: { guarding: 1, remainTS: 0 },
  dryingMode: DRYING,
  nightLight: { nightLightSwitch: 1, brightness: 60, colorTemperature: 2800 },
};
const LV600S = { ...COMMON, scheduleCount: 0, timerRemain: 0, errorCode: 0, totalWorkTime: 100, warmPower: 1, warmLevel: 2 };

const MODELS = [
  { type: 'LEH-S601S-WUS', cls: VeSyncSuperior6000S, status: SUPERIOR as Json },
  { type: 'LEH-B381S-WUS', cls: VeSyncSproutHumid, status: SPROUT as Json },
  { type: 'LUH-A603S-WUS', cls: VeSyncLV600S, status: LV600S as Json },
];
const REJECTED = v2({}, 11000000);

let m: MockManager;
const realNow = clock.now;
beforeEach(() => {
  m = new MockManager();
  clock.now = () => 1_800_000_000;
});
afterEach(() => {
  clock.now = realNow;
});

async function load(type: string, status: Json): Promise<VeSyncHumidifier> {
  const d = m.device<VeSyncHumidifier>(type);
  m.reply(v2(status));
  assert.equal(await d.update(), true);
  m.calls = [];
  return d;
}
const superior = (extra: Json = {}) => load('LEH-S601S-WUS', { ...SUPERIOR, ...extra });
const sprout = (extra: Json = {}) => load('LEH-B381S-WUS', { ...SPROUT, ...extra });
const lv600s = (extra: Json = {}) => load('LUH-A603S-WUS', { ...LV600S, ...extra });

async function refresh(d: VeSyncHumidifier, status: Json): Promise<boolean> {
  m.reply(v2(status));
  return d.update();
}
const sent = () => [m.payload.method, m.payload.data];
const without = (o: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

function withFeatures(type: string, features: string[]): VeSyncHumidifier {
  const config = { ...getDeviceConfigOfType('humidifier', type)!, features } as HumidifierMap;
  const details = normalizeDeviceDetails({ deviceType: type, cid: 'CID', deviceStatus: 'on' })!;
  return new drivers[config.className](details, m, config as never) as VeSyncHumidifier;
}

describe('registration and capabilities', () => {
  it('registers a driver for every mapped model', () => {
    const entries = DEVICE_MAP.filter((e) => e.className in drivers);
    assert.equal(entries.length, 3);
    for (const e of entries) {
      for (const type of e.devTypes) assert.equal(m.device(type).constructor.name, e.className);
    }
    assert.ok(m.device('LEH-S601S-WJP') instanceof VeSyncSuperior6000S);
  });

  const caps = (...on: string[]) => Object.fromEntries(
    ['timer', 'display', 'childLock', 'autoStop', 'warmMist', 'nightlight', 'nightlightBrightness', 'rgbNightlight',
      'dryingMode', 'filterLife', 'temperature'].map((k) => [k, on.includes(k)]),
  );
  const known = (d: VeSyncHumidifier) => Object.fromEntries(Object.keys(caps()).map((k) => [k, d.capabilities[k]]));

  it('reports what each model supports', () => {
    const evaporative = ['display', 'childLock', 'autoStop', 'dryingMode', 'filterLife', 'temperature'];
    assert.deepEqual(known(m.device('LEH-S601S-WUS')), caps(...evaporative));
    assert.deepEqual(known(m.device('LEH-B381S-WEU')), caps(...evaporative, 'nightlight', 'nightlightBrightness'));
    assert.deepEqual(known(m.device('LUH-A603S-WUS')), caps('display', 'warmMist', 'timer'));
  });

  it('lists the modes in which a target humidity applies', () => {
    assert.deepEqual(m.device('LEH-S601S-WUS').targetModes, ['humidity']);
    assert.deepEqual(m.device('LEH-S602S-WUS').targetModes, ['humidity']);
    assert.deepEqual(m.device('LEH-B381S-WUS').targetModes, ['auto']);
    assert.deepEqual(m.device('LUH-A603S-WUS').targetModes, ['auto']);
    for (const { type } of MODELS) assert.equal(m.device(type).rgbNightlightMinBrightness, null);
  });

  it('describes mist adjustment in the target mode and status lag', () => {
    const traits = (type: string) => [m.device(type).mistAdjustableInTargetMode, m.device(type).statusLagSeconds];
    assert.deepEqual(traits('LEH-S601S-WUS'), [false, 200]);
    assert.deepEqual(traits('LEH-S602S-WUS'), [false, 200]);
    assert.deepEqual(traits('LEH-B381S-WUS'), [false, 200]);
    assert.deepEqual(traits('LUH-A603S-WUS'), [true, 200]);
  });

  it('gives the offsets from the target at which each model stops and resumes', async () => {
    for (const e of DEVICE_MAP.filter((x) => x.className in drivers)) {
      const want = e.className === 'VeSyncLV600S' ? { stop: 0, resume: -5 } : { stop: 0, resume: 0 };
      for (const type of e.devTypes) {
        const band: AutoStopBand = m.device<VeSyncHumidifier>(type).autoStopBand;
        assert.deepEqual(band, want, type);
        assert.ok(Object.isFrozen(band), type);
      }
    }
    // Both LV600S generations describe auto stop alike.
    const older = m.device<VeSyncHumidifier>('LUH-A602S-WUS');
    const newer = m.device<VeSyncHumidifier>('LUH-A603S-WUS');
    assert.deepEqual(newer.autoStopBand, older.autoStopBand);
    assert.deepEqual([older.supports('autoStop'), newer.supports('autoStop')], [false, false]);

    // The band is informational and leaves the reported flag alone.
    const d = await lv600s({ workMode: 'humidity', humidity: 68, targetHumidity: 70, autoStopState: 1 });
    assert.equal(await d.setHumidity(80), true);
    assert.equal(d.state.autoStopTargetReached, true);
  });

  for (const { type, status } of MODELS) {
    it(`${type}: each capability matches working commands and reported state`, async () => {
      const d = await load(type, status);
      m.fallback = v2({ id: 1 });
      const commands: Record<string, () => Promise<boolean>> = {
        timer: () => d.setTimer(600),
        display: () => d.toggleDisplay(false),
        childLock: () => d.toggleChildLock(true),
        autoStop: () => d.toggleAutomaticStop(true),
        warmMist: () => d.setWarmLevel(1),
        nightlight: () => d.toggleNightlight(true),
        nightlightBrightness: () => d.setNightlightBrightness(50),
        rgbNightlight: () => d.setRgbNightlight(true),
        dryingMode: () => d.toggleDryingMode(true),
      };
      for (const [cap, run] of Object.entries(commands)) assert.equal(await run(), d.supports(cap), cap);
      assert.equal(d.state.filterLife !== null, d.supports('filterLife'));
      assert.equal(d.state.temperature !== null, d.supports('temperature'));
    });
  }
});

describe('shared behavior', () => {
  for (const { type, status } of MODELS) {
    describe(type, () => {
      it('autoEnabled follows the mode', async () => {
        const d = m.device<VeSyncHumidifier>(type);
        assert.equal(d.state.autoEnabled, false);
        for (const [mode, wire] of Object.entries(d.mistModes)) {
          await refresh(d, { ...status, workMode: wire });
          assert.equal(d.state.mode, mode);
          assert.equal(d.state.autoEnabled, mode === 'auto' || mode === 'humidity', mode);
        }
        await refresh(d, { ...status, workMode: 'bogus' });
        assert.equal(d.state.mode, null);
        assert.equal(d.state.autoEnabled, false);
      });

      it('parses flags as booleans and keeps both mist levels', async () => {
        const d = await load(type, {
          ...status, waterLacksState: 1, waterTankLifted: 1, autoStopSwitch: 1, autoStopState: 0, virtualLevel: 8, mistLevel: 3,
        });
        const s = d.state;
        assert.deepEqual([s.waterLacks, s.waterTankLifted, s.automaticStop, s.autoStopTargetReached], [true, true, true, false]);
        assert.deepEqual([s.humidity, s.targetHumidity, s.mistVirtualLevel, s.mistLevel], [42, 55, 8, 3]);
      });

      it('reads autoStopTargetReached independently of the auto-stop setting', async () => {
        const d = await load(type, { ...status, autoStopSwitch: 0, autoStopState: 1 });
        assert.deepEqual([d.state.autoStopTargetReached, d.state.automaticStopConfig], [true, false]);
        await refresh(d, { ...status, autoStopSwitch: 1, autoStopState: 0 });
        assert.deepEqual([d.state.autoStopTargetReached, d.state.automaticStopConfig], [false, true]);
      });

      it('stores the mist band the device will report after setMistLevel()', async () => {
        const d = await load(type, status);
        const bands = [1, 1, 1, 2, 2, 2, 3, 3, 3];
        for (const level of d.mistLevels) {
          assert.equal(await d.setMistLevel(level), true);
          const want = d.mistLevels.length === 9 ? bands[level - 1] : level;
          assert.deepEqual([d.state.mistVirtualLevel, d.state.mistLevel], [level, want], `level ${level}`);
        }
        await d.setAutoMode();
        await d.setMistLevel(1);
        assert.equal(d.state.mode, 'auto');
      });

      it('updates both display fields after toggleDisplay()', async () => {
        const d = await load(type, status);
        for (const [on, want] of [[false, 'off'], [true, 'on']] as const) {
          assert.equal(await d.toggleDisplay(on), true);
          assert.deepEqual([d.state.displaySetStatus, d.state.displayStatus], [want, want]);
        }
      });

      it('keeps the last state when a status read is unusable', async () => {
        const d = await load(type, status);
        const before = d.state.toJSON();
        m.reply(v2(without({ ...status, powerSwitch: 0 }, 'humidity')), v2({ msg: 'nope' }), { code: 0, result: { code: 0 } }, null);
        for (let i = 0; i < 4; i++) assert.equal(await d.update(), false);
        assert.deepEqual(d.state.toJSON(), before);
      });

      it('rejects invalid input without a request', async () => {
        const d = await load(type, status);
        const [min, max] = d.targetMinmax;
        for (const bad of [NaN, Infinity, min - 1, max + 1]) assert.equal(await d.setHumidity(bad), false);
        for (const bad of ['toString', 'constructor', 'autoPro', '']) assert.equal(await d.setMode(bad), false);
        for (const bad of [0, NaN, 1.5, 99]) assert.equal(await d.setMistLevel(bad), false);
        assert.equal(m.calls.length, 0);
      });

      it('leaves state alone when the device rejects a command', async () => {
        const d = await load(type, { ...status, powerSwitch: 0 });
        const before = d.state.toJSON();
        m.fallback = REJECTED;
        assert.equal(await d.turnOn(), false);
        assert.equal(await d.setAutoMode(), false);
        assert.equal(await d.setHumidity(60), false);
        assert.equal(await d.setMistLevel(1), false);
        assert.equal(await d.turnOffDisplay(), false);
        assert.deepEqual(d.state.toJSON(), before);
      });

      it('propagates transport errors', async () => {
        const d = await load(type, status);
        m.fallback = { code: -16906000, msg: 'slow down' };
        await assert.rejects(d.turnOff(), VeSyncRateLimitError);
        await assert.rejects(d.getDetails(), VeSyncRateLimitError);
      });
    });
  }

  for (const { type, status } of MODELS.slice(0, 2)) {
    describe(type, () => {
      it('maps drying states and keeps them when a later read omits them', async () => {
        const d = await load(type, status);
        const s = d.state;
        assert.deepEqual([s.dryingModeState, s.dryingModeRunning, s.dryingModeAutoSwitch, s.dryingModeLevel, s.dryingModeSecondsRemaining],
          ['on', true, 'on', 2, 1800]);
        for (const [raw, want] of [[0, 'done'], [2, 'pause'], [7, null], [1, 'on']] as const) {
          await refresh(d, { ...status, dryingMode: { ...DRYING, dryingState: raw } });
          assert.equal(s.dryingModeStatus, want);
        }
        assert.equal(await refresh(d, without(status, 'dryingMode')), true);
        assert.equal(s.dryingModeStatus, 'on');
        assert.equal(await refresh(d, { ...status, dryingMode: { dryingState: 0 } }), false);
      });

      it('sends child lock, auto-stop and drying commands', async () => {
        const d = await load(type, { ...status, childLockSwitch: 0 });
        assert.equal(await d.toggleChildLock(), true);
        assert.deepEqual(sent(), ['setChildLock', { childLockSwitch: 1 }]);
        assert.equal(d.state.childLock, true);
        assert.equal(await d.toggleAutomaticStop(null), true);
        assert.deepEqual(sent(), ['setAutoStopSwitch', { autoStopSwitch: 1 }]);
        assert.equal(d.state.automaticStop, true);
        assert.equal(await d.turnOffDryingMode(), true);
        assert.deepEqual(sent(), ['setDryingMode', { autoDryingSwitch: 0 }]);
        assert.equal(d.state.dryingModeAutoSwitch, 'off');
      });

      it('flips the auto drying setting when toggleDryingMode() has no argument', async () => {
        const d = await load(type, { ...status, dryingMode: { ...DRYING, autoDryingSwitch: 1, dryingState: 0 } });
        const values: number[] = [];
        for (let i = 0; i < 3; i++) {
          assert.equal(await d.toggleDryingMode(), true);
          values.push(m.payload.data.autoDryingSwitch);
        }
        assert.deepEqual(values, [0, 1, 0]);
        assert.equal(d.state.dryingModeAutoSwitch, 'off');
        assert.equal(d.state.dryingModeStatus, 'done');
      });
    });
  }
});

describe('VeSyncSuperior6000S', () => {
  it('scales temperature and reads both display fields from screenState', async () => {
    const d = await superior({ screenSwitch: 1, screenState: 0, workMode: 'humidity' });
    const s = d.state;
    assert.deepEqual([s.temperature, s.filterLife, s.autoPreference, s.childLock, s.mode], [72.5, 85, 1, false, 'humidity']);
    assert.deepEqual([s.displaySetStatus, s.displayStatus], ['off', 'off']);
    assert.equal(await (d as VeSyncSuperior6000S).toggleDisplay(), true);
    assert.deepEqual(sent(), ['setDisplay', { screenSwitch: 1 }]);
    assert.deepEqual([s.displaySetStatus, s.displayStatus], ['on', 'on']);
  });

  it('mirrors a running timer but offers no timer commands', async () => {
    const d = await superior({ timerRemain: 900 });
    assert.deepEqual(d.state.timer?.toJSON(), { id: 1, timerDuration: 900, action: 'off', timeRemaining: 900, status: 'active' });
    await refresh(d, { ...SUPERIOR, powerSwitch: 0, timerRemain: 300 });
    assert.equal(d.state.timer?.action, 'on');
    assert.equal(await d.refreshTimer(), d.state.timer);
    assert.ok(d.state.timer);
    await refresh(d, { ...SUPERIOR, timerRemain: 0 });
    assert.equal(await d.refreshTimer(), null);
    m.calls = [];
    assert.equal(d.supportsTimer, false);
    assert.equal(await d.setTimer(600), false);
    assert.equal(await d.getTimer(), null);
    assert.equal(await d.clearTimer(), false);
    assert.equal(m.calls.length, 0);
  });

  it('requires the unused status fields pyvesync requires', async () => {
    const d = m.device<VeSyncHumidifier>('LEH-S601S-WUS');
    assert.equal(await refresh(d, without(SUPERIOR, 'scheduleCount')), false);
    assert.equal(await refresh(d, { ...SUPERIOR, errorCode: 5 }), false);
    assert.equal(d.state.humidity, null);
  });
});

describe('VeSyncSproutHumid', () => {
  it('parses the Sprout-only fields', async () => {
    const { state: s } = await sprout({ screenSwitch: 1, screenState: 0 });
    assert.deepEqual([s.displaySetStatus, s.displayStatus], ['on', 'off']);
    assert.deepEqual([s.temperature, s.filterLife, s.hepaFilterLife, s.childLock, s.autoPreference], [70, 90, 78, true, 4]);
    assert.equal(s.waterLacksDryingSwitch, 'on');
    assert.deepEqual([s.nightlightStatus, s.nightlightBrightness, s.nightlightColorTemp], ['on', 60, 2800]);
    assert.deepEqual(s.breathingLamp, { breathingLampSwitch: 'on', colorTemperature: 2700, timeInterval: 10, brightnessStart: 5, brightnessEnd: 50 });
    assert.equal(s.breathingLampStatus, 'on');
  });

  it('accepts absent optional blocks and keeps earlier readings', async () => {
    const bare = without(SPROUT, 'sensorContent', 'breathingLamp', 'guardingInfo', 'dryingMode', 'nightLight');
    const fresh = await load('LEH-B381S-WUS', bare);
    assert.equal(fresh.state.breathingLamp, null);
    assert.equal(fresh.state.nightlightStatus, null);
    const d = await sprout();
    assert.equal(await refresh(d, { ...bare, nightLight: null }), true);
    assert.equal(d.state.breathingLampStatus, 'on');
    assert.equal(d.state.nightlightBrightness, 60);
  });

  it('rejects status missing fields pyvesync requires', async () => {
    const d = m.device<VeSyncHumidifier>('LEH-B381S-WUS');
    assert.equal(await refresh(d, without(SPROUT, 'roomSize')), false);
    assert.equal(await refresh(d, { ...SPROUT, guardingInfo: { guarding: 1 } }), false);
    assert.equal(await refresh(d, { ...SPROUT, dryingMode: { ...DRYING, autoDryingSwitch: 'on' } }), false);
  });

  it('turns on when a mist level is set', async () => {
    const d = await sprout({ powerSwitch: 0 });
    assert.equal(await d.setMistLevel(3), false);
    assert.equal(d.isOn, false);
    assert.equal(await d.setMistLevel(1), true);
    assert.deepEqual(sent(), ['setVirtualLevel', { levelIdx: 0, virtualLevel: 1, levelType: 'mist' }]);
    assert.equal(d.isOn, true);
  });

  it('keeps brightness and color temperature across night light changes', async () => {
    const d = await sprout();
    assert.equal(await d.setNightlightBrightness(0), true);
    assert.deepEqual(sent(), ['setLightStatus', { brightness: 60, colorTemperature: 2800, nightLightSwitch: 0 }]);
    assert.deepEqual([d.state.nightlightStatus, d.state.nightlightBrightness], ['off', 60]);
    assert.equal(await d.toggleNightlight(), true);
    assert.deepEqual(sent(), ['setLightStatus', { brightness: 60, colorTemperature: 2800, nightLightSwitch: 1 }]);
    assert.equal(await d.setNightlightBrightness(25), true);
    assert.deepEqual(sent(), ['setLightStatus', { brightness: 25, colorTemperature: 2800, nightLightSwitch: 1 }]);
    m.calls = [];
    for (const bad of [NaN, -1, 101]) assert.equal(await d.setNightlightBrightness(bad), false);
    assert.equal(m.calls.length, 0);
  });

  it('falls back to default night light values', async () => {
    const d = m.device<VeSyncHumidifier>('LEH-B381S-WUS');
    m.reply(REJECTED);
    assert.equal(await d.turnOnNightlight(), false);
    assert.deepEqual([d.state.nightlightStatus, d.state.nightlightBrightness, d.state.nightlightColorTemp], [null, null, 3500]);
    assert.equal(await d.turnOnNightlight(), true);
    assert.deepEqual(sent(), ['setLightStatus', { brightness: 100, colorTemperature: 3500, nightLightSwitch: 1 }]);
  });

  it('refuses night light commands without the feature flags', async () => {
    const d = withFeatures('LEH-B381S-WUS', []);
    assert.equal(d.supports('nightlight'), false);
    assert.equal(await d.toggleNightlight(true), false);
    assert.equal(await d.setNightlightBrightness(50), false);
    assert.equal(m.calls.length, 0);
  });
});

describe('VeSyncLV600S', () => {
  it('maps auto to the humidity wire mode', async () => {
    const d = await lv600s({ powerSwitch: 0 });
    assert.equal(await d.setAutoMode(), true);
    assert.deepEqual(sent(), ['setHumidityMode', { workMode: 'humidity' }]);
    assert.deepEqual([d.state.mode, d.isOn], ['auto', true]);
    await refresh(d, { ...LV600S, workMode: 'humidity' });
    assert.equal(d.state.mode, 'auto');
  });

  it('reads the display setting and the display state separately', async () => {
    const d = await lv600s({ screenSwitch: 1, screenState: 0 });
    assert.deepEqual([d.state.displaySetStatus, d.state.displayStatus], ['on', 'off']);
    await refresh(d, { ...LV600S, screenSwitch: 0, screenState: 1 });
    assert.deepEqual([d.state.displaySetStatus, d.state.displayStatus], ['off', 'on']);
  });

  it('reads and sets warm mist', async () => {
    const d = await lv600s();
    assert.deepEqual([d.state.warmMistEnabled, d.state.warmMistLevel], [true, 2]);
    assert.equal(await d.setWarmLevel(0), true);
    assert.deepEqual(sent(), ['setLevel', { levelIdx: 0, levelType: 'warm', mistLevel: 0, warmLevel: 0 }]);
    assert.deepEqual([d.state.warmMistEnabled, d.state.warmMistLevel], [false, 0]);
    assert.equal(await d.setWarmLevel(3), true);
    assert.deepEqual([d.state.warmMistEnabled, d.state.warmMistLevel], [true, 3]);
    await refresh(d, without(LV600S, 'warmPower', 'warmLevel', 'totalWorkTime'));
    assert.deepEqual([d.state.warmMistEnabled, d.state.warmMistLevel], [false, 0]);
    assert.equal(await withFeatures('LUH-A603S-WUS', []).setWarmLevel(1), false);
  });

  it('sets, reads and clears a timer', async () => {
    const d = await lv600s({ powerSwitch: 0 });
    m.reply(v2({ id: 7 }));
    assert.equal(await d.setTimer(1800), true);
    assert.deepEqual(sent(), ['addTimerV2', { startAct: [{ type: 'powerSwitch', num: 0, act: 1 }], total: 1800 }]);
    assert.deepEqual(d.state.timer?.toJSON(), { id: 7, timerDuration: 1800, action: 'on', timeRemaining: 1800, status: 'active' });

    m.reply(v2({ timers: [{ id: 8, remain: 600, total: 1800, startAct: [{ type: 'powerSwitch', act: 1, num: 0 }] }] }));
    const t = await d.getTimer();
    assert.deepEqual(sent(), ['getTimerV2', {}]);
    assert.equal(t, d.state.timer);
    assert.deepEqual(t?.toJSON(), { id: 8, timerDuration: 1800, action: 'on', timeRemaining: 600, status: 'active' });

    m.reply(REJECTED);
    assert.equal(await d.clearTimer(), false);
    assert.equal(d.state.timer, t);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual(sent(), ['delTimerV2', { id: 8 }]);
    assert.equal(d.state.timer, null);
  });

  it('handles missing and malformed timer data', async () => {
    const d = await lv600s();
    assert.equal(await d.setTimer(600), false); // No id in the response.
    assert.equal(d.state.timer, null);

    m.reply(v2({ timers: [{ id: 1, remain: 60, total: 120 }] }));
    assert.equal((await d.getTimer())?.action, 'off');
    const known = d.state.timer;
    m.reply(v2({}), v2({ timers: [] }), v2({ timers: [{ id: 1 }] }), REJECTED);
    for (let i = 0; i < 4; i++) assert.equal(await d.getTimer(), null);
    assert.equal(d.state.timer, known);
  });

  it('mirrors the countdown reported in the status', async () => {
    const d = await lv600s({ timerRemain: 1200 });
    assert.ok(d.state.timer instanceof Timer);
    assert.deepEqual([d.state.timer.timerDuration, d.state.timer.action, d.state.timer.id], [1200, 'off', 1]);
  });
});
