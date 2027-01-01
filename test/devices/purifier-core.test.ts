import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { DEVICE_MAP } from '../../src/core/deviceMap';
import { VeSyncRateLimitError } from '../../src/core/errors';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import type { VeSyncPurifier } from '../../src/devices/purifier/base';
import { hasUnlistedLightDetection, modelSensors } from '../../src/devices/purifier/core-capabilities';
import { VeSyncAir131, VeSyncAirBaseV2, VeSyncAirBypass, VeSyncAirRH131, VeSyncAirSprout } from '../../src/devices/purifier/drivers-core';
import { MockManager, v1, v2 } from '../helpers/mock';

const core = (extra: Json = {}): Json => ({
  enabled: true, filter_life: 80, mode: 'manual', level: 2, air_quality: 2, air_quality_value: 7, display: true, child_lock: false,
  configuration: { display: true, display_forever: false, auto_preference: { type: 'default', room_size: 500 } },
  extension: { schedule_count: 0, timer_remain: 0 }, device_error_code: 0, ...extra,
});
const vital = (extra: Json = {}): Json => ({
  powerSwitch: 1, filterLifePercent: 80, workMode: 'manual', manualSpeedLevel: 3, fanSpeedLevel: 3, AQLevel: 2, PM25: 7,
  screenState: 1, childLockSwitch: 0, screenSwitch: 1, lightDetectionSwitch: 0, environmentLightState: 1,
  autoPreference: { autoPreferenceType: 'default', roomSize: 600 }, scheduleCount: 0, timerRemain: 0,
  efficientModeTimeRemain: 0, errorCode: 0, ...extra,
});
const sprout = (extra: Json = {}): Json => ({
  powerSwitch: 1, workMode: 'auto', manualSpeedLevel: 2, fanSpeedLevel: 1, PM25: 3, PM1: 10, PM10: 5, screenState: 1,
  childLockSwitch: 1, screenSwitch: 1, autoPreference: { autoPreferenceType: 'quiet', roomSize: 630 }, scheduleCount: 0,
  timerRemain: 0, humidity: 50, AQI: 75, AQLevel: 1, VOC: 120, CO2: 669, temperature: 770, errorCode: 0, ...extra,
});
const pur131 = (extra: Json = {}): Json => ({
  screenStatus: 'on', filterLife: { change: false, useHour: 3520, percent: 80 }, activeTime: 120, timer: null, levelNew: 3,
  airQuality: 'good', level: 2, mode: 'auto', deviceName: 'Levoit 131S', childLock: 'on', deviceStatus: 'on',
  connectionStatus: 'online', ...extra,
});
const rh131 = (extra: Json = {}): Json => ({
  enabled: true, filter_life: 80, mode: 'auto', level: 2, air_quality: 3, display: true, child_lock: false, buzzer: true,
  configuration: {}, extension: { schedule_count: 0, timer_remain: 0 }, ...extra,
});

const rejected = v2({}, 11000000);
const offline = { code: -11300030, msg: 'device offline', result: null };
const bare = { code: 0, msg: 'ok', result: { code: 0 } };

let m: MockManager;
const realNow = clock.now;
beforeEach(() => {
  m = new MockManager();
  clock.now = () => 1_800_000_000;
});
afterEach(() => { clock.now = realNow; });

const make = (type: string, extra: Json = {}) => m.device<VeSyncPurifier>(type, extra);
async function polled(type: string, status: Json): Promise<VeSyncPurifier> {
  const d = make(type);
  await poll(d, status);
  m.calls = [];
  return d;
}
async function poll(d: VeSyncPurifier, status: Json): Promise<boolean> {
  m.reply(d instanceof VeSyncAir131 ? v1(status) : v2(status));
  return d.update();
}
const sent = () => m.calls.map((c) => [c.body!.payload.method, c.body!.payload.data]);
const without = (o: Json, key: string): Json => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

describe('purifier drivers', () => {
  it('maps device types to the right class', () => {
    const cases: [string, unknown][] = [
      ['Core300S', VeSyncAirBypass], ['LAP-C302S-WGC', VeSyncAirBypass], ['LAP-V102S-AJPR', VeSyncAirBaseV2],
      ['LAP-V201-AUSR', VeSyncAirBaseV2], ['LAP-EL551S-XXXX', VeSyncAirBaseV2], ['LAP-BAY-MAX01S', VeSyncAirSprout],
      ['LV-PUR131S', VeSyncAir131], ['LV-RH131S-WM', VeSyncAirRH131],
    ];
    for (const [type, cls] of cases) assert.equal(make(type).constructor, cls, type);
  });

  it('reports a 200 s status lag on every bypass V2 purifier and none on the 131 models', () => {
    const lag: Record<string, number> = {};
    for (const e of DEVICE_MAP) if (e.productType === 'purifier') lag[e.setupEntry] = make(e.devTypes[0]).statusLagSeconds;
    assert.deepEqual(lag, {
      Core200S: 200, Core300S: 200, Core400S: 200, Core600S: 200, 'LV-PUR131S': 0, 'LV-RH131S': 0,
      'LAP-V102S': 200, 'LAP-V201S': 200, EL551S: 200, 'LAP-B851S-WUS': 200,
      'LAP-P201S': 200, 'LAP-P501S': 200, 'LAP-C341S': 200, 'LAP-C511S': 200,
    });
    for (const e of DEVICE_MAP) {
      if (e.productType !== 'purifier') continue;
      const d = make(e.devTypes[0]);
      assert.equal(d.statusLagSeconds, d instanceof VeSyncAirBypass ? 200 : 0, e.setupEntry);
    }
  });

  it('says which purifiers report the chosen fan level separately', () => {
    const reports: Record<string, boolean> = {};
    for (const e of DEVICE_MAP) if (e.productType === 'purifier') reports[e.setupEntry] = make(e.devTypes[0]).reportsFanSetLevel;
    assert.deepEqual(reports, {
      Core200S: false, Core300S: false, Core400S: false, Core600S: false, 'LV-PUR131S': false, 'LV-RH131S': false,
      'LAP-V102S': true, 'LAP-V201S': true, EL551S: true, 'LAP-B851S-WUS': true,
      'LAP-P201S': true, 'LAP-P501S': true, 'LAP-C341S': true, 'LAP-C511S': true,
    });
  });

  it('fills fanSetLevel as reportsFanSetLevel describes', async () => {
    const cases: [string, Json, number, number][] = [
      ['Core200S', core({ mode: 'sleep', level: 1 }), 1, 1],
      ['Core300S', core({ mode: 'auto', level: 3 }), 3, 3],
      ['LV-PUR131S', pur131({ level: 2, levelNew: 7 }), 2, 2],
      ['LV-RH131S', rh131({ level: 3 }), 3, 3],
      ['LAP-V102S-WUS', vital({ workMode: 'auto', manualSpeedLevel: 3, fanSpeedLevel: 0 }), 0, 3],
      ['LAP-V201S-WUS', vital({ powerSwitch: 0, manualSpeedLevel: 4, fanSpeedLevel: 255 }), 0, 4],
      ['LAP-EL551S-WUS', vital({ workMode: 'auto', manualSpeedLevel: 1, fanSpeedLevel: 3 }), 3, 1],
      ['LAP-B851S-WUS', sprout({ manualSpeedLevel: 4, fanSpeedLevel: 1 }), 1, 4],
    ];
    for (const [type, status, running, chosen] of cases) {
      const d = await polled(type, status);
      assert.deepEqual([d.state.fanLevel, d.state.fanSetLevel], [running, chosen], type);
      assert.equal(d.reportsFanSetLevel, running !== chosen, type);
    }
  });
});

describe('purifier capabilities', () => {
  const KEYS = ['timer', 'display', 'childLock', 'airQuality', 'nightlight', 'lightDetection', 'autoPreference', 'autoModeType',
    'resetFilter', 'buzzer', 'autoClean', 'aqiLight', 'healthProtect', 'quietPeriod', 'quietPeriodMode',
    'filterLife', 'carbonFilterLife', 'pm25', 'pm1', 'pm10', 'voc', 'co2', 'no2', 'humidity', 'temperature'];
  const base = ['timer', 'display', 'childLock', 'filterLife'];
  const smart = [...base, 'airQuality', 'pm25', 'autoPreference'];
  const expected: Record<string, string[]> = {
    Core200S: [...base, 'nightlight', 'resetFilter'],
    'LAP-C202S-WUSR': [...base, 'nightlight', 'resetFilter'],
    Core300S: smart,
    Core400S: [...smart, 'resetFilter'],
    Core600S: smart,
    'LAP-V102S-WUS': [...smart, 'lightDetection'],
    'LAP-V102S-WEU': [...smart, 'lightDetection'],
    'LAP-V102S-NEW': [...smart, 'lightDetection'],
    'LAP-V201S-WUS': [...smart, 'lightDetection'],
    'LAP-V201S-NEW': [...smart, 'lightDetection'],
    'LAP-EL551S-WUS': [...base, 'airQuality', 'pm25', 'lightDetection', 'pm1', 'pm10'],
    'LAP-EL551S-AEUR': [...base, 'airQuality', 'pm25', 'lightDetection', 'pm1', 'pm10'],
    'LAP-B851S-WUS': [...smart, 'pm1', 'pm10', 'voc', 'co2', 'humidity', 'temperature'],
    'LV-PUR131S': ['display', 'filterLife', 'airQuality'],
    'LV-RH131S': ['display', 'childLock', 'filterLife', 'airQuality'],
    'LV-RH131S-WM': ['display', 'childLock', 'filterLife', 'airQuality'],
  };
  for (const [type, on] of Object.entries(expected)) {
    it(type, () => {
      const caps = make(type).capabilities;
      assert.deepEqual(Object.keys(caps).sort(), [...KEYS].sort());
      assert.deepEqual(Object.keys(caps).filter((k) => caps[k]).sort(), [...on].sort());
    });
  }

  it('knows the sensors of the Vital Pet and Eleva families', () => {
    const on = (entry: string) => Object.entries(modelSensors(entry, true, [])).filter(([, v]) => v).map(([k]) => k).sort();
    assert.deepEqual(on('LAP-P201S'), ['filterLife', 'pm25', 'voc']);
    assert.deepEqual(on('LAP-P501S'), ['filterLife', 'pm25', 'voc']);
    assert.deepEqual(on('LAP-C341S'), ['carbonFilterLife', 'filterLife', 'pm1', 'pm10', 'pm25']);
    assert.deepEqual(on('LAP-C511S'), ['carbonFilterLife', 'filterLife', 'no2', 'pm1', 'pm10', 'pm25', 'voc']);
    assert.deepEqual(on('LAP-FUTURE'), ['filterLife', 'pm25']);
  });
});

describe('VeSyncAirBypass', () => {
  it('reads status', async () => {
    const d = await polled('Core300S', core({ levelNew: 3, display: false }));
    const s = d.state;
    assert.equal(s.fanLevel, 2);
    assert.equal(s.fanSetLevel, 3);
    assert.equal(s.displayStatus, 'off');
    assert.equal(s.displaySetStatus, 'on');
    assert.equal(s.autoPreferenceType, 'default');
    assert.equal(s.autoRoomSize, 500);
    assert.equal(s.pm25, 7);
    assert.equal(s.airQualityString, 'good');
    await poll(d, without(without(core(), 'air_quality'), 'air_quality_value'));
    assert.equal(s.pm25, null);
    assert.equal(s.airQualityLevel, null);
    assert.equal(s.fanSetLevel, 2);
    await poll(d, core({ air_quality: 9 }));
    assert.equal(s.airQualityLevel, -1);
  });

  it('fills fanSetLevel from the only level Core purifiers report', async () => {
    for (const type of ['Core200S', 'Core300S', 'Core400S', 'Core600S']) {
      const d = await polled(type, core({ level: 1 }));
      assert.deepEqual([d.state.fanLevel, d.state.fanSetLevel], [1, 1], type);
      assert.equal(await d.setFanSpeed(3), true);
      assert.equal(await poll(d, core({ level: 3 })), true);
      assert.deepEqual([d.state.fanLevel, d.state.fanSetLevel], [3, 3], type);
      for (const levelNew of [null, 0]) {
        await poll(d, core({ level: 2, levelNew }));
        assert.equal(d.state.fanSetLevel, 2, `${type} levelNew ${levelNew}`);
      }
      await poll(d, core({ enabled: false, level: 0 }));
      assert.deepEqual([d.state.fanLevel, d.state.fanSetLevel], [0, 0], type);
      await poll(d, core({ level: 2 }));
      assert.equal(await poll(d, without(core(), 'level')), false);
      assert.equal(d.state.fanSetLevel, 2, type);
    }
  });

  it('ignores air quality on Core 200S and reads its night light', async () => {
    const d = await polled('Core200S', core({ night_light: 'dim' }));
    assert.equal(d.state.pm25, null);
    assert.equal(d.state.airQualityLevel, null);
    assert.equal(d.state.nightlightStatus, 'dim');
    assert.equal(await poll(d, core({ night_light: 'disco' })), false);
    assert.equal(d.state.nightlightStatus, 'dim');
  });

  it('keeps state when a required field is missing', async () => {
    const d = await polled('Core300S', core());
    assert.equal(await poll(d, without(core({ enabled: false }), 'level')), false);
    assert.equal(await poll(d, core({ enabled: false, configuration: { display: true } })), false);
    assert.equal(d.state.deviceStatus, 'on');
  });

  it('enters manual mode through setLevel and marks the device on', async () => {
    const d = make('Core300S', { deviceStatus: 'off' });
    assert.equal(await d.setManualMode(), true);
    assert.deepEqual(sent(), [['setLevel', { id: 0, level: 1, type: 'wind' }]]);
    assert.equal(d.state.deviceStatus, 'on');
    assert.equal(d.state.fanSetLevel, 1);
    d.state.deviceStatus = 'off';
    assert.equal(await d.setMode('SLEEP'), true);
    assert.deepEqual(m.payload.data, { mode: 'SLEEP' });
    assert.equal(d.state.mode, 'SLEEP');
    assert.equal(d.state.deviceStatus, 'on');
  });

  it('enters manual mode at the current level, or the lowest when that is out of range', async () => {
    const d = await polled('Core300S', core());
    const cases: [number, number][] = [[1, 1], [2, 2], [3, 3], [0, 1], [4, 1], [255, 1], [-1, 1]];
    for (const [level, want] of cases) {
      await poll(d, core({ mode: 'auto', level }));
      assert.equal(await d.setMode('Manual'), true, `level ${level}`);
      assert.deepEqual(m.payload.data, { id: 0, level: want, type: 'wind' }, `level ${level}`);
      assert.deepEqual([d.state.mode, d.state.fanLevel, d.state.fanSetLevel], ['manual', want, want]);
    }
    await poll(d, core({ mode: 'auto', level: 9 }));
    m.reply(rejected);
    assert.equal(await d.setManualMode(), false);
    assert.deepEqual([d.state.mode, d.state.fanLevel], ['auto', 9]);
  });

  it('refuses unsupported modes and speeds', async () => {
    const d = make('Core200S');
    assert.equal(await d.setMode('auto'), false);
    assert.equal(await d.setMode(3), false);
    assert.equal(await d.setFanSpeed(4), false);
    assert.equal(await make('Core300S').turnOnNightlight(), false);
    assert.equal(m.calls.length, 0);
  });

  it('toggles child lock on only from a known off state', async () => {
    const d = make('Core300S');
    await d.toggleChildLock();
    await d.toggleChildLock();
    assert.deepEqual(sent(), [['setChildLock', { child_lock: false }], ['setChildLock', { child_lock: true }]]);
  });

  it('manages timers', async () => {
    const d = make('Core300S', { deviceStatus: 'off' });
    assert.equal(await d.clearTimer(), false);
    assert.equal(m.calls.length, 0);

    m.reply(v2({}));
    assert.equal(await d.setTimer(600), false);
    assert.equal(d.state.timer, null);

    m.reply(v2({ id: 4 }));
    assert.equal(await d.setTimer(600), true);
    assert.deepEqual(sent()[1], ['addTimer', { action: 'off', total: 600 }]);
    assert.equal(d.state.deviceStatus, 'off');

    m.reply(rejected);
    assert.equal(await d.clearTimer(), false);
    assert.equal(d.state.timer!.id, 4);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual(sent()[3], ['delTimer', { id: 4 }]);
    assert.equal(d.state.timer, null);

    m.reply(v2({ timers: [{ id: 1, remain: 300, total: 900, action: 'off' }] }));
    const t = await d.getTimer();
    assert.deepEqual(t!.toJSON(), { id: 1, timerDuration: 900, action: 'off', timeRemaining: 300, status: 'active' });
    m.reply(rejected);
    assert.equal(await d.getTimer(), null);
    assert.equal(d.state.timer, t);
    m.reply(v2({ timers: [] }));
    assert.equal(await d.getTimer(), null);
    assert.equal(d.state.timer, null);
  });

  for (const power of ['off', 'on']) {
    it(`leaves the power state ${power} through every timer command`, async () => {
      const d = await polled('Core400S', core({ enabled: power === 'on' }));
      m.reply(v2({ id: 1 }));
      assert.equal(await d.setTimer(600), true);
      assert.equal(d.state.deviceStatus, power, 'setTimer');
      m.reply(v2({ timers: [{ id: 1, remain: 500, total: 600, action: 'off' }] }));
      assert.ok(await d.getTimer());
      assert.equal(d.state.deviceStatus, power, 'getTimer');
      assert.equal(await d.clearTimer(), true);
      assert.equal(d.state.deviceStatus, power, 'clearTimer');
      assert.equal(d.state.connectionStatus, 'online');
    });
  }
});

describe('VeSyncAirBaseV2', () => {
  it('reads status', async () => {
    const d = await polled('LAP-EL551S-WUS', vital({ fanSpeedLevel: 255, PM1: 1, PM10: 9, AQPercent: 80, fanRotateAngle: 45, filterOpenState: 1, powerSwitch: 2 }));
    const s = d.state;
    assert.equal(s.deviceStatus, 'unknown');
    assert.equal(s.fanLevel, 0);
    assert.equal(s.fanSetLevel, 3);
    assert.deepEqual([s.pm1, s.pm10, s.aqPercent, s.fanRotateAngle, s.filterOpenState], [1, 9, 80, 45, true]);
    await poll(d, without(vital(), 'autoPreference'));
    assert.deepEqual([s.pm1, s.pm10, s.aqPercent, s.fanRotateAngle], [null, null, null, null]);
    assert.equal(s.autoPreferenceType, 'default');
    assert.equal(s.filterOpenState, true);
  });

  it('builds a timer from timerRemain', async () => {
    const d = await polled('LAP-V102S-WUS', vital({ timerRemain: 120 }));
    assert.deepEqual(d.state.timer!.toJSON(), { id: 1, timerDuration: 120, action: 'off', timeRemaining: 120, status: 'active' });
  });

  it('keeps state on incomplete status and goes offline only for offline errors', async () => {
    const d = await polled('LAP-V102S-WUS', vital());
    assert.equal(await poll(d, without(vital({ powerSwitch: 0 }), 'PM25')), false);
    m.reply(rejected);
    assert.equal(await d.update(), false);
    assert.equal(d.isOnline, true);
    m.reply(offline);
    assert.equal(await d.update(), false);
    assert.equal(d.isOnline, false);
    assert.equal(d.isOn, true);
  });

  it('chooses the manual level', async () => {
    const d = make('LAP-V201S-WUS');
    await d.setManualMode();
    await poll(d, vital({ fanSpeedLevel: 1 }));
    await d.setMode('Manual');
    await poll(d, vital({ fanSpeedLevel: 255 }));
    await d.setManualMode();
    const levels = m.calls.filter((c) => c.body!.payload.method === 'setLevel').map((c) => c.body!.payload.data.manualSpeedLevel);
    assert.deepEqual(levels, [1, 3, 3]);
  });

  for (const [type, status] of [['LAP-V102S-WEU', vital], ['LAP-V201S-WEU', vital], ['LAP-EL551S-WUS', vital], ['LAP-B851S-WEU', sprout]] as const) {
    it(`resumes the remembered manual level on ${type}`, async () => {
      const d = await polled(type, status());
      const top = d.fanLevels[d.fanLevels.length - 1];
      // Running levels seen on real units: 0 in idle auto and 255 while off.
      const cases: [Json, number][] = [
        [{ workMode: 'auto', manualSpeedLevel: 2, fanSpeedLevel: 0 }, 2],
        [{ powerSwitch: 0, workMode: 'sleep', manualSpeedLevel: top, fanSpeedLevel: 255 }, top],
        [{ workMode: 'auto', manualSpeedLevel: 1, fanSpeedLevel: 3 }, 1],
        [{ workMode: 'auto', manualSpeedLevel: 0, fanSpeedLevel: 2 }, 1],
        [{ workMode: 'auto', manualSpeedLevel: top + 1, fanSpeedLevel: 2 }, 1],
        [{ workMode: 'auto', manualSpeedLevel: 255, fanSpeedLevel: 0 }, 1],
      ];
      for (const [extra, want] of cases) {
        const label = JSON.stringify(extra);
        assert.equal(await poll(d, status(extra)), true);
        if (!d.isOn) await d.turnOn();
        assert.equal(await d.setManualMode(), true, label);
        assert.deepEqual(m.payload.data, { levelIdx: 0, manualSpeedLevel: want, levelType: 'wind' }, label);
        assert.deepEqual([d.state.mode, d.state.fanLevel, d.state.fanSetLevel], ['manual', want, want], label);
      }
      await poll(d, status({ workMode: 'auto', manualSpeedLevel: 2, fanSpeedLevel: 0 }));
      m.reply(rejected);
      assert.equal(await d.setManualMode(), false);
      assert.deepEqual([d.state.mode, d.state.fanLevel, d.state.fanSetLevel], ['auto', 0, 2]);
    });
  }

  it('sends the canonical mode and leaves fan level alone', async () => {
    const d = await polled('LAP-V201S-WUS', vital({ powerSwitch: 0 }));
    assert.equal(await d.setMode('PET'), true);
    assert.deepEqual(sent(), [['setPurifierMode', { workMode: 'pet' }]]);
    assert.equal(d.state.mode, 'pet');
    assert.equal(d.state.deviceStatus, 'on');
    assert.equal(d.state.fanLevel, 3);
  });

  it('lets subclasses take over setFanSpeed from setMode', async () => {
    class Sub extends VeSyncAirBaseV2 {
      seen: (number | null | undefined)[] = [];
      override async setFanSpeed(speed?: number | null) { this.seen.push(speed); return true; }
      resolve(mode: string) { return this.resolveMode(mode); }
    }
    const d = make('LAP-V201S-WUS');
    const sub = new Sub(normalizeDeviceDetails({ deviceType: d.deviceType, cid: 'CID' })!, m, d.config);
    assert.equal(sub.resolve('Auto'), 'auto');
    assert.equal(await sub.setMode('manual'), true);
    assert.deepEqual(sub.seen, [1]);
  });

  it('defaults the auto preference', async () => {
    const d = make('LAP-V102S-WUS') as VeSyncAirBaseV2;
    assert.equal(await d.setAutoPreference(), true);
    assert.deepEqual(sent(), [['setAutoPreference', { autoPreferenceType: 'default', roomSize: 600 }]]);
    assert.equal(await d.setAutoPreference('turbo'), false);
  });

  it('does not offer auto preferences on Everest Air but keeps the upstream command', async () => {
    const d = await polled('LAP-EL551S-WUS', vital({ autoPreference: { autoPreferenceType: 'eco', roomSize: 0 } }));
    assert.equal(d.supports('autoPreference'), false);
    assert.equal(d.state.autoPreferenceType, 'eco');
    assert.deepEqual(d.autoPreferences, ['default', 'efficient', 'quiet']);
    assert.equal(await d.setAutoPreference('default'), true);
    assert.deepEqual(sent(), [['setAutoPreference', { autoPreferenceType: 'default', roomSize: 600 }]]);
    assert.equal(make('LAP-V201S-WUS').supports('autoPreference'), true);
  });

  it('offers light detection on the Vital 100S, which pyvesync leaves out', async () => {
    const entry = DEVICE_MAP.find((e) => e.setupEntry === 'LAP-V102S')!;
    for (const type of entry.devTypes) {
      const d = make(type);
      assert.equal(d.supports('lightDetection'), true, type);
      assert.equal(d.supportsLightDetection, false, type);
      assert.equal(d.hasFeature('light_detect'), false, type);
    }
    assert.deepEqual(DEVICE_MAP.filter((e) => hasUnlistedLightDetection(e.setupEntry)).map((e) => e.setupEntry), ['LAP-V102S']);
    assert.equal(make('LAP-V201S-WUS').supportsLightDetection, true);
    assert.equal(make('Core300S').supports('lightDetection'), false);
    assert.equal(make('LAP-B851S-WUS').supports('lightDetection'), false);

    // Status of a LAP-V102S-WEU posted in homebridge-tsvesync issue #11, shortened.
    const d = await polled('LAP-V102S-WEU', {
      powerSwitch: 0, filterLifePercent: 98, workMode: 'sleep', manualSpeedLevel: 3, fanSpeedLevel: 255, AQLevel: 1, PM25: 1,
      screenState: 0, childLockSwitch: 0, screenSwitch: 1, lightDetectionSwitch: 1, environmentLightState: 0,
      autoPreference: { autoPreferenceType: 'default', roomSize: 0 }, scheduleCount: 2, timerRemain: 0,
      efficientModeTimeRemain: 0, errorCode: 0,
    });
    assert.deepEqual([d.state.lightDetectionSwitch, d.state.lightDetectionStatus], ['on', 'off']);
    assert.equal(await d.turnOffLightDetection(), true);
    assert.equal(d.state.lightDetectionSwitch, 'off');
    assert.equal(await d.toggleLightDetection(), true);
    assert.equal(d.state.lightDetectionSwitch, 'on');
    assert.deepEqual(sent(), [
      ['setLightDetection', { lightDetectionSwitch: 0 }],
      ['setLightDetection', { lightDetectionSwitch: 1 }],
    ]);
    m.reply(rejected);
    assert.equal(await d.turnOffLightDetection(), false);
    assert.equal(d.state.lightDetectionSwitch, 'on');
  });

  it('propagates transport errors', async () => {
    m.reply({ code: -16906000, msg: 'slow down' });
    await assert.rejects(make('LAP-V102S-WUS').turnOn(), VeSyncRateLimitError);
  });
});

for (const type of ['LAP-V102S-WUS', 'LAP-EL551S-WUS', 'LAP-B851S-WUS']) {
  describe(`V2 timers on ${type}`, () => {
    const add = (total: number) => ['addTimerV2', { startAct: [{ type: 'powerSwitch', num: 0, act: 0 }], total }];

    it('reads the first timer with getTimerV2', async () => {
      const d = make(type, { deviceStatus: 'off' });
      m.reply(v2({ timers: [{ id: 5, remain: 1777, total: 1800, startAct: [{ type: 'powerSwitch', act: 0, num: 0 }] }] }));
      const t = await d.getTimer();
      assert.deepEqual(sent(), [['getTimerV2', {}]]);
      assert.equal(d.state.timer, t);
      assert.deepEqual(t!.toJSON(), { id: 5, timerDuration: 1800, action: 'off', timeRemaining: 1777, status: 'active' });
      assert.equal(d.state.deviceStatus, 'off');
    });

    it('maps the timer action', async () => {
      const d = make(type);
      m.reply(v2({ timers: [{ id: 1, remain: 10, total: 20, startAct: [{ type: 'powerSwitch', act: 1, num: 0 }] }] }));
      assert.equal((await d.getTimer())!.action, 'on');
      m.reply(v2({ timers: [{ id: 1, remain: 10, total: 20 }] }));
      assert.equal((await d.getTimer())!.action, 'off');
    });

    it('clears state on an empty list and keeps it on failure', async () => {
      const d = make(type);
      const known = new Timer({ timerDuration: 60, action: 'off' });
      d.state.timer = known;
      m.reply(rejected, v2({ timers: [{ id: 1 }] }));
      assert.equal(await d.getTimer(), null);
      assert.equal(await d.getTimer(), null);
      assert.equal(d.state.timer, known);
      for (const empty of [{ timers: [] }, {}]) {
        d.state.timer = known;
        m.reply(v2(empty));
        assert.equal(await d.getTimer(), null);
        assert.equal(d.state.timer, null);
      }
    });

    it('adds a timer and cancels it by the returned id', async () => {
      const d = make(type);
      m.reply(v2({ id: 7 }));
      assert.equal(await d.setTimer(1800), true);
      assert.deepEqual(d.state.timer!.toJSON(), { id: 7, timerDuration: 1800, action: 'off', timeRemaining: 1800, status: 'active' });
      assert.equal(await d.clearTimer(), true);
      assert.equal(d.state.timer, null);
      assert.deepEqual(sent(), [add(1800), ['delTimerV2', { id: 7 }]]);
    });

    it('falls back to id 1 when the add response has none', async () => {
      const d = make(type);
      for (const reply of [v2({}), bare, { code: 0 }, v2({ id: null }), v2({ id: 'x' })]) {
        m.reply(reply);
        assert.equal(await d.setTimer(600, 'off'), true);
        assert.equal(d.state.timer!.id, 1);
        assert.equal(d.lastResponse!.code, 0);
      }
    });

    it('replaces a running timer without reading it first', async () => {
      const d = make(type);
      d.state.timer = new Timer({ timerDuration: 60, action: 'off', id: 3 });
      m.reply(v2({ id: 1 }));
      assert.equal(await d.setTimer(900, null), true);
      assert.deepEqual(sent(), [add(900)]);
      assert.equal(d.state.timer!.timerDuration, 900);
    });

    it('refuses actions other than off', async () => {
      const d = make(type);
      assert.equal(await d.setTimer(600, 'on'), false);
      assert.equal(m.calls.length, 0);
    });

    it('cancels id 1 when no timer is known', async () => {
      const d = make(type);
      assert.equal(await d.clearTimer(), true);
      assert.deepEqual(sent(), [['delTimerV2', { id: 1 }]]);
    });

    it('keeps state when the device refuses', async () => {
      const d = make(type, { deviceStatus: 'off' });
      m.reply(v2({}, 11005000));
      assert.equal(await d.setTimer(600), false);
      assert.equal(d.state.timer, null);
      const known = new Timer({ timerDuration: 60, action: 'off' });
      d.state.timer = known;
      m.reply(rejected);
      assert.equal(await d.clearTimer(), false);
      assert.equal(d.state.timer, known);
    });
  });
}

describe('VeSyncAirSprout', () => {
  const level = (n: number) => ['setLevel', { levelIdx: 0, manualSpeedLevel: n, levelType: 'wind' }];

  it('has four fan levels and no sleep mode', async () => {
    for (const type of ['LAP-B851S-WUS', 'LAP-B851S-WNA', 'LAP-B851S-WEU', 'LAP-BAY-MAX01S']) {
      const d = make(type);
      assert.deepEqual(d.fanLevels, [1, 2, 3, 4], type);
      assert.deepEqual(d.modes, ['manual', 'auto'], type);
    }
    const d = await polled('LAP-B851S-WUS', sprout());
    assert.equal(await d.setSleepMode(), false);
    assert.equal(await d.setMode('sleep'), false);
    assert.equal(await d.setMode('Sleep'), false);
    assert.equal(m.calls.length, 0);
    assert.equal(d.state.mode, 'auto');
    assert.equal(await d.setMode('AUTO'), true);
    assert.deepEqual(sent(), [['setPurifierMode', { workMode: 'auto' }]]);
    // Other V2 purifiers keep what the device map lists.
    assert.ok(make('LAP-V102S-WUS').modes.includes('sleep'));
    assert.deepEqual(make('LAP-EL551S-WUS').fanLevels, [1, 2, 3]);
  });

  it('reaches the fourth fan level', async () => {
    const d = await polled('LAP-B851S-WUS', sprout());
    assert.equal(await d.setFanSpeed(4), true);
    assert.deepEqual(sent(), [level(4)]);
    assert.deepEqual([d.state.mode, d.state.fanLevel, d.state.fanSetLevel], ['manual', 4, 4]);
    m.calls = [];
    for (const bad of [0, 5, 3.5]) assert.equal(await d.setFanSpeed(bad), false);
    assert.equal(m.calls.length, 0);

    await poll(d, sprout({ workMode: 'manual', fanSpeedLevel: 3, manualSpeedLevel: 3 }));
    m.calls = [];
    await d.setFanSpeed();
    await d.setFanSpeed();
    assert.deepEqual(sent(), [level(4), level(1)]);

    await poll(d, sprout({ workMode: 'auto', fanSpeedLevel: 2, manualSpeedLevel: 4 }));
    m.reply(rejected);
    assert.equal(await d.setFanSpeed(4), false);
    assert.deepEqual([d.state.mode, d.state.fanLevel], ['auto', 2]);
    m.calls = [];
    assert.equal(await d.setManualMode(), true);
    assert.deepEqual(sent(), [level(4)], 'manual resumes a remembered level 4');
  });

  it('reads its extra sensors', async () => {
    const d = await polled('LAP-B851S-WUS', sprout({ fanSpeedLevel: 255, filterLifePercent: 72, nightLight: { nightLightSwitch: 1, brightness: 40, colorTemperature: 3000 } }));
    const s = d.state;
    assert.deepEqual([s.pm1, s.pm25, s.pm10, s.aqPercent, s.voc, s.co2, s.humidity], [10, 3, 5, 75, 120, 669, 50]);
    assert.equal(s.fanLevel, 0);
    assert.equal(s.filterLife, 72);
    assert.equal(s.autoRoomSize, 630);
    assert.equal(s.nightlightStatus, 'on');
    assert.equal(s.nightlightBrightness, 40);
    assert.equal(s.lightDetectionSwitch, null);
  });

  it('reads filter life and night light from a real response', async () => {
    // Status of a LAP-B851S-WEU posted in pyvesync PR #332.
    const d = make('LAP-B851S-WEU');
    assert.equal(await poll(d, {
      powerSwitch: 1, filterLifePercent: 72, workMode: 'auto', manualSpeedLevel: 1, fanSpeedLevel: 2, PM25: 12, PM1: 1, PM10: 21,
      screenState: 0, childLockSwitch: 0, screenSwitch: 0, environmentLightState: 0, lampType: 0, roomSize: 242, lampSwitch: 0,
      autoPreference: { autoPreferenceType: 'quiet', roomSize: 227 }, scheduleCount: 0, timerRemain: 0, efficientModeTimeRemain: 427,
      humidity: 52, AQI: 88, AQLevel: 2, VOC: 227, CO2: 1188, temperature: 789,
      nightLight: { nightLightSwitch: 0, brightness: 50, colorTemperature: 2750 },
      breathingLamp: { breathingLampSwitch: 0, colorTemperature: 2750, timeInterval: 5, brightnessStart: 10, brightnessEnd: 90 },
      errorCode: 0, dumpedState: 0, babySleepSwitch: 1, powerSoundSwitch: 1,
    }), true);
    assert.equal(d.supports('filterLife'), true);
    assert.deepEqual([d.state.filterLife, d.state.nightlightStatus, d.state.nightlightBrightness], [72, 'off', 50]);
    assert.equal(d.state.temperature, 78);
  });

  it('leaves filter life unknown when it is missing or unreadable', async () => {
    const d = await polled('LAP-B851S-WUS', sprout());
    assert.equal(d.state.filterLife, null);
    for (const missing of [undefined, null, 'abc', {}]) {
      await poll(d, sprout({ filterLifePercent: 0 }));
      assert.equal(d.state.filterLife, 0);
      assert.equal(await poll(d, sprout({ filterLifePercent: missing, humidity: 40 })), true);
      assert.equal(d.state.filterLife, null);
      assert.equal(d.state.humidity, 40);
    }
  });

  it('ignores a missing or malformed night light', async () => {
    const d = await polled('LAP-B851S-WUS', sprout({ nightLight: {} }));
    assert.deepEqual([d.state.nightlightStatus, d.state.nightlightBrightness], [null, null]);
    await poll(d, sprout({ nightLight: { nightLightSwitch: 1, brightness: 60, colorTemperature: 2750 } }));
    for (const odd of [undefined, null, 'on', [], {}, { nightLightSwitch: 0 }, { nightLightSwitch: 0, brightness: 'x', colorTemperature: 2750 }]) {
      assert.equal(await poll(d, sprout({ nightLight: odd, humidity: 41 })), true, JSON.stringify(odd));
      assert.equal(d.state.humidity, 41);
      assert.deepEqual([d.state.nightlightStatus, d.state.nightlightBrightness], ['on', 60]);
    }
    await poll(d, sprout({ nightLight: { nightLightSwitch: false, brightness: 0, colorTemperature: 2750 } }));
    assert.deepEqual([d.state.nightlightStatus, d.state.nightlightBrightness], ['off', 0]);
  });

  it('converts Fahrenheit to Celsius', async () => {
    const d = make('LAP-B851S-WUS');
    assert.equal(d.state.temperatureCelsius, null);
    await poll(d, sprout({ temperature: 779 }));
    assert.equal(d.state.temperature, 77);
    assert.equal(d.state.temperatureCelsius, 25);
    assert.equal(d.state.toJSON().temperatureCelsius, 25);
    await poll(d, sprout({ temperature: 320 }));
    assert.equal(d.state.temperatureCelsius, 0);
    assert.equal(make('Core300S').state.temperatureCelsius, null);
  });

  it('accepts null readings but requires the keys', async () => {
    const d = await polled('LAP-B851S-WUS', sprout({ fanSpeedLevel: null, manualSpeedLevel: null, AQLevel: null, PM25: null, humidity: null, temperature: null }));
    assert.equal(d.state.fanLevel, null);
    assert.equal(d.state.airQualityLevel, null);
    assert.equal(d.state.humidity, null);
    assert.equal(d.state.temperature, 0);
    assert.equal(d.state.temperatureCelsius, null);
    assert.equal(await d.setManualMode(), true);
    assert.equal(m.payload.data.manualSpeedLevel, 1);
    await poll(d, sprout({ temperature: 0 }));
    assert.ok(Math.abs(d.state.temperatureCelsius! - -160 / 9) < 1e-9);
    assert.equal(await poll(d, without(sprout(), 'CO2')), false);
  });
});

describe('VeSyncAir131', () => {
  it('reads status over bypass V1', async () => {
    const d = make('LV-PUR131S');
    assert.equal(await poll(d, pur131({ airQuality: 'fine', connectionStatus: 'offline', level: null })), true);
    assert.equal(m.last.path, '/cloud/v1/deviceManaged/deviceDetail');
    const s = d.state;
    assert.equal(s.connectionStatus, 'offline');
    assert.equal(s.activeTime, 120);
    assert.equal(s.airQualityLevel, 3);
    assert.equal(s.fanLevel, 0);
    assert.equal(s.pm25, null);
    assert.equal(s.childLock, null);
    await poll(d, without(pur131(), 'filterLife'));
    assert.equal(s.filterLife, 80);
    assert.equal(s.fanSetLevel, 2);
  });

  it('rejects incomplete status', async () => {
    const d = make('LV-PUR131S');
    assert.equal(await poll(d, without(pur131(), 'activeTime')), false);
    m.reply({ code: 0 });
    assert.equal(await d.update(), false);
    assert.equal(d.state.mode, 'unknown');
    assert.equal(await poll(d, pur131({ screenStatus: 'dim' })), false);
    assert.equal(d.state.filterLife, 80);
    assert.equal(d.state.mode, 'unknown');
  });

  it('sends commands', async () => {
    const d = await polled('LV-PUR131S', pur131({ deviceStatus: 'off' }));
    m.fallback = v1();
    assert.equal(await d.setManualMode(), true);
    assert.equal(m.last.path, '/cloud/v1/deviceManaged/airPurifierSpeedCtl');
    assert.equal(m.last.body!.level, 2);
    assert.equal(d.state.mode, 'manual');
    assert.equal(d.state.deviceStatus, 'off');
    await d.setFanSpeed();
    await d.setFanSpeed();
    assert.equal(d.state.fanLevel, 1);
    assert.equal(await d.setMode('AUTO'), false);
    assert.equal(await d.setFanSpeed(2.5), false);
    assert.equal(await d.toggleChildLock(true), false);
    assert.equal(await d.setTimer(60), false);
    assert.equal(m.calls.length, 3);
    await d.turnOff();
    assert.equal(m.last.body!.status, 'off');
  });
});

describe('VeSyncAirRH131', () => {
  it('reads status', async () => {
    const d = await polled('LV-RH131S', rh131({ child_lock: true, display: false }));
    const s = d.state;
    assert.equal(s.airQualityLevel, 3);
    assert.equal(s.childLock, true);
    assert.equal(s.displaySetStatus, 'off');
    assert.equal(s.pm25, null);
    await poll(d, rh131({ air_quality: 0 }));
    assert.equal(s.airQualityLevel, -1);
    assert.equal(await poll(d, without(rh131(), 'buzzer')), false);
  });

  it('sends every mode as setPurifierMode', async () => {
    const d = make('LV-RH131S', { deviceStatus: 'off' });
    assert.equal(await d.setManualMode(), true);
    assert.equal(await d.setFanSpeed(3), true);
    assert.equal(await d.toggleChildLock(), true);
    assert.equal(await d.turnOffDisplay(), true);
    assert.deepEqual(sent(), [
      ['setPurifierMode', { mode: 'manual' }],
      ['setLevel', { level: 3, id: 0, type: 'wind' }],
      ['setChildLock', { child_lock: true }],
      ['setDisplay', { state: false }],
    ]);
    assert.equal(d.state.displayStatus, 'off');
    assert.equal(d.state.deviceStatus, 'off');
  });
});
