import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { DEVICE_MAP, getDeviceConfigOfType, type HumidifierMap } from '../../src/core/deviceMap';
import { VeSyncRateLimitError } from '../../src/core/errors';
import { silentLogger } from '../../src/core/logger';
import { Timer } from '../../src/core/timer';
import { clock, type Json } from '../../src/core/util';
import { HumidifierState, VeSyncHumidifier, type AutoStopBand } from '../../src/devices/humidifier/base';
import { VeSyncHumid1000S, VeSyncHumid200300S, VeSyncHumid200S, drivers } from '../../src/devices/humidifier/drivers-classic';
import { MockManager, v2 } from '../helpers/mock';

const NOW = 1_800_000_000;
const REJECTED = v2({}, 11000000);
const OFFLINE = { traceId: '1', code: -11300030, msg: 'device offline', result: null };
const RATE_LIMITED = { traceId: '1', code: -16906000, msg: 'request too frequent', result: null };

const CLASSIC: Json = {
  enabled: true, humidity: 45, mist_virtual_level: 6, mist_level: 2, mode: 'manual', display: true,
  water_lacks: false, humidity_high: false, water_tank_lifted: false, automatic_stop_reach_target: false,
  configuration: { auto_target_humidity: 55, display: true, automatic_stop: false },
};
const CLASSIC_MIN: Json = { enabled: true, mist_virtual_level: 4, mist_level: 1, mode: 'auto', display: false, water_lacks: true };
const CLASSIC_200S: Json = {
  enabled: true, humidity: 45, mist_virtual_level: 6, mist_level: 2, mode: 'manual', indicator_light_switch: true, water_lacks: false,
  configuration: { auto_target_humidity: 55, indicator_light_switch: true, automatic_stop: false },
};
const RGB: Json = { action: 'on', colorMode: 'color', speed: 0, brightness: 78, red: 17, green: 198, blue: 155, colorSliderLocation: 51 };
const OASIS: Json = {
  powerSwitch: 1, humidity: 45, targetHumidity: 55, virtualLevel: 6, mistLevel: 2, workMode: 'manual',
  waterLacksState: 0, waterTankLifted: 0, autoStopSwitch: 0, autoStopState: 0, screenSwitch: 1, screenState: 1,
  scheduleCount: 0, timerRemain: 0, errorCode: 0,
};

type Dev = VeSyncHumidifier;
let m: MockManager;
let now: number;
const realNow = clock.now;
beforeEach(() => {
  m = new MockManager();
  now = NOW;
  clock.now = () => now;
});
afterEach(() => {
  clock.now = realNow;
});

const make = (type: string, extra: Json = {}): Dev => m.device<Dev>(type, extra);
async function refresh(d: Dev, status: Json): Promise<boolean> {
  m.reply(v2(status));
  return d.update();
}
async function load(type: string, status: Json = CLASSIC): Promise<Dev> {
  const d = make(type);
  assert.equal(await refresh(d, status), true);
  m.calls = [];
  return d;
}
const sent = () => [m.payload.method, m.payload.data];
const pick = (d: Dev, keys: string[]): Json => Object.fromEntries(keys.map((k) => [k, (d.state as Json)[k]]));
const without = (o: Json, ...keys: string[]): Json => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const configOf = (type: string): HumidifierMap => getDeviceConfigOfType('humidifier', type)!;
const detailsOf = (type: string) => normalizeDeviceDetails({ deviceType: type, cid: 'CID', deviceName: 'Test', deviceStatus: 'on' })!;

function custom(type: string, changes: Partial<HumidifierMap>): Dev {
  const config = { ...configOf(type), ...changes };
  return new drivers[config.className](detailsOf(type), m, config as never) as Dev;
}

// ---------------------------------------------------------------- base

class BareHumidifier extends VeSyncHumidifier {
  async getDetails(): Promise<void> {}
  async toggleSwitch(): Promise<boolean> { return false; }
  get reverse(): Record<string, string> { return this._reverseMistModes; }
}
const bare = (changes: Partial<HumidifierMap> = {}) =>
  new BareHumidifier(detailsOf('Classic300S'), m, { ...configOf('Classic300S'), ...changes });

describe('HumidifierState', () => {
  const state = () => new HumidifierState(detailsOf('Classic300S'));

  it('aliases the configured auto stop and target humidity', () => {
    const s = state();
    assert.equal(s.automaticStop, false);
    assert.equal(s.targetHumidity, null);
    assert.equal(s.autoHumidity, null);
    s.autoStopTargetReached = true;
    assert.equal(s.automaticStop, false);
    s.automaticStopConfig = true;
    s.autoTargetHumidity = 50;
    assert.equal(s.automaticStop, true);
    assert.equal(s.targetHumidity, 50);
    assert.equal(s.autoHumidity, 50);
  });

  it('reports autoEnabled only in auto and humidity mode', () => {
    const s = state();
    assert.equal(s.autoEnabled, false);
    for (const [mode, want] of [['auto', true], ['humidity', true], ['manual', false], ['sleep', false], [null, false]] as const) {
      s.mode = mode;
      assert.equal(s.autoEnabled, want, String(mode));
    }
  });

  it('derives drying mode getters', () => {
    const s = state();
    assert.equal(s.dryingModeState, null);
    assert.equal(s.dryingModeSecondsRemaining, null);
    assert.equal(s.dryingModeRunning, false);
    s.dryingModeStatus = 'on';
    s.dryingModeTimeRemain = 120;
    assert.equal(s.dryingModeState, 'on');
    assert.equal(s.dryingModeSecondsRemaining, 120);
    assert.equal(s.dryingModeRunning, true);
    for (const mode of ['done', 'pause'] as const) {
      s.dryingModeStatus = mode;
      assert.equal(s.dryingModeRunning, false);
    }
  });

  it('derives the breathing lamp status', () => {
    const s = state();
    assert.equal(s.breathingLampStatus, null);
    s.breathingLamp = { breathingLampSwitch: 'on', colorTemperature: 2700, timeInterval: 5, brightnessStart: 0, brightnessEnd: 50 };
    assert.equal(s.breathingLampStatus, 'on');
  });

  it('converts Fahrenheit to Celsius', () => {
    const s = state();
    assert.equal(s.temperatureCelsius, null);
    for (const [f, c] of [[32, 0], [212, 100], [-40, -40], [77, 25], [0, -160 / 9]]) {
      s.temperature = f;
      assert.ok(Math.abs(s.temperatureCelsius! - c) < 1e-9, `${f}F`);
    }
    s.temperature = 68;
    assert.equal(s.toJSON().temperatureCelsius, 20);
  });
});

describe('VeSyncHumidifier base', () => {
  it('copies configuration from the device map', () => {
    const d = bare();
    const c = configOf('Classic300S');
    assert.deepEqual(d.mistModes, c.mistModes);
    assert.deepEqual(d.mistLevels, c.mistLevels);
    assert.deepEqual(d.warmMistLevels, c.warmMistLevels);
    assert.deepEqual(d.targetMinmax, [30, 80]);
    assert.ok(d.state instanceof HumidifierState);
  });

  it('keeps the reverse mode lookup out of the public API', () => {
    const d = bare({ mistModes: { auto: 'humidity', manual: 'manual', humidity: 'humidity' } });
    assert.deepEqual({ ...d.reverse }, { humidity: 'humidity', manual: 'manual' });
    assert.equal(d.reverse.toString, undefined);
    assert.deepEqual(Object.keys(d).filter((k) => /reverse/i.test(k) && !k.startsWith('_')), []);
    assert.ok(!JSON.stringify(d.toJSON()).toLowerCase().includes('reverse'));
  });

  it('refuses every unimplemented command without a request', async () => {
    const d = bare();
    const calls = [
      d.toggleAutomaticStop(), d.turnOnAutomaticStop(), d.turnOffAutomaticStop(),
      d.toggleDisplay(true), d.turnOnDisplay(), d.turnOffDisplay(),
      d.setMode('auto'), d.setAutoMode(), d.setManualMode(), d.setSleepMode(), d.setMistLevel(1), d.setHumidity(50),
      d.setNightlightBrightness(50), d.toggleNightlight(), d.turnOnNightlight(), d.turnOffNightlight(),
      d.setRgbNightlight(true), d.setWarmLevel(1),
      d.toggleDryingMode(), d.turnOnDryingMode(), d.turnOffDryingMode(),
      d.toggleChildLock(), d.turnOnChildLock(), d.turnOffChildLock(),
    ];
    for (const r of await Promise.all(calls)) assert.equal(r, false);
    assert.equal(m.calls.length, 0);
  });

  it('forwards shortcuts to the underlying command', async () => {
    const d = bare();
    const seen: unknown[][] = [];
    for (const name of ['toggleDisplay', 'toggleAutomaticStop', 'toggleNightlight', 'toggleDryingMode', 'toggleChildLock', 'setMode']) {
      (d as Json)[name] = async (arg: unknown) => { seen.push([name, arg]); return true; };
    }
    const pairs: [string, string][] = [
      ['Display', 'toggleDisplay'], ['AutomaticStop', 'toggleAutomaticStop'], ['Nightlight', 'toggleNightlight'],
      ['DryingMode', 'toggleDryingMode'], ['ChildLock', 'toggleChildLock'],
    ];
    for (const [suffix, target] of pairs) {
      seen.length = 0;
      assert.equal(await (d as Json)[`turnOn${suffix}`](), true);
      assert.equal(await (d as Json)[`turnOff${suffix}`](), true);
      assert.deepEqual(seen, [[target, true], [target, false]]);
    }
    seen.length = 0;
    await d.setAutoMode(); await d.setManualMode(); await d.setSleepMode();
    assert.deepEqual(seen, [['setMode', 'auto'], ['setMode', 'manual'], ['setMode', 'sleep']]);
  });

  it('refuses mode shortcuts the model lacks', async () => {
    const d = bare({ mistModes: {} });
    (d as Json).setMode = async () => assert.fail('setMode must not be called');
    assert.equal(await d.setAutoMode(), false);
    assert.equal(await d.setManualMode(), false);
    assert.equal(await d.setSleepMode(), false);
  });

  it('maps each feature flag to its supports getter and capability', () => {
    const table: [string, string | null, string][] = [
      ['warm_mist', 'supportsWarmMist', 'warmMist'],
      ['night_light', 'supportsNightlight', 'nightlight'],
      ['nightlight_brightness', 'supportsNightlightBrightness', 'nightlightBrightness'],
      ['rgb_nightlight', 'supportsRgbNightlight', 'rgbNightlight'],
      ['drying_mode', 'supportsDryingMode', 'dryingMode'],
      ['auto_stop', null, 'autoStop'],
    ];
    const none = bare({ features: [] });
    assert.ok(Object.values(none.capabilities).every((v) => v === false));
    for (const [feature, getter, cap] of table) {
      const d = bare({ features: [feature] });
      for (const [, g, c] of table) {
        if (g) assert.equal((d as Json)[g], g === getter, `${feature} -> ${g}`);
        assert.equal(d.capabilities[c], c === cap, `${feature} -> ${c}`);
      }
    }
  });

  it('derives display and child lock capabilities from overrides', () => {
    class Impl extends BareHumidifier {
      override async toggleDisplay(): Promise<boolean> { return true; }
      override async toggleChildLock(): Promise<boolean> { return true; }
    }
    const d = new Impl(detailsOf('Classic300S'), m, configOf('Classic300S'));
    assert.equal(d.supports('display'), true);
    assert.equal(d.supports('childLock'), true);
  });
});

// ---------------------------------------------------------------- capabilities

const ALL_CAPS = ['timer', 'display', 'childLock', 'autoStop', 'warmMist', 'nightlight', 'nightlightBrightness',
  'rgbNightlight', 'dryingMode', 'filterLife', 'temperature'];
const LIGHT = ['nightlight', 'nightlightBrightness'];
const MODELS: { types: string[]; cls: unknown; caps: string[]; modes: string[]; maxMist: number; minTarget: number; noAutoStop?: boolean }[] = [
  { types: ['Classic300S', 'LUH-A601S-WUSB', 'LUH-A601S-AUSW'], cls: VeSyncHumid200300S, caps: LIGHT, modes: ['auto', 'sleep', 'manual'], maxMist: 9, minTarget: 30 },
  { types: ['Classic200S'], cls: VeSyncHumid200S, caps: [], modes: ['auto', 'manual'], maxMist: 9, minTarget: 30 },
  { types: ['Dual200S', 'LUH-D301S-WEU'], cls: VeSyncHumid200300S, caps: [], modes: ['auto', 'manual'], maxMist: 2, minTarget: 30 },
  { types: ['LUH-D301S-WUSR', 'LUH-D301S-WJP', 'LUH-D301S-KEUR'], cls: VeSyncHumid200300S, caps: ['rgbNightlight'], modes: ['auto', 'manual'], maxMist: 2, minTarget: 30 },
  { types: ['WUSR', 'WUS', 'WEUR', 'WEU', 'WJP', 'WUSC'].map((r) => `LUH-A602S-${r}`), cls: VeSyncHumid200300S, caps: ['warmMist'], modes: ['auto', 'sleep', 'manual'], maxMist: 9, minTarget: 40, noAutoStop: true },
  { types: ['LUH-O451S-WEU'], cls: VeSyncHumid200300S, caps: ['warmMist', 'rgbNightlight'], modes: ['auto', 'manual'], maxMist: 9, minTarget: 40 },
  { types: ['LUH-O451S-WUS', 'LUH-O601S-WUS', 'LUH-O601S-KUS'], cls: VeSyncHumid200300S, caps: ['warmMist'], modes: ['auto', 'sleep', 'manual'], maxMist: 9, minTarget: 40 },
  { types: ['LUH-O451S-WUSR'], cls: VeSyncHumid200300S, caps: ['warmMist'], modes: ['auto', 'manual'], maxMist: 9, minTarget: 40 },
  { types: ['LUH-M101S-WUS', 'LUH-M101S-WUSR'], cls: VeSyncHumid1000S, caps: [], modes: ['auto', 'sleep', 'manual'], maxMist: 9, minTarget: 40 },
  { types: ['LUH-M101S-WEUR'], cls: VeSyncHumid1000S, caps: LIGHT, modes: ['auto', 'sleep', 'manual'], maxMist: 9, minTarget: 40 },
];
const capsWith = (on: string[]) => Object.fromEntries(ALL_CAPS.map((c) => [c, on.includes(c)]));

describe('registration and capabilities', () => {
  it('covers every model mapped to these drivers', () => {
    assert.deepEqual(Object.keys(drivers).sort(), ['VeSyncHumid1000S', 'VeSyncHumid200300S', 'VeSyncHumid200S']);
    const mapped = DEVICE_MAP.filter((e) => e.className in drivers).flatMap((e) => e.devTypes);
    assert.deepEqual(MODELS.flatMap((x) => x.types).sort(), [...mapped].sort());
  });

  for (const model of MODELS) {
    it(`${model.types[0]} capabilities match what the driver accepts`, async () => {
      const on = ['timer', 'display', ...(model.noAutoStop ? [] : ['autoStop']), ...model.caps];
      for (const type of model.types) {
        const d = make(type);
        assert.equal(d.constructor, model.cls);
        assert.deepEqual(d.capabilities, capsWith(on));
        assert.deepEqual(Object.keys(d.mistModes), model.modes);
        assert.deepEqual(d.mistLevels, Array.from({ length: model.maxMist }, (_, i) => i + 1));
        assert.deepEqual(d.targetMinmax, [model.minTarget, 80]);
      }
      const d = make(model.types[0]);
      m.fallback = v2({ id: 1 });
      const probes: [string, () => Promise<boolean>][] = [
        ['timer', () => d.setTimer(60)], ['display', () => d.toggleDisplay(true)], ['childLock', () => d.toggleChildLock(true)],
        ['autoStop', () => d.toggleAutomaticStop(true)], ['warmMist', () => d.setWarmLevel(1)],
        ['nightlight', () => d.toggleNightlight(true)], ['nightlightBrightness', () => d.setNightlightBrightness(50)],
        ['rgbNightlight', () => d.setRgbNightlight(true)], ['dryingMode', () => d.toggleDryingMode(true)],
      ];
      // The LUH-A602S still sends pyvesync's auto stop request.
      for (const [cap, run] of probes) assert.equal(await run(), d.supports(cap) || (cap === 'autoStop' && model.noAutoStop === true), cap);
      assert.ok(m.calls.every((c) => c.method === 'post'));
    });
  }

  it('reports no auto stop setting on the LUH-A602S and keeps its status and command', async () => {
    assert.ok(configOf('LUH-A602S-WUS').features.includes('auto_stop'));
    // Captured from an LUH-A602S-WUS (homebridge-levoit-humidifiers #13): the configuration has no `automatic_stop`.
    const d = await load('LUH-A602S-WUS', {
      enabled: false, mist_virtual_level: 5, mist_level: 2, mode: 'manual', water_lacks: true, water_tank_lifted: false,
      humidity: 30, humidity_high: false, display: false, warm_enabled: false, warm_level: 0, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 40, display: true }, extension: { schedule_count: 0, timer_remain: 0 },
    });
    assert.equal(d.supports('autoStop'), false);
    assert.deepEqual([d.state.automaticStop, d.state.autoStopTargetReached, d.state.targetHumidity], [false, true, 40]);
    assert.equal(await d.turnOnAutomaticStop(), true);
    assert.deepEqual(sent(), ['setAutomaticStop', { enabled: true }]);
    assert.equal(d.state.automaticStop, true);
    assert.equal(d.supports('autoStop'), false);
    // Other models on the same driver, including later ones, follow the feature list.
    assert.equal(custom('LUH-A602S-WUS', { setupEntry: 'NEW' }).supports('autoStop'), true);
    assert.equal(make('LUH-O451S-WUS').supports('autoStop'), true);
  });

  it('does not advertise brightness control without a night light', () => {
    const d = custom('Classic300S', { features: ['nightlight_brightness'] });
    assert.deepEqual(d.capabilities, capsWith(['timer', 'display']));
  });
});

// ---------------------------------------------------------------- status

describe('VeSyncHumid200300S status', () => {
  it('maps every field', async () => {
    const d = make('Classic300S', { deviceStatus: 'off', connectionStatus: 'offline' });
    assert.equal(await refresh(d, {
      ...CLASSIC, mode: 'sleep', water_lacks: true, humidity_high: true, water_tank_lifted: true,
      automatic_stop_reach_target: true, night_light_brightness: 60,
      configuration: { auto_target_humidity: 65, display: false, automatic_stop: true },
    }), true);
    assert.deepEqual(sent(), ['getHumidifierStatus', {}]);
    assert.equal(m.last.path, '/cloud/v2/deviceManaged/bypassV2');
    assert.equal(m.last.method, 'post');
    const want = {
      deviceStatus: 'on', connectionStatus: 'online', mode: 'sleep', humidity: 45, mistVirtualLevel: 6, mistLevel: 2,
      waterLacks: true, humidityHigh: true, waterTankLifted: true, autoStopTargetReached: true,
      nightlightBrightness: 60, nightlightStatus: 'on', displayStatus: 'on', displaySetStatus: 'off',
      autoTargetHumidity: 65, targetHumidity: 65, automaticStopConfig: true, automaticStop: true,
    };
    assert.deepEqual(pick(d, Object.keys(want)), want);
  });

  it('applies defaults for omitted optional fields', async () => {
    const d = await load('Classic300S', CLASSIC_MIN);
    const want = {
      humidity: null, humidityHigh: false, waterTankLifted: false, autoStopTargetReached: false, waterLacks: true,
      displayStatus: 'off', displaySetStatus: 'unknown', autoTargetHumidity: null, automaticStopConfig: false,
      nightlightBrightness: null, nightlightStatus: null,
    };
    assert.deepEqual(pick(d, Object.keys(want)), want);
    await refresh(d, { ...CLASSIC_MIN, configuration: {} });
    assert.deepEqual(pick(d, ['autoTargetHumidity', 'automaticStopConfig', 'displaySetStatus']),
      { autoTargetHumidity: 0, automaticStopConfig: false, displaySetStatus: 'off' });
  });

  it('keeps configuration, night light and warm state when a later poll omits them', async () => {
    const d = await load('LUH-O451S-WUS', {
      ...CLASSIC, warm_level: 2, warm_enabled: true, configuration: { auto_target_humidity: 70, display: true, automatic_stop: true },
    });
    await refresh(d, { ...CLASSIC_MIN, configuration: null, warm_level: null });
    assert.deepEqual(pick(d, ['autoTargetHumidity', 'automaticStopConfig', 'displaySetStatus', 'warmMistLevel', 'warmMistEnabled', 'humidity']),
      { autoTargetHumidity: 70, automaticStopConfig: true, displaySetStatus: 'on', warmMistLevel: 2, warmMistEnabled: true, humidity: null });

    const c = await load('Classic300S', { ...CLASSIC, night_light_brightness: 30 });
    await refresh(c, CLASSIC);
    assert.equal(c.state.nightlightBrightness, 30);
    await refresh(c, { ...CLASSIC, night_light_brightness: 0 });
    assert.equal(c.state.nightlightStatus, 'off');
  });

  it('reads warm mist state, defaulting warm_enabled to false', async () => {
    const d = await load('LUH-A602S-WUS', { ...CLASSIC, warm_level: 3, warm_enabled: true });
    assert.deepEqual([d.state.warmMistLevel, d.state.warmMistEnabled], [3, true]);
    await refresh(d, { ...CLASSIC, warm_level: 0 });
    assert.deepEqual([d.state.warmMistLevel, d.state.warmMistEnabled], [0, false]);
  });

  it('ignores fields for features the model lacks', async () => {
    const d = await load('Dual200S', { ...CLASSIC, night_light_brightness: 80, warm_level: 2, warm_enabled: true, rgbNightLight: RGB });
    const keys = ['nightlightBrightness', 'nightlightStatus', 'warmMistLevel', 'warmMistEnabled', 'rgbNightlightStatus', 'rgbNightlightRed'];
    assert.ok(Object.values(pick(d, keys)).every((v) => v === null));
  });

  it('maps the LV600S wire mode and clears unknown modes with a warning', async () => {
    const warnings: string[] = [];
    m.logger = { ...silentLogger, warn: (msg: string) => { warnings.push(msg); } };
    const d = await load('LUH-A602S-WUS', { ...CLASSIC, mode: 'humidity' });
    assert.equal(d.state.mode, 'auto');
    assert.equal(d.state.autoEnabled, true);
    for (const mode of ['auto', 'toString']) {
      await refresh(d, { ...CLASSIC, mode });
      assert.equal(d.state.mode, null);
      assert.ok(warnings.at(-1)!.includes(`Unknown mist mode received: ${mode}`));
    }
  });

  it('reads indicator_light_switch in preference to display', async () => {
    const d = await load('Classic200S', CLASSIC_200S);
    assert.deepEqual([d.state.displayStatus, d.state.displaySetStatus], ['on', 'on']);
    await refresh(d, {
      ...CLASSIC_200S, display: true, indicator_light_switch: false,
      configuration: { display: true, indicator_light_switch: false },
    });
    assert.deepEqual([d.state.displayStatus, d.state.displaySetStatus], ['off', 'off']);
    await refresh(d, CLASSIC);
    assert.deepEqual([d.state.displayStatus, d.state.displaySetStatus], ['on', 'on']);
  });

  it('coerces loosely typed values like pyvesync', async () => {
    const d = await load('Classic300S', { ...CLASSIC, enabled: 0, mist_level: '3', humidity: 41.9, water_lacks: 1 });
    assert.deepEqual(pick(d, ['deviceStatus', 'mistLevel', 'humidity', 'waterLacks']),
      { deviceStatus: 'off', mistLevel: 3, humidity: 41, waterLacks: true });
  });

  it('rejects incomplete or malformed responses and keeps prior state', async () => {
    const d = await load('LUH-O451S-WEU');
    const before = d.state.toJSON();
    const changed = { ...CLASSIC, humidity: 10 };
    const bad: Json[] = [
      ...Object.keys(CLASSIC_MIN).map((k) => without(changed, k)),
      { ...changed, mist_level: null },
      { ...changed, mist_level: 'high' },
      { ...changed, configuration: [] },
      { ...changed, configuration: { auto_target_humidity: null } },
      { ...changed, rgbNightLight: {} },
      { ...changed, rgbNightLight: { ...RGB, speed: null } },
    ];
    for (const body of bad) {
      assert.equal(await refresh(d, body), false, JSON.stringify(body));
      assert.equal(d.lastResponse?.errorType, 'bad_response');
      assert.deepEqual(d.state.toJSON(), before);
    }
  });
});

describe('VeSyncHumid1000S status', () => {
  it('maps every field', async () => {
    const d = await load('LUH-M101S-WEUR', {
      ...OASIS, powerSwitch: 0, workMode: 'auto', waterLacksState: 1, waterTankLifted: 1, autoStopSwitch: 1, autoStopState: 1,
      screenSwitch: 1, screenState: 0, nightLight: { nightLightSwitch: 1, brightness: 70 },
    });
    const want = {
      deviceStatus: 'off', mode: 'auto', humidity: 45, autoTargetHumidity: 55, mistLevel: 2, mistVirtualLevel: 6,
      waterLacks: true, waterTankLifted: true, automaticStopConfig: true, autoStopTargetReached: true,
      displaySetStatus: 'on', displayStatus: 'off', nightlightBrightness: 70, nightlightStatus: 'on',
    };
    assert.deepEqual(pick(d, Object.keys(want)), want);
    await refresh(d, { ...OASIS, workMode: 'bogus' });
    assert.equal(d.state.mode, null);
    assert.equal(d.state.waterLacks, false);
    assert.equal(d.state.nightlightBrightness, 70);
  });

  it('leaves night light state empty when absent', async () => {
    const d = await load('LUH-M101S-WUS', OASIS);
    assert.deepEqual([d.state.nightlightBrightness, d.state.nightlightStatus], [null, null]);
  });

  it('rejects responses missing any required field', async () => {
    const d = await load('LUH-M101S-WEUR', OASIS);
    const before = d.state.toJSON();
    const changed = { ...OASIS, humidity: 10, targetHumidity: 70 };
    for (const body of [...Object.keys(OASIS).map((k) => without(changed, k)), { ...changed, nightLight: { brightness: 5 } }, CLASSIC]) {
      assert.equal(await refresh(d, body), false);
      assert.deepEqual(d.state.toJSON(), before);
    }
  });
});

for (const [type, status] of [['Classic300S', CLASSIC], ['LUH-M101S-WUS', OASIS]] as const) {
  describe(`${type} failed polls`, () => {
    it('keeps state on errors and missing results', async () => {
      const d = await load(type, status);
      const before = d.state.toJSON();
      for (const body of [REJECTED, null, { code: 0 }, { code: 0, result: { code: 0 } }, { code: 0, result: { code: 0, result: null } }]) {
        m.reply(body);
        assert.equal(await d.update(), false);
        assert.deepEqual(d.state.toJSON(), before);
      }
      m.reply(OFFLINE);
      assert.equal(await d.update(), false);
      assert.equal(d.isOnline, false);
      assert.equal(await refresh(d, status), true);
      assert.equal(d.isOnline, true);
    });

    it('propagates transport errors', async () => {
      const d = make(type);
      m.reply(RATE_LIMITED, RATE_LIMITED, RATE_LIMITED);
      await assert.rejects(d.getDetails(), VeSyncRateLimitError);
      await assert.rejects(d.turnOn(), VeSyncRateLimitError);
      await assert.rejects(d.getTimer(), VeSyncRateLimitError);
    });
  });
}

// ---------------------------------------------------------------- commands

interface Cmd { name: string; run: (d: Dev) => Promise<boolean>; wire: [string, Json]; state: Json }

const classicCmds: Cmd[] = [
  { name: 'turnOff', run: (d) => d.turnOff(), wire: ['setSwitch', { enabled: false, id: 0 }], state: { deviceStatus: 'off' } },
  { name: 'turnOn', run: (d) => d.turnOn(), wire: ['setSwitch', { enabled: true, id: 0 }], state: { deviceStatus: 'on' } },
  { name: 'toggleSwitch()', run: (d) => d.toggleSwitch(), wire: ['setSwitch', { enabled: false, id: 0 }], state: { deviceStatus: 'off' } },
  { name: 'turnOnAutomaticStop', run: (d) => d.turnOnAutomaticStop(), wire: ['setAutomaticStop', { enabled: true }], state: { automaticStopConfig: true } },
  { name: 'toggleAutomaticStop()', run: (d) => d.toggleAutomaticStop(null), wire: ['setAutomaticStop', { enabled: true }], state: { automaticStopConfig: true } },
  { name: 'turnOffDisplay', run: (d) => d.turnOffDisplay(), wire: ['setDisplay', { state: false }], state: { displayStatus: 'off', displaySetStatus: 'off' } },
  { name: 'setHumidity', run: (d) => d.setHumidity(60), wire: ['setTargetHumidity', { target_humidity: 60 }], state: { autoTargetHumidity: 60 } },
  { name: 'setAutoMode', run: (d) => d.setAutoMode(), wire: ['setHumidityMode', { mode: 'auto' }], state: { mode: 'auto', deviceStatus: 'on' } },
  { name: 'setMistLevel', run: (d) => d.setMistLevel(8), wire: ['setVirtualLevel', { id: 0, level: 8, type: 'mist' }], state: { mistLevel: 3, mistVirtualLevel: 8 } },
  { name: 'setNightlightBrightness', run: (d) => d.setNightlightBrightness(40), wire: ['setNightLightBrightness', { night_light_brightness: 40 }], state: { nightlightBrightness: 40, nightlightStatus: 'on' } },
  { name: 'toggleNightlight()', run: (d) => d.toggleNightlight(), wire: ['setNightLightBrightness', { night_light_brightness: 100 }], state: { nightlightBrightness: 100, nightlightStatus: 'on' } },
];
const oasisCmds: Cmd[] = [
  { name: 'turnOff', run: (d) => d.turnOff(), wire: ['setSwitch', { powerSwitch: 0, switchIdx: 0 }], state: { deviceStatus: 'off' } },
  { name: 'toggleSwitch()', run: (d) => d.toggleSwitch(), wire: ['setSwitch', { powerSwitch: 0, switchIdx: 0 }], state: { deviceStatus: 'off' } },
  { name: 'turnOnAutomaticStop', run: (d) => d.turnOnAutomaticStop(), wire: ['setAutoStopSwitch', { autoStopSwitch: 1 }], state: { automaticStopConfig: true } },
  { name: 'toggleAutomaticStop()', run: (d) => d.toggleAutomaticStop(), wire: ['setAutoStopSwitch', { autoStopSwitch: 1 }], state: { automaticStopConfig: true } },
  { name: 'turnOffDisplay', run: (d) => d.turnOffDisplay(), wire: ['setDisplay', { screenSwitch: 0 }], state: { displayStatus: 'off', displaySetStatus: 'off' } },
  { name: 'setHumidity', run: (d) => d.setHumidity(60), wire: ['setTargetHumidity', { targetHumidity: 60 }], state: { autoTargetHumidity: 60 } },
  { name: 'setSleepMode', run: (d) => d.setSleepMode(), wire: ['setHumidityMode', { workMode: 'sleep' }], state: { mode: 'sleep', deviceStatus: 'on' } },
  { name: 'setMistLevel', run: (d) => d.setMistLevel(8), wire: ['setVirtualLevel', { levelIdx: 0, virtualLevel: 8, levelType: 'mist' }], state: { mistLevel: 3, mistVirtualLevel: 8, deviceStatus: 'on' } },
  { name: 'setNightlightBrightness', run: (d) => d.setNightlightBrightness(40), wire: ['setLightStatus', { brightness: 40, nightLightSwitch: 1 }], state: { nightlightBrightness: 40, nightlightStatus: 'on' } },
  { name: 'toggleNightlight()', run: (d) => d.toggleNightlight(), wire: ['setNightLightStatus', { nightLightSwitch: 1 }], state: { nightlightStatus: 'on', nightlightBrightness: 20 } },
];
const SUITES: { type: string; status: Json; cmds: Cmd[] }[] = [
  { type: 'Classic300S', status: { ...CLASSIC, night_light_brightness: 0 }, cmds: classicCmds },
  {
    type: 'Classic200S', status: CLASSIC_200S, cmds: [
      { name: 'turnOffDisplay', run: (d) => d.turnOffDisplay(), wire: ['setIndicatorLightSwitch', { enabled: false, id: 0 }], state: { displayStatus: 'off', displaySetStatus: 'off' } },
      { name: 'setMistLevel', run: (d) => d.setMistLevel(9), wire: ['setVirtualLevel', { id: 0, level: 9, type: 'mist' }], state: { mistLevel: 3, mistVirtualLevel: 9 } },
    ],
  },
  {
    type: 'LUH-A602S-WUS', status: CLASSIC, cmds: [
      { name: 'setAutoMode', run: (d) => d.setAutoMode(), wire: ['setHumidityMode', { mode: 'humidity' }], state: { mode: 'auto' } },
      { name: 'setWarmLevel', run: (d) => d.setWarmLevel(2), wire: ['setVirtualLevel', { type: 'warm', level: 2, id: 0 }], state: { warmMistLevel: 2, warmMistEnabled: true } },
    ],
  },
  { type: 'LUH-M101S-WEUR', status: { ...OASIS, nightLight: { nightLightSwitch: 0, brightness: 20 } }, cmds: oasisCmds },
];

for (const { type, status, cmds } of SUITES) {
  describe(`${type} commands`, () => {
    for (const c of cmds) {
      it(`${c.name} sends one request and updates state`, async () => {
        const d = await load(type, status);
        if (c.state.deviceStatus === 'on') d.state.deviceStatus = 'off';
        assert.equal(await c.run(d), true);
        assert.equal(m.calls.length, 1);
        assert.equal(m.last.method, 'post');
        assert.deepEqual(sent(), c.wire);
        assert.deepEqual(pick(d, Object.keys(c.state)), c.state);
      });
      it(`${c.name} leaves state unchanged when rejected`, async () => {
        const d = await load(type, status);
        if (c.state.deviceStatus === 'on') d.state.deviceStatus = 'off';
        const before = d.state.toJSON();
        m.reply(REJECTED);
        assert.equal(await c.run(d), false);
        assert.equal(m.calls.length, 1);
        assert.deepEqual(d.state.toJSON(), before);
      });
    }
  });
}

for (const [type, status] of [['Classic300S', CLASSIC], ['LUH-M101S-WEUR', OASIS]] as const) {
  describe(`${type} command details`, () => {
    it('flips power, auto stop and night light when called without an argument', async () => {
      const d = await load(type, status);
      for (const want of ['off', 'on', 'off']) {
        assert.equal(await d.toggleSwitch(), true);
        assert.equal(d.state.deviceStatus, want);
      }
      d.state.deviceStatus = 'unknown';
      await d.toggleSwitch(null);
      assert.equal(d.state.deviceStatus, 'on');
      for (const want of [true, false]) {
        await d.toggleAutomaticStop();
        assert.equal(d.state.automaticStop, want);
      }
      for (const want of ['on', 'off']) {
        await d.toggleNightlight();
        assert.equal(d.state.nightlightStatus, want);
      }
      await d.turnOnNightlight();
      assert.equal(d.state.nightlightStatus, 'on');
      await d.turnOffNightlight();
      assert.equal(d.state.nightlightStatus, 'off');
      await d.turnOffAutomaticStop();
      assert.equal(d.state.automaticStop, false);
    });

    it('accepts a success response without a result', async () => {
      const d = await load(type, status);
      m.reply({ code: 0, msg: null });
      assert.equal(await d.turnOff(), true);
    });

    it('enforces the target humidity range', async () => {
      const d = await load(type, status);
      const [min, max] = d.targetMinmax;
      for (const bad of [min - 1, max + 1, NaN, Infinity, null, undefined, 'abc']) {
        assert.equal(await d.setHumidity(bad as number), false, String(bad));
      }
      assert.equal(m.calls.length, 0);
      for (const ok of [min, max]) {
        assert.equal(await d.setHumidity(ok), true);
        assert.equal(d.state.targetHumidity, ok);
      }
    });

    it('enforces mist levels and modes', async () => {
      const d = await load(type, status);
      for (const bad of [0, 10, 2.5, NaN, '3', null]) assert.equal(await d.setMistLevel(bad as number), false, String(bad));
      for (const bad of ['turbo', 'humidity', 'AUTO', 'toString', '', null]) assert.equal(await d.setMode(bad as string), false, String(bad));
      assert.equal(m.calls.length, 0);
      for (const ok of [1, 9]) assert.equal(await d.setMistLevel(ok), true);
      for (const mode of Object.keys(d.mistModes)) {
        assert.equal(await d.setMode(mode), true);
        assert.equal(d.state.mode, mode);
      }
    });

    it('enforces the night light brightness range', async () => {
      const d = await load(type, status);
      for (const bad of [-1, 101, NaN, null]) assert.equal(await d.setNightlightBrightness(bad as number), false, String(bad));
      assert.equal(m.calls.length, 0);
      assert.equal(await d.setNightlightBrightness(100), true);
      assert.equal(d.state.nightlightStatus, 'on');
      assert.equal(await d.setNightlightBrightness(0), true);
      assert.deepEqual([d.state.nightlightBrightness, d.state.nightlightStatus], [type === 'Classic300S' ? 0 : 100, 'off']);
    });

    it('refuses warm mist and RGB commands', async () => {
      const d = await load(type, status);
      assert.equal(await d.setWarmLevel(1), false);
      assert.equal(await d.setRgbNightlight(true), false);
      assert.equal(m.calls.length, 0);
    });
  });
}

describe('model-specific command details', () => {
  it('refuses night light commands on models without one', async () => {
    for (const type of ['Dual200S', 'LUH-D301S-WUSR', 'LUH-M101S-WUS']) {
      const d = make(type);
      assert.equal(await d.toggleNightlight(true), false);
      assert.equal(await d.setNightlightBrightness(50), false);
    }
    assert.equal(m.calls.length, 0);
  });

  it('uses POST for Dual 200S mode and target writes', async () => {
    for (const type of ['Dual200S', 'LUH-D301S-WUSR', 'LUH-D301S-WJP', 'LUH-D301S-WEU']) {
      const d = make(type);
      m.calls = [];
      assert.equal(await d.setMode('auto'), true);
      assert.equal(await d.setHumidity(50), true);
      assert.deepEqual(m.calls.map((c) => c.method), ['post', 'post']);
      assert.equal(await d.setMistLevel(3), false);
      assert.equal(await d.setSleepMode(), false);
    }
  });

  it('turns the 1000S night light off with zero brightness and keeps the last level', async () => {
    const light = (d: Dev) => [d.state.nightlightBrightness, d.state.nightlightStatus];
    const off = (brightness: number) => ['setLightStatus', { brightness, nightLightSwitch: 0 }];

    const d = await load('LUH-M101S-WEUR', { ...OASIS, nightLight: { nightLightSwitch: 1, brightness: 59 } });
    m.reply(REJECTED);
    assert.equal(await d.setNightlightBrightness(0), false);
    assert.deepEqual(sent(), off(59));
    assert.deepEqual(light(d), [59, 'on']);
    assert.equal(await d.setNightlightBrightness(0), true);
    assert.deepEqual(sent(), off(59));
    assert.deepEqual(light(d), [59, 'off']);

    assert.equal(await d.setNightlightBrightness(1), true);
    assert.deepEqual(sent(), ['setLightStatus', { brightness: 1, nightLightSwitch: 1 }]);
    assert.equal(await d.setNightlightBrightness(0), true);
    assert.deepEqual(sent(), off(1));
    assert.deepEqual(light(d), [1, 'off']);

    // Full brightness stands in when no level is known.
    for (const unread of [make('LUH-M101S-WEUR'), await load('LUH-M101S-WEUR', { ...OASIS, nightLight: { nightLightSwitch: 0, brightness: 0 } })]) {
      const before = light(unread);
      m.reply(REJECTED);
      assert.equal(await unread.setNightlightBrightness(0), false);
      assert.deepEqual(light(unread), before);
      assert.equal(await unread.setNightlightBrightness(0), true);
      assert.deepEqual(sent(), off(100));
      assert.deepEqual(light(unread), [100, 'off']);
    }

    // The Classic 300S still sends and stores 0.
    const classic = await load('Classic300S', { ...CLASSIC, night_light_brightness: 60 });
    assert.equal(await classic.setNightlightBrightness(0), true);
    assert.deepEqual(sent(), ['setNightLightBrightness', { night_light_brightness: 0 }]);
    assert.deepEqual(light(classic), [0, 'off']);
  });

  it('leaves power state alone after a classic mist change', async () => {
    const d = await load('Classic300S', { ...CLASSIC, enabled: false });
    await d.setMistLevel(3);
    assert.equal(d.isOn, false);
  });

  it('stores the mist band the device will report after setMistLevel()', async () => {
    const bands = [1, 1, 1, 2, 2, 2, 3, 3, 3];
    for (const { types, maxMist } of MODELS) {
      const d = make(types[0]);
      for (const level of d.mistLevels) {
        assert.equal(await d.setMistLevel(level), true);
        const want = maxMist === 9 ? bands[level - 1] : level;
        assert.deepEqual([d.state.mistVirtualLevel, d.state.mistLevel], [level, want], `${types[0]} level ${level}`);
      }
    }
    // A model added upstream later keeps pyvesync's behavior until its scale is known.
    const later = custom('LUH-M101S-WUS', { setupEntry: 'LUH-N451S-WUS' });
    await later.setMistLevel(5);
    assert.equal(later.state.mistLevel, 5);
  });

  it('records the switch to manual after setMistLevel() on the Classic 300S and Dual 200S', async () => {
    for (const type of ['Classic300S', 'LUH-A601S-WUSB', 'Dual200S', 'LUH-D301S-WEU']) {
      const d = await load(type, { ...CLASSIC, mode: 'auto' });
      m.reply(REJECTED);
      assert.equal(await d.setMistLevel(2), false);
      assert.equal(d.state.mode, 'auto');
      for (const mode of Object.keys(d.mistModes)) {
        await refresh(d, { ...CLASSIC, mode });
        assert.equal(await d.setMistLevel(2), true);
        assert.deepEqual([d.state.mode, d.state.autoEnabled], ['manual', false], `${type} from ${mode}`);
      }
      const unread = make(type);
      await unread.setMistLevel(2);
      assert.equal(unread.state.mode, null);
    }
  });

  it('leaves the mode alone after setMistLevel() on other models', async () => {
    for (const { types } of MODELS) {
      if (['Classic300S', 'Dual200S'].includes(types[0])) continue;
      const d = make(types[0]);
      await d.setAutoMode();
      assert.equal(await d.setMistLevel(2), true);
      assert.equal(d.state.mode, 'auto', types[0]);
    }
  });

  it('updates displayStatus on the 1000S only while it is on', async () => {
    const d = await load('LUH-M101S-WUS', { ...OASIS, screenSwitch: 0, screenState: 0 });
    assert.equal(await d.turnOnDisplay(), true);
    assert.deepEqual([d.state.displaySetStatus, d.state.displayStatus], ['on', 'on']);
    await refresh(d, { ...OASIS, powerSwitch: 0, screenSwitch: 0, screenState: 0 });
    assert.equal(await d.turnOnDisplay(), true);
    assert.deepEqual([d.state.displaySetStatus, d.state.displayStatus], ['on', 'off']);
  });

  it('lists the modes in which a target humidity applies', () => {
    for (const { types } of MODELS) {
      for (const type of types) {
        const d = make(type);
        assert.deepEqual(d.targetModes, types[0] === 'Classic300S' ? ['auto', 'sleep'] : ['auto'], type);
        assert.ok(Object.isFrozen(d.targetModes));
      }
    }
    assert.deepEqual(custom('Classic300S', { mistModes: { auto: 'auto', manual: 'manual' } }).targetModes, ['auto']);
    const later = (mistModes: Record<string, string>) => custom('Classic300S', { setupEntry: 'NEW', mistModes }).targetModes;
    assert.deepEqual(later({ auto: 'auto', sleep: 'sleep', manual: 'manual' }), ['auto']);
    assert.deepEqual(later({ auto: 'autoPro', humidity: 'humidity' }), ['humidity']);
    assert.deepEqual(later({ manual: 'manual' }), []);
  });

  it('flags the LV600S as taking a mist level inside its target mode and reports status lag everywhere', async () => {
    for (const { types } of MODELS) {
      for (const type of types) {
        const d = make(type);
        assert.equal(d.mistAdjustableInTargetMode, type.startsWith('LUH-A602S-'), type);
        assert.equal(d.statusLagSeconds, 200, type);
      }
    }
    assert.equal(custom('LUH-A602S-WUS', { setupEntry: 'NEW' }).mistAdjustableInTargetMode, false);
    assert.equal(custom('LUH-A602S-WUS', { mistModes: { manual: 'manual' } }).mistAdjustableInTargetMode, false);
    const d = await load('LUH-A602S-WUS', { ...CLASSIC, mode: 'humidity' });
    assert.equal(await d.setMistLevel(9), true);
    assert.deepEqual([d.state.mode, d.state.mistVirtualLevel], ['auto', 9]);
  });

  it('gives the offsets from the target at which each model stops and resumes', async () => {
    const around: AutoStopBand = { stop: 5, resume: -5 };
    const bands: Record<string, AutoStopBand> = {
      Classic300S: around, Dual200S: around, 'LUH-D301S-WUSR': around, 'LUH-A602S-WUSR': { stop: 0, resume: -5 },
    };
    for (const { types } of MODELS) {
      for (const type of types) {
        const { autoStopBand } = make(type);
        assert.deepEqual(autoStopBand, bands[types[0]] ?? { stop: 0, resume: 0 }, type);
        assert.ok(Object.isFrozen(autoStopBand), type);
      }
    }
    for (const setupEntry of ['NEW', 'toString']) assert.deepEqual(custom('Classic300S', { setupEntry }).autoStopBand, { stop: 0, resume: 0 });
    assert.deepEqual(bare().autoStopBand, around);

    // The band is informational. The reported flag is kept as is, here a Dual 200S paused below its target (pyvesync #95).
    const d = await load('Dual200S', {
      ...CLASSIC, mode: 'auto', humidity: 54, automatic_stop_reach_target: true,
      configuration: { auto_target_humidity: 58, display: false, automatic_stop: true },
    });
    assert.equal(d.state.autoStopTargetReached, true);
    assert.equal(await d.setHumidity(80), true);
    assert.equal(d.state.autoStopTargetReached, true);
    assert.equal(await refresh(d, { ...CLASSIC, mode: 'auto', humidity: 90, configuration: { auto_target_humidity: 40, display: true, automatic_stop: true } }), true);
    assert.equal(d.state.autoStopTargetReached, false);
  });

  it('exposes the lowest RGB night light brightness', async () => {
    for (const { types, caps } of MODELS) {
      const d = make(types[0]);
      if (!caps.includes('rgbNightlight')) {
        assert.equal(d.rgbNightlightMinBrightness, null, types[0]);
        continue;
      }
      assert.equal(d.rgbNightlightMinBrightness, 40);
      await d.setRgbNightlight(true, 10);
      assert.equal(m.payload.data.brightness, d.rgbNightlightMinBrightness);
    }
  });

  it('validates warm levels and treats 0 as off', async () => {
    const d = make('LUH-O451S-WUS');
    for (const bad of [-1, 4, 1.5, NaN]) assert.equal(await d.setWarmLevel(bad), false);
    assert.equal(m.calls.length, 0);
    for (const level of [1, 3, 0]) {
      assert.equal(await d.setWarmLevel(level), true);
      assert.deepEqual([d.state.warmMistLevel, d.state.warmMistEnabled], [level, level > 0]);
    }
  });
});

// ---------------------------------------------------------------- RGB night light

const rgbState = (d: Dev) => {
  const s = d.state;
  return [s.rgbNightlightStatus, s.rgbNightlightBrightness, s.rgbNightlightRed, s.rgbNightlightGreen, s.rgbNightlightBlue, s.rgbNightlightColorMode];
};
const rgbWire = (action: string, brightness: number, [red, green, blue]: number[], colorSliderLocation: number, colorMode = 'color') =>
  ['setLightStatus', { action, brightness, red, green, blue, colorMode, speed: 0, colorSliderLocation }];
const rgbDev = (extra: Json = {}) => load('LUH-O451S-WEU', { ...CLASSIC, rgbNightLight: { ...RGB, ...extra } });

describe('RGB night light status', () => {
  it('stores a dimmed color at full brightness', async () => {
    const d = await load('LUH-D301S-WUSR', { ...CLASSIC, rgbNightLight: RGB });
    assert.deepEqual(rgbState(d), ['on', 78, 22, 255, 200, 'color']);
  });

  it('keeps the reported color at 0 and 100 brightness', async () => {
    for (const brightness of [0, 100]) {
      const d = await rgbDev({ brightness, red: 100, green: 50, blue: 25, action: 'off', colorMode: 'marquee' });
      assert.deepEqual(rgbState(d), ['off', brightness, 100, 50, 25, 'marquee']);
    }
  });

  it('keeps black black and accepts omitted speed and slider fields', async () => {
    const d = await load('LUH-O451S-WEU', {
      ...CLASSIC, rgbNightLight: { action: 'on', colorMode: 'color', brightness: 40, red: 0, green: 0, blue: 0 },
    });
    assert.deepEqual(rgbState(d), ['on', 40, 0, 0, 0, 'color']);
  });

  it('ignores reported values for 180 seconds after a change', async () => {
    const d = await rgbDev();
    now = NOW + 0.5;
    await d.setRgbNightlight(true, 60, 255, 0, 0);
    assert.equal(d.state.rgbNightlightSetTime, NOW + 0.5);
    const stale = { ...CLASSIC, humidity: 50, rgbNightLight: { ...RGB, action: 'off' } };
    now = NOW + 180;
    await refresh(d, stale);
    assert.equal(d.state.humidity, 50);
    assert.deepEqual(rgbState(d), ['on', 60, 255, 0, 0, 'color']);
    assert.equal(d.state.rgbNightlightSetTime, NOW + 0.5);
    now = NOW + 180.5;
    await refresh(d, stale);
    assert.deepEqual(rgbState(d), ['off', 78, 22, 255, 200, 'color']);
    assert.equal(d.state.rgbNightlightSetTime, null);
  });

  it('keeps prior values when a poll omits the light', async () => {
    const d = await rgbDev();
    await refresh(d, CLASSIC);
    assert.deepEqual(rgbState(d), ['on', 78, 22, 255, 200, 'color']);
  });
});

describe('setRgbNightlight', () => {
  it('defaults to dim white when nothing is known', async () => {
    const d = make('LUH-O451S-WEU');
    assert.equal(await d.setRgbNightlight(), true);
    assert.deepEqual(sent(), rgbWire('on', 40, [102, 102, 102], 34));
    assert.deepEqual(rgbState(d), ['on', 40, 255, 255, 255, 'color']);
  });

  it('sends brightness-adjusted colors and the slider position', async () => {
    const d = make('LUH-O451S-WEU');
    const cases: [number, number[], number[], number][] = [
      [100, [252, 50, 0], [252, 50, 0], 0],
      [100, [100, 50, 25], [100, 50, 25], 0],
      [50, [0, 255, 0], [0, 128, 0], 39],
      [75, [50, 200, 255], [37, 150, 191], 57],
      [40, [254, 0, 60], [102, 0, 24], 100],
      [75, [220, 0, 255], [165, 0, 191], 86],
      [60, [0, 0, 0], [0, 0, 0], 0],
    ];
    for (const [level, [r, g, b], wire, slider] of cases) {
      assert.equal(await d.setRgbNightlight(true, level, r, g, b), true);
      assert.deepEqual(sent(), rgbWire('on', level, wire, slider));
      assert.deepEqual(rgbState(d), ['on', level, r, g, b, 'color']);
    }
  });

  it('raises brightness below 40 to 40', async () => {
    const d = make('LUH-O451S-WEU');
    for (const level of [0, 39, 40]) {
      assert.equal(await d.setRgbNightlight(true, level, 255, 0, 0), true);
      assert.deepEqual(sent(), rgbWire('on', 40, [102, 0, 0], 0));
      assert.equal(d.state.rgbNightlightBrightness, 40);
    }
  });

  it('rejects invalid input without a request', async () => {
    const d = await rgbDev();
    const before = d.state.toJSON();
    const bad: (number | string | null)[][] = [
      [null, -1], [null, 101], [null, NaN],
      [null, null, 256], [null, null, -1], [null, null, null, 256], [null, null, null, -1],
      [null, null, null, null, 256], [null, null, null, null, NaN],
      [null, null, null, null, null, 'rainbow'], [null, null, null, null, null, ''], [null, null, null, null, null, 'COLOR'],
    ];
    for (const args of bad) assert.equal(await (d.setRgbNightlight as (...a: unknown[]) => Promise<boolean>)(...args), false, String(args));
    assert.equal(m.calls.length, 0);
    assert.deepEqual(d.state.toJSON(), before);
  });

  it('rejects an out-of-range stored value', async () => {
    const d = await rgbDev({ brightness: 150 });
    assert.equal(await d.setRgbNightlight(true), false);
    assert.equal(m.calls.length, 0);
  });

  it('keeps stored zero channels on partial updates', async () => {
    const d = await rgbDev({ brightness: 100, red: 0, green: 255, blue: 0 });
    await d.setRgbNightlight(null, 50);
    assert.deepEqual(sent(), rgbWire('on', 50, [0, 128, 0], 39));
    await d.setRgbNightlight(undefined, 100, undefined, undefined, 0);
    assert.deepEqual(rgbState(d), ['on', 100, 0, 255, 0, 'color']);
  });

  it('chooses the color mode like pyvesync', async () => {
    const cases: [string | null, (number | boolean | string | null)[], string][] = [
      ['marquee', [null, null, 255, 0, 0], 'color'],
      ['marquee', [null, null, 0], 'color'],
      ['marquee', [null, null, null, 0], 'color'],
      ['marquee', [null, null, null, null, 0], 'color'],
      ['marquee', [null, 60], 'marquee'],
      ['marquee', [true], 'marquee'],
      ['color', [null, 60], 'color'],
      [null, [true], 'color'],
      ['', [true], 'color'],
      ['color', [null, null, null, null, null, 'marquee'], 'marquee'],
      ['marquee', [null, null, null, null, null, 'color'], 'color'],
      [null, [null, null, null, null, null, 'marquee'], 'marquee'],
      ['color', [null, null, 255, null, null, 'marquee'], 'marquee'],
    ];
    for (const [stored, args, want] of cases) {
      const d = make('LUH-O451S-WEU');
      d.state.rgbNightlightColorMode = stored;
      assert.equal(await (d.setRgbNightlight as (...a: unknown[]) => Promise<boolean>)(...args), true);
      assert.equal(m.payload.data.colorMode, want);
      assert.equal(d.state.rgbNightlightColorMode, want);
    }
  });

  it('preserves stored settings when turning off and restores them on power-on', async () => {
    const d = await rgbDev({ brightness: 100, red: 0, green: 0, blue: 255, colorMode: 'marquee' });
    assert.equal(await d.setRgbNightlight(false, 50, 255, 0, 0), true);
    assert.deepEqual(sent(), rgbWire('off', 50, [128, 0, 0], 0));
    assert.deepEqual(rgbState(d), ['off', 100, 0, 0, 255, 'marquee']);
    assert.equal(d.state.rgbNightlightSetTime, NOW);

    // Without a power argument the light stays off.
    await d.setRgbNightlight(null, 60);
    assert.deepEqual(sent(), rgbWire('off', 60, [0, 0, 153], 72, 'marquee'));
    assert.deepEqual(rgbState(d), ['off', 100, 0, 0, 255, 'marquee']);

    await d.setRgbNightlight(true);
    assert.deepEqual(sent(), rgbWire('on', 100, [0, 0, 255], 72, 'marquee'));
    assert.deepEqual(rgbState(d), ['on', 100, 0, 0, 255, 'marquee']);
  });

  it('leaves state unchanged when rejected', async () => {
    const d = await rgbDev();
    const before = d.state.toJSON();
    m.reply(REJECTED);
    assert.equal(await d.setRgbNightlight(true, 50, 1, 2, 3), false);
    assert.deepEqual(d.state.toJSON(), before);
  });
});

// ---------------------------------------------------------------- timers

const timerJson = (id: number, timerDuration: number, action: string, timeRemaining: number) =>
  ({ id, timerDuration, action, timeRemaining, status: 'active' });

describe('VeSyncHumid200300S timers', () => {
  it('reads the first timer with its remaining time', async () => {
    const d = make('Classic300S');
    m.reply(v2({ timers: [{ id: 3, remain: 500, total: 600, action: 'off' }, { id: 4, remain: 1, total: 2, action: 'on' }] }));
    const t = await d.getTimer();
    assert.deepEqual(sent(), ['getTimer', {}]);
    assert.equal(t, d.state.timer);
    assert.deepEqual(t!.toJSON(), timerJson(3, 600, 'off', 500));
  });

  it('returns null and keeps the known timer when none is readable', async () => {
    const d = make('Classic200S');
    const known = (d.state.timer = new Timer({ timerDuration: 100, action: 'off' }));
    for (const body of [v2({}), v2({ timers: null }), v2({ timers: [] }), v2({ timers: [{ id: 1, remain: 5, total: 9 }] }), REJECTED, { code: 0 }]) {
      m.reply(body);
      assert.equal(await d.getTimer(), null);
      assert.equal(d.state.timer, known);
    }
  });

  it('starts a timer that counts down from the full duration', async () => {
    const d = make('Classic300S');
    m.reply(v2({ id: 2 }));
    assert.equal(await d.setTimer(600), true);
    assert.deepEqual(sent(), ['addTimer', { action: 'off', total: 600 }]);
    assert.deepEqual(d.state.timer!.toJSON(), timerJson(2, 600, 'off', 600));
    now += 100;
    assert.equal(d.state.timer!.timeRemaining, 500);
    assert.equal(d.state.timer!.running, true);

    d.state.deviceStatus = 'off';
    m.reply(v2({ id: 1 }), v2({ id: 1 }));
    await d.setTimer(60, null);
    assert.deepEqual(sent(), ['addTimer', { action: 'on', total: 60 }]);
    await d.setTimer(90, 'off');
    assert.deepEqual(sent(), ['addTimer', { action: 'off', total: 90 }]);
    assert.equal(d.state.timer!.action, 'off');
  });

  it('fails to start a timer without an id in the response', async () => {
    const d = make('Classic300S');
    for (const body of [v2({}), REJECTED, { code: 0 }]) {
      m.reply(body);
      assert.equal(await d.setTimer(600), false);
      assert.equal(d.state.timer, null);
    }
  });

  it('clears only a known timer', async () => {
    const d = make('Classic300S');
    assert.equal(await d.clearTimer(), false);
    assert.equal(m.calls.length, 0);
    const known = (d.state.timer = new Timer({ timerDuration: 100, action: 'off', id: 5 }));
    m.reply(REJECTED);
    assert.equal(await d.clearTimer(), false);
    assert.equal(d.state.timer, known);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual(sent(), ['delTimer', { id: 5 }]);
    assert.equal(d.state.timer, null);
  });
});

describe('VeSyncHumid1000S V2 timers', () => {
  const act = (a: number) => [{ type: 'powerSwitch', num: 0, act: a }];

  it('reads timers with getTimerV2', async () => {
    const d = make('LUH-M101S-WUS');
    for (const [startAct, want] of [[act(1), 'on'], [act(0), 'off'], [[], 'off'], [undefined, 'off']] as const) {
      const item: Json = { id: 2, remain: 300, total: 900 };
      if (startAct) item.startAct = startAct;
      m.reply(v2({ timers: [item] }));
      const t = await d.getTimer();
      assert.deepEqual(sent(), ['getTimerV2', {}]);
      assert.equal(t, d.state.timer);
      assert.deepEqual(t!.toJSON(), timerJson(2, 900, want, 300));
    }
  });

  it('returns null and keeps the known timer when none is readable', async () => {
    const d = make('LUH-M101S-WUS');
    const known = (d.state.timer = new Timer({ timerDuration: 100, action: 'off' }));
    for (const body of [v2({}), v2({ timers: [] }), v2({ timers: null }), v2({ timers: [{ id: 1 }] }),
      v2({ timers: [{ id: 1, remain: 1, total: 2, startAct: [{ act: 1 }] }] }), REJECTED]) {
      m.reply(body);
      assert.equal(await d.getTimer(), null);
      assert.equal(d.state.timer, known);
    }
  });

  it('starts timers with addTimerV2', async () => {
    const d = make('LUH-M101S-WEUR');
    m.fallback = v2({ id: 1 });
    assert.equal(await d.setTimer(600), true);
    assert.deepEqual(sent(), ['addTimerV2', { startAct: act(0), total: 600 }]);
    assert.deepEqual(d.state.timer!.toJSON(), timerJson(1, 600, 'off', 600));
    d.state.deviceStatus = 'off';
    await d.setTimer(120);
    assert.deepEqual(sent(), ['addTimerV2', { startAct: act(1), total: 120 }]);
    assert.equal(d.state.timer!.action, 'on');
    await d.setTimer(180, 'off');
    assert.deepEqual(sent(), ['addTimerV2', { startAct: act(0), total: 180 }]);
  });

  it('fails to start a timer without an id in the response', async () => {
    const d = make('LUH-M101S-WUS');
    for (const body of [v2({}), REJECTED]) {
      m.reply(body);
      assert.equal(await d.setTimer(600), false);
      assert.equal(d.state.timer, null);
    }
  });

  it('clears with delTimerV2, defaulting to timer 1', async () => {
    const d = make('LUH-M101S-WUS');
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual(sent(), ['delTimerV2', { id: 1 }]);
    const known = (d.state.timer = new Timer({ timerDuration: 100, action: 'off', id: 7 }));
    m.reply(REJECTED);
    assert.equal(await d.clearTimer(), false);
    assert.equal(d.state.timer, known);
    assert.equal(await d.clearTimer(), true);
    assert.deepEqual(sent(), ['delTimerV2', { id: 7 }]);
    assert.equal(d.state.timer, null);
  });
});
