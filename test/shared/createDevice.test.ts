import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type DeviceDetails, type DeviceManager, DeviceState, type DriverRegistry, VeSyncBaseDevice } from '../../src/core/base';
import { DEVICE_MAP, type DeviceMapEntry, getDeviceConfig } from '../../src/core/deviceMap';
import type { Json } from '../../src/core/util';
import { DRIVERS, createDevice } from '../../src/devices';
import * as bulb from '../../src/devices/bulb';
import * as dehumidifier from '../../src/devices/dehumidifier';
import * as fan from '../../src/devices/fan';
import * as fryer from '../../src/devices/fryer';
import * as humidifier from '../../src/devices/humidifier';
import * as outlet from '../../src/devices/outlet';
import * as purifier from '../../src/devices/purifier';
import * as sw from '../../src/devices/switch';
import * as thermostat from '../../src/devices/thermostat';
import { MockManager, fixture } from '../helpers/mock';

const golden = fixture('shared/golden.json');
const cases: { raw: Json; className: string | null; setupEntry: string | null; productType: string | null }[] = golden.factory;
const saved: DriverRegistry = { ...DRIVERS };
const restore = () => {
  for (const k of Object.keys(DRIVERS)) delete DRIVERS[k];
  Object.assign(DRIVERS, saved);
};

class Fake extends VeSyncBaseDevice {
  readonly args: [DeviceDetails, DeviceManager, DeviceMapEntry];
  constructor(details: DeviceDetails, manager: DeviceManager, config: DeviceMapEntry) {
    super(details, manager, config);
    this.args = [details, manager, config];
    this.state = new DeviceState(details);
  }
  async getDetails() {}
}
const fakeFor = (name: string) => class extends Fake { readonly built = name; };

let m: MockManager;
beforeEach(() => { m = new MockManager(); });
afterEach(restore);

const raw = (extra: Json = {}): Json => ({ ...golden.base.minimal, ...extra });

describe('DRIVERS', () => {
  it('merges every family registry', () => {
    const all = [bulb, dehumidifier, fan, fryer, humidifier, outlet, purifier, sw, thermostat].flatMap((f) => Object.entries(f.drivers));
    assert.equal(new Set(all.map(([k]) => k)).size, all.length, 'a class name is registered twice');
    assert.deepEqual(Object.keys(DRIVERS).sort(), all.map(([k]) => k).sort());
    for (const [k, cls] of all) assert.equal(DRIVERS[k], cls, k);
  });
  it('only registers class names the device map uses', () => {
    const known = new Set(DEVICE_MAP.map((e) => e.className));
    for (const [k, cls] of Object.entries(DRIVERS)) {
      assert.ok(known.has(k), `${k} is not in the device map`);
      assert.ok(cls.prototype instanceof VeSyncBaseDevice, k);
    }
  });
});

describe('createDevice routing', () => {
  beforeEach(() => { for (const e of DEVICE_MAP) DRIVERS[e.className] = fakeFor(e.className); });

  it('picks the same class as pyvesync for every model', () => {
    assert.ok(cases.length >= golden.deviceMap.entries.length);
    for (const c of cases) {
      const d = createDevice(c.raw, m) as (Fake & { built: string }) | null;
      const label = `${c.raw.deviceType} / ${c.raw.configModule}`;
      if (c.className === null) { assert.equal(d, null, label); continue; }
      assert.ok(d, label);
      assert.equal(d.built, c.className, label);
      assert.equal(d.config.setupEntry, c.setupEntry, label);
      assert.equal(d.productType, c.productType, label);
    }
  });

  it('passes normalized details, the manager and the map entry', () => {
    const d = createDevice(raw({ cid: null, uuid: 'U1', deviceProp: { powerSwitch: 1 } }), m) as Fake;
    const [details, manager, config] = d.args;
    assert.equal(details.cid, 'U1');
    assert.equal(details.deviceStatus, 'on');
    assert.ok(!('deviceProp' in details));
    assert.equal(manager, m);
    assert.equal(config, getDeviceConfig('Core300S'));
    assert.equal(m.calls.length, 0);
  });

  it('returns null for invalid or unknown entries', () => {
    for (const r of [null, {}, { cid: 'C' }, { deviceType: 'Core300S' }, raw({ deviceType: 'NOPE' }), raw({ deviceType: '' }),
      raw({ deviceType: 'constructor' }), raw({ deviceType: '__proto__' })]) {
      assert.equal(createDevice(r as any, m), null, JSON.stringify(r));
    }
  });

  it('returns null when no driver is registered', () => {
    delete DRIVERS[getDeviceConfig('Core300S')!.className];
    assert.equal(createDevice(raw(), m), null);
  });

  it('builds separate instances for sub-devices sharing a cid', () => {
    const a = createDevice(raw({ deviceType: 'ESO15-TB', subDeviceNo: 1 }), m)!;
    const b = createDevice(raw({ deviceType: 'ESO15-TB', subDeviceNo: 2 }), m)!;
    assert.deepEqual([a.subDeviceNo, b.subDeviceNo], [1, 2]);
    assert.notEqual(a.id, b.id);
  });
});

describe('createDevice with real drivers', () => {
  it('builds the dehumidifier', () => {
    const d = createDevice(raw({ deviceType: 'LDH-H251S-WUS' }), m);
    assert.ok(d instanceof dehumidifier.VeSyncDehumidifier);
    assert.equal(d.productType, 'dehumidifier');
  });

  // Ported from pyvesync tests/test_manager_resilience.py
  it('skips an unknown device type', () => {
    assert.equal(createDevice({
      deviceRegion: 'US', isOwner: true, deviceName: 'Air Fryer Grill', cid: 'unknown-cid',
      connectionType: 'WiFi+BTOnboarding+BTNotify', deviceType: 'AG500-CS', type: 'SKA',
      configModule: 'WiFiBTOnboardingNotify_Oven_AG500-CS_US',
    }, m), null);
  });

  for (const c of cases) {
    if (c.className === null) continue;
    const cls = saved[c.className];
    it(`builds ${c.raw.deviceType} as ${c.className}`, { skip: cls ? false : 'driver not registered' }, () => {
      const d = createDevice(c.raw, m)!;
      assert.ok(d instanceof cls);
      assert.equal(d.config.setupEntry, c.setupEntry);
      assert.equal(d.productType, c.productType);
      assert.ok(d.state instanceof DeviceState);
      for (const [k, v] of Object.entries(d.capabilities)) assert.equal(typeof v, 'boolean', k);
      const text = JSON.stringify(d.toJSON(true));
      assert.ok(!text.includes(c.raw.cid), 'cid leaked');
      assert.ok(!text.includes(m.token), 'token leaked');
      assert.equal(JSON.parse(JSON.stringify([d]))[0].cid, d.cid, 'cid lost in a list');
    });
  }
});
