import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import {
  ThermostatEcoTypes, ThermostatFanModes, ThermostatScheduleOrHoldOptions, ThermostatWorkModes, ThermostatWorkStatusCodes,
} from '../../src/core/const';
import { getDeviceConfig, type ThermostatMap } from '../../src/core/deviceMap';
import { VeSyncRateLimitError } from '../../src/core/errors';
import type { Json } from '../../src/core/util';
import {
  VeSyncAuraThermostat, VeSyncThermostat, type ThermostatConfiguration, type ThermostatSimpleRoutine,
} from '../../src/devices/thermostat';
import { MockManager, v2 } from '../helpers/mock';

const MODEL = 'LTM-A401S-WUS';

/** From pyvesync's call_json_thermostat.py. */
const STATUS: Json = {
  supportMode: [0, 1, 2, 3, 5], workMode: 3, workStatus: 2, fanMode: 1, fanStatus: 1, routineRunningId: 2,
  tempUnit: 'f', temperature: 75.57, humidity: 56, heatToTemp: 60, coolToTemp: 70, lockStatus: false,
  scheduleOrHold: 2, holdEndTime: 1696033274, holdOption: 5, deadband: 4, safetyTempLow: '40.00', safetyTempHigh: '100.00',
  ecoType: 3, alertStatus: 2,
  routines: [{ name: 'Home', routineId: 2 }, { name: 'Away', routineId: 1 }, { name: 'Sleep', routineId: 3 }],
};
const CELSIUS: Json = { tempUnit: 'c', temperature: 21.3, heatToTemp: 19.5, coolToTemp: 24 };

const CONFIG: Json = {
  mcuVersion: '1.0.60', hvacCapcity: 3, timeStamp: 1798804800, timeZone: -5, offsetInSec: -18000, timeFmt: 0, dateFmt: 1,
  fanDelayTime: 60, fanCirTime: 1200, hvacProtecTime: 300, hvacMinOnTime: 180, auxMinOnTime: 120, screenBrightness: 80,
  standbyTimeOut: 30, auxLowBalanceTemp: 20, auxHighBalanceTemp: 40, keyTone: true, smartScheduleEnabled: false,
  timeToTempEnabled: true, earlyOnEnabled: false,
  reminderList: [{ code: 150, enabled: true, frequency: 90, lastMaintenTime: 1700000000 }, { code: 999, enabled: false, frequency: 30 }],
  alarmList: [{ code: 100, enabled: true }, { code: 104, enabled: false, auxRunTimeLimit: 3600 }],
};

const REJECTED = v2({}, 11000000);
const celsius = (f: number) => ((f - 32) * 5) / 9;
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-6, `${a} != ${b}`);

let m: MockManager;
let dev: VeSyncAuraThermostat;
beforeEach(() => {
  m = new MockManager();
  dev = m.device<VeSyncAuraThermostat>(MODEL);
});

async function poll(extra: Json = {}): Promise<boolean> {
  m.reply(v2({ ...STATUS, ...extra }));
  const ok = await dev.update();
  m.calls = [];
  return ok;
}
async function sends(command: Promise<boolean>, method: string, data: Json): Promise<void> {
  assert.equal(await command, true);
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.payload, { method, source: 'APP', data });
  m.calls = [];
}
const hold = (key: string, t: number) => ({ [key]: t, holdStatus: 1 });

describe('VeSyncAuraThermostat', () => {
  it('reports capabilities', () => {
    assert.ok(dev instanceof VeSyncAuraThermostat);
    assert.deepEqual(dev.capabilities, { timer: false, lock: true, eco: true, fanMode: true });
  });

  it('reports fanMode only when fan modes can be set', async () => {
    const details = normalizeDeviceDetails({ deviceType: MODEL, cid: 'CID' })!;
    const config = getDeviceConfig(MODEL) as ThermostatMap;
    const fanless = new VeSyncAuraThermostat(details, m, { ...config, fanModes: [] });
    assert.equal(fanless.supports('fanMode'), false);
    assert.equal(await fanless.setFanAuto(), false);
    class Bare extends VeSyncThermostat { async getDetails(): Promise<void> {} }
    const bare = new Bare(details, m, config);
    assert.equal(bare.supports('fanMode'), false);
    assert.equal(await bare.setFanAuto(), false);
    assert.equal(m.calls.length, 0);
  });

  it('derives activity from the work status', async () => {
    const S = ThermostatWorkStatusCodes;
    const cases: [number, boolean, boolean, boolean][] = [
      [S.OFF, false, false, false],
      [S.HEATING, true, true, false],
      [S.COOLING, true, false, true],
      [S.EM_HEATING, true, true, false],
    ];
    for (const [workStatus, running, heating, cooling] of cases) {
      await poll({ workStatus });
      const s = dev.state;
      assert.deepEqual([s.isRunning, s.isHeating, s.isCooling], [running, heating, cooling], `workStatus ${workStatus}`);
    }
  });

  it('is not running before the first status read', () => {
    const s = dev.state;
    assert.equal(s.isRunning, false);
    assert.equal(s.isHeating, false);
    assert.equal(s.temperatureCelsius, null);
    assert.equal(s.heatToTempCelsius, null);
    assert.equal(s.coolToTempCelsius, null);
  });

  it('parses status', async () => {
    m.reply(v2(STATUS));
    assert.equal(await dev.update(), true);
    assert.deepEqual(m.payload, { method: 'getTsStatus', source: 'APP', data: {} });
    const s = dev.state;
    assert.deepEqual(dev.supportedWorkModes, [0, 1, 2, 3, 5]);
    assert.ok((getDeviceConfig(MODEL) as Json).modes.includes(4), 'device map is untouched');
    assert.equal(s.workMode, ThermostatWorkModes.AUTO);
    assert.equal(s.workStatus, ThermostatWorkStatusCodes.COOLING);
    assert.equal(s.isRunning, true);
    assert.equal(s.isCooling, true);
    assert.equal(s.isFanOn, true);
    assert.equal(s.temperatureUnit, 'f');
    assert.equal(s.temperature, 75.57);
    assert.equal(s.humidity, 56);
    assert.equal(s.deadband, 4);
    assert.equal(s.holdOption, 5);
    assert.equal(s.routineRunningId, 2);
    const routines: ThermostatSimpleRoutine[] = s.routines;
    assert.deepEqual(routines.map((r) => [r.name, r.routineId]), [['Home', 2], ['Away', 1], ['Sleep', 3]]);
    await poll({ workStatus: 0, routineRunningId: undefined });
    assert.equal(s.isRunning, false);
    assert.equal(s.routineRunningId, null);
  });

  it('rejects incomplete status and keeps prior state', async () => {
    await poll();
    assert.equal(await poll({ workMode: 1, humidity: undefined }), false);
    assert.equal(await poll({ routines: [{ name: 'x' }] }), false);
    assert.equal(dev.state.workMode, 3);
  });

  it('tolerates codes it does not know', async () => {
    assert.equal(await poll({ supportMode: [0, 1, 9], workMode: 9, fanMode: 0, workStatus: 7, holdOption: 0, ecoType: 0 }), true);
    assert.deepEqual(dev.supportedWorkModes, [0, 1]);
    const s = dev.state;
    assert.deepEqual([s.workMode, s.fanMode, s.workStatus, s.holdOption, s.ecoType], [9, 0, 7, 0, 0]);
    assert.equal(s.humidity, 56);
    assert.equal(await dev.setMode(9), false);
  });

  describe('configuration', () => {
    it('reads reminders and alarms despite their code fields', async () => {
      const resp = v2(CONFIG);
      m.reply(resp);
      await dev.getConfiguration();
      assert.deepEqual(m.payload, { method: 'getTsMinorInfo', source: 'APP', data: {} });
      assert.equal(dev.lastResponse?.code, 0);
      assert.deepEqual(dev.lastResponse?.responseData, resp);
      const c: ThermostatConfiguration | null = dev.state.configuration;
      assert.deepEqual(c, {
        mcuVersion: '1.0.60', hvacCapacity: 3, timestamp: 1798804800, timeZone: -5, offsetInSec: -18000, timeFmt: 0, dateFmt: 1,
        fanDelayTime: 60, fanCirculationTime: 1200, hvacProtectTime: 300, hvacMinOnTime: 180, auxMinOnTime: 120,
        screenBrightness: 80, standbyTimeout: 30, auxLowTemperature: 20, auxHighTemperature: 40, keytone: true,
        smartScheduleEnabled: false, timeToTempEnabled: true, earlyOnEnabled: false,
        reminderList: [
          { code: 150, enabled: true, frequency: 90, codeName: 'FILTER', lastMaintenanceTime: 1700000000 },
          { code: 999, enabled: false, frequency: 30, codeName: 'UNKNOWN', lastMaintenanceTime: null },
        ],
        alarmList: [
          { code: 100, enabled: true, codeName: 'HEAT_COOL', auxRuntimeLimit: null },
          { code: 104, enabled: false, codeName: 'HEAT_RUNNING_TIME_TOO_LONG', auxRuntimeLimit: 3600 },
        ],
      });
    });

    it('still honors real errors and keeps the previous configuration', async () => {
      m.reply(v2(CONFIG));
      await dev.getConfiguration();
      const before = dev.state.configuration;
      m.reply(v2(CONFIG, 11000000));
      await dev.getConfiguration();
      assert.equal(dev.lastResponse?.code, 11000000);
      m.reply(v2({ ...CONFIG, mcuVersion: undefined }));
      await dev.getConfiguration();
      assert.equal(dev.lastResponse?.name, 'INVALID_RESPONSE');
      m.reply({ code: -11300030, msg: 'device offline', result: null });
      await dev.getConfiguration();
      assert.equal(dev.isOnline, false);
      m.reply(null);
      await dev.getConfiguration();
      assert.equal(dev.state.configuration, before);
    });
  });

  describe('commands', () => {
    beforeEach(async () => { await poll(); });

    it('sets modes and records them', async () => {
      await sends(dev.setModeHeat(), 'setTsMode', { tsMode: 1 });
      assert.equal(dev.state.workMode, ThermostatWorkModes.HEAT);
      await sends(dev.turnOff(), 'setTsMode', { tsMode: 0 });
      assert.equal(dev.state.workMode, ThermostatWorkModes.OFF);
      await sends(dev.setFanCirculate(), 'setFanMode', { fanMode: 3 });
      assert.equal(dev.state.fanMode, ThermostatFanModes.CIRCULATE);
      await sends(dev.setEcoFirst(), 'setECOType', { ecoType: 4 });
      assert.equal(dev.state.ecoType, ThermostatEcoTypes.ECO_FIRST);
      assert.equal(await dev.setModeEmergencyHeat(), false);
      assert.equal(await dev.setFanMode(0), false);
      assert.equal(await dev.setEcoType(6), false);
      assert.equal(m.calls.length, 0);
    });

    it('selects emergency heat when the device offers it', async () => {
      await poll({ supportMode: [0, 1, 2, 3, 4, 5] });
      await sends(dev.setModeEmergencyHeat(), 'setTsMode', { tsMode: 4 });
      assert.equal(dev.state.workMode, ThermostatWorkModes.EM_HEAT);
    });

    it('stops reporting activity after turning off and forgets it after another mode change', async () => {
      const s = dev.state;
      await sends(dev.setModeAuto(), 'setTsMode', { tsMode: 3 });
      assert.equal(s.workStatus, ThermostatWorkStatusCodes.COOLING, 'same mode keeps the activity');
      m.reply(REJECTED);
      assert.equal(await dev.turnOff(), false);
      assert.equal(s.isCooling, true);
      m.calls = [];
      await sends(dev.turnOff(), 'setTsMode', { tsMode: 0 });
      assert.deepEqual([s.workStatus, s.isRunning, s.isCooling], [ThermostatWorkStatusCodes.OFF, false, false]);
      await sends(dev.setModeHeat(), 'setTsMode', { tsMode: 1 });
      assert.deepEqual([s.workStatus, s.isRunning], [null, false]);
      await poll({ workMode: 1, workStatus: 1 });
      assert.equal(s.isHeating, true);
      await sends(dev.setModeCool(), 'setTsMode', { tsMode: 2 });
      assert.deepEqual([s.workStatus, s.isHeating], [null, false]);
    });

    it('moves from schedule to hold after a new heat or cool setpoint', async () => {
      const H = ThermostatScheduleOrHoldOptions;
      for (const set of [() => dev.setHeatToTemp(65), () => dev.setCoolToTemp(75), () => dev.setHeatToTempCelsius(20)]) {
        await poll({ scheduleOrHold: H.ON_SCHEDULE });
        m.reply(REJECTED);
        assert.equal(await set(), false);
        assert.equal(dev.state.scheduleOrHold, H.ON_SCHEDULE);
        assert.equal(await set(), true);
        assert.equal(dev.state.scheduleOrHold, H.ON_HOLD);
      }
      for (const other of [H.NOT_SCHEDULE_NOT_HOLD, H.ON_HOLD, H.VACATION]) {
        await poll({ scheduleOrHold: other });
        await dev.setHeatToTemp(65);
        assert.equal(dev.state.scheduleOrHold, other);
      }
      // setTempPoint() and cancelHold() leave state to the next read.
      await poll({ scheduleOrHold: H.ON_SCHEDULE });
      await dev.setTempPoint(70);
      assert.equal(dev.state.scheduleOrHold, H.ON_SCHEDULE);
      await poll({ scheduleOrHold: H.ON_HOLD });
      await dev.cancelHold();
      assert.equal(dev.state.scheduleOrHold, H.ON_HOLD);
    });

    it('sets and cancels holds', async () => {
      await sends(dev.setHeatToTemp(65), 'setHoldStatus', hold('heatToTemp', 65));
      await sends(dev.setCoolToTemp(74), 'setHoldStatus', hold('coolToTemp', 74));
      await sends(dev.setTempPoint(70), 'setHoldStatus', hold('setTempPoint', 70));
      await sends(dev.cancelHold(), 'setHoldStatus', { holdStatus: 0 });
      assert.deepEqual([dev.state.heatToTemp, dev.state.coolToTemp], [65, 74]);
      for (const bad of [NaN, Infinity, null, '70']) assert.equal(await dev.setHeatToTemp(bad as number), false);
      assert.equal(m.calls.length, 0);
    });

    it('locks with a four-digit PIN', async () => {
      await sends(dev.turnOnLock(42), 'setLockStatus', { lockStatus: true, lockPinCode: '0042' });
      assert.equal(dev.state.lockStatus, true);
      await sends(dev.turnOnLock('0000'), 'setLockStatus', { lockStatus: true, lockPinCode: '0000' });
      await sends(dev.turnOffLock(), 'setLockStatus', { lockStatus: false });
      assert.equal(dev.state.lockStatus, false);
      assert.equal(await dev.toggleLock(true), false);
      for (const bad of [-1, 10000, 12.5, NaN, '', 'abcd', '12.5']) assert.equal(await dev.turnOnLock(bad), false, String(bad));
      assert.equal(m.calls.length, 0);
    });

    it('keeps state on rejection and propagates transport errors', async () => {
      const before = { ...dev.state.toJSON(), lastUpdateTs: null };
      m.fallback = REJECTED;
      const commands = [
        () => dev.setModeHeat(), () => dev.setFanOn(), () => dev.setEcoSecond(), () => dev.turnOnLock(1234),
        () => dev.setHeatToTemp(65), () => dev.setCoolToTemp(75), () => dev.setTempPoint(70), () => dev.cancelHold(),
        () => dev.setHeatToTempCelsius(20),
      ];
      for (const c of commands) assert.equal(await c(), false);
      assert.deepEqual({ ...dev.state.toJSON(), lastUpdateTs: null }, before);
      m.reply({ code: -16906000, msg: 'request too frequent' });
      await assert.rejects(dev.turnOff(), VeSyncRateLimitError);
    });
  });

  describe('Celsius helpers', () => {
    it('converts Fahrenheit readings', async () => {
      await poll({ tempUnit: 'F' });
      near(dev.state.temperatureCelsius, celsius(75.57));
      near(dev.state.heatToTempCelsius, celsius(60));
      near(dev.state.coolToTempCelsius, celsius(70));
      near(dev.state.toJSON().heatToTempCelsius, celsius(60));
    });

    it('passes Celsius readings through, including half degrees', async () => {
      await poll(CELSIUS);
      assert.equal(dev.state.temperatureCelsius, 21.3);
      assert.equal(dev.state.heatToTemp, 19.5);
      assert.equal(dev.state.heatToTempCelsius, 19.5);
      assert.equal(dev.state.coolToTempCelsius, 24);
    });

    it('sends whole degrees to a Fahrenheit thermostat', async () => {
      await poll();
      await sends(dev.setHeatToTempCelsius(20), 'setHoldStatus', hold('heatToTemp', 68));
      assert.equal(dev.state.heatToTemp, 68);
      await sends(dev.setCoolToTempCelsius(22.5), 'setHoldStatus', hold('coolToTemp', 73)); // 72.5 °F
      await sends(dev.setTempPointCelsius(21.1), 'setHoldStatus', hold('setTempPoint', 70));
    });

    it('round-trips every Fahrenheit setpoint', async () => {
      await poll();
      for (let f = 32; f <= 99; f++) {
        dev.state.heatToTemp = f;
        const c = dev.state.heatToTempCelsius!;
        await sends(dev.setHeatToTempCelsius(c), 'setHoldStatus', hold('heatToTemp', f));
        await sends(dev.setHeatToTempCelsius(Math.round(c * 10) / 10), 'setHoldStatus', hold('heatToTemp', f));
      }
    });

    it('sends half degrees to a Celsius thermostat', async () => {
      await poll(CELSIUS);
      await sends(dev.setHeatToTempCelsius(20.5), 'setHoldStatus', hold('heatToTemp', 20.5));
      await sends(dev.setCoolToTempCelsius(23.2), 'setHoldStatus', hold('coolToTemp', 23));
      await sends(dev.setTempPointCelsius(21.8), 'setHoldStatus', hold('setTempPoint', 22));
    });

    it('exposes the setting range and enforces it', async () => {
      near(dev.temperatureRangeCelsius.min, 0);
      near(dev.temperatureRangeCelsius.max, celsius(99));
      await poll();
      const { min, max } = dev.temperatureRangeCelsius;
      await sends(dev.setHeatToTempCelsius(min), 'setHoldStatus', hold('heatToTemp', 32));
      await sends(dev.setCoolToTempCelsius(max), 'setHoldStatus', hold('coolToTemp', 99));
      for (const bad of [-1, 38, 70, NaN, Infinity]) assert.equal(await dev.setTempPointCelsius(bad), false);
      assert.equal(m.calls.length, 0);

      await poll(CELSIUS);
      assert.deepEqual(dev.temperatureRangeCelsius, { min: 0, max: 37 });
      await sends(dev.setTempPointCelsius(37), 'setHoldStatus', hold('setTempPoint', 37));
      await sends(dev.setTempPointCelsius(-0.1), 'setHoldStatus', hold('setTempPoint', 0));
      assert.equal(await dev.setTempPointCelsius(37.5), false);
      assert.equal(await dev.setTempPointCelsius(-0.5), false);
    });

    it('exposes the setpoint increment in the device unit', async () => {
      assert.equal(dev.temperatureStep, 1);
      await poll();
      assert.equal(dev.temperatureStep, 1);
      await sends(dev.setHeatToTempCelsius(20.2), 'setHoldStatus', hold('heatToTemp', 68));
      await poll(CELSIUS);
      assert.equal(dev.temperatureStep, 0.5);
      await sends(dev.setHeatToTempCelsius(20.3), 'setHoldStatus', hold('heatToTemp', 20.5));
      assert.equal(dev.state.heatToTemp! % dev.temperatureStep, 0);
    });

    it('reads the unit first when it is not known yet', async () => {
      m.reply(v2(STATUS));
      assert.equal(await dev.setHeatToTempCelsius(20), true);
      assert.deepEqual(m.calls.map((c) => c.body!.payload.method), ['getTsStatus', 'setHoldStatus']);
      assert.deepEqual(m.payload.data, hold('heatToTemp', 68));
    });

    it('refuses when the unit cannot be determined', async () => {
      m.reply(REJECTED);
      assert.equal(await dev.setHeatToTempCelsius(20), false);
      assert.equal(m.calls.length, 1);
      await poll({ tempUnit: 'k' });
      assert.equal(dev.state.temperatureCelsius, null);
      assert.equal(await dev.setCoolToTempCelsius(20), false);
      assert.equal(m.calls.length, 0);
    });
  });
});
