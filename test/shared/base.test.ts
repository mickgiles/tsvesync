import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  BYPASS_V1_KEYS, BYPASS_V2_KEYS, type DeviceDetails, type DeviceManager, DeviceState, VeSyncBaseDevice,
  VeSyncBaseToggleDevice, bypassHeaders, legacyHeaders, managerAttributes, normalizeDeviceDetails, requestDefaults,
} from '../../src/core/base';
import { PHONE_BRAND } from '../../src/core/const';
import { type DeviceMapEntry, getDeviceConfig } from '../../src/core/deviceMap';
import { VeSyncRateLimitError, VeSyncServerError, VeSyncTokenError } from '../../src/core/errors';
import { REDACTED } from '../../src/core/logger';
import { Timer } from '../../src/core/timer';
import { type Json, type Schema, clock, opt } from '../../src/core/util';
import { MockManager, fixture, v1, v2 } from '../helpers/mock';

const golden = fixture('shared/golden.json');
const G = golden.base;
const NOW: number = golden.now;
const CONFIG = getDeviceConfig(G.raw.deviceType)!;
const STATUS: Schema = { powerSwitch: 'int', level: opt('int') };
const OFFLINE = -11300000;
const REJECTED = 11017000;

const realNow = clock.now;
let now = NOW;
beforeEach(() => { now = NOW; clock.now = () => now; });
afterEach(() => { clock.now = realNow; });

class FakeState extends DeviceState {
  level: number | null = 3;
  _hidden = 'x';
  get doubled(): number { return (this.level ?? 0) * 2; }
  helper(): number { return 1; }
}

class Fake extends VeSyncBaseToggleDevice<FakeState> {
  toggles: (boolean | null | undefined)[] = [];
  reads = 0;
  reader: (() => Promise<void>) | null = null;

  constructor(details: DeviceDetails, manager: DeviceManager, config: DeviceMapEntry = CONFIG) {
    super(details, manager, config);
    this.state = new FakeState(details);
  }
  async getDetails(): Promise<void> {
    this.reads++;
    if (this.reader) return this.reader();
    const r = this.bypassV2Model('getDetails', await this.callBypassV2('getStatus'), STATUS);
    if (!r) return;
    this.state.deviceStatus = r.powerSwitch === 1 ? 'on' : 'off';
    this.state.level = r.level;
  }
  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    this.toggles.push(toggle);
    const on = toggle ?? !this.isOn;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { powerSwitch: on ? 1 : 0 }))) return false;
    this.state.deviceStatus = on ? 'on' : 'off';
    return true;
  }
}

/** Family base with a stub, as real families have. */
abstract class FakeFamily extends Fake {
  async setLevel(_level: number): Promise<boolean> { return this.unsupported('setLevel'); }
  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, level: this.implements('setLevel') };
  }
}
class Plain extends FakeFamily {}
class Timed extends FakeFamily {
  override async setTimer(duration: number, action?: string | null): Promise<boolean> {
    this.state.timer = new Timer({ timerDuration: duration, action: action ?? 'off' });
    return true;
  }
  override async setLevel(level: number): Promise<boolean> {
    if (level < 1) return this.invalid(`bad level ${level}`);
    this.state.level = level;
    return true;
  }
}
class TimedChild extends Timed {}

let m: MockManager;
let logs: { level: string; msg: string }[];
beforeEach(() => {
  m = Object.assign(new MockManager(), G.manager);
  logs = [];
  const at = (level: string) => (msg: string) => { logs.push({ level, msg }); };
  m.logger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
});

const details = (extra: Json = {}): DeviceDetails => normalizeDeviceDetails({ ...G.raw, ...extra })!;
/** `any` opens the protected driver helpers. */
const make = (extra: Json = {}, Cls: new (d: DeviceDetails, m: DeviceManager) => Fake = Fake): any => new Cls(details(extra), m);

describe('normalizeDeviceDetails', () => {
  for (const [name, raw, want] of G.details) {
    it(`matches pyvesync: ${name}`, () => assert.deepEqual(normalizeDeviceDetails(raw), want));
  }
  it('does not modify its input', () => {
    const raw = { ...G.raw, deviceProp: { powerSwitch: 0, wifiMac: 'W' } };
    const copy = structuredClone(raw);
    normalizeDeviceDetails(raw);
    assert.deepEqual(raw, copy);
  });
  it('rejects entries without a type or identity', () => {
    for (const raw of [null, undefined, [], 'x', 5, {}, { cid: 'C' }, { cid: 'C', deviceType: null },
      { deviceType: 'T' }, { deviceType: 'T', cid: null, uuid: null }, { deviceType: 'T', cid: '' }]) {
      assert.equal(normalizeDeviceDetails(raw as any), null, JSON.stringify(raw));
    }
  });
  it('fills defaults for a bare entry', () => {
    assert.deepEqual(normalizeDeviceDetails({ deviceType: 'T', cid: 'C' }), {
      deviceRegion: '', isOwner: true, deviceName: '', cid: 'C', connectionType: '', deviceType: 'T', type: '',
      configModule: '', uuid: null, macID: '', mode: '', deviceImg: '', speed: null, currentFirmVersion: null,
      subDeviceType: null, subDeviceNo: null, deviceStatus: 'off', connectionStatus: 'offline', extension: null,
    });
  });
  it('treats null fields as absent', () => {
    const nulls = Object.fromEntries(Object.keys(G.raw).map((k) => [k, null]));
    assert.deepEqual(normalizeDeviceDetails({ ...nulls, deviceType: 'T', cid: 'C' }), normalizeDeviceDetails({ deviceType: 'T', cid: 'C' }));
  });
  it('stringifies numeric identifiers', () => {
    const d = normalizeDeviceDetails({ deviceType: 7, cid: 42, uuid: 9 })!;
    assert.deepEqual([d.deviceType, d.cid, d.uuid], ['7', '42', '9']);
  });
  it('drops malformed optional fields', () => {
    const d = details({ subDeviceNo: 'two', extension: [1], deviceProp: 'junk' });
    assert.equal(d.subDeviceNo, null);
    assert.equal(d.extension, null);
    assert.equal(d.deviceStatus, 'on');
    assert.equal(details({ extension: 'x' }).extension, null);
  });
});

describe('request helpers', () => {
  it('headers match pyvesync', () => {
    assert.deepEqual(bypassHeaders(), G.bypassHeaders);
    assert.deepEqual(legacyHeaders(m), G.legacyHeaders);
    assert.notEqual(bypassHeaders(), bypassHeaders());
  });
  it('bypass key lists match the pyvesync models', () => {
    assert.deepEqual([...BYPASS_V2_KEYS], G.v2Keys);
    assert.deepEqual(new Set(BYPASS_V1_KEYS), new Set(G.v1Keys));
  });
  it('managerAttributes matches pyvesync', () => {
    assert.deepEqual(managerAttributes(m, G.managerAttributes.keys), G.managerAttributes.expect);
    assert.deepEqual(managerAttributes(m, []), {});
  });
  it('requestDefaults carries the client identity', () => {
    now = NOW + 0.9;
    const d = requestDefaults(m);
    assert.equal(d.traceId, String(NOW));
    assert.equal(d.terminalId, m.terminalId);
    assert.equal(d.phoneBrand, m.phoneBrand);
    m.phoneBrand = '';
    assert.equal(requestDefaults(m).phoneBrand, PHONE_BRAND);
  });
  for (const [name, keys, extra, want] of G.requestBodies) {
    it(`requestBody matches pyvesync: ${name}`, () => {
      const d: any = new Fake(normalizeDeviceDetails({ ...G.minimal, ...extra })!, m);
      assert.deepEqual(d.requestBody(keys), want);
    });
  }
});

describe('bypass requests', () => {
  for (const [i, c] of (G.v2 as Json[]).entries()) {
    it(`callBypassV2 matches pyvesync #${i}`, async () => {
      const d = make();
      assert.deepEqual(d.buildBypassV2(c.method, c.data, c.opts), c.call.body);
      m.reply(v2({ n: i }));
      assert.deepEqual(await d.callBypassV2(c.method, c.data, c.opts), v2({ n: i }));
      assert.deepEqual(m.calls, [c.call]);
    });
  }
  for (const [i, c] of (G.v1 as Json[]).entries()) {
    it(`callBypassV1 matches pyvesync #${i}`, async () => {
      const d = make();
      assert.deepEqual(d.buildBypassV1(c.opts), c.call.body);
      m.reply(v1({ n: i }));
      assert.deepEqual(await d.callBypassV1(c.opts), v1({ n: i }));
      assert.deepEqual(m.calls, [c.call]);
    });
  }
  it('apply defaults when options are omitted', async () => {
    const d = make();
    await d.callBypassV2('getStatus');
    assert.deepEqual(m.last, G.v2[0].call);
    await d.callBypassV1();
    assert.deepEqual(m.last, G.v1[0].call);
    assert.deepEqual(d.buildBypassV1(), G.v1[0].call.body);
  });
  it('callBypassV1 with a string uses it as method and endpoint', async () => {
    const d = make();
    await d.callBypassV1('deviceDetail');
    assert.deepEqual(m.last, G.v1[1].call);
    await d.callBypassV1('deviceStatus', { status: 'on' });
    assert.equal(m.last.path, '/cloud/v1/deviceManaged/deviceStatus');
    assert.equal(m.last.body!.method, 'deviceStatus');
    assert.equal(m.last.body!.status, 'on');
  });
  it('omits a missing uuid from v1 bodies', () => {
    assert.ok(!('uuid' in make({ uuid: null }).buildBypassV1()));
  });
  it('reads the current token on every call', async () => {
    const d = make();
    m.token = 'renewed';
    await d.callBypassV2('x');
    assert.equal(m.last.body!.token, 'renewed');
  });
});

describe('commands', () => {
  const cases: [string, (d: any) => Promise<boolean>, string][] = [
    ['commandV2', (d) => d.commandV2('cmd', 'setX', { a: 1 }, { endpoint: 'ep' }), '/cloud/v2/deviceManaged/ep'],
    ['commandV1', (d) => d.commandV1('cmd', 'ep', { a: 1 }), '/cloud/v1/deviceManaged/ep'],
  ];
  for (const [name, run, path] of cases) {
    it(`${name} reports success and rejection`, async () => {
      const d = make();
      assert.equal(await run(d), true);
      assert.equal(m.last.path, path);
      assert.equal(d.lastResponse.code, 0);
      m.reply(v2({}, REJECTED));
      assert.equal(await run(d), false);
      assert.equal(d.lastResponse.code, REJECTED);
      m.reply(null);
      assert.equal(await run(d), false);
      assert.equal(d.lastResponse.errorType, 'bad_response');
    });
    it(`${name} propagates transport errors`, async () => {
      const d = make();
      m.reply({ code: -11003000 });
      await assert.rejects(run(d), VeSyncRateLimitError);
      m.reply({ code: -11001000 });
      await assert.rejects(run(d), VeSyncTokenError);
    });
  }
});

describe('processResponse', () => {
  for (const [i, c] of (G.processed as Json[]).entries()) {
    it(`matches pyvesync #${i} from ${c.start}`, () => {
      const d = make({ connectionStatus: c.start });
      const r = d.processResponse('getDetails', c.response);
      const { responseData, ...lastResponse } = d.lastResponse;
      assert.deepEqual({
        ok: r !== null, connectionStatus: d.state.connectionStatus, lastUpdateTs: d.state.lastUpdateTs,
        lastResponse, hasData: responseData != null,
      }, c.expect, JSON.stringify(c.response));
      if (r) assert.equal(r, c.response);
      if (responseData) assert.equal(responseData, c.response);
    });
  }
  it('treats undefined and non-objects as no response', () => {
    for (const r of [undefined, [], 'x']) {
      const d = make();
      assert.equal(d.processResponse('m', r), null);
      assert.equal(d.lastResponse.name, 'INVALID_RESPONSE');
    }
  });
  it('warns on device errors and stays quiet when offline', () => {
    const d = make();
    d.processResponse('setX', { code: REJECTED, msg: 'nope' });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'warn');
    for (const part of ['Golden Device', 'Core300S', 'setX', 'nope', String(REJECTED)]) assert.ok(logs[0].msg.includes(part), part);
    logs.length = 0;
    d.processResponse('setX', { code: OFFLINE });
    assert.deepEqual(logs.map((l) => l.level), ['debug']);
    logs.length = 0;
    d.processResponse('setX', { code: 0 });
    assert.ok(logs.every((l) => l.level === 'debug'));
  });
  it('markInvalid records a bad response', () => {
    const d = make();
    assert.equal(d.markInvalid('m'), null);
    assert.deepEqual(d.lastResponse, { name: 'INVALID_RESPONSE', errorType: 'bad_response', message: 'Invalid response for m', criticalError: false, operationalError: false, deviceOnline: true, code: null });
    d.markInvalid('m', 'custom');
    assert.equal(d.lastResponse.message, 'custom');
  });
});

describe('parse helpers', () => {
  it('parse returns the model or records a bad response', () => {
    const d = make();
    assert.deepEqual(d.parse('m', STATUS, { powerSwitch: '1' }), { powerSwitch: 1, level: null });
    assert.equal(d.lastResponse, null);
    assert.equal(d.parse('m', STATUS, {}), null);
    assert.equal(d.lastResponse.message, 'Invalid response for m');
  });
  it('bypassV2Model matches process_bypassv2_result', () => {
    for (const [resp, want] of G.v2Model) {
      const d = make();
      assert.deepEqual(d.bypassV2Model('getDetails', resp, STATUS), want, JSON.stringify(resp));
      assert.equal(d.lastResponse.code === 0, want !== null, `outcome for ${JSON.stringify(resp)}`);
    }
  });
  it('bypassV1Model matches process_bypassv1_result', () => {
    for (const [resp, want] of G.v1Model) {
      const d = make();
      assert.deepEqual(d.bypassV1Model('getDetails', resp, STATUS), want, JSON.stringify(resp));
      assert.equal(d.lastResponse.code === 0, want !== null, `outcome for ${JSON.stringify(resp)}`);
    }
  });
  it('result helpers return the raw result', () => {
    const d = make();
    const a = v2({ any: 'thing' });
    assert.equal(d.bypassV2Result('m', a), a.result.result);
    const b = v1({ any: 'thing' });
    assert.equal(d.bypassV1Result('m', b), b.result);
    assert.equal(d.bypassV1Result('m', v1([1])), null);
    assert.equal(d.lastResponse.errorType, 'bad_response');
  });
  it('keep the API error when the device rejected the call', () => {
    const d = make();
    assert.equal(d.bypassV2Model('m', v2({}, REJECTED), STATUS), null);
    assert.equal(d.lastResponse.code, REJECTED);
    assert.equal(d.bypassV1Model('m', v1({}, OFFLINE), STATUS), null);
    assert.equal(d.lastResponse.code, OFFLINE);
  });
});

describe('device identity', () => {
  it('copies attributes like pyvesync', () => {
    const d = make();
    for (const [k, want] of Object.entries(G.attrs)) assert.deepEqual(d[k], want, k);
    assert.equal(d.config, CONFIG);
    assert.equal(d.lastSuccessTs, null);
    assert.equal(d.listedConnectionStatus, 'online');
  });
  it('keeps the manager out of enumeration', () => {
    const d = make();
    assert.equal(d.manager, m);
    assert.ok(!Object.keys(d).includes('manager'));
    assert.ok(!JSON.stringify({ ...d }).includes(m.token));
  });
  it('isOn and isOnline match pyvesync', () => {
    const d = make();
    for (const [s, want] of G.isOn) { d.state.deviceStatus = s; assert.equal(d.isOn, want, s); }
    for (const [s, want] of G.isOnline) { d.state.connectionStatus = s; assert.equal(d.isOnline, want, s); }
  });
  it('firmwareUpdate matches pyvesync once versions are known', () => {
    const d = make();
    for (const [cur, latest, want] of G.firmware) {
      d.currentFirmVersion = cur;
      d.latestFirmVersion = latest;
      assert.equal(d.firmwareUpdate, want, `${cur} -> ${latest}`);
    }
  });
  it('firmwareUpdate is false before a firmware check', () => {
    // pyvesync reports True here and notes that the property is unfinished.
    assert.equal(make({ currentFirmVersion: '1.0' }).firmwareUpdate, false);
  });
  it('hasFeature', () => {
    const d = make();
    assert.equal(d.hasFeature(CONFIG.features[0]), true);
    assert.equal(d.hasFeature('teleport'), false);
  });

  it('id is the cid without a sub-device number', () => assert.equal(make({ subDeviceNo: null }).id, 'GOLD-CID'));
  it('id appends a positive sub-device number', () => {
    assert.equal(make({ subDeviceNo: 1 }).id, 'GOLD-CID_1');
    assert.equal(make({ subDeviceNo: 2 }).id, 'GOLD-CID_2');
  });
  it('id is the cid when subDeviceNo is 0', () => {
    // ESL100MC reports subDeviceNo 0 for a single device.
    assert.equal(make({ deviceType: 'ESL100MC', subDeviceNo: 0 }).id, 'GOLD-CID');
  });
});

describe('DeviceState', () => {
  it('initializes like pyvesync', () => {
    for (const [deviceStatus, connectionStatus, want] of G.states) {
      assert.deepEqual(new DeviceState(details({ deviceStatus, connectionStatus })).toJSON(), want);
    }
  });
  it('updateTs stores whole seconds', () => {
    const s = new DeviceState(details());
    now = NOW + 0.5;
    s.updateTs();
    assert.equal(s.lastUpdateTs, NOW);
  });
  it('serializes fields and getters like pyvesync', () => {
    const s = new FakeState(details());
    s.updateTs();
    assert.deepEqual(s.toJSON(), G.serial.state);
  });
  it('walks the class chain, preferring the most derived getter', () => {
    class Child extends FakeState {
      override get doubled(): number { return 100; }
      get _secret(): number { return 1; }
      set writeOnly(_v: number) { /* ignored */ }
    }
    class Grand extends Child { get extra(): string { return 'e'; } }
    const j = new Grand(details()).toJSON();
    assert.equal(j.doubled, 100);
    assert.equal(j.extra, 'e');
    for (const k of ['_secret', '_hidden', 'writeOnly', 'helper', 'constructor']) assert.ok(!Object.hasOwn(j, k), k);
  });
});

describe('toggle and default timer commands', () => {
  it('turnOn and turnOff delegate like pyvesync', async () => {
    const d = make();
    assert.equal(await d.turnOn(), true);
    assert.equal(await d.turnOff(), true);
    assert.deepEqual(d.toggles, G.defaults.toggles);
    assert.equal(d.isOn, false);
  });
  it('timer commands are unsupported by default', async () => {
    const d = make();
    assert.equal(await d.setTimer(60), G.defaults.setTimer);
    assert.equal(await d.getTimer(), G.defaults.getTimer);
    assert.equal(await d.clearTimer(), G.defaults.clearTimer);
    assert.equal(m.calls.length, 0);
    assert.ok(logs.some((l) => l.level === 'debug' && l.msg.includes('setTimer')));
  });
  it('invalid warns and returns false', async () => {
    assert.equal(await make({}, Timed).setLevel(0), false);
    assert.deepEqual(logs, [{ level: 'warn', msg: 'Golden Device: bad level 0' }]);
  });
  it('log is the manager logger', () => assert.equal(make().log, m.logger));
});

describe('update', () => {
  it('reads details once', async () => {
    const d = make();
    d.reader = async () => {};
    await d.update();
    assert.equal(d.reads, G.defaults.reads);
  });
  it('resolves true and stamps success', async () => {
    const d = make();
    m.reply(v2({ powerSwitch: 0, level: 2 }));
    now = NOW + 10.5;
    assert.equal(await d.update(), true);
    assert.equal(d.lastSuccessTs, NOW + 10);
    assert.equal(d.state.lastUpdateTs, NOW + 10);
    assert.equal(d.isOn, false);
    assert.equal(d.state.level, 2);
  });
  for (const [name, resp] of [['rejection', v2({}, REJECTED)], ['offline', { code: OFFLINE }], ['no body', null],
    ['no result', { code: 0 }], ['bad model', v2({ level: 1 })]] as [string, Json | null][]) {
    it(`resolves false on ${name} and keeps prior state`, async () => {
      const d = make();
      m.reply(v2({ powerSwitch: 1, level: 2 }));
      await d.update();
      now = NOW + 60;
      m.reply(resp);
      assert.equal(await d.update(), false);
      assert.equal(d.lastSuccessTs, NOW);
      assert.equal(d.state.lastUpdateTs, NOW + 60);
      assert.equal(d.state.level, 2);
      assert.notEqual(d.lastResponse.code, 0);
    });
  }
  it('does not reuse an earlier success', async () => {
    const d = make();
    await d.turnOn();
    d.reader = async () => {};
    assert.equal(await d.update(), false);
    assert.equal(d.lastResponse, null);
    assert.equal(d.lastSuccessTs, null);
  });
  it('propagates transport errors', async () => {
    const d = make();
    m.reply({ code: -11102000 });
    await assert.rejects(d.update(), VeSyncServerError);
    assert.equal(d.lastSuccessTs, null);
  });
});

describe('refreshTimer', () => {
  class Reader extends Timed {
    override async getTimer(): Promise<Timer | null> {
      const r = this.bypassV2Model('getTimer', await this.callBypassV2('getTimer'), { total: opt('int') });
      // Many drivers store the timer and still return null.
      if (r?.total) this.state.timer = new Timer({ timerDuration: r.total, action: 'off' });
      return null;
    }
  }
  class InStatus extends Reader {
    override get timerInStatus(): boolean { return true; }
  }
  const known = () => new Timer({ timerDuration: 300, action: 'on' });

  it('has neutral defaults', () => {
    const d = make();
    assert.equal(d.timerInStatus, false);
    assert.equal(d.statusLagSeconds, 0);
  });
  it('sends nothing without timer support or when status carries the timer', async () => {
    for (const d of [make(), make({}, InStatus)]) {
      const t = (d.state.timer = known());
      assert.equal(await d.refreshTimer(), t);
    }
    assert.equal(m.calls.length, 0);
  });
  it('adopts the timer read from the device', async () => {
    const d = make({}, Reader);
    d.state.timer = known();
    m.reply(v2({ total: 90 }));
    const t = await d.refreshTimer();
    assert.equal(t, d.state.timer);
    assert.equal(t.timerDuration, 90);
    assert.equal(m.calls.length, 1);
  });
  it('clears the timer when the device reports none', async () => {
    const d = make({}, Reader);
    d.state.timer = known();
    m.reply(v2({}));
    assert.equal(await d.refreshTimer(), null);
    assert.equal(d.state.timer, null);
  });
  it('keeps the known timer when the read fails', async () => {
    for (const resp of [v2({}, REJECTED), { code: OFFLINE }, null, v2({ total: 'x' })]) {
      const d = make({}, Reader);
      const t = (d.state.timer = known());
      m.reply(resp);
      assert.equal(await d.refreshTimer(), t, JSON.stringify(resp));
      assert.equal(d.state.timer, t);
    }
  });
  it('leaves the outcome of the status read in place', async () => {
    const d = make({}, Reader);
    m.reply(v2({ powerSwitch: 1 }));
    await d.update();
    const before = d.lastResponse;
    m.reply({ code: OFFLINE });
    await d.refreshTimer();
    assert.equal(d.lastResponse, before);
    assert.equal(d.state.connectionStatus, 'online');
  });
  it('restores state and rethrows on transport errors', async () => {
    const d = make({}, Reader);
    const t = (d.state.timer = known());
    m.reply({ code: -11003000 });
    await assert.rejects(d.refreshTimer(), VeSyncRateLimitError);
    assert.equal(d.state.timer, t);
    assert.equal(d.lastResponse, null);
  });
});

describe('capabilities', () => {
  it('reports no timer support by default', () => {
    const d = make();
    assert.deepEqual(d.capabilities, { timer: false });
    assert.equal(d.supportsTimer, false);
    assert.equal(d.supports('timer'), false);
  });
  it('detects overridden commands through the class chain', () => {
    for (const Cls of [Timed, TimedChild]) {
      const d = make({}, Cls);
      assert.deepEqual(d.capabilities, { timer: true, level: true });
      assert.equal(d.supportsTimer, true);
      assert.equal(d.supports('timer'), true);
      assert.equal(d.supports('level'), true);
    }
    assert.deepEqual(make({}, Plain).capabilities, { timer: false, level: false });
  });
  it('supports is false for unknown and inherited keys', () => {
    const d = make({}, Timed);
    for (const k of ['nope', 'toString', 'constructor', '__proto__']) assert.equal(d.supports(k), false, k);
  });
  it('implements compares against the topmost definition', () => {
    const d = make({}, Timed);
    assert.equal(d.implements('setTimer'), true);
    assert.equal(d.implements('clearTimer'), false);
    assert.equal(d.implements('doesNotExist'), false);
    assert.equal(d.implements('toString'), false);
    assert.equal(make().implements('setTimer'), false);
  });
});

describe('toJSON', () => {
  // pyvesync stringifies the sub-device number.
  const expectSubset = (got: Json, want: Json) => {
    for (const [k, v] of Object.entries(want)) assert.deepEqual(k === 'subDeviceNo' ? String(got[k]) : got[k], v, k);
  };
  it('includes the pyvesync fields', () => {
    const d = make();
    d.state.updateTs();
    const j = d.toJSON();
    expectSubset(j, G.serial.plain);
    assert.deepEqual(j.state, G.serial.state);
    assert.equal(j.modelName, CONFIG.modelName);
    assert.deepEqual(j.capabilities, { timer: false });
    assert.equal(j.currentFirmVersion, '1.0.0');
    assert.equal(j.latestFirmVersion, null);
  });
  it('redacts the same fields as pyvesync', () => {
    const d = make();
    const j = d.toJSON(true);
    expectSubset(j, G.serial.redacted);
    const plain = d.toJSON();
    const changed = Object.keys(plain).filter((k) => JSON.stringify(plain[k]) !== JSON.stringify(j[k])).sort();
    assert.deepEqual(changed, ['cid', 'deviceName']);
    assert.deepEqual(golden.const.constants.DEVICE_JSON_REDACT_KEYS, ['cid', 'device_name']);
  });

  // Ported from pyvesync tests/test_logs.py::TestDeviceJsonRedaction
  it('to_json redacted', () => {
    const d = make();
    const data = JSON.parse(JSON.stringify(d.toJSON(true)));
    assert.equal(data.cid, REDACTED);
    assert.equal(data.deviceName, REDACTED);
    assert.equal(data.model, d.deviceType);
    assert.equal(d.cid, 'GOLD-CID');
    assert.equal(d.deviceName, 'Golden Device');
  });
  it('to_json is not redacted by default', () => {
    const data = JSON.parse(JSON.stringify(make()));
    assert.equal(data.cid, 'GOLD-CID');
    assert.equal(data.deviceName, 'Golden Device');
  });

  it('JSON.stringify keeps the identity of nested devices', () => {
    const device = make();
    const plain = JSON.parse(JSON.stringify(device.toJSON()));
    const [listed] = JSON.parse(JSON.stringify([device]));
    assert.equal(listed.cid, 'GOLD-CID');
    assert.equal(listed.deviceName, 'Golden Device');
    assert.deepEqual(listed, plain);
    assert.deepEqual(JSON.parse(JSON.stringify({ device })).device, plain);
    assert.deepEqual(JSON.parse(JSON.stringify([device.toJSON(true)]))[0].cid, REDACTED);
  });

  it('summarizes the last response without its body', async () => {
    const d = make({}, Timed);
    await d.setTimer(60);
    m.reply(v2({ powerSwitch: 1, cid: 'GOLD-CID' }));
    await d.update();
    const j = d.toJSON(true);
    assert.deepEqual(j.lastResponse, { name: 'SUCCESS', errorType: 'success', message: 'Success', code: 0 });
    const text = JSON.stringify(j);
    for (const s of ['GOLD-CID', 'GOLD-UUID', G.raw.macID, 'Golden Device', m.token, m.accountId]) assert.ok(!text.includes(s), s);
    assert.equal(JSON.parse(text).state.timer.timeRemaining, 60);
  });
  it('works for non-toggle devices', () => {
    class Bare extends VeSyncBaseDevice {
      constructor() { super(details(), m, CONFIG); this.state = new DeviceState(details()); }
      async getDetails() {}
    }
    assert.equal(new Bare().toJSON().cid, 'GOLD-CID');
  });
});
