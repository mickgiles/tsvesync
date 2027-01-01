import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type AirFryerMap, DEVICE_MAP, type DeviceMapEntry, type ProductType, getDeviceConfig, getDeviceConfigOfType } from '../../src/core/deviceMap';
import { LOCAL_DEVICE_MAP, LOCAL_OVERRIDES } from '../../src/core/localDevices';
import * as enums from '../../src/generated/enums';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const G = golden.deviceMap;
const id = (e: DeviceMapEntry | null) => e?.setupEntry ?? null;
const of = <T extends ProductType>(t: T) => DEVICE_MAP.filter((e): e is Extract<DeviceMapEntry, { productType: T }> => e.productType === t);
const bySetup = (s: string) => DEVICE_MAP.find((e) => e.setupEntry === s);

const localTypes = [...Object.values(LOCAL_OVERRIDES).flatMap((o) => o.devTypes ?? []), ...LOCAL_DEVICE_MAP.flatMap((e) => e.devTypes)];
/** A probe that only a local addition can answer is outside pyvesync's knowledge. */
function touchedByLocal(d: string): boolean {
  if (localTypes.includes(d)) return true;
  const parts = d.split('-');
  if (parts.length < 3) return false;
  const fam = parts.slice(0, -1).join('-').toLowerCase();
  return localTypes.some((t) => t.toLowerCase().includes(fam));
}

describe('getDeviceConfig matches pyvesync', () => {
  it('for every devType and configModule', () => {
    const covered = new Set(G.lookups.map((l: any[]) => l[0]));
    for (const e of G.entries) for (const d of e.devTypes) assert.ok(covered.has(d), d);
    for (const [d, cm, want] of G.lookups) assert.equal(id(getDeviceConfig(d, cm)), want, `getDeviceConfig(${d}, ${cm})`);
  });
  it('for model family fallbacks and unknown types', () => {
    for (const [d, want] of G.fallback) {
      if (touchedByLocal(d)) continue;
      assert.equal(id(getDeviceConfig(d)), want, `getDeviceConfig(${d})`);
    }
  });
  it('for lookups restricted to one product type', () => {
    for (const [t, d, want] of G.typed) {
      if (touchedByLocal(d)) continue;
      assert.equal(id(getDeviceConfigOfType(t, d)), want, `getDeviceConfigOfType(${t}, ${d})`);
    }
  });
  it('tolerates an empty configModule and a non-string type', () => {
    assert.equal(getDeviceConfig('Core200S', ''), getDeviceConfig('Core200S'));
    assert.equal(getDeviceConfig(undefined as any), null);
    assert.equal(getDeviceConfig(null as any, 'nope'), null);
  });
});

describe('local additions', () => {
  it('overrides extend an existing pyvesync entry', () => {
    for (const [setup, extra] of Object.entries(LOCAL_OVERRIDES)) {
      const upstream = G.entries.find((e: any) => e.setupEntry === setup);
      assert.ok(upstream, `override for unknown entry ${setup}`);
      const entry = bySetup(setup)!;
      assert.deepEqual(entry, { ...upstream, ...extra, devTypes: [...new Set([...upstream.devTypes, ...(extra.devTypes ?? [])])] });
      for (const d of extra.devTypes ?? []) assert.equal(getDeviceConfig(d), entry, d);
    }
  });
  it('keeps the models tsvesync 1.x supported', () => {
    assert.equal(getDeviceConfig('LTF-F422_WJP')?.className, 'VeSyncTowerFan');
    assert.equal(getDeviceConfig('LAP-C341S-WUS')?.className, 'VeSyncAirEleva');
    assert.equal(getDeviceConfig('LDH-H251S-WUS')?.className, 'VeSyncDehumidifierH251S');
  });
  it('adds local families after the pyvesync ones', () => {
    assert.equal(DEVICE_MAP.length, G.entries.length + LOCAL_DEVICE_MAP.length);
    assert.deepEqual(DEVICE_MAP.slice(G.entries.length), LOCAL_DEVICE_MAP);
    for (const e of LOCAL_DEVICE_MAP) assert.ok(!G.entries.some((u: any) => u.setupEntry === e.setupEntry));
  });
  it('resolves the dehumidifier by family', () => {
    assert.equal(getDeviceConfigOfType('dehumidifier', 'LDH-H251S-WEU')?.setupEntry, 'LDH-H251S');
    assert.equal(getDeviceConfigOfType('humidifier', 'LDH-H251S-WUS'), null);
  });
});

// Ported from pyvesync tests
describe('pyvesync device map cases', () => {
  it('config modules are unique', () => {
    const claimed = DEVICE_MAP.flatMap((e) => e.configModules);
    assert.equal(claimed.length, new Set(claimed).size);
  });
  it('an unlisted configModule keeps the deviceType lookup', () => {
    for (const e of DEVICE_MAP) for (const d of e.devTypes) {
      assert.equal(getDeviceConfig(d, 'NOT_A_CONFIG_MODULE'), getDeviceConfig(d));
      assert.equal(getDeviceConfig(d, null), getDeviceConfig(d));
    }
  });
  it('a configModule selects its entry', () => {
    const pinned = DEVICE_MAP.flatMap((e) => e.configModules.map((cm) => [cm, e] as const));
    assert.ok(pinned.length > 0);
    for (const [cm, e] of pinned) {
      assert.equal(getDeviceConfig('NOT_A_DEVICE_TYPE', cm), e);
      for (const other of DEVICE_MAP) for (const d of other.devTypes) assert.equal(getDeviceConfig(d, cm), e);
    }
  });

  const outlets: [string, string | null, string, string][] = [
    ['HWPLUG16A', null, 'VeSyncBSDOGPlug', 'BSDOG01'],
    ['HWPLUG16', null, 'VeSyncBSDOGPlug', 'BSDOG01'],
    ['WYZYOGMINIPLUG', 'ZY_WFBO_OTL_WYZYOGMINIPLUG_UN', 'VeSyncOutletWHOGPlug', 'WHOGPLUG'],
    ['WYZYOG-HWPLUG16A', 'ZY_WFBO_OTL_WYZYOG-HWPLUG16A_UN', 'VeSyncOutletWHOGPlug', 'WHOGPLUG'],
    ['WHOGPLUG', 'WH_WFBO_OTL_S_WHOGPLUG_UN', 'VeSyncBSDOGPlug', 'WHOGPLUG_S'],
    ['BSDOG02', 'BS_WFBO_OTL_BSDOG02_UN', 'VeSyncOutletWHOGPlug', 'WHOGPLUG'],
    ...['DM_WFBO_OTL_WHOGPLUG_UN', 'NOT_A_CONFIG_MODULE', null].map((cm): [string, string | null, string, string] => ['WHOGPLUG', cm, 'VeSyncOutletWHOGPlug', 'WHOGPLUG']),
    ...['BS_WFBO_OTL_S_BSDOG02_UN', 'NOT_A_CONFIG_MODULE', null].map((cm): [string, string | null, string, string] => ['BSDOG02', cm, 'VeSyncBSDOGPlug', 'BSDOG01']),
  ];
  for (const [d, cm, cls, setup] of outlets) {
    it(`${d} on ${cm} is ${setup}`, () => {
      const e = getDeviceConfig(d, cm);
      assert.equal(e?.className, cls);
      assert.equal(e?.setupEntry, setup);
    });
  }

  it('Vital Pet map', () => {
    const e = getDeviceConfigOfType('purifier', 'LAP-P201S-WUS')!;
    assert.deepEqual(e.devTypes, ['LAP-P201S-WUS']);
    assert.equal(e.setupEntry, 'LAP-P201S');
    assert.equal(e.className, 'VeSyncAirVitalPet');
    assert.deepEqual(e.modes, ['auto', 'sleep', 'manual']);
    assert.deepEqual(e.autoModeTypes, ['odorShieldQuiet', 'odorShieldBalanced', 'odorShieldPerformance']);
    assert.deepEqual(e.fanLevels, [1, 2, 3]);
    assert.deepEqual(e.autoPreferences, []);
    assert.deepEqual(new Set(e.features), new Set(['air_quality', 'buzzer']));
  });
  it('Eleva maps', () => {
    for (const d of ['LAP-C341S-WUSZ', 'LAP-C341S-WEU']) {
      const e = getDeviceConfigOfType('purifier', d)!;
      assert.equal(e.className, 'VeSyncAirEleva');
      assert.equal(e.setupEntry, 'LAP-C341S');
    }
    for (const d of ['LAP-C511S-WUS', 'LAP-C511S-WEU']) {
      const e = getDeviceConfigOfType('purifier', d)!;
      assert.equal(e.setupEntry, 'LAP-C511S');
      assert.equal(e.modelName, 'Eleva 500X');
    }
    for (const d of ['LAP-C541S-WEU', 'LAP-C542S-WUS']) assert.equal(getDeviceConfigOfType('purifier', d), null);
  });
  it('Dual 200S RGB night light by type', () => {
    const cases: [string, boolean][] = [['LUH-D301S-WUSR', true], ['Dual200S', false], ['LUH-D301S-WEU', false], ['LUH-D301S-WJP', true], ['LUH-D301S-KEUR', true]];
    for (const [d, rgb] of cases) {
      const e = getDeviceConfigOfType('humidifier', d)!;
      assert.equal(e.modelName, 'Dual 200S');
      assert.equal(e.features.includes(enums.HumidifierFeatures.RGB_NIGHTLIGHT), rgb, d);
    }
  });

  describe('air fryers', () => {
    const fryers = of('air fryer');
    const byType = (d: string) => fryers.find((e) => e.devTypes.includes(d))!;
    const M = enums.AirFryerCookModes;
    const F = enums.AirFryerFeatures;

    it('every preset is recipe type 3 and keyed by enum', () => {
      const keys: string[] = Object.values(M);
      for (const e of fryers) for (const [k, m] of Object.entries(e.cookModes)) {
        assert.ok(keys.includes(k), `${e.setupEntry} ${k}`);
        assert.equal(m.recipeType, golden.const.constants.AIRFRYER_PRESET_RECIPE_TYPE);
      }
    });
    it('default preset agrees with its mode', () => {
      for (const e of fryers) {
        const p = e.defaultPreset;
        const match = Object.values(e.cookModes).filter((m) => m.apiMode === p.cookMode);
        assert.equal(match.length, 1, e.setupEntry);
        assert.equal(match[0].recipeId, p.recipeId);
        assert.equal(match[0].recipeType, p.recipeType);
        assert.equal(e.cookModes[e.defaultCookMode].apiMode, p.cookMode);
      }
    });
    it('TF102S has its own entry without dry', () => {
      const [a, b] = [byType('CAF-TF102S'), byType('CAF-TF101S')];
      assert.equal(a.setupEntry, 'CAF-TF102S');
      assert.equal(a.className, 'VeSyncDualAirFryer');
      assert.equal(b.className, 'VeSyncDualAirFryer');
      assert.ok(!(M.DRY in a.cookModes) && M.DRY in b.cookModes);
      assert.deepEqual(a.statusMap, b.statusMap);
      assert.deepEqual(a.features, b.features);
    });
    it('DC111S is dual without whole and maps hold', () => {
      const e = byType('CAF-DC111S-AEU');
      assert.equal(e.setupEntry, 'CAF-DC111S-AEU');
      assert.equal(e.className, 'VeSyncDualAirFryer');
      assert.deepEqual(e.features, [F.DUAL_CHAMBER, F.CHAMBER_MODES, F.COOK_CONFIG_SHAKE_TIME, F.RESUMABLE]);
      assert.equal(e.tempUnit, 'c');
      assert.equal(e.statusMap.hold, enums.AirFryerCookStatus.HOLD);
      assert.equal(e.statusMap.cookEnd, enums.AirFryerCookStatus.COOK_END);
      assert.deepEqual(e.statusMap, byType('CAF-TF101S').statusMap);
      assert.deepEqual(e.statusMap, byType('CAF-TF102S').statusMap);
    });
    it('limits are frozen', () => {
      const limits = Object.values(fryers[0].cookModes)[0].tempC;
      assert.throws(() => { limits.maxTemp = 250; }, TypeError);
    });
    it('region entries have the expected units', () => {
      const units = Object.fromEntries(fryers.map((e) => [e.setupEntry, e.tempUnit]));
      assert.equal(units['CS158-AF'], 'f');
      assert.equal(units['CAF-DC601S'], 'f');
      assert.equal(units['CAF-P583S'], 'f');
      assert.equal(units['CAF-P583S-KEU'], 'c');
      assert.equal(units['CAF-TF101S'], 'c');
    });
    it('Dual Blaze is split by region', () => {
      const kus = fryers.filter((e) => e.devTypes.includes('CAF-P583S-KUS'));
      const keu = fryers.filter((e) => e.devTypes.includes('CAF-P583S-KEU'));
      assert.equal(kus.length, 1);
      assert.equal(keu.length, 1);
      assert.notEqual(kus[0], keu[0]);
    });
  });
});

describe('DEVICE_MAP structure', () => {
  const values = (e: Record<string, string | number>) => new Set<string | number>(Object.values(e));
  const allIn = (list: readonly (string | number)[], allowed: Set<string | number>, what: string) => {
    assert.equal(new Set(list).size, list.length, `${what}: duplicates in ${list}`);
    for (const v of list) assert.ok(allowed.has(v), `${what}: unknown value ${v}`);
  };
  const levels = (list: readonly number[], what: string, { min = 1, empty = false } = {}) => {
    if (!empty) assert.ok(list.length > 0, `${what}: no levels`);
    list.forEach((l, i) => {
      assert.ok(Number.isInteger(l) && l >= min && l <= 100, `${what}: level ${l}`);
      if (i > 0) assert.ok(l > list[i - 1], `${what}: levels not ascending`);
    });
  };
  const humidity = (r: readonly number[], what: string) => {
    assert.equal(r.length, 2, what);
    assert.ok(r[0] >= 0 && r[0] < r[1] && r[1] <= 100, `${what}: range ${r}`);
  };
  const modeMap = (m: Record<string, string>, allowed: Set<string | number> | null, what: string) => {
    assert.ok(Object.keys(m).length > 0, `${what}: no modes`);
    if (allowed) allIn(Object.keys(m), allowed, what);
    for (const v of Object.values(m)) assert.ok(typeof v === 'string' && v.length > 0, what);
  };

  for (const key of ['devTypes', 'configModules'] as const) {
    it(`has no duplicate ${key}`, () => {
      const owner = new Map<string, string>();
      for (const e of DEVICE_MAP) for (const v of e[key]) {
        assert.ok(v.trim() === v && v.length > 0, `${e.setupEntry}: bad ${key} '${v}'`);
        assert.ok(!owner.has(v), `${v} claimed by ${owner.get(v)} and ${e.setupEntry}`);
        owner.set(v, e.setupEntry);
      }
    });
  }
  it('has unique setup entries', () => {
    assert.equal(new Set(DEVICE_MAP.map((e) => e.setupEntry)).size, DEVICE_MAP.length);
  });

  it('every entry resolves to itself', () => {
    for (const e of DEVICE_MAP) {
      assert.ok(e.devTypes.length + e.configModules.length > 0, `${e.setupEntry} is unreachable`);
      for (const d of e.devTypes) {
        assert.equal(getDeviceConfig(d), e, d);
        assert.equal(getDeviceConfigOfType(e.productType, d), e, d);
      }
      for (const cm of e.configModules) assert.equal(getDeviceConfig(e.devTypes[0] ?? e.setupEntry, cm), e, cm);
    }
  });

  it('is deeply frozen', () => {
    const walk = (v: unknown, path: string) => {
      if (v === null || typeof v !== 'object') return;
      assert.ok(Object.isFrozen(v), `${path} is not frozen`);
      for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    walk(DEVICE_MAP, 'DEVICE_MAP');
    assert.throws(() => (DEVICE_MAP as DeviceMapEntry[]).pop(), TypeError);
    assert.throws(() => DEVICE_MAP[0].devTypes.push('X'), TypeError);
    assert.throws(() => { DEVICE_MAP[0].className = 'X'; }, TypeError);
  });

  const features: Record<string, Set<string | number>> = {
    outlet: values(enums.OutletFeatures), switch: values(enums.SwitchFeatures), bulb: values(enums.BulbFeatures),
    fan: values(enums.FanFeatures), purifier: values(enums.PurifierFeatures), humidifier: values(enums.HumidifierFeatures),
    'air fryer': values(enums.AirFryerFeatures), thermostat: new Set(),
  };
  it('has complete identity fields', () => {
    const types = new Set<string>([...Object.values(enums.ProductTypes), 'dehumidifier']);
    for (const e of DEVICE_MAP) {
      for (const k of ['className', 'productType', 'productLine', 'setupEntry', 'modelDisplay', 'modelName', 'deviceAlias'] as const) {
        assert.ok(typeof e[k] === 'string' && e[k].length > 0, `${e.setupEntry}.${k}`);
      }
      assert.match(e.className, /^VeSync\w+$/);
      assert.ok(types.has(e.productType), e.productType);
      assert.ok(values(enums.ProductLines).has(e.productLine), e.productLine);
      allIn(e.features, features[e.productType] ?? new Set(e.features), `${e.setupEntry}.features`);
    }
  });

  it('outlet and bulb options are known', () => {
    for (const e of of('outlet')) {
      allIn(e.energyIntervals, values(enums.EnergyIntervals), e.setupEntry);
      allIn(e.nightlightModes, values(enums.NightlightModes), e.setupEntry);
    }
    for (const e of of('bulb')) {
      allIn(e.colorModes, values(enums.ColorMode), e.setupEntry);
      if (e.colorModel !== null) assert.ok(values(enums.ColorMode).has(e.colorModel));
      assert.equal(e.colorModel !== null, e.features.includes('multicolor'), e.setupEntry);
    }
  });

  it('fan, purifier and humidifier ranges are sane', () => {
    for (const e of of('fan')) {
      levels(e.fanLevels, e.setupEntry);
      modeMap(e.modes, values(enums.FanModes), e.setupEntry);
      allIn(e.sleepPreferences, values(enums.FanSleepPreference), e.setupEntry);
      assert.ok(e.setModeMethod.length > 0);
    }
    for (const e of of('purifier')) {
      levels(e.fanLevels, e.setupEntry);
      assert.ok(e.modes.length > 0);
      allIn(e.modes, values(enums.PurifierModes), e.setupEntry);
      allIn(e.nightlightModes, values(enums.NightlightModes), e.setupEntry);
      allIn(e.autoPreferences, values(enums.PurifierAutoPreference), e.setupEntry);
      allIn(e.autoModeTypes, values(enums.PurifierAutoModeTypes), e.setupEntry);
    }
    for (const e of of('humidifier')) {
      levels(e.mistLevels, e.setupEntry);
      levels(e.warmMistLevels, e.setupEntry, { min: 0, empty: true });
      assert.equal(e.warmMistLevels.length > 0, e.features.includes('warm_mist'), e.setupEntry);
      humidity(e.targetMinmax, e.setupEntry);
      modeMap(e.mistModes, values(enums.HumidifierModes), e.setupEntry);
    }
    for (const e of of('dehumidifier')) {
      levels(e.fanLevels, e.setupEntry);
      humidity(e.targetMinmax, e.setupEntry);
      modeMap(e.modes, null, e.setupEntry);
    }
  });

  it('thermostat options are known', () => {
    for (const e of of('thermostat')) {
      allIn(e.modes, values(enums.ThermostatWorkModes), 'modes');
      allIn(e.fanModes, values(enums.ThermostatFanModes), 'fanModes');
      allIn(e.ecoTypes, values(enums.ThermostatEcoTypes), 'ecoTypes');
      allIn(e.holdOptions, values(enums.ThermostatHoldOptions), 'holdOptions');
      allIn(e.routineTypes, values(enums.ThermostatRoutineTypes), 'routineTypes');
    }
  });

  it('air fryer limits are sane', () => {
    const check = (e: AirFryerMap) => {
      assert.ok(values(enums.TimeUnits).has(e.timeUnits));
      assert.ok(values(enums.TemperatureUnits).has(e.tempUnit));
      assert.ok(e.defaultCookMode in e.cookModes, e.setupEntry);
      for (const s of Object.values(e.statusMap)) assert.ok(values(enums.AirFryerCookStatus).has(s), s);
      const p = e.defaultPreset;
      assert.ok(p.cookTime > 0 && (p.preheatTime === null || p.preheatTime >= 0));
      const pm = e.cookModes[e.defaultCookMode];
      const pl = p.tempUnit === 'c' ? pm.tempC : pm.tempF;
      assert.ok(pl.minTemp <= p.targetTemp && p.targetTemp <= pl.maxTemp, `${e.setupEntry} default preset`);
      for (const [k, m] of Object.entries(e.cookModes)) {
        const what = `${e.setupEntry}.${k}`;
        assert.ok(m.apiMode && m.recipeName && m.cookTime > 0, what);
        for (const [l, def, lo, hi] of [[m.tempC, m.defaultTempC, 0, 300], [m.tempF, m.defaultTempF, 32, 600]] as const) {
          assert.ok(lo <= l.minTemp && l.minTemp <= l.maxTemp && l.maxTemp <= hi, `${what}: ${JSON.stringify(l)}`);
          assert.ok(l.step > 0, what);
          assert.ok(l.minTemp <= def && def <= l.maxTemp, `${what}: default ${def}`);
        }
        assert.ok(m.tempF.maxTemp > m.tempC.maxTemp, `${what}: units swapped`);
        const t = m.timeLimits;
        if (t) {
          assert.ok(t.minSeconds > 0 && t.minSeconds <= t.maxSeconds && t.stepSeconds > 0, what);
          assert.ok(t.minSeconds <= m.cookTime && m.cookTime <= t.maxSeconds, `${what}: cook time`);
          assert.equal((m.cookTime - t.minSeconds) % t.stepSeconds, 0, `${what}: cook time off step`);
        }
      }
    };
    of('air fryer').forEach(check);
  });
});
