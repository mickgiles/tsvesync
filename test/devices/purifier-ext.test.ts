import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  PurifierAqiLightMode, PurifierHealthProtectProfile, PurifierQuietPeriodMode,
} from '../../src/core/const';
import { DEVICE_MAP } from '../../src/core/deviceMap';
import { VeSyncRateLimitError } from '../../src/core/errors';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import {
  VeSyncAirEleva, VeSyncAirEleva500, VeSyncAirTimerV2, VeSyncAirVitalPet, VeSyncAirVitalPetPro, drivers,
} from '../../src/devices/purifier/drivers-v2ext';
import { VeSyncAirBaseV2 } from '../../src/devices/purifier/v2';
import { MockManager, v2 } from '../helpers/mock';

const PET = 'LAP-P201S-WUS';
const PRO = 'LAP-P501S-WUS';
const E300 = 'LAP-C341S-WUSZ';
const E500 = 'LAP-C511S-WUS';

const COMMON = {
  powerSwitch: 1, workMode: 'manual', manualSpeedLevel: 2, fanSpeedLevel: 2, AQLevel: 2, PM25: 12,
  filterLifePercent: 90, screenState: 1, screenSwitch: 1, childLockSwitch: 0, scheduleCount: 0, timerRemain: 0, errorCode: 0,
};
const PET_STATUS: Json = {
  ...COMMON, VOC: 3, filterRemainDay: 120, filterOpenState: 1, buzzerSwitch: 1, errorCodes: [], odorLevel: 1,
  screenPreference: { screenOnType: 1, screenStartTime: 25200, screenEndTime: 75600 },
  childLockPreference: { childLockAutoSwitch: 1, childLockAutoSwitchTime: 120 },
};
const PRO_STATUS: Json = {
  ...PET_STATUS, autoCleanPreference: { autoCleanState: 1, autoCleanRemainTime: 40, autoCleanTotalTime: 60, previousCleanTime: 20 },
};
const ELEVA_STATUS: Json = {
  ...COMMON, lightDetectionSwitch: 1, environmentLightState: 0, filterRemainDay: 686, carbonFilterLifePercent: 86,
  preFilterLifePercent: 50, PM1: 5, PM10: 15, AQI: 40, autoPreference: { autoPreferenceType: 'default' },
  aqiLightMode: 1, group: 2, standbyGuardSwitch: 1, manualGuardSwitch: 0, sleepGuardSwitch: 1,
  quietPeriod: { quietPeriodSwitch: 0, modeIdx: 0, startTime: 79200, endTime: 21600 }, errorCodes: [],
};
const E500_STATUS: Json = { ...ELEVA_STATUS, VOC: 400, NO2: 6 };
const STATUS: Record<string, Json> = { [PET]: PET_STATUS, [PRO]: PRO_STATUS, [E300]: ELEVA_STATUS, [E500]: E500_STATUS };
const ALL = Object.keys(STATUS);
const REJECTED = v2({}, 11000000);

let m: MockManager;
const realNow = clock.now;
beforeEach(() => {
  m = new MockManager();
  clock.now = () => 1_800_000_000;
});
afterEach(() => { clock.now = realNow; });

async function poll(dev: VeSyncAirTimerV2, status: Json): Promise<boolean> {
  m.reply(v2(status));
  const ok = await dev.update();
  m.calls = [];
  return ok;
}
async function ready<T extends VeSyncAirTimerV2 = VeSyncAirTimerV2>(type: string, extra: Json = {}): Promise<T> {
  const dev = m.device<T>(type);
  assert.equal(await poll(dev, { ...STATUS[type], ...extra }), true);
  return dev;
}
function sent(method: string, data: Json): void {
  assert.equal(m.last.path, '/cloud/v2/deviceManaged/bypassV2');
  assert.deepEqual(m.payload, { method, data, source: 'APP' });
}
async function refused(call: Promise<boolean>): Promise<void> {
  const before = m.calls.length;
  assert.equal(await call, false);
  assert.equal(m.calls.length, before);
}
const without = (o: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

describe('purifier-ext registration and capabilities', () => {
  it('registers every mapped class and keeps the hierarchy', () => {
    for (const name of Object.keys(drivers)) assert.ok(DEVICE_MAP.some((e) => e.className === name), name);
    const pro = m.device(PRO);
    const e500 = m.device(E500);
    assert.ok(pro instanceof VeSyncAirVitalPetPro && pro instanceof VeSyncAirVitalPet);
    assert.ok(e500 instanceof VeSyncAirEleva500 && e500 instanceof VeSyncAirEleva);
    for (const d of [pro, e500]) assert.ok(d instanceof VeSyncAirTimerV2 && d instanceof VeSyncAirBaseV2);
    assert.equal(m.device('LAP-C341S-WUS').constructor, VeSyncAirEleva);
    assert.equal(m.device('LAP-P201S-WEU').constructor, VeSyncAirVitalPet);
  });

  const KEYS = ['pm25', 'pm1', 'pm10', 'voc', 'no2', 'co2', 'filterLife', 'carbonFilterLife', 'childLock', 'display', 'autoPreference',
    'autoModeType', 'quietPeriod', 'quietPeriodMode', 'resetFilter', 'timer'];
  const SHARED = ['pm25', 'filterLife', 'childLock', 'display', 'timer'];
  const EXPECTED: Record<string, string[]> = {
    [PET]: ['voc', 'autoModeType'],
    [PRO]: ['voc', 'autoModeType'],
    [E300]: ['pm1', 'pm10', 'carbonFilterLife', 'quietPeriod'],
    [E500]: ['pm1', 'pm10', 'carbonFilterLife', 'voc', 'no2', 'quietPeriod', 'quietPeriodMode'],
  };
  const OTHER: Record<string, string[]> = {
    [PET]: ['buzzer'],
    [PRO]: ['buzzer', 'autoClean'],
    [E300]: ['lightDetection', 'aqiLight', 'healthProtect'],
    [E500]: ['lightDetection', 'aqiLight', 'healthProtect'],
  };

  for (const type of ALL) {
    it(`reports accurate capabilities for ${type}`, async () => {
      const dev = await ready(type);
      const caps = dev.capabilities;
      for (const k of KEYS) assert.equal(caps[k], [...SHARED, ...EXPECTED[type]].includes(k), k);
      for (const k of ['buzzer', 'autoClean', 'lightDetection', 'aqiLight', 'healthProtect', 'nightlight', 'humidity', 'temperature']) {
        assert.equal(caps[k], OTHER[type].includes(k), k);
      }
      assert.equal(caps.airQuality, true);
      for (const k of ['pm25', 'pm1', 'pm10', 'voc', 'no2', 'co2', 'filterLife', 'carbonFilterLife'] as const) {
        assert.equal(dev.state[k] !== null, caps[k], `${k} reading`);
      }
    });
  }

  it('reports the status lag', () => {
    for (const type of ALL) assert.equal(m.device<VeSyncAirTimerV2>(type).statusLagSeconds, 200, type);
  });

  it('reports the chosen fan level separately from the running one', async () => {
    for (const type of ALL) {
      const dev = await ready(type, { workMode: 'sleep', manualSpeedLevel: 3, fanSpeedLevel: 1 });
      assert.equal(dev.reportsFanSetLevel, true, type);
      assert.deepEqual([dev.state.fanLevel, dev.state.fanSetLevel], [1, 3], type);
      await poll(dev, { ...STATUS[type], powerSwitch: 0, manualSpeedLevel: 2, fanSpeedLevel: 255 });
      assert.deepEqual([dev.state.fanLevel, dev.state.fanSetLevel], [0, 2], type);
    }
  });
});

describe('VeSyncAirTimerV2', () => {
  it('sets, reads and clears a timer by id', async () => {
    const dev = await ready(PET);
    m.reply(v2({ id: 7 }));
    assert.equal(await dev.setTimer(1800), true);
    sent('addTimerV2', { startAct: [{ type: 'powerSwitch', num: 0, act: 0 }], total: 1800 });
    assert.deepEqual(dev.state.timer!.toJSON(), { id: 7, timerDuration: 1800, action: 'off', timeRemaining: 1800, status: 'active' });

    m.reply(v2({ timers: [{ id: 9, remain: 500, total: 600, startAct: [{ type: 'powerSwitch', act: 1, num: 0 }] }] }));
    const t = await dev.getTimer();
    sent('getTimerV2', {});
    assert.equal(t, dev.state.timer);
    assert.deepEqual(t!.toJSON(), { id: 9, timerDuration: 600, action: 'on', timeRemaining: 500, status: 'active' });

    assert.equal(await dev.clearTimer(), true);
    sent('delTimerV2', { id: 9 });
    assert.equal(dev.state.timer, null);
  });

  it('falls back to id 1', async () => {
    const dev = await ready(E300);
    assert.equal(await dev.clearTimer(), true);
    sent('delTimerV2', { id: 1 });
    for (const body of [{ code: 0 }, { code: 0, result: { code: 0 } }, v2({}), v2({ id: null }), v2({ id: 'x' })]) {
      m.reply(body);
      assert.equal(await dev.setTimer(600, 'off'), true);
      assert.equal(dev.state.timer!.id, 1);
      assert.equal(dev.lastResponse!.code, 0);
    }
    m.reply(v2({ id: 0 }));
    await dev.setTimer(600, null);
    assert.equal(dev.state.timer!.id, 0);
  });

  it('handles empty and malformed timer lists', async () => {
    const dev = await ready(E500);
    m.reply(v2({ timers: [{ id: 3, remain: 100, total: 200 }] }));
    assert.equal((await dev.getTimer())!.action, 'off');
    for (const bad of [v2({ timers: null }), v2({ timers: [{ id: 3 }] }), REJECTED]) {
      m.reply(bad);
      assert.equal(await dev.getTimer(), null);
      assert.equal(dev.state.timer!.id, 3);
    }
    m.reply(v2({}));
    assert.equal(await dev.getTimer(), null);
    assert.equal(dev.state.timer, null);
  });

  it('refuses other actions and keeps state on rejection', async () => {
    const dev = await ready(PRO);
    await refused(dev.setTimer(600, 'on'));
    const t = (dev.state.timer = new Timer({ timerDuration: 100, action: 'off', id: 4 }));
    m.reply(REJECTED, REJECTED);
    assert.equal(await dev.setTimer(600), false);
    assert.equal(await dev.clearTimer(), false);
    assert.equal(dev.state.timer, t);
  });

  for (const type of [PET, E300]) {
    it(`syncs the timer from status on ${type}`, async () => {
      const dev = await ready(type, { timerRemain: 900 });
      assert.deepEqual(dev.state.timer!.toJSON(), { id: 1, timerDuration: 900, action: 'off', timeRemaining: 900, status: 'active' });
      dev.state.timer = new Timer({ timerDuration: 1800, action: 'off', id: 5 });
      await poll(dev, { ...STATUS[type], timerRemain: 700 });
      assert.deepEqual(dev.state.timer!.toJSON(), { id: 5, timerDuration: 1800, action: 'off', timeRemaining: 700, status: 'active' });
      await poll(dev, { ...STATUS[type], timerRemain: 0 });
      assert.equal(dev.state.timer, null);
    });
  }
});

describe('purifier-ext shared behavior', () => {
  for (const type of ALL) {
    it(`keeps state on an incomplete status and maps edge values on ${type}`, async () => {
      const dev = await ready(type);
      assert.equal(await poll(dev, without({ ...STATUS[type], PM25: 99 }, 'scheduleCount')), false);
      assert.equal(dev.state.pm25, 12);
      await poll(dev, { ...STATUS[type], fanSpeedLevel: 255, AQLevel: 9, powerSwitch: 2 });
      assert.equal(dev.state.fanLevel, 0);
      assert.equal(dev.state.airQualityLevel, -1);
      assert.equal(dev.state.deviceStatus, 'unknown');
    });

    it(`refuses unsupported and invalid commands on ${type}`, async () => {
      const dev = await ready(type);
      await refused(dev.resetFilter());
      await refused(dev.setAutoPreference('default'));
      await refused(dev.setMode('turbo'));
      await refused(dev.setMode(1));
      await refused(dev.setNightlightMode('on'));
    });
  }

  it('propagates transport errors', async () => {
    const dev = await ready(E500);
    m.reply({ code: -16906000, msg: 'too frequent', result: null });
    await assert.rejects(dev.setQuietPeriodMode('customized'), VeSyncRateLimitError);
    assert.equal(dev.state.quietPeriodMode, 'light_control');
  });
});

describe('VeSyncAirVitalPet', () => {
  it('parses status', async () => {
    const { state: s } = await ready(PRO, { workMode: 'odorShieldQuiet', screenState: 0 });
    assert.equal(s.mode, 'auto');
    assert.equal(s.autoModeType, 'odorShieldQuiet');
    assert.equal(s.voc, 3);
    assert.equal(s.filterRemainDay, 120);
    assert.equal(s.filterOpenState, true);
    assert.equal(s.displayStatus, 'off');
    assert.equal(s.displaySetStatus, 'on');
    assert.deepEqual([s.displayOnType, s.displayStartTime, s.displayEndTime], [1, 25200, 75600]);
    assert.deepEqual([s.childLock, s.childLockAutoSwitch, s.childLockAutoTime], [false, 1, 120]);
    assert.equal(s.buzzerStatus, 'off');
    assert.deepEqual([s.autoCleanStatus, s.autoCleanRemaining, s.autoCleanTotal], [true, 40, 60]);
    assert.equal(s.lightDetectionSwitch, null);
  });

  it('keeps preferences and the auto type when a later status omits them', async () => {
    const dev = await ready(PRO, { workMode: 'odorShieldPerformance' });
    await poll(dev, { ...COMMON, workMode: 'sleep' });
    const s = dev.state;
    assert.equal(s.mode, 'sleep');
    assert.equal(s.autoModeType, 'odorShieldPerformance');
    assert.equal(s.voc, null);
    assert.equal(s.filterRemainDay, null);
    assert.equal(s.filterOpenState, true);
    assert.equal(s.displayOnType, 1);
    assert.equal(s.childLockAutoTime, 120);
    assert.equal(s.buzzerStatus, 'off');
    assert.equal(s.autoCleanStatus, true);
  });

  it('maps auto and manual modes', async () => {
    const dev = m.device<VeSyncAirVitalPet>(PET, { deviceStatus: 'off' });
    assert.equal(await dev.setAutoMode(), true);
    sent('setPurifierMode', { workMode: 'odorShieldBalanced' });
    assert.equal(dev.state.deviceStatus, 'on');
    assert.equal(await dev.setAutoModeType('ODORSHIELDQUIET'), true);
    sent('setPurifierMode', { workMode: 'odorShieldQuiet' });
    assert.equal(await dev.setManualMode(), true);
    sent('setLevel', { levelIdx: 0, manualSpeedLevel: 1, levelType: 'wind' });
    assert.equal(await dev.setMode('AUTO'), true);
    sent('setPurifierMode', { workMode: 'odorShieldQuiet' });
    assert.equal(dev.state.fanLevel, 1);
    assert.equal(await dev.setSleepMode(), true);
    sent('setPurifierMode', { workMode: 'sleep' });

    Object.assign(dev.state, { fanLevel: 0, fanSetLevel: 3 });
    assert.equal(await dev.setManualMode(), true);
    sent('setLevel', { levelIdx: 0, manualSpeedLevel: 3, levelType: 'wind' });
    dev.state.fanSetLevel = 8;
    await refused(dev.setManualMode());
    await refused(dev.setMode('odorShieldQuiet'));
    await refused(dev.setAutoModeType('turbo'));
    await refused(dev.setAutoModeType(null as any));
  });

  it('re-sends display preferences', async () => {
    const dev = m.device<VeSyncAirVitalPet>(PET);
    await refused(dev.turnOnDisplay());
    assert.equal(await dev.turnOffDisplay(), true);
    sent('setDisplay', { screenSwitch: 0 });
    await poll(dev, PET_STATUS);
    assert.equal(await dev.turnOnDisplay(), true);
    sent('setDisplay', { screenOnType: 1, screenSwitch: 1 });
    assert.equal(dev.state.displaySetStatus, 'on');

    await poll(dev, { ...PET_STATUS, screenPreference: { screenOnType: 2, screenStartTime: 0, screenEndTime: 3600 } });
    assert.equal(await dev.turnOnDisplay(), true);
    sent('setDisplay', { screenEndTime: 3600, screenOnType: 2, screenStartTime: 0, screenSwitch: 1 });
    await poll(dev, { ...PET_STATUS, screenPreference: { screenOnType: 2 } });
    await refused(dev.turnOnDisplay());
    await poll(dev, { ...PET_STATUS, screenPreference: { screenOnType: 5 } });
    assert.equal(await dev.turnOnDisplay(), true);
    sent('setDisplay', { screenOnType: 5, screenSwitch: 1 });
  });

  it('re-sends child lock preferences', async () => {
    const dev = m.device<VeSyncAirVitalPet>(PET);
    await refused(dev.toggleChildLock());
    await poll(dev, PET_STATUS);
    assert.equal(await dev.toggleChildLock(), true);
    sent('setChildLock', { childLockAutoSwitch: 1, childLockAutoSwitchTime: 120, childLockSwitch: 1 });
    assert.equal(dev.state.childLock, true);
    m.reply(REJECTED);
    assert.equal(await dev.turnOffChildLock(), false);
    assert.equal(dev.state.childLock, true);
  });

  it('inverts the buzzer wire value', async () => {
    const dev = await ready(PET);
    assert.equal(await dev.toggleBuzzer(), true);
    sent('setBuzzer', { buzzerSwitch: 0 });
    assert.equal(dev.state.buzzerStatus, 'on');
    assert.equal(await dev.turnOffBuzzer(), true);
    sent('setBuzzer', { buzzerSwitch: 1 });
    assert.equal(dev.state.buzzerStatus, 'off');
  });

  it('offers self-cleaning only on the Pro', async () => {
    const pet = await ready(PET);
    await refused(pet.toggleAutoClean());
    await refused(pet.toggleLightDetection(true));
    await refused(pet.toggleQuietPeriod(true));
    const pro = await ready(PRO);
    assert.equal(await pro.toggleAutoClean(), true);
    sent('setAutoClean', { autoCleanState: 2 });
    assert.equal(pro.state.autoCleanStatus, false);
    assert.equal(await pro.turnOnAutoClean(), true);
    sent('setAutoClean', { autoCleanState: 1 });
  });
});

describe('VeSyncAirEleva', () => {
  it('parses status and clears absent settings', async () => {
    const dev = await ready(E500);
    const s = dev.state;
    assert.deepEqual([s.pm1, s.pm25, s.pm10, s.aqPercent, s.voc, s.no2], [5, 12, 15, 40, 400, 6]);
    assert.deepEqual([s.filterLife, s.carbonFilterLife, s.preFilterLife, s.filterRemainDay], [90, 86, 50, 686]);
    assert.deepEqual([s.lightDetectionSwitch, s.lightDetectionStatus], ['on', 'off']);
    assert.deepEqual([s.autoPreferenceType, s.autoRoomSize], ['default', null]);
    assert.deepEqual([s.aqiLightMode, s.healthProtectProfile, s.adaptiveStart, s.dynamicManual, s.dynamicSleep],
      ['bright', 'focused_care', true, false, true]);
    assert.deepEqual([s.quietPeriodSwitch, s.quietPeriodMode, s.quietPeriodStart, s.quietPeriodEnd], [false, 'light_control', 79200, 21600]);

    await poll(dev, { ...COMMON, lightDetectionSwitch: 0, environmentLightState: 0, aqiLightMode: 9, buzzerSwitch: 1 });
    assert.equal(s.autoPreferenceType, 'default');
    for (const k of ['pm1', 'voc', 'aqiLightMode', 'healthProtectProfile', 'adaptiveStart', 'quietPeriodSwitch',
      'quietPeriodMode', 'quietPeriodStart', 'quietPeriodEnd', 'buzzerStatus'] as const) assert.equal(s[k], null, k);
  });

  it('sends manual as a work mode and turbo as level 4', async () => {
    const dev = m.device<VeSyncAirEleva>(E300);
    assert.equal(await dev.setManualMode(), true);
    sent('setPurifierMode', { workMode: 'manual' });
    assert.equal(dev.state.fanLevel, null);
    await poll(dev, { ...ELEVA_STATUS, workMode: 'sleep', fanSpeedLevel: 0, manualSpeedLevel: 3 });
    assert.equal(await dev.setMode('Manual'), true);
    assert.equal(dev.state.fanLevel, 3);
    dev.state.fanLevel = 1;
    assert.equal(await dev.setFanSpeed(), true);
    sent('setLevel', { levelIdx: 0, manualSpeedLevel: 4, levelType: 'wind' });
    assert.equal(await dev.setAutoMode(), true);
    sent('setPurifierMode', { workMode: 'auto' });
    assert.equal(await dev.setTurboMode(), true);
    sent('setLevel', { levelIdx: 0, manualSpeedLevel: 4, levelType: 'wind' });
    assert.equal(dev.state.mode, 'manual');
  });

  it('sends commands even when state already matches', async () => {
    const dev = await ready(E300);
    assert.equal(await dev.turnOn(), true);
    sent('setSwitch', { powerSwitch: 1, switchIdx: 0 });
    assert.equal(await dev.toggleSwitch(), true);
    sent('setSwitch', { powerSwitch: 0, switchIdx: 0 });
    assert.equal(await dev.turnOnDisplay(), true);
    sent('setDisplay', { screenSwitch: 1 });
    assert.equal(await dev.turnOffChildLock(), true);
    sent('setChildLock', { childLockSwitch: 0 });
    assert.equal(await dev.turnOnLightDetection(), true);
    sent('setLightDetection', { lightDetectionSwitch: 1 });
    assert.equal(await dev.toggleLightDetection(), true);
    sent('setLightDetection', { lightDetectionSwitch: 0 });
    assert.equal(m.calls.length, 6);
  });

  it('accepts names and enum values for the AQI light', async () => {
    const dev = await ready(E300);
    assert.equal(await dev.setAqiLightMode('DIM'), true);
    sent('setAqiLight', { mode: 2 });
    assert.equal(dev.state.aqiLightMode, 'dim');
    assert.equal(await dev.setAqiLightMode(PurifierAqiLightMode.BRIGHT), true);
    sent('setAqiLight', { mode: 1 });
    assert.equal(dev.state.aqiLightMode, 'bright');
    for (const bad of [0, 3, '1', 'off', 'constructor', null, true]) await refused(dev.setAqiLightMode(bad as any));
  });

  it('sends all Health Protect settings together', async () => {
    const dev = m.device<VeSyncAirEleva>(E300);
    await refused(dev.toggleAdaptiveStart());
    await refused(dev.setHealthProtectProfile('daily_comfort'));
    await poll(dev, ELEVA_STATUS);
    const body = { group: 2, standbyGuardSwitch: 1, manualGuardSwitch: 0, sleepGuardSwitch: 1 };
    assert.equal(await dev.setHealthProtectProfile('Advanced_Care'), true);
    sent('setHealthProtect', { ...body, group: 3 });
    assert.equal(await dev.setHealthProtectProfile(PurifierHealthProtectProfile.DAILY_COMFORT), true);
    sent('setHealthProtect', { ...body, group: 1 });
    assert.equal(await dev.toggleAdaptiveStart(), true);
    assert.equal(await dev.toggleDynamicManual(), true);
    assert.equal(await dev.toggleDynamicSleep(), true);
    sent('setHealthProtect', { group: 1, standbyGuardSwitch: 0, manualGuardSwitch: 1, sleepGuardSwitch: 0 });
    assert.deepEqual([dev.state.healthProtectProfile, dev.state.adaptiveStart, dev.state.dynamicManual, dev.state.dynamicSleep],
      ['daily_comfort', false, true, false]);
    await refused(dev.setHealthProtectProfile(4));
    await refused(dev.setHealthProtectProfile('max'));
  });

  it('defaults an unreported profile to daily comfort', async () => {
    const dev = m.device<VeSyncAirEleva>('LAP-C341S-WEU');
    await poll(dev, without(ELEVA_STATUS, 'group'));
    assert.equal(dev.state.healthProtectProfile, null);
    m.reply(REJECTED);
    assert.equal(await dev.turnOnDynamicManual(), false);
    assert.equal(dev.state.healthProtectProfile, null);
    assert.equal(await dev.turnOnDynamicManual(), true);
    assert.equal(m.payload.data.group, 1);
    assert.equal(dev.state.healthProtectProfile, 'daily_comfort');
    dev.state.healthProtectProfile = 'bogus';
    await refused(dev.turnOnDynamicManual());
  });

  it('toggles the quiet period with the reported mode', async () => {
    const dev = m.device<VeSyncAirEleva>(E300);
    await refused(dev.toggleQuietPeriod());
    await poll(dev, { ...ELEVA_STATUS, quietPeriod: { quietPeriodSwitch: 0, modeIdx: 1 } });
    assert.equal(await dev.toggleQuietPeriod(), true);
    sent('setQuietPeriod', { quietPeriodSwitch: 1, modeIdx: 1 });
    assert.equal(dev.state.quietPeriodSwitch, true);
    await refused(dev.setQuietPeriodMode('customized'));
    await refused(dev.setQuietPeriodTimes(0, 3600));
    dev.state.quietPeriodMode = 'bogus';
    await refused(dev.toggleQuietPeriod());
    await poll(dev, { ...ELEVA_STATUS, quietPeriod: { quietPeriodSwitch: 0, modeIdx: 7 } });
    await refused(dev.turnOnQuietPeriod());
  });
});

describe('VeSyncAirEleva500', () => {
  it('changes the quiet period mode and window', async () => {
    const dev = await ready(E500);
    assert.equal(await dev.setQuietPeriodMode('CUSTOMIZED'), true);
    sent('setQuietPeriod', { quietPeriodSwitch: 0, modeIdx: 1, startTime: 79200, endTime: 21600 });
    assert.equal(await dev.setQuietPeriodTimes(0, 86399), true);
    sent('setQuietPeriod', { quietPeriodSwitch: 0, modeIdx: 1, startTime: 0, endTime: 86399 });
    assert.equal(await dev.setQuietPeriodMode(PurifierQuietPeriodMode.LIGHT_CONTROL), true);
    sent('setQuietPeriod', { quietPeriodSwitch: 0, modeIdx: 0, startTime: 0, endTime: 86399 });
    assert.deepEqual([dev.state.quietPeriodMode, dev.state.quietPeriodStart, dev.state.quietPeriodEnd], ['light_control', 0, 86399]);
    assert.equal(await dev.turnOnQuietPeriod(), true);
    sent('setQuietPeriod', { quietPeriodSwitch: 1, modeIdx: 0 });
  });

  it('validates quiet period input and missing state', async () => {
    const dev = m.device<VeSyncAirEleva500>(E500);
    await refused(dev.setQuietPeriodMode('customized'));
    await refused(dev.setQuietPeriodTimes(0, 60));
    await poll(dev, { ...E500_STATUS, quietPeriod: { quietPeriodSwitch: 1, modeIdx: 7 } });
    await refused(dev.setQuietPeriodMode('customized'));
    await refused(dev.setQuietPeriodTimes(0, 60));
    await poll(dev, { ...E500_STATUS, quietPeriod: { quietPeriodSwitch: 1, modeIdx: 0 } });
    await refused(dev.setQuietPeriodMode('customized'));
    assert.equal(await dev.setQuietPeriodTimes(0, 60), true);
    for (const bad of [-1, 86400, 1.5, NaN, '60', true, null]) {
      await refused(dev.setQuietPeriodTimes(bad as any, 60));
      await refused(dev.setQuietPeriodTimes(60, bad as any));
    }
    await refused(dev.setQuietPeriodMode(2));
    await refused(dev.setQuietPeriodMode('schedule'));
    m.reply(REJECTED);
    assert.equal(await dev.setQuietPeriodMode('customized'), false);
    assert.equal(dev.state.quietPeriodMode, 'light_control');
  });
});
