import type { VeSyncBulb } from '../devices/bulb/base';
import type { VeSyncDehumidifier } from '../devices/dehumidifier';
import type { VeSyncFanBase } from '../devices/fan/base';
import type { VeSyncFryer } from '../devices/fryer/base';
import type { VeSyncHumidifier } from '../devices/humidifier/base';
import type { VeSyncOutlet } from '../devices/outlet/base';
import type { VeSyncPurifier } from '../devices/purifier/base';
import type { VeSyncSwitch } from '../devices/switch/base';
import type { VeSyncThermostat } from '../devices/thermostat/base';
import { type DeviceDetails, type VeSyncBaseDevice, deviceKey } from './base';
import type { ProductType } from './deviceMap';

export type AnyDevice = VeSyncPurifier | VeSyncHumidifier | VeSyncDehumidifier | VeSyncFanBase | VeSyncBulb | VeSyncOutlet | VeSyncSwitch | VeSyncThermostat | VeSyncFryer;

const clean = (s: string) => s.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

/** Key matching `device.id`. */
export { deviceKey };

/** Live device instances keyed by `device.id`. Instances persist across refreshes. */
export class DeviceContainer implements Iterable<VeSyncBaseDevice> {
  private readonly items = new Map<string, VeSyncBaseDevice>();
  constructor(devices?: Iterable<VeSyncBaseDevice>) { if (devices) for (const d of devices) this.add(d); }
  [Symbol.iterator](): Iterator<VeSyncBaseDevice> { return this.items.values(); }
  get size(): number { return this.items.size; }
  get length(): number { return this.items.size; }
  add(d: VeSyncBaseDevice): void { if (!this.items.has(d.id)) this.items.set(d.id, d); }
  remove(d: VeSyncBaseDevice | string): boolean { return this.items.delete(typeof d === 'string' ? d : d.id); }
  clear(): void { this.items.clear(); }
  has(id: string): boolean { return this.items.has(id); }
  get(id: string): VeSyncBaseDevice | undefined { return this.items.get(id); }
  toArray(): VeSyncBaseDevice[] { return [...this.items.values()]; }
  getByName(name: string, fuzzy = false): VeSyncBaseDevice | undefined {
    return this.toArray().find((d) => d.deviceName === name || (fuzzy && clean(d.deviceName) === clean(name)));
  }
  deviceExists(cid: string, subDeviceNo: number | null = null): boolean { return this.items.has(deviceKey(cid, subDeviceNo)); }
  /** Remove the first device with this cid. */
  removeByCid(cid: string): boolean {
    const d = this.toArray().find((x) => x.cid === cid);
    return d ? this.remove(d) : false;
  }
  /** Drop devices missing from a fresh device list. Returns the removed devices. */
  removeStaleDevices(list: readonly Pick<DeviceDetails, 'cid' | 'subDeviceNo'>[]): VeSyncBaseDevice[] {
    const keep = new Set(list.map((d) => deviceKey(d.cid, d.subDeviceNo)));
    const stale = this.toArray().filter((d) => !keep.has(d.id));
    for (const d of stale) this.items.delete(d.id);
    return stale;
  }
  private of<T>(t: ProductType): T[] { return this.toArray().filter((d) => d.productType === t) as T[]; }
  get outlets(): VeSyncOutlet[] { return this.of('outlet'); }
  get switches(): VeSyncSwitch[] { return this.of('switch'); }
  get bulbs(): VeSyncBulb[] { return this.of('bulb'); }
  get airPurifiers(): VeSyncPurifier[] { return this.of('purifier'); }
  get fans(): VeSyncFanBase[] { return this.of('fan'); }
  get humidifiers(): VeSyncHumidifier[] { return this.of('humidifier'); }
  get dehumidifiers(): VeSyncDehumidifier[] { return this.of('dehumidifier'); }
  get airFryers(): VeSyncFryer[] { return this.of('air fryer'); }
  get thermostats(): VeSyncThermostat[] { return this.of('thermostat'); }
}
