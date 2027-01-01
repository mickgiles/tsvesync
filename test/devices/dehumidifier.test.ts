import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { VeSyncRateLimitError } from '../../src/core/errors';
import type { Json } from '../../src/core/util';
import { createDevice } from '../../src/devices';
import { VeSyncDehumidifierH251S } from '../../src/devices/dehumidifier';
import { MockManager, v2 } from '../helpers/mock';

/** Status payload shape returned by a real LDH-H251S-WUS (identifiers removed). */
const STATUS: Json = {
  powerSwitch: 1, humidity: 33, targetHumidity: 40, workState: 'onStandby', workMode: 'auto',
  fanSpeedLevel: 3, manualSpeedLevel: 1, tankInPlace: 1, screenSwitch: 1, screenState: 1,
  errorCodes: [], filterLifePercent: 33, childLockSwitch: 0,
};

let m: MockManager;
let dev: VeSyncDehumidifierH251S;

beforeEach(() => {
  m = new MockManager();
  dev = m.device<VeSyncDehumidifierH251S>('LDH-H251S-WUS', { deviceStatus: 'off' });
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
  assert.equal(m.last.path, '/cloud/v2/deviceManaged/bypassV2');
  assert.deepEqual(m.payload, { method, source: 'APP', data });
  m.calls = [];
}

describe('VeSyncDehumidifierH251S', () => {
  it('is discovered for the LDH-H251S family only', () => {
    const make = (deviceType: string) => createDevice({ deviceType, cid: deviceType, configModule: 'module' }, m);
    assert.ok(make('LDH-H251S-WUS') instanceof VeSyncDehumidifierH251S);
    assert.equal(make('LDH-UNKNOWN'), null);
    const variant = m.device<VeSyncDehumidifierH251S>('LDH-H251S-WEU');
    assert.deepEqual(variant.fanLevels, [1, 2, 3]);
    assert.deepEqual(Object.keys(variant.modes), ['auto', 'ventilation']);
  });

  it('starts with unknown readings', () => {
    assert.equal(dev.state.filterLife, null);
    assert.equal(dev.state.humidity, null);
    assert.equal(dev.state.targetHumidity, null);
    assert.equal(dev.state.isDehumidifying, false);
    assert.deepEqual(dev.fanLevels, [1, 2, 3]);
    assert.deepEqual(Object.keys(dev.modes), ['auto', 'ventilation']);
    assert.deepEqual(dev.targetMinmax, [35, 70]);
    assert.equal(dev.hasFeature('child_lock'), true);
    assert.deepEqual(dev.capabilities, { timer: false, display: true, childLock: true, filterLife: true });
  });

  it('parses status', async () => {
    m.reply(v2(STATUS));
    assert.equal(await dev.update(), true);
    assert.deepEqual(m.payload, { method: 'getDeHumidifierStatus', source: 'APP', data: {} });
    const s = dev.state;
    assert.equal(s.deviceStatus, 'on');
    assert.equal(s.connectionStatus, 'online');
    assert.equal(s.mode, 'auto');
    assert.equal(s.humidity, 33);
    assert.equal(s.targetHumidity, 40);
    assert.equal(s.fanLevel, 3);
    assert.equal(s.fanSetLevel, 1);
    assert.equal(s.filterLife, 33);
    assert.equal(s.childLock, false);
    assert.equal(s.displayStatus, 'on');
    assert.equal(s.displaySetStatus, 'on');
    assert.equal(s.tankInPlace, true);
    assert.equal(s.workState, 'onStandby');
    assert.equal(s.isDehumidifying, false);
    assert.deepEqual(s.errorCodes, []);
  });

  it('keeps missing readings unknown and preserves zero', async () => {
    m.reply(v2({ powerSwitch: 0, filterLifePercent: 0, screenSwitch: 1, workMode: 'mystery' }));
    assert.equal(await dev.update(), true);
    const s = dev.state;
    assert.equal(s.filterLife, 0);
    assert.equal(s.humidity, null);
    assert.equal(s.childLock, null);
    assert.equal(s.tankInPlace, null);
    assert.equal(s.mode, null);
    assert.equal(s.displayStatus, 'on');
    assert.deepEqual(s.errorCodes, []);
    await poll({ errorCodes: [7] });
    assert.deepEqual(s.errorCodes, [7]);
  });

  it('treats null error codes as none', async () => {
    await poll({ errorCodes: [7] });
    assert.equal(await poll({ errorCodes: null, humidity: 50 }), true);
    assert.deepEqual(dev.state.errorCodes, []);
    assert.equal(dev.state.humidity, 50);
    await poll({ errorCodes: [7] });
    assert.equal(await poll({ errorCodes: 'none' }), false);
    assert.deepEqual(dev.state.errorCodes, [7]);
  });

  it('rejects a status without a valid power state and recovers', async () => {
    await poll();
    for (const bad of [{}, { ...STATUS, powerSwitch: 2 }]) {
      m.reply(v2(bad));
      assert.equal(await dev.update(), false);
      assert.equal(dev.lastResponse?.name, 'INVALID_RESPONSE');
      assert.equal(dev.state.deviceStatus, 'on');
      assert.equal(dev.state.humidity, 33);
    }
    m.reply({ code: -11300030, msg: 'device offline', result: null });
    assert.equal(await dev.update(), false);
    assert.equal(dev.state.connectionStatus, 'offline');
    assert.equal(await poll(), true);
    assert.equal(dev.state.connectionStatus, 'online');
  });

  it('switches power and drops stale activity', async () => {
    await poll({ workState: 'dehumidification' });
    await sends(dev.turnOn(), 'setSwitch', { powerSwitch: 1, switchIdx: 0 });
    assert.equal(dev.state.workState, 'dehumidification');
    await sends(dev.turnOff(), 'setSwitch', { powerSwitch: 0, switchIdx: 0 });
    assert.equal(dev.state.deviceStatus, 'off');
    assert.equal(dev.state.workState, null);
    await sends(dev.toggleSwitch(), 'setSwitch', { powerSwitch: 1, switchIdx: 0 });
    assert.equal(dev.state.deviceStatus, 'on');
  });

  it('accepts target humidity from 35 to 70 only', async () => {
    for (const h of [35, 70, 45]) await sends(dev.setHumidity(h), 'setTargetHumidity', { targetHumidity: h });
    for (const bad of [30, 34, 71, 80, 45.5, Number.NaN]) assert.equal(await dev.setHumidity(bad), false);
    assert.equal(m.calls.length, 0);
    assert.equal(dev.state.targetHumidity, 45);
  });

  it('changes mode', async () => {
    await poll({ workState: 'dehumidification' });
    assert.equal(dev.state.isDehumidifying, true);
    await sends(dev.setMode('ventilation'), 'setWorkMode', { workMode: 'ventilation' });
    assert.equal(dev.state.mode, 'ventilation');
    assert.equal(dev.state.isDehumidifying, false);
    await sends(dev.setMode('auto'), 'setWorkMode', { workMode: 'auto' });
    assert.equal(dev.state.mode, 'auto');
    assert.equal(dev.state.isDehumidifying, false);
    assert.equal(await dev.setMode('manual'), false);
    assert.equal(await dev.setMode('toString'), false);
    assert.equal(m.calls.length, 0);
  });

  it('moves to ventilation when a fan level is set', async () => {
    await poll({ workState: 'dehumidification' });
    await sends(dev.setFanSpeed(2), 'setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 2 });
    assert.equal(dev.state.fanLevel, 2);
    assert.equal(dev.state.fanSetLevel, 2);
    assert.equal(dev.state.mode, 'ventilation');
    assert.equal(dev.state.workState, null);
    await sends(dev.setFanSpeed(), 'setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 3 });
    await sends(dev.setFanSpeed(), 'setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 1 });
    for (const bad of [0, 4, 1.5]) assert.equal(await dev.setFanSpeed(bad), false);
    assert.equal(m.calls.length, 0);
  });

  it('controls display and child lock', async () => {
    await poll();
    await sends(dev.toggleDisplay(false), 'setDisplay', { screenSwitch: 0 });
    assert.equal(dev.state.displayStatus, 'off');
    assert.equal(dev.state.displaySetStatus, 'off');
    await sends(dev.toggleChildLock(true), 'setChildLock', { childLockSwitch: 1 });
    assert.equal(dev.state.childLock, true);
    await sends(dev.toggleChildLock(), 'setChildLock', { childLockSwitch: 0 });
    assert.equal(dev.state.childLock, false);
  });

  it('leaves state alone when the device rejects a command', async () => {
    await poll();
    const before = { ...dev.state.toJSON(), lastUpdateTs: null };
    m.fallback = { code: 0, result: { code: 11003000 } };
    const commands = [
      () => dev.turnOff(), () => dev.setHumidity(50), () => dev.setMode('ventilation'),
      () => dev.setFanSpeed(2), () => dev.toggleDisplay(false), () => dev.toggleChildLock(true),
    ];
    for (const c of commands) assert.equal(await c(), false);
    assert.deepEqual({ ...dev.state.toJSON(), lastUpdateTs: null }, before);
  });

  it('propagates transport errors', async () => {
    m.reply({ code: -16906000, msg: 'request too frequent' });
    await assert.rejects(dev.turnOn(), VeSyncRateLimitError);
  });
});
