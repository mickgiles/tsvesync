import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeDeviceDetails } from '../../src/core/base';
import { AirFryerChamber, AirFryerCookModes, AirFryerCookStatus, AirFryerSyncType } from '../../src/core/const';
import { DEVICE_MAP, type AirFryerMap } from '../../src/core/deviceMap';
import { VeSyncError, VeSyncRateLimitError, VeSyncServerError } from '../../src/core/errors';
import { clock, type Json } from '../../src/core/util';
import { createDevice } from '../../src/devices';
import {
  AIRFRYER_CS358_CONFIG_MODULE, AIRFRYER_PID_MAP, AIRFRYER_PRESET_RECIPE_TYPE, AirFryerPresets, COOK_STATUSES,
  CUSTOM_COOK_MODE, CUSTOM_RECIPE_ID, CUSTOM_RECIPE_NAME, CUSTOM_RECIPE_TYPE, FryerState, PREHEAT_STATUSES,
  RESUMABLE_STATUSES, RUNNING_STATUSES, VeSyncAirFryer158, VeSyncAirFryer358, VeSyncDualAirFryer, VeSyncDualBlazeFryer,
  VeSyncDualBlazeFryerEU, VeSyncFryer, VeSyncTurboBlazeFryer, acceptsCookTime, cookModeTempLimits, cookModeToRecipe, drivers,
  type AirFryerPresetRecipe,
} from '../../src/devices/fryer';
import { MockManager, v1, v2 } from '../helpers/mock';

const S = AirFryerCookStatus;
const C = AirFryerChamber;
const SYNC = AirFryerSyncType;
const T0 = 1798804800;
const realNow = clock.now;
let now = T0;
beforeEach(() => { now = T0; clock.now = () => now; });
afterEach(() => { clock.now = realNow; });

const MAP = DEVICE_MAP.filter((e): e is AirFryerMap => e.productType === 'air fryer');
const entry = (name: string): AirFryerMap => MAP.find((e) => e.setupEntry === name)!;
const MODULES: Record<string, string> = { 'CS158-AF': 'WiFi_SKA_AirFryer158_US', 'CS358-AF': AIRFRYER_CS358_CONFIG_MODULE };
const raw = (name: string, extra: Json = {}): Json => ({
  deviceType: entry(name).devTypes[0], cid: 'CID', uuid: 'UUID', deviceName: 'Fryer', connectionStatus: 'online',
  deviceStatus: 'on', configModule: MODULES[name] ?? 'CM', deviceRegion: 'US', macID: 'MAC', ...extra,
});

const is158 = (name: string) => name === 'CS158-AF';
const ok = (name: string): Json => (is158(name) ? v1({}) : v2());
const refused = (name: string): Json => (is158(name) ? v1({}, 11000000) : v2({}, 11000000));
const OFFLINE = { code: 11, msg: 'offline', result: null };

function make(name: string, extra: Json = {}) {
  const m = new MockManager();
  const logs: string[] = [];
  const rec = (msg: string) => { logs.push(msg); };
  m.logger = { debug: rec, info: rec, warn: rec, error: rec };
  m.fallback = ok(name);
  const f = m.device<VeSyncFryer>(raw(name, extra));
  return { m, f, logs, s: f.state };
}

const snap = (f: VeSyncFryer) => [f.stateChamber1.toJSON(), f.stateChamber2.toJSON()];
const cmd158 = (m: MockManager): Json => m.last.body!.jsonCmd;
const data = (m: MockManager): Json => m.payload.data;
/** The command payload of the last start request, whatever the driver. */
const sent = (m: MockManager): Json => {
  const b = m.last.body!;
  return b.jsonCmd ? (b.jsonCmd.cookMode ?? b.jsonCmd.preheat) : b.payload.data;
};
const sentTime = (m: MockManager): number => {
  const d = sent(m);
  if (m.last.body!.jsonCmd) return d.cookSetTime * 60;
  return d.startAct ? d.startAct.cookSetTime : d.cookConfigs[0].cookSetTime;
};
const sentTemp = (m: MockManager): number => {
  const d = sent(m);
  if (m.last.body!.jsonCmd) return d.cookSetTemp ?? d.targetTemp;
  return d.startAct ? d.startAct.cookTemp : d.cookConfigs[0].cookTemp;
};
const recipeOf = (f: VeSyncFryer, mode?: string, extra: Partial<Record<keyof AirFryerPresetRecipe, any>> = {}): AirFryerPresetRecipe =>
  ({ ...f.getModeRecipe(mode)!, ...extra });

async function rejects(ctx: { m: MockManager; f: VeSyncFryer }, call: () => Promise<boolean>, msg = ''): Promise<void> {
  const before = snap(ctx.f);
  const n = ctx.m.calls.length;
  assert.equal(await call(), false, msg);
  assert.equal(ctx.m.calls.length, n, `no request expected ${msg}`);
  assert.deepEqual(snap(ctx.f), before, msg);
}
async function refuses(ctx: { m: MockManager; f: VeSyncFryer }, name: string, call: () => Promise<boolean>): Promise<void> {
  const before = snap(ctx.f);
  const n = ctx.m.calls.length;
  ctx.m.reply(refused(name));
  assert.equal(await call(), false);
  assert.equal(ctx.m.calls.length, n + 1);
  assert.equal(ctx.f.lastResponse?.code, 11000000);
  const strip = (x: Json[]) => x.map(({ lastUpdateTs: _t, ...rest }) => rest);
  assert.deepEqual(strip(snap(ctx.f)), strip(before));
}

// ---- status bodies ----
const st158 = (cookStatus: string, extra: Json = {}) => v1({ returnStatus: { cookStatus, ...extra } });
const cook158 = (extra: Json = {}) => st158('cooking', {
  curentTemp: 150, cookSetTemp: 350, mode: 'custom', cookSetTime: 10, cookLastTime: 8, tempUnit: 'fahrenheit', customRecipe: 'Manual', ...extra,
});
const step = (extra: Json = {}) => ({
  cookSetTime: 600, cookTemp: 350, mode: 'AirFry', cookLastTime: 480, shakeTime: 0, cookEndTime: 0, recipeName: 'Air Fry', recipeId: 14, recipeType: 3, ...extra,
});
const turboInner = (cookStatus: string, extra: Json = {}): Json => ({
  stepArray: [step()], cookMode: 'normal', tempUnit: 'f', stepIndex: 0, cookStatus, preheatSetTime: 0, preheatLastTime: 0,
  preheatEndTime: 0, preheatTemp: 0, startTime: 1, totalTimeRemaining: 480, currentTemp: 100, shakeStatus: 0, ...extra,
});
const turbo = (cookStatus: string, extra: Json = {}) => v2(turboInner(cookStatus, extra));
const item = (chamber: number, cookStatus: string, extra: Json = {}) => ({
  cookStatus, chamber, cookSetTime: 600, cookTemp: 180, mode: 'AirFry', currentRemainingTime: 400, totalTimeRemaining: 400, recipeName: 'Air Fry', ...extra,
});
const dual = (statusList: Json[], extra: Json = {}) => v2({ statusList, tempUnit: 'c', syncType: 0, workChamber: 1, ...extra });
const SUB = { subDeviceNo: 0, subDeviceType: '' };

async function poll(ctx: { m: MockManager; f: VeSyncFryer }, body: Json | null): Promise<boolean> {
  ctx.m.reply(body);
  return ctx.f.update();
}
/** A status the driver cannot interpret fails the update and leaves `lastSuccessTs` alone. */
async function unreadable(ctx: { m: MockManager; f: VeSyncFryer }, body: Json, why: string): Promise<void> {
  const before = ctx.f.lastSuccessTs;
  assert.equal(await poll(ctx, body), false, why);
  assert.equal(ctx.f.lastSuccessTs, before);
  assert.deepEqual([ctx.f.lastResponse?.name, ctx.f.lastResponse?.errorType], ['INVALID_RESPONSE', 'bad_response']);
  assert.ok(ctx.f.lastResponse?.message.includes(why), ctx.f.lastResponse?.message);
  assert.equal(ctx.f.isOnline, true);
}

// ---------------------------------------------------------------------------

const EXPECT: Record<string, { cls: unknown; caps: string[]; chambers: number[]; unit: string }> = {
  'CS158-AF': { cls: VeSyncAirFryer158, caps: ['preheat', 'cookFromPreheat', 'resumable', 'currentTemp'], chambers: [1], unit: 'f' },
  'CAF-DC601S': { cls: VeSyncTurboBlazeFryer, caps: ['preheat', 'currentTemp'], chambers: [1], unit: 'f' },
  'CS358-AF': { cls: VeSyncAirFryer358, caps: ['preheat', 'cookFromPreheat'], chambers: [1], unit: 'f' },
  'CAF-P583S': { cls: VeSyncDualBlazeFryer, caps: ['currentTemp'], chambers: [1], unit: 'f' },
  'CAF-P583S-KEU': { cls: VeSyncDualBlazeFryerEU, caps: ['currentTemp'], chambers: [1], unit: 'c' },
  'CAF-TF101S': { cls: VeSyncDualAirFryer, caps: ['dualChamber', 'wholeChamber'], chambers: [1, 2, 3, 4], unit: 'c' },
  'CAF-TF102S': { cls: VeSyncDualAirFryer, caps: ['dualChamber', 'wholeChamber'], chambers: [1, 2, 3, 4], unit: 'c' },
  'CAF-DC111S-AEU': { cls: VeSyncDualAirFryer, caps: ['resumable', 'dualChamber', 'chamberModes'], chambers: [1, 2, 4], unit: 'c' },
};
const CAPS = ['timer', 'preheat', 'cookFromPreheat', 'resumable', 'dualChamber', 'wholeChamber', 'chamberModes', 'currentTemp'];
const NAMES = Object.keys(EXPECT);

describe('fryer discovery and capabilities', () => {
  it('registers a driver for every mapped fryer', () => {
    assert.deepEqual(MAP.map((e) => e.setupEntry).sort(), [...NAMES].sort());
    for (const e of MAP) {
      assert.ok(drivers[e.className], e.className);
      for (const t of e.devTypes) assert.equal(make(e.setupEntry, { deviceType: t }).f.constructor, EXPECT[e.setupEntry].cls);
    }
  });

  it('keeps the upstream class hierarchy', () => {
    assert.ok(make('CAF-P583S-KEU').f instanceof VeSyncDualBlazeFryer);
    assert.ok(make('CAF-P583S').f instanceof VeSyncTurboBlazeFryer);
    assert.ok(make('CS358-AF').f instanceof VeSyncTurboBlazeFryer);
    assert.ok(make('CAF-TF101S').f instanceof VeSyncFryer);
    assert.ok(make('CAF-TF101S').s instanceof FryerState);
  });

  for (const name of NAMES) {
    it(`${name}: capabilities, chambers and initial state`, () => {
      const { f, s } = make(name);
      const e = EXPECT[name];
      assert.deepEqual(f.capabilities, Object.fromEntries(CAPS.map((k) => [k, e.caps.includes(k)])));
      for (const k of CAPS) assert.equal(f.supports(k), e.caps.includes(k));
      assert.deepEqual(f.supportedChambers, e.chambers);
      assert.equal(f.isDualChamber, e.chambers.length > 1);
      assert.equal(f.tempUnit, e.unit);
      assert.equal(s.tempUnit, e.unit);
      assert.equal(f.stateChamber2.tempUnit, e.unit);
      assert.equal(s, f.stateChamber1);
      assert.notEqual(s, f.stateChamber2);
      assert.equal(f.syncChambers, false);
      assert.equal(f.workChamber, null);
      assert.equal(s.cookStatus, null);
      assert.equal(s.readyStart, false);
      assert.equal(s.timeUnits, f.timeUnits);
      assert.equal(f.pid, is158(name) ? AIRFRYER_PID_MAP['WiFi_SKA_AirFryer158_US'] : null);
      assert.equal('stateChamber2' in f.toJSON(), f.isDualChamber);
      assert.doesNotThrow(() => JSON.stringify(f));
      assert.throws(() => { (f as any).syncChambers = true; }, TypeError);
      assert.throws(() => { (f as any).workChamber = 1; }, TypeError);
    });

    it(`${name}: capability flags agree with behavior`, async () => {
      const ctx = make(name);
      const { m, f, s } = ctx;
      const r = recipeOf(f);
      const sentBy = async (call: () => Promise<boolean>) => { const n = m.calls.length; await call(); return m.calls.length > n; };
      s.setState({ cookStatus: S.COOKING, cookTime: 10, cookLastTime: 10 });
      assert.equal(await sentBy(() => f.stop()), f.supports('resumable'));
      assert.equal(await sentBy(() => f.resume()), f.supports('resumable'));
      s.cookStatus = S.PREHEAT_END;
      assert.equal(await sentBy(() => f.cookFromPreheat()), f.supports('cookFromPreheat'));
      assert.equal(await sentBy(() => f.setChamberModes(r, r)), f.supports('chamberModes'));
      assert.equal(await sentBy(() => f.quitSync()), f.supports('chamberModes'));
      assert.equal(await sentBy(() => f.setTimer(60)), f.supports('timer'));
      s.setStandby();
      assert.equal(await f.setMode(r.cookTime, r.targetTemp, { preheatTime: 300, readyStart: false }), true);
      assert.equal(s.isPreheating, f.supports('preheat'));
    });
  }

  it('maps every CS137/CS158 config module to its pid', () => {
    for (const [configModule, pid] of Object.entries(AIRFRYER_PID_MAP)) assert.equal(make('CS158-AF', { configModule }).f.pid, pid);
  });

  it('refuses unsupported config modules with a VeSyncError', () => {
    const m = new MockManager();
    for (const configModule of ['WFBO_AFR_CS358-AF_EU', 'WiFiBTOnboarding_AirFryer_CS358-AF_XX']) {
      assert.throws(() => createDevice(raw('CS358-AF', { configModule }), m), (e: Error) => e instanceof VeSyncError && e.message.includes(configModule));
    }
    for (const configModule of ['WiFi_SKA_AirFryer158_XX', 'toString']) {
      assert.throws(() => createDevice(raw('CS158-AF', { configModule }), m), (e: Error) => e instanceof VeSyncError && e.message.includes(configModule));
    }
  });

  it('base class commands are unsupported', async () => {
    class Bare extends VeSyncFryer { async getDetails() {} }
    const m = new MockManager();
    const f = new Bare(normalizeDeviceDetails(raw('CAF-DC111S-AEU'))!, m, entry('CAF-DC111S-AEU'));
    const r = recipeOf(f);
    for (const call of [() => f.end(), () => f.stop(), () => f.resume(), () => f.setMode(600, 180), () => f.setModeFromRecipe(r),
      () => f.setChamberModes(r, r), () => f.quitSync(), () => f.cookFromPreheat()]) assert.equal(await call(), false);
    assert.equal(m.calls.length, 0);
    assert.equal(f.supports('resumable'), false);
    assert.equal(f.supports('chamberModes'), false);
  });
});

// ---------------------------------------------------------------------------

describe('fryer constants and helpers', () => {
  it('presets match the device map defaults and are frozen', () => {
    assert.deepEqual(AirFryerPresets.custom, entry('CS158-AF').defaultPreset);
    assert.deepEqual(AirFryerPresets.airFry, entry('CAF-DC601S').defaultPreset);
    assert.deepEqual(AirFryerPresets.cs358Manual, entry('CS358-AF').defaultPreset);
    assert.deepEqual([AirFryerPresets.broil, AirFryerPresets.roast, AirFryerPresets.bake].map((p) => [p.cookMode, p.recipeId, p.targetTemp, p.cookTime]),
      [['Broil', 17, 450, 720], ['Roast', 13, 380, 1800], ['Bake', 9, 340, 1800]]);
    assert.ok(Object.isFrozen(AirFryerPresets) && Object.isFrozen(AirFryerPresets.custom));
    assert.deepEqual([CUSTOM_COOK_MODE, CUSTOM_RECIPE_ID, CUSTOM_RECIPE_NAME, CUSTOM_RECIPE_TYPE, AIRFRYER_PRESET_RECIPE_TYPE], ['custom', 1, 'Manual Cooking', 3, 3]);
  });

  it('status groups', () => {
    assert.deepEqual(PREHEAT_STATUSES, ['preheatEnd', 'preheatStop', 'heating']);
    assert.deepEqual(COOK_STATUSES, ['cooking', 'cookStop', 'cookEnd', 'ready', 'hold']);
    assert.deepEqual(RESUMABLE_STATUSES, ['cookStop', 'preheatStop']);
    assert.deepEqual(RUNNING_STATUSES, ['cooking', 'heating', 'hold']);
  });

  it('acceptsCookTime checks range and step', () => {
    const l = { minSeconds: 900, maxSeconds: 3600, stepSeconds: 900 };
    for (const v of [900, 1800, 3600, '1800', ' 900 ', '1800.0']) assert.equal(acceptsCookTime(l, v), true, String(v));
    for (const v of [0, 899, 901, 1800.5, 4500, -900, NaN, Infinity, 'ten', '', true, false, null, undefined, [900]]) {
      assert.equal(acceptsCookTime(l, v as any), false, String(v));
    }
    assert.equal(acceptsCookTime({ minSeconds: 0, maxSeconds: 10, stepSeconds: 1 }, true as any), false);
  });

  it('cook mode helpers pick the unit', () => {
    const mode = entry('CAF-TF101S').cookModes.grill;
    assert.deepEqual(cookModeTempLimits(mode, 'c'), { minTemp: 205, maxTemp: 240, step: 5 });
    assert.deepEqual(cookModeTempLimits(mode, 'f'), { minTemp: 400, maxTemp: 465, step: 5 });
    assert.deepEqual(cookModeToRecipe(mode, 'c'), { recipeName: 'Grill', cookMode: 'Grill', recipeId: 20, recipeType: 3, targetTemp: 240, tempUnit: 'c', cookTime: 600, preheatTime: null });
    assert.equal(cookModeToRecipe(mode, 'f').targetTemp, 465);
  });
});

// ---------------------------------------------------------------------------

describe('FryerState', () => {
  const state = () => make('CAF-DC601S').s;

  it('classifies every status', () => {
    const s = state();
    for (const st of Object.values(S)) {
      s.setStandby();
      s.cookStatus = st;
      assert.equal(s.isInPreheatMode, PREHEAT_STATUSES.includes(st), st);
      assert.equal(s.isInCookMode, COOK_STATUSES.includes(st) || st === S.PULL_OUT, st);
      assert.equal(s.isCooking, st === S.COOKING);
      assert.equal(s.isPreheating, st === S.HEATING);
      assert.equal(s.isRunning, st === S.COOKING || st === S.HEATING);
      assert.equal(s.canResume, st === S.COOK_STOP || st === S.PREHEAT_STOP);
      assert.equal(s.lastTimestamp, RUNNING_STATUSES.includes(st) ? T0 : null, st);
    }
  });

  it('pullOut belongs to the phase with time left', () => {
    const s = state();
    s.cookStatus = S.PULL_OUT;
    s.preheatLastTime = 60;
    assert.deepEqual([s.isInPreheatMode, s.isInCookMode, s.preheatTimeRemaining], [true, false, 60]);
    s.preheatLastTime = 0;
    s.cookLastTime = 90;
    assert.deepEqual([s.isInPreheatMode, s.isInCookMode, s.cookTimeRemaining], [false, true, 90]);
  });

  it('counts down in whole seconds and stops at zero', () => {
    const s = state();
    now = T0 + 0.5;
    s.setState({ cookStatus: S.COOKING, cookTime: 600, cookLastTime: 100, totalLastTime: 120 });
    assert.equal(s.lastTimestamp, T0 + 0.5);
    now += 10.9;
    assert.deepEqual([s.cookTimeRemaining, s.totalTimeRemaining], [90, 110]);
    now += 1000;
    assert.deepEqual([s.cookTimeRemaining, s.totalTimeRemaining], [0, 0]);
  });

  it('counts down preheat and derives the total', () => {
    const s = state();
    s.setState({ cookStatus: S.HEATING, cookTime: 600, cookLastTime: 600, preheatSetTime: 300 });
    assert.equal(s.preheatLastTime, 300);
    now += 100;
    assert.deepEqual([s.preheatTimeRemaining, s.cookTimeRemaining, s.totalTimeRemaining], [200, null, 800]);
    s.cookLastTime = null;
    assert.equal(s.totalTimeRemaining, null);
    s.cookLastTime = 600;
    s.preheatLastTime = null;
    assert.deepEqual([s.preheatTimeRemaining, s.totalTimeRemaining], [null, null]);
  });

  it('holds remaining time while paused or waiting', () => {
    const s = state();
    for (const st of [S.COOK_STOP, S.READY, S.PULL_OUT]) {
      s.setState({ cookStatus: st, cookTime: 600, cookLastTime: 300 });
      s.lastTimestamp = T0;
      now += 50;
      assert.equal(s.cookTimeRemaining, 300, st);
      s.totalLastTime = 400;
      assert.equal(s.totalTimeRemaining, 400, st);
    }
    s.setState({ cookStatus: S.PREHEAT_STOP, preheatSetTime: 300, preheatLastTime: 200 });
    now += 50;
    assert.equal(s.preheatTimeRemaining, 200);
  });

  it('hold counts down only with a timestamp', () => {
    const s = state();
    s.setState({ cookStatus: S.HOLD, cookTime: 300, cookLastTime: 100, totalLastTime: 400 });
    now += 10;
    assert.deepEqual([s.cookTimeRemaining, s.totalTimeRemaining], [90, 390]);
    s.lastTimestamp = null;
    assert.deepEqual([s.cookTimeRemaining, s.totalTimeRemaining], [100, 400]);
  });

  it('returns null when remaining time is unknown', () => {
    const s = state();
    assert.deepEqual([s.cookTimeRemaining, s.preheatTimeRemaining, s.totalTimeRemaining], [null, null, null]);
    s.setState({ cookStatus: S.COOK_END, cookLastTime: 0 });
    assert.deepEqual([s.cookTimeRemaining, s.totalTimeRemaining], [null, null]);
    s.setState({ cookStatus: S.APPOINTING, cookLastTime: 100 });
    assert.equal(s.totalTimeRemaining, null);
    s.setStandby();
    s.totalLastTime = 50;
    assert.equal(s.totalTimeRemaining, null);
  });

  it('adds preheat to the total of a waiting program', () => {
    const s = state();
    s.setState({ cookStatus: S.READY, cookTime: 600, cookLastTime: 600, preheatSetTime: 300 });
    assert.equal(s.totalTimeRemaining, 900);
    s.cookLastTime = null;
    assert.equal(s.totalTimeRemaining, null);
  });

  it('setStandby clears everything but mode and chamber flags', () => {
    const s = state();
    s.setState({ cookStatus: S.COOKING, cookTime: 600, cookLastTime: 500, cookTemp: 350, cookMode: 'Bake', preheatSetTime: 60, currentTemp: 200, recipe: 'R', totalLastTime: 500 });
    s.syncChambers = true;
    s.workChamber = C.BOTH;
    s.setState({ cookStatus: S.STANDBY, cookTemp: 100 });
    assert.deepEqual([s.cookStatus, s.currentTemp, s.cookSetTemp, s.cookSetTime, s.cookLastTime, s.lastTimestamp, s.totalLastTime, s.recipe, s.preheatSetTime, s.preheatLastTime],
      [S.STANDBY, null, null, null, null, null, null, null, null, null]);
    assert.deepEqual([s.cookMode, s.syncChambers, s.workChamber], ['Bake', true, C.BOTH]);
  });

  it('setState keeps stored settings and clears the total', () => {
    const s = state();
    s.setState({ cookStatus: S.COOKING, cookTime: 600, cookLastTime: 500, cookTemp: 350, cookMode: 'Bake', currentTemp: 200, recipe: 'R', totalLastTime: 500 });
    s.setState({ cookStatus: S.COOKING });
    assert.deepEqual([s.cookSetTime, s.cookLastTime, s.cookSetTemp, s.cookMode, s.currentTemp, s.recipe, s.totalLastTime], [600, 500, 350, 'Bake', 200, 'R', null]);
    s.setState({ cookStatus: S.HEATING, preheatSetTime: 300, preheatLastTime: 100 });
    assert.deepEqual([s.cookLastTime, s.preheatLastTime], [null, 100]);
    s.setState({ cookStatus: S.PREHEAT_END });
    assert.equal(s.preheatSetTime, 300);
    s.setState({ cookStatus: S.COOKING });
    assert.deepEqual([s.preheatSetTime, s.preheatLastTime], [null, null]);
  });

  it('setState converts device minutes; stop and resume helpers take seconds', () => {
    const { s } = make('CS158-AF');
    s.setState({ cookStatus: S.COOK_STOP, cookTime: 10, cookLastTime: 5, totalLastTime: 6, cookTemp: 350 });
    assert.deepEqual([s.cookSetTime, s.cookLastTime, s.totalLastTime, s.cookSetTemp], [600, 300, 360, 350]);
    s.setState({ cookStatus: S.PREHEAT_STOP, preheatSetTime: 5, preheatLastTime: 4, cookTemp: 400, cookMode: 'custom' });
    assert.deepEqual([s.preheatSetTime, s.preheatTimeRemaining, s.cookSetTemp, s.cookMode, s.totalLastTime], [300, 240, 400, 'custom', null]);
    s.setPreheatStopState(200);
    assert.deepEqual([s.preheatSetTime, s.preheatLastTime], [200, 240]);
    s.setPreheatResumeState(180);
    assert.deepEqual([s.cookStatus, s.preheatSetTime, s.preheatLastTime], [S.HEATING, 180, 240]);
  });

  it('stop freezes and resume carries over the live countdown', () => {
    const s = state();
    s.setState({ cookStatus: S.COOKING, cookTime: 600, cookLastTime: 600, totalLastTime: 700 });
    now += 120;
    s.setCookResumeState();
    assert.deepEqual([s.cookLastTime, s.totalLastTime, s.lastTimestamp], [480, 580, T0 + 120]);
    now += 30;
    s.setCookStopState();
    assert.deepEqual([s.cookStatus, s.cookSetTime, s.cookLastTime, s.totalLastTime, s.lastTimestamp], [S.COOK_STOP, 600, 450, null, null]);
    now += 500;
    s.setCookResumeState();
    now += 50;
    assert.equal(s.cookTimeRemaining, 400);

    s.setState({ cookStatus: S.HEATING, preheatSetTime: 300, totalLastTime: 900 });
    now += 100;
    s.setPreheatResumeState();
    assert.deepEqual([s.preheatLastTime, s.totalLastTime], [200, 800]);
    now += 20;
    s.setPreheatStopState();
    assert.deepEqual([s.cookStatus, s.preheatSetTime, s.preheatLastTime, s.lastTimestamp], [S.PREHEAT_STOP, 300, 180, null]);
  });

  it('resume keeps a stored cook time when none is live', () => {
    const s = state();
    s.setState({ cookStatus: S.HEATING, cookLastTime: 600, preheatSetTime: 60 });
    s.setCookResumeState();
    assert.deepEqual([s.cookTimeRemaining, s.preheatSetTime], [600, null]);
  });

  it('serializes fields and getters without internals', () => {
    const j = state().toJSON();
    for (const k of ['cookStatus', 'tempUnit', 'isCooking', 'cookTimeRemaining', 'totalTimeRemaining', 'canResume']) assert.ok(k in j, k);
    assert.ok(!Object.keys(j).some((k) => k.startsWith('_')));
  });
});

// ---------------------------------------------------------------------------

describe('VeSyncFryer lookups and validation', () => {
  it('tempUnit setter accepts names and ignores invalid units', () => {
    const { f, s, logs } = make('CS158-AF');
    f.tempUnit = ' Celsius';
    assert.equal(s.tempUnit, 'c');
    f.tempUnit = 'kelvin';
    assert.equal(f.tempUnit, 'c');
    assert.ok(logs.some((l) => l.includes('kelvin')));
    f.tempUnit = {} as any;
    f.tempUnit = [] as any;
    assert.equal(f.tempUnit, 'c');
    f.tempUnit = 'F';
    assert.equal(f.tempUnit, 'f');
  });

  it('getChamberState', () => {
    const { f, logs } = make('CAF-TF101S');
    assert.equal(f.getChamberState(C.CHAMBER_1), f.stateChamber1);
    assert.equal(f.getChamberState(2), f.stateChamber2);
    assert.equal(f.getChamberState(C.WHOLE), f.stateChamber1);
    for (const bad of [C.BOTH, 0, 5, -1, 1.5, '1', null, undefined, true]) assert.equal(f.getChamberState(bad as any), null);
    assert.ok(logs.some((l) => /chamber/i.test(l)));
    assert.equal(make('CS158-AF').f.getChamberState(2), null);
  });

  it('getCookMode and getModeRecipe', () => {
    const { f } = make('CS158-AF');
    const chicken = f.getCookMode(AirFryerCookModes.CHICKEN)!;
    assert.equal(f.getCookMode('poultry'), chicken);
    assert.equal(chicken.recipeId, 3);
    assert.equal(f.getCookMode()!.apiMode, 'custom');
    assert.equal(f.getCookMode(null)!.apiMode, 'custom');
    for (const bad of ['Grill', '', 'toString', '__proto__', 5]) {
      assert.equal(f.getCookMode(bad as any), null);
      assert.equal(f.getModeRecipe(bad as any), null);
    }
    const eu = make('CAF-P583S-KEU').f.getModeRecipe('french_fries')!;
    assert.deepEqual([eu.cookMode, eu.recipeId, eu.targetTemp, eu.tempUnit], ['French fries', 6, 195, 'c']);
  });

  it('device-wide limits follow the unit', () => {
    const { f } = make('CAF-TF101S');
    assert.deepEqual([f.minTempC, f.maxTempC, f.minTempF, f.maxTempF], [35, 240, 95, 465]);
    assert.deepEqual([f.minTemp, f.maxTemp], [35, 240]);
    f.tempUnit = 'f';
    assert.deepEqual([f.minTemp, f.maxTemp], [95, 465]);
    const g = make('CS158-AF').f;
    assert.equal(g.temperatureStep, 10);
    g.tempUnit = 'c';
    assert.equal(g.temperatureStep, 5);
  });

  it('tempLimits per mode with fallback to the default mode', () => {
    const { f } = make('CAF-TF101S');
    assert.deepEqual(f.tempLimits('Grill'), { minTemp: 205, maxTemp: 240, step: 5 });
    assert.deepEqual(f.tempLimits('dry'), { minTemp: 35, maxTemp: 95, step: 5 });
    assert.deepEqual(f.tempLimits(), { minTemp: 120, maxTemp: 205, step: 5 });
    assert.deepEqual(f.tempLimits('Frozen'), f.tempLimits());
    f.tempUnit = 'f';
    assert.deepEqual(f.tempLimits('Grill'), { minTemp: 400, maxTemp: 465, step: 5 });
  });

  it('validateTemperature checks the range of the given mode', () => {
    const { f } = make('CAF-TF101S');
    assert.equal(f.validateTemperature(240, 'Grill'), true);
    assert.equal(f.validateTemperature(240, 'AirFry'), false);
    assert.equal(f.validateTemperature(120), true);
    assert.equal(f.validateTemperature(205), true);
    assert.equal(f.validateTemperature(119.9), false);
    assert.equal(f.validateTemperature(205.1), false);
    assert.equal(f.validateTemperature(183), true);
    assert.equal(f.validateTemperature('180' as any), false);
    assert.equal(f.validateTemperature(NaN), false);
  });

  it('roundTemperature uses half-even rounding', () => {
    const { f } = make('CS158-AF');
    assert.deepEqual([385, 395, 384, 386, 350].map((t) => f.roundTemperature(t)), [380, 400, 380, 390, 350]);
    const g = make('CAF-DC601S').f;
    assert.equal(g.roundTemperature(97, 'Proof'), 97);
    assert.equal(g.roundTemperature(97, 'AirFry'), 95);
    assert.ok(Number.isNaN(f.roundTemperature(NaN)));
    assert.ok(Number.isNaN(f.roundTemperature('350' as any)));
  });

  it('prepareTemperature rounds before validating', () => {
    const { f } = make('CS358-AF');
    f.tempUnit = 'c';
    assert.deepEqual([73, 207, 72, 208, 204].map((t) => f.prepareTemperature(t)), [75, 205, null, null, 205]);
    for (const bad of [NaN, Infinity, -Infinity, 1e300, -1e300, null, '180']) assert.equal(f.prepareTemperature(bad as any), null);
    const g = make('CAF-TF101S');
    assert.equal(g.f.prepareTemperature(500, 'Grill'), null);
    assert.ok(g.logs.some((l) => l.includes('Grill range')));
    assert.equal(g.f.prepareTemperature(500, 'Nope'), null);
    assert.ok(g.logs.some((l) => l.includes('AirFry range')));
  });

  it('prepareRecipeTemperature converts units', () => {
    const { f } = make('CAF-TF101S');
    assert.equal(f.prepareRecipeTemperature(recipeOf(f, 'airfry', { targetTemp: 390, tempUnit: 'f' })), 200);
    assert.equal(f.prepareRecipeTemperature(recipeOf(f, 'airfry', { targetTemp: '183' })), 185);
    const g = make('CS158-AF').f;
    assert.equal(g.prepareRecipeTemperature(recipeOf(g, 'custom', { targetTemp: 180, tempUnit: 'celsius' })), 360);
    assert.equal(g.prepareRecipeTemperature(recipeOf(g, 'custom', { targetTemp: 250, tempUnit: 'c' })), null);
    for (const bad of [{ targetTemp: 'hot' }, { targetTemp: null }, { targetTemp: NaN }, { targetTemp: Infinity }, { targetTemp: 1e308, tempUnit: 'c' }, { tempUnit: 'k' }, { tempUnit: null }]) {
      assert.equal(g.prepareRecipeTemperature(recipeOf(g, 'custom', bad)), null, JSON.stringify(bad));
    }
    assert.equal(g.prepareRecipeTemperature(null as any), null);
  });

  it('time conversion', () => {
    const { f } = make('CS158-AF');
    assert.deepEqual([f.convertTimeForApi(90), f.convertTimeForApi(59), f.convertTimeForState(3)], [1, 0, 180]);
    const g = make('CAF-DC601S').f;
    assert.deepEqual([g.convertTimeForApi(90.7), g.convertTimeForState(90)], [90, 90]);
  });

  it('defaultPreset is a per-device copy', async () => {
    const a = make('CAF-DC601S');
    const b = make('CAF-DC601S');
    a.f.defaultPreset.recipeName = 'Mine';
    assert.equal(b.f.defaultPreset.recipeName, 'Air Fry');
    assert.equal(await a.f.setMode(600, 400), true);
    assert.equal(data(a.m).recipeName, 'Mine');
    a.f.defaultPreset.cookMode = 'Nope';
    assert.throws(() => a.f.temperatureStep, /default preset/);
    await rejects(a, () => a.f.setMode(600, 400));
  });
});

// ---------------------------------------------------------------------------

describe('start safety on every fryer', () => {
  for (const name of NAMES) {
    describe(name, () => {
      it('waits for the start button by default', async () => {
        const { m, f, s } = make(name);
        const r = recipeOf(f);
        const waiting = is158(name) ? S.COOK_STOP : S.READY;
        const starts = [
          (o?: Json) => (o ? f.setMode(r.cookTime, r.targetTemp, o) : f.setMode(r.cookTime, r.targetTemp)),
          (o?: Json) => (o ? f.setModeFromRecipe(r, o) : f.setModeFromRecipe(r)),
        ];
        for (const start of starts) {
          for (const o of [undefined, {}, { readyStart: undefined }, { readyStart: true }]) {
            assert.equal(await start(o), true);
            assert.equal(sent(m).readyStart, true);
            assert.equal(s.cookStatus, waiting);
            assert.equal(s.isRunning, false);
            now += 30;
            assert.equal(s.cookTimeRemaining, r.cookTime);
          }
          assert.equal(await start({ readyStart: false }), true);
          assert.equal(sent(m).readyStart, false);
          assert.equal(s.cookStatus, S.COOKING);
          assert.deepEqual([s.cookSetTemp, s.cookSetTime, s.cookMode], [f.prepareTemperature(r.targetTemp), r.cookTime, r.cookMode]);
        }
      });

      it('refuses a non-boolean readyStart and misplaced options', async () => {
        const ctx = make(name);
        const { f } = ctx;
        const r = recipeOf(f);
        for (const readyStart of [null, 0, 1, '', 'false', 'true', {}]) {
          await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, { readyStart } as any));
          await rejects(ctx, () => f.setModeFromRecipe(r, { readyStart } as any));
        }
        for (const o of [null, 1, 'c', false, []]) {
          await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, o as any));
          await rejects(ctx, () => f.setModeFromRecipe(r, o as any));
        }
      });

      it('refuses unknown option keys', async () => {
        const ctx = make(name);
        const { f, logs } = ctx;
        const r = recipeOf(f);
        const unknown: Json[] = [{ temp_unit: 'f' }, { unit: 'f' }, { cook_mode: 'bake' }, { mode: 'bake' }, { workChamber: 2 },
          { ready_start: false }, { preheat_time: 300 }, { syncType: SYNC.OFF }, { toString: 1 }, JSON.parse('{"__proto__": {}}')];
        for (const o of unknown) {
          for (const opts of [o, { ...o, readyStart: false }]) {
            await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, opts), JSON.stringify(opts));
            await rejects(ctx, () => f.setModeFromRecipe(r, opts), JSON.stringify(opts));
          }
        }
        assert.ok(logs.some((l) => l.includes('temp_unit')));
        // Options of setMode() mean nothing to setModeFromRecipe().
        for (const opts of [{ tempUnit: 'f' }, { cookMode: r.cookMode }, { preheatTime: 300 }]) {
          await rejects(ctx, () => f.setModeFromRecipe(r, opts as any), JSON.stringify(opts));
        }
        const all = { chamber: C.CHAMBER_1, readyStart: true, tempUnit: r.tempUnit, preheatTime: 0, cookMode: r.cookMode };
        assert.equal(await f.setMode(r.cookTime, r.targetTemp, all), true);
        assert.equal(await f.setMode(r.cookTime, r.targetTemp, { tempUnit: undefined, cookMode: undefined, preheatTime: undefined }), true);
        assert.equal(await f.setModeFromRecipe(r, { chamber: C.CHAMBER_1, readyStart: true }), true);
      });

      it('refuses a recipe without cookMode', async () => {
        const ctx = make(name);
        const { f, s } = ctx;
        const r = recipeOf(f);
        const { cookMode, ...bare } = r;
        for (const bad of [bare, { ...bare, cook_mode: cookMode }, { ...bare, mode: cookMode }, { ...bare, cookMode: undefined }]) {
          await rejects(ctx, () => f.setModeFromRecipe(bad as any), JSON.stringify(bad));
          await rejects(ctx, () => f.setModeFromRecipe(bad as any, { readyStart: false }), JSON.stringify(bad));
        }
        assert.equal(await f.setModeFromRecipe({ ...r, cookMode: null as any }), true);
        assert.equal(s.cookMode, r.cookMode);
        assert.equal(await f.setMode(r.cookTime, r.targetTemp, { cookMode: null }), true);
      });

      it('validates temperature for every mode', async () => {
        const ctx = make(name);
        const { m, f } = ctx;
        for (const [key, mode] of Object.entries(f.cookModes)) {
          const l = f.tempLimits(key);
          const t = mode.cookTime;
          for (const temp of [l.minTemp, l.maxTemp]) {
            assert.equal(await f.setMode(t, temp, { cookMode: key }), true, `${key} ${temp}`);
            assert.equal(sentTemp(m), temp);
            assert.equal(sent(m).mode ?? sent(m).cookConfigs[0].mode, mode.apiMode);
          }
          for (const temp of [l.minTemp - l.step, l.maxTemp + l.step]) {
            await rejects(ctx, () => f.setMode(t, temp, { cookMode: key }), `${key} ${temp}`);
            await rejects(ctx, () => f.setModeFromRecipe(recipeOf(f, key, { targetTemp: temp })));
          }
        }
      });

      it('every default recipe is accepted in both units', async () => {
        const { f } = make(name);
        for (const unit of ['c', 'f']) {
          f.tempUnit = unit;
          for (const key of Object.keys(f.cookModes)) assert.equal(await f.setModeFromRecipe(recipeOf(f, key)), true, `${key} ${unit}`);
        }
        assert.equal(await f.setModeFromRecipe(f.defaultPreset), true);
      });

      it('validates cook time', async () => {
        const ctx = make(name);
        const { m, f, s } = ctx;
        const r = recipeOf(f);
        const limits = f.getCookMode()!.timeLimits;
        for (const t of [0, -60, 0.5, NaN, Infinity, -Infinity, null, undefined, 'soon', '600.0', [600]]) {
          await rejects(ctx, () => f.setMode(t as any, r.targetTemp), String(t));
          await rejects(ctx, () => f.setModeFromRecipe(recipeOf(f, undefined, { cookTime: t })), String(t));
        }
        assert.equal(await f.setMode(String(r.cookTime) as any, r.targetTemp), true);
        assert.equal(sentTime(m), r.cookTime);
        if (limits) {
          for (const t of [limits.minSeconds, limits.maxSeconds]) assert.equal(await f.setMode(t, r.targetTemp), true);
          for (const t of [limits.minSeconds - limits.stepSeconds, limits.maxSeconds + limits.stepSeconds, limits.minSeconds + 1, limits.minSeconds + 0.5, true]) {
            await rejects(ctx, () => f.setMode(t as any, r.targetTemp), String(t));
          }
        } else {
          const min = is158(name) ? 60 : 1;
          assert.equal(await f.setMode(min, r.targetTemp), true);
          await rejects(ctx, () => f.setMode(min - 1, r.targetTemp));
          assert.equal(await f.setMode(600.5, r.targetTemp), true);
          assert.equal(s.cookSetTime, 600);
        }
      });

      it('validates preheat time only where preheat exists', async () => {
        const ctx = make(name);
        const { f, s } = ctx;
        const r = recipeOf(f);
        for (const preheatTime of [-60, NaN, Infinity, 'x']) {
          const call = () => f.setMode(r.cookTime, r.targetTemp, { preheatTime: preheatTime as any });
          if (f.supports('preheat')) await rejects(ctx, call);
          else {
            assert.equal(await call(), true);
            assert.equal(s.preheatSetTime, null);
            assert.equal(await f.setModeFromRecipe({ ...r, preheatTime: preheatTime as any }), true);
          }
        }
        assert.equal(await f.setMode(r.cookTime, r.targetTemp, { preheatTime: 0, readyStart: false }), true);
        assert.equal(s.cookStatus, S.COOKING);
        const { preheatTime: _p, ...bare } = r;
        assert.equal(await f.setModeFromRecipe(bare), true);
      });

      it('refuses invalid modes, units, chambers and recipes', async () => {
        const ctx = make(name);
        const { f } = ctx;
        const r = recipeOf(f);
        await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, { cookMode: 'nope' }));
        await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, { tempUnit: 'kelvin' }));
        await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, { tempUnit: '' }));
        await rejects(ctx, () => f.setModeFromRecipe({ ...r, cookMode: 'nope' }));
        await rejects(ctx, () => f.setModeFromRecipe({ ...r, tempUnit: 'kelvin' }));
        for (const bad of [null, undefined, 'recipe', [], {}]) await rejects(ctx, () => f.setModeFromRecipe(bad as any));
        for (const chamber of [0, 2, 3, 4, 5, null, '1'].filter((c) => !f.supportedChambers.includes(c as any))) {
          await rejects(ctx, () => f.setMode(r.cookTime, r.targetTemp, { chamber: chamber as any }));
          await rejects(ctx, () => f.setModeFromRecipe(r, { chamber: chamber as any }));
          f.state.cookStatus = S.PREHEAT_END;
          for (const meth of ['end', 'stop', 'resume', 'cookFromPreheat'] as const) await rejects(ctx, () => f[meth](chamber as any));
        }
      });

      it('converts a given unit and leaves the caller recipe unchanged', async () => {
        const { m, f } = make(name);
        const mode = f.getCookMode()!;
        const other = cookModeToRecipe(mode, f.tempUnit === 'c' ? 'f' : 'c');
        const copy = { ...other };
        const want = f.prepareRecipeTemperature(other);
        assert.equal(await f.setModeFromRecipe(other), true);
        assert.deepEqual(other, copy);
        assert.equal(sentTemp(m), want);
        assert.equal(await f.setMode(other.cookTime, other.targetTemp, { tempUnit: other.tempUnit }), true);
        assert.equal(sentTemp(m), want);
      });

      it('keeps state when the device refuses and propagates transport errors', async () => {
        const ctx = make(name);
        const { m, f } = ctx;
        const r = recipeOf(f);
        assert.equal(await f.setModeFromRecipe(r, { readyStart: false }), true);
        await refuses(ctx, name, () => f.setMode(r.cookTime, r.targetTemp));
        await refuses(ctx, name, () => f.end());
        m.reply({ code: -16906000, msg: 'slow down', result: null });
        await assert.rejects(f.setModeFromRecipe(r), VeSyncRateLimitError);
        m.fallback = () => { throw new VeSyncServerError('down'); };
        await assert.rejects(f.end(), VeSyncServerError);
        await assert.rejects(f.getDetails(), VeSyncServerError);
        assert.equal(f.state.cookStatus, S.COOKING);
      });
    });
  }
});

// ---------------------------------------------------------------------------

describe('VeSyncAirFryer158', () => {
  const N = 'CS158-AF';

  it('builds the bypass V1 request', async () => {
    const ctx = make(N);
    assert.equal(await poll(ctx, cook158()), true);
    const { path, method, body, headers } = ctx.m.last;
    assert.equal(path, '/cloud/v1/deviceManaged/bypass');
    assert.equal(method, 'post');
    assert.equal(headers!['User-Agent'], 'okhttp/3.12.1');
    assert.deepEqual({ ...body, traceId: '' }, {
      acceptLanguage: 'en', accountID: 'sample_id', appVersion: body!.appVersion, cid: 'CID', configModule: 'WiFi_SKA_AirFryer158_US',
      debugMode: false, method: 'bypass', phoneBrand: 'pyvesync', phoneOS: 'Android', traceId: '', timeZone: 'America/New_York',
      token: 'sample_tk', userCountryCode: 'US', uuid: 'UUID', pid: '2cl8hmafsthl65bd', jsonCmd: { getStatus: 'status' },
    });
  });

  it('reads cooking status in minutes', async () => {
    const ctx = make(N);
    const { s } = ctx;
    await poll(ctx, cook158());
    assert.deepEqual([s.cookStatus, s.currentTemp, s.cookSetTemp, s.cookMode, s.cookSetTime, s.cookTimeRemaining, s.totalTimeRemaining, s.recipe],
      [S.COOKING, 150, 350, 'custom', 600, 480, 480, 'Manual']);
    await poll(ctx, cook158({ currentTemp: 160 }));
    assert.equal(s.currentTemp, 160);
    await poll(ctx, st158('pullOut'));
    assert.deepEqual([s.cookStatus, s.cookSetTemp, s.cookTimeRemaining], [S.PULL_OUT, 350, 480]);
    await poll(ctx, st158('standby'));
    assert.deepEqual([s.cookStatus, s.cookSetTemp], [S.STANDBY, null]);
  });

  it('maps every reported status', async () => {
    const ctx = make(N);
    for (const [wire, want] of Object.entries(ctx.f.statusMap)) {
      await poll(ctx, st158(wire));
      assert.equal(ctx.s.cookStatus, want);
    }
  });

  it('reads preheat status and drops the previous cook time', async () => {
    const ctx = make(N);
    const { s, f } = ctx;
    await poll(ctx, cook158());
    await poll(ctx, st158('heating', { preheatSetTime: 5, preheatLastTime: 3, targetTemp: 200, tempUnit: 'celsius', mode: 'custom' }));
    assert.equal(f.tempUnit, 'c');
    assert.deepEqual([s.cookSetTime, s.cookLastTime, s.preheatSetTime, s.preheatTimeRemaining, s.cookSetTemp, s.totalTimeRemaining], [null, null, 300, 180, 200, null]);
  });

  it('keeps state on failed or malformed polls', async () => {
    const ctx = make(N);
    const { f, s, logs } = ctx;
    await poll(ctx, cook158());
    const before = s.toJSON();
    now += 5;
    assert.equal(await poll(ctx, null), false);
    assert.equal(s.connectionStatus, 'offline');
    assert.equal(s.lastUpdateTs, T0);
    assert.equal(f.lastResponse?.errorType, 'bad_response');
    s.connectionStatus = 'online';
    assert.equal(await poll(ctx, { code: 0 }), false);
    assert.equal(s.connectionStatus, 'offline');
    s.connectionStatus = 'online';
    assert.equal(await poll(ctx, v1(null)), false);
    assert.equal(await poll(ctx, OFFLINE), false);
    assert.equal(f.lastResponse?.name, 'DEVICE_OFFLINE');
    assert.equal(s.connectionStatus, 'offline');
    s.connectionStatus = 'online';
    assert.equal(s.lastUpdateTs, T0);
    for (const body of [v1({}, 11000000), v1({}), v1({ returnStatus: null }), v1({ returnStatus: {} }), st158('cooking', { cookSetTime: 'x' })]) {
      assert.equal(await poll(ctx, body), false);
    }
    await unreadable(ctx, st158('bogus', { tempUnit: 'c' }), 'bogus');
    assert.equal(f.lastSuccessTs, T0);
    assert.ok(logs.some((l) => l.includes('bogus')));
    assert.equal(f.tempUnit, 'f');
    now = T0;
    assert.deepEqual(s.toJSON(), { ...before, lastUpdateTs: T0 + 5 });
    assert.equal(await poll(ctx, cook158({ tempUnit: 'x', cookSetTemp: 300 })), true);
    assert.deepEqual([f.tempUnit, s.cookSetTemp], ['f', 300]);
  });

  it('sends cook and preheat requests', async () => {
    const { m, f, s } = make(N);
    const base = { cookSetTime: 10, recipeId: 1, customRecipe: 'Manual Cooking', mode: 'custom', recipeType: 3, accountId: 'sample_id', tempUnit: 'fahrenheit' };
    assert.equal(await f.setMode(630, 402), true);
    assert.deepEqual(cmd158(m), { cookMode: { ...base, readyStart: true, appointmentTs: 0, cookSetTemp: 400, cookStatus: 'cooking' } });
    assert.deepEqual([s.cookStatus, s.cookSetTime, s.canResume], [S.COOK_STOP, 600, true]);

    assert.equal(await f.setMode(600, 350, { preheatTime: 300 }), true);
    assert.deepEqual(cmd158(m), { preheat: { ...base, readyStart: true, targetTemp: 350, preheatSetTime: 5, preheatStatus: 'heating' } });
    assert.deepEqual([s.cookStatus, s.cookSetTime, s.preheatTimeRemaining], [S.PREHEAT_STOP, null, 300]);

    assert.equal(await f.setMode(600, 350, { preheatTime: 300, readyStart: false }), true);
    assert.deepEqual([s.cookStatus, s.cookSetTime, s.totalTimeRemaining], [S.HEATING, 600, 900]);

    f.tempUnit = 'c';
    assert.equal(await f.setMode(600, 180, { cookMode: 'chicken' }), true);
    assert.deepEqual([cmd158(m).cookMode.mode, cmd158(m).cookMode.recipeId, cmd158(m).cookMode.tempUnit], ['poultry', 3, 'celsius']);
  });

  describe('EU config module', () => {
    const eu = () => make(N, { deviceType: 'CS158-AF', configModule: 'WiFi_AirFryer_CS158-AF_EU', deviceRegion: 'EU' });
    const sentUnit = (m: MockManager) => [sentTemp(m), sent(m).tempUnit];

    it('starts in Celsius and stays there after an idle status', async () => {
      const ctx = eu();
      const { f, s } = ctx;
      assert.deepEqual([f.tempUnit, s.tempUnit], ['c', 'c']);
      // An idle CS158 reports no unit (pyvesync #55).
      for (const status of ['standby', 'pullOut']) {
        assert.equal(await poll(ctx, st158(status)), true);
        assert.equal(f.tempUnit, 'c');
      }
      assert.deepEqual([f.minTemp, f.maxTemp, f.temperatureStep], [75, 205, 5]);
      assert.deepEqual(f.tempLimits(), { minTemp: 75, maxTemp: 205, step: 5 });
      const r = f.getModeRecipe()!;
      assert.deepEqual([r.targetTemp, r.tempUnit, r.cookTime], [175, 'c', 900]);
    });

    it('sends Celsius from an idle fryer', async () => {
      const ctx = eu();
      const { m, f, s } = ctx;
      await poll(ctx, st158('standby'));
      await rejects(ctx, () => f.setMode(900, 70));
      await rejects(ctx, () => f.setMode(900, 350));

      assert.equal(await f.setMode(900, 150), true);
      assert.deepEqual(sentUnit(m), [150, 'celsius']);
      assert.equal(s.cookSetTemp, 150);
      assert.equal(await f.setMode(900, 190, { tempUnit: 'c' }), true);
      assert.deepEqual(sentUnit(m), [190, 'celsius']);
      assert.equal(await f.setMode(900, 392, { tempUnit: 'f' }), true);
      assert.deepEqual(sentUnit(m), [200, 'celsius']);
      assert.equal(await f.setModeFromRecipe(f.getModeRecipe()!), true);
      assert.deepEqual(sentUnit(m), [175, 'celsius']);
      // The library's own preset is in Fahrenheit and is converted.
      assert.equal(await f.setModeFromRecipe(f.defaultPreset), true);
      assert.deepEqual(sentUnit(m), [175, 'celsius']);
      assert.equal(await f.setMode(900, 180, { preheatTime: 300 }), true);
      assert.deepEqual([cmd158(m).preheat.targetTemp, cmd158(m).preheat.tempUnit], [180, 'celsius']);
      await poll(ctx, st158('preheatEnd', { preheatSetTime: 5, preheatLastTime: 0, targetTemp: 180, mode: 'custom' }));
      assert.equal(await f.cookFromPreheat(), true);
      assert.equal(cmd158(m).cookMode.tempUnit, 'celsius');
    });

    it('follows the unit a later status reports', async () => {
      const ctx = eu();
      const { m, f } = ctx;
      await poll(ctx, cook158({ curentTemp: 32, cookSetTemp: 175, tempUnit: 'celsius' }));
      assert.equal(f.tempUnit, 'c');
      await poll(ctx, cook158());
      assert.equal(f.tempUnit, 'f');
      await poll(ctx, st158('standby'));
      assert.equal(f.tempUnit, 'f');
      assert.equal(await f.setMode(900, 350), true);
      assert.deepEqual(sentUnit(m), [350, 'fahrenheit']);
    });

    it('leaves the US config modules in Fahrenheit', async () => {
      for (const configModule of Object.keys(AIRFRYER_PID_MAP).filter((k) => k.endsWith('_US'))) {
        const ctx = make(N, { configModule });
        await poll(ctx, st158('standby'));
        assert.equal(ctx.f.tempUnit, 'f', configModule);
      }
    });
  });

  it('rejects sub-minute preheat', async () => {
    const ctx = make(N);
    await rejects(ctx, () => ctx.f.setMode(600, 350, { preheatTime: 59 }));
    assert.equal(await ctx.f.setMode(600, 350, { preheatTime: 60 }), true);
  });

  it('passes recipe fields through as given', async () => {
    const { m, f } = make(N);
    await f.setModeFromRecipe(recipeOf(f, 'custom', { recipeId: undefined, recipeName: undefined, recipeType: undefined }));
    const c = cmd158(m).cookMode;
    assert.deepEqual([c.recipeId, c.customRecipe, c.recipeType], [null, null, null]);
  });

  it('stop, resume and end follow the phase', async () => {
    const ctx = make(N);
    const { m, f, s } = ctx;
    await rejects(ctx, () => f.end());
    s.cookStatus = S.APPOINTING;
    await rejects(ctx, () => f.end());

    await f.setMode(600, 350, { readyStart: false });
    now += 60;
    await refuses(ctx, N, () => f.stop());
    assert.equal(await f.stop(), true);
    assert.deepEqual(cmd158(m), { cookMode: { cookStatus: 'stop' } });
    assert.deepEqual([s.cookStatus, s.cookLastTime], [S.COOK_STOP, 540]);
    await refuses(ctx, N, () => f.resume());
    assert.equal(await f.resume(), true);
    assert.deepEqual(cmd158(m), { cookMode: { cookStatus: 'cooking' } });
    assert.deepEqual([s.cookStatus, s.cookTimeRemaining], [S.COOKING, 540]);
    assert.equal(await f.end(), true);
    assert.deepEqual(cmd158(m), { cookMode: { cookStatus: 'end' } });
    assert.equal(s.cookStatus, S.STANDBY);

    await f.setMode(600, 350, { preheatTime: 300, readyStart: false });
    now += 60;
    assert.equal(await f.stop(), true);
    assert.deepEqual(cmd158(m), { preheat: { preheatStatus: 'stop' } });
    assert.deepEqual([s.cookStatus, s.preheatLastTime], [S.PREHEAT_STOP, 240]);
    assert.equal(await f.resume(), true);
    assert.deepEqual(cmd158(m), { preheat: { preheatStatus: 'heating' } });
    assert.deepEqual([s.cookStatus, s.preheatTimeRemaining], [S.HEATING, 240]);
    assert.equal(await f.end(), true);
    assert.deepEqual(cmd158(m), { preheat: { preheatStatus: 'end' } });
    assert.equal(s.cookStatus, S.STANDBY);
  });

  it('cookFromPreheat needs a finished preheat', async () => {
    const ctx = make(N);
    const { m, f, s } = ctx;
    await rejects(ctx, () => f.cookFromPreheat());
    await poll(ctx, st158('preheatEnd', { preheatSetTime: 5, preheatLastTime: 0, targetTemp: 400, mode: 'custom' }));
    await refuses(ctx, N, () => f.cookFromPreheat());
    assert.equal(await f.cookFromPreheat(), true);
    assert.deepEqual(cmd158(m), { cookMode: { mode: 'custom', accountId: 'sample_id', cookStatus: 'cooking', tempUnit: 'fahrenheit' } });
    assert.deepEqual([s.cookStatus, s.preheatSetTime], [S.COOKING, null]);
  });

  it('fails gracefully without a uuid', async () => {
    const ctx = make(N, { uuid: null });
    assert.equal(await ctx.f.update(), false);
    assert.equal(ctx.f.lastResponse?.errorType, 'bad_response');
    assert.equal(ctx.s.connectionStatus, 'online');
    await rejects(ctx, () => ctx.f.setMode(600, 350));
    await rejects(ctx, () => ctx.f.stop());
  });
});

// ---------------------------------------------------------------------------

describe('VeSyncTurboBlazeFryer family', () => {
  const N = 'CAF-DC601S';

  it('reads status and converts the sensor reading', async () => {
    const ctx = make(N);
    const { s, f, m } = ctx;
    assert.equal(await poll(ctx, turbo('cooking')), true);
    assert.deepEqual(m.payload, { data: {}, method: 'getAirfryerStatus', source: 'APP' });
    assert.deepEqual([s.cookStatus, s.cookSetTime, s.cookTimeRemaining, s.totalTimeRemaining, s.cookSetTemp, s.cookMode, s.currentTemp, s.recipe, s.preheatSetTime],
      [S.COOKING, 600, 480, 480, 350, 'AirFry', 212, 'Air Fry', null]);
    await poll(ctx, turbo('heating', { tempUnit: 'c', preheatSetTime: 300, preheatLastTime: 100, stepIndex: 1, stepArray: [step(), step({ mode: 'Bake', recipeName: '' })] }));
    assert.deepEqual([f.tempUnit, s.currentTemp, s.cookMode, s.recipe, s.preheatTimeRemaining], ['c', 100, 'Bake', 'Air Fry', 100]);
  });

  it('maps every reported status on each model', async () => {
    for (const name of [N, 'CS358-AF', 'CAF-P583S', 'CAF-P583S-KEU']) {
      const ctx = make(name);
      for (const [wire, want] of Object.entries(ctx.f.statusMap)) {
        await poll(ctx, turbo(wire));
        assert.equal(ctx.s.cookStatus, want, `${name} ${wire}`);
      }
    }
  });

  it('standby or no steps clears state', async () => {
    const ctx = make(N);
    for (const body of [turbo('standby', { tempUnit: 'c' }), turbo('cooking', { stepArray: [], tempUnit: 'c' })]) {
      await poll(ctx, turbo('cooking'));
      await poll(ctx, body);
      assert.deepEqual([ctx.s.cookStatus, ctx.s.currentTemp, ctx.f.tempUnit], [S.STANDBY, null, 'c']);
    }
  });

  it('keeps state on failed, malformed or inconsistent polls', async () => {
    const ctx = make(N);
    const { s, f, logs } = ctx;
    await poll(ctx, turbo('cooking'));
    const before = s.toJSON();
    const { tempUnit: _u, ...noUnit } = turboInner('cooking');
    for (const body of [null, v2({}, 11000000), v1(null), v2({}), v2(noUnit), turbo('cooking', { stepArray: [{ cookTemp: 1 }] }), turbo('cooking', { currentTemp: null })]) {
      assert.equal(await poll(ctx, body), false);
    }
    now += 5;
    await unreadable(ctx, turbo('bogus'), 'bogus');
    await unreadable(ctx, turbo('cooking', { stepIndex: 1 }), 'stepIndex 1');
    await unreadable(ctx, turbo('cooking', { stepIndex: -1 }), 'stepIndex -1');
    assert.equal(f.lastSuccessTs, T0);
    assert.ok(logs.some((l) => l.includes('bogus')) && logs.some((l) => l.includes('stepIndex')));
    now = T0;
    assert.deepEqual(s.toJSON(), { ...before, lastUpdateTs: T0 + 5 });
    await poll(ctx, OFFLINE);
    assert.equal(s.connectionStatus, 'offline');
    for (const tempUnit of [null, '']) {
      await poll(ctx, turbo('cookStop', { tempUnit }));
      assert.deepEqual([s.cookStatus, f.tempUnit], [S.COOK_STOP, 'f']);
    }
  });

  it('reports an unreadable status on every model and recovers', async () => {
    for (const name of [N, 'CS358-AF', 'CAF-P583S', 'CAF-P583S-KEU']) {
      const ctx = make(name);
      await unreadable(ctx, turbo('bogus'), 'bogus');
      assert.equal(ctx.f.lastSuccessTs, null);
      assert.equal(await poll(ctx, turbo('standby')), true);
      now += 5;
      await unreadable(ctx, turbo('bogus'), 'bogus');
      await unreadable(ctx, turbo('cooking', { stepIndex: 3 }), 'stepIndex 3');
      assert.equal(ctx.s.cookStatus, S.STANDBY);
      assert.equal(await poll(ctx, turbo('cooking')), true);
      assert.equal(ctx.f.lastSuccessTs, now);
      // Without steps the fryer is idle, whatever the status says.
      assert.equal(await poll(ctx, turbo('bogus', { stepArray: [] })), true);
    }
    // `preheating` exists only on the CAF-P583S.
    await unreadable(make(N), turbo('preheating'), 'preheating');
    assert.equal(await poll(make('CAF-P583S'), turbo('preheating')), true);
  });

  it('sends startCook with and without preheat', async () => {
    const { m, f, s } = make(N);
    const base = { accountId: 'sample_id', hasWarm: false, mode: 'AirFry', recipeId: 14, recipeName: 'Air Fry', recipeType: 3, tempUnit: 'f', hasLinkage: false };
    assert.equal(await f.setMode(600, 400), true);
    assert.deepEqual(m.payload, { method: 'startCook', source: 'APP', data: { ...base, readyStart: true, hasPreheat: 0, startAct: { cookSetTime: 600, cookTemp: 400, preheatTemp: 0, shakeTime: 0 } } });
    assert.equal(await f.setMode(600, 400, { preheatTime: 300 }), true);
    assert.deepEqual(data(m), { ...base, readyStart: true, hasPreheat: 1, startAct: { cookSetTime: 600, cookTemp: 400, preheatTemp: 400, shakeTime: 0 } });
    assert.deepEqual([s.cookStatus, s.totalTimeRemaining], [S.READY, 900]);
    assert.equal(await f.setMode(600, 400, { preheatTime: 300, readyStart: false }), true);
    assert.deepEqual([s.cookStatus, s.preheatSetTime, s.recipe], [S.HEATING, 300, null]);
    assert.equal(await f.end(), true);
    assert.deepEqual(m.payload, { data: {}, method: 'endCook', source: 'APP' });
    assert.equal(s.cookStatus, S.STANDBY);
  });

  it('coerces or refuses mistyped recipe fields', async () => {
    for (const name of [N, 'CAF-P583S', 'CAF-P583S-KEU', 'CAF-TF101S']) {
      const ctx = make(name);
      const { m, f } = ctx;
      for (const bad of [{ recipeId: null }, { recipeId: 'x' }, { recipeType: undefined }, { recipeName: null }]) {
        await rejects(ctx, () => f.setModeFromRecipe(recipeOf(f, undefined, bad)), `${name} ${JSON.stringify(bad)}`);
      }
      assert.equal(await f.setModeFromRecipe(recipeOf(f, undefined, { recipeId: '7', recipeName: 12 })), true);
      const d = data(m).cookConfigs?.[0] ?? data(m);
      assert.deepEqual([d.recipeId, d.recipeName], [7, '12']);
    }
  });

  it('Dual Blaze KUS and KEU request shapes', async () => {
    const us = make('CAF-P583S');
    assert.equal(await us.f.setMode(600, 360, { preheatTime: 300 }), true);
    assert.deepEqual(us.m.payload, { method: 'startCook', source: 'APP', ...SUB, data: {
      accountID: 'sample_id', hasLinkage: false, hasWarm: false, mode: 'AirFry', readyStart: true, recipeId: 14, recipeName: 'Air Fry',
      recipeType: 3, tempUnit: 'f', startAct: { cookSetTime: 600, cookTemp: 360, preheatTemp: 0, shakeTime: 0 }, hasPreheat: 0 } });
    await rejects(us, () => us.f.setModeFromRecipe(AirFryerPresets.broil));
    assert.equal(await us.f.end(), true);
    assert.deepEqual(us.m.payload, { data: {}, method: 'endCook', source: 'APP', ...SUB });

    const eu = make('CAF-P583S-KEU');
    assert.equal(await eu.f.setMode(600, 180), true);
    assert.deepEqual(eu.m.payload, { method: 'startCook', source: 'APP', ...SUB, data: {
      accountId: 'sample_id', hasLinkage: false, hasWarm: false, mode: 'AirFry', readyStart: true, recipeId: 14, recipeName: 'Air Fry',
      recipeType: 3, tempUnit: 'c', startAct: { cookSetTime: 600, cookTemp: 180, preheatTemp: 0, shakeTime: 0 }, hasPreheat: 0 } });

    await poll(us, turbo('standby', { stepArray: [], currentTemp: 24 }));
    assert.deepEqual(us.m.payload, { data: {}, method: 'getAirfryerStatus', source: 'APP', ...SUB });
    assert.equal(us.s.currentTemp, 75);
    await poll(eu, turbo('standby', { stepArray: [], currentTemp: 24, tempUnit: 'c' }));
    assert.equal(eu.s.currentTemp, 24);
  });

  it('CS358 uses its own recipe identity, hides the sensor and hands off from preheat', async () => {
    const ctx = make('CS358-AF');
    const { m, f, s } = ctx;
    assert.equal(await f.setModeFromRecipe(AirFryerPresets.custom), true);
    assert.deepEqual([data(m).mode, data(m).recipeId, data(m).recipeName, data(m).recipeType], ['Custom', 11, 'Manual', 3]);
    await poll(ctx, turbo('cooking', { currentTemp: 0 }));
    assert.deepEqual([s.cookStatus, s.currentTemp], [S.COOKING, null]);
    await rejects(ctx, () => f.cookFromPreheat());
    await poll(ctx, turbo('preheatEnd', { preheatSetTime: 240 }));
    await refuses(ctx, 'CS358-AF', () => f.cookFromPreheat());
    assert.equal(await f.cookFromPreheat(), true);
    assert.deepEqual(m.payload, { data: {}, method: 'preheatCook', source: 'APP' });
    assert.equal(s.cookStatus, S.COOKING);
  });
});

// ---------------------------------------------------------------------------

describe('VeSyncDualAirFryer', () => {
  const N = 'CAF-TF101S';
  const D = 'CAF-DC111S-AEU';

  it('reads both chambers', async () => {
    const ctx = make(N);
    const { m, f } = ctx;
    assert.equal(await poll(ctx, dual([item(1, 'cooking'), item(2, 'cookStop', { cookTemp: 160, mode: 'Bake', recipeName: '' })], { syncType: 2, workChamber: 4 })), true);
    assert.deepEqual(m.payload, { data: {}, method: 'getAirfryerMultiStatus', source: 'APP', ...SUB });
    const [a, b] = [f.stateChamber1, f.stateChamber2];
    assert.deepEqual([a.cookStatus, a.cookSetTemp, a.cookTimeRemaining, a.recipe, a.currentTemp], [S.COOKING, 180, 400, 'Air Fry', null]);
    assert.deepEqual([b.cookStatus, b.cookSetTemp, b.cookMode, b.recipe, b.lastUpdateTs], [S.COOK_STOP, 160, 'Bake', null, T0]);
    assert.deepEqual([f.syncChambers, f.workChamber, b.syncChambers, b.workChamber], [true, C.BOTH, true, C.BOTH]);
    assert.equal(f.toJSON().stateChamber2.cookStatus, S.COOK_STOP);
  });

  it('maps every reported status and work chamber', async () => {
    for (const name of [N, 'CAF-TF102S', D]) {
      const ctx = make(name);
      for (const [wire, want] of Object.entries(ctx.f.statusMap)) {
        await poll(ctx, dual([item(1, wire), item(2, wire)]));
        assert.deepEqual([ctx.s.cookStatus, ctx.f.stateChamber2.cookStatus], [want, want]);
      }
    }
    const ctx = make(N);
    for (const [w, want] of [[0, null], [1, 1], [2, 2], [3, 3], [4, 4], [9, null]]) {
      await poll(ctx, dual([], { workChamber: w, syncType: 1 }));
      assert.deepEqual([ctx.f.workChamber, ctx.f.syncChambers], [want, false]);
    }
  });

  it('fills defaults for partial items and idles missing chambers', async () => {
    const ctx = make(N);
    const { f } = ctx;
    await poll(ctx, v2({ statusList: [{ cookStatus: 'cooking', chamber: 2 }] }));
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookSetTime, f.stateChamber2.cookMode, f.workChamber, f.tempUnit], [S.STANDBY, 0, '', null, 'c']);
    await poll(ctx, dual([item(3, 'cooking')], { workChamber: 3 }));
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus], [S.COOKING, S.STANDBY]);
  });

  it('tolerates unknown statuses and chambers', async () => {
    const ctx = make(N);
    const { f, logs } = ctx;
    await poll(ctx, dual([item(1, 'cooking'), item(2, 'cooking')]));
    now += 5;
    await unreadable(ctx, dual([item(1, 'bogus'), item(4, 'cooking'), item(9, 'cooking')], { tempUnit: 'x' }), 'bogus for chamber 1');
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus, f.tempUnit], [S.COOKING, S.STANDBY, 'c']);
    assert.ok(logs.some((l) => l.includes('Unknown chamber 9')));
    // The readable chamber is still updated, in either order.
    await unreadable(ctx, dual([item(1, 'bogus'), item(2, 'cookStop')]), 'chamber 1');
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus], [S.COOKING, S.COOK_STOP]);
    await unreadable(ctx, dual([item(1, 'standby'), item(2, 'bogus')]), 'chamber 2');
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus], [S.STANDBY, S.COOK_STOP]);
    assert.equal(await poll(ctx, dual([item(1, 'cooking'), item(9, 'cooking')])), true);
    assert.equal(f.lastSuccessTs, T0 + 5);
  });

  it('keeps both chambers on failed polls and mirrors connection status', async () => {
    const ctx = make(N);
    const { f } = ctx;
    await poll(ctx, dual([item(1, 'cooking'), item(2, 'cooking')]));
    for (const body of [null, v2({}, 11000000), v2({}), dual([{ chamber: 1 }]), dual([item(1, 'cooking', { cookTemp: null })])]) {
      assert.equal(await poll(ctx, body), false);
    }
    now += 10;
    await poll(ctx, OFFLINE);
    for (const s of [f.stateChamber1, f.stateChamber2]) assert.deepEqual([s.cookStatus, s.connectionStatus, s.lastUpdateTs], [S.COOKING, 'offline', T0 + 10]);
  });

  it('pauses a held chamber while the other is not cooking', async () => {
    const ctx = make(D);
    const { f } = ctx;
    await poll(ctx, dual([item(1, 'cooking'), item(2, 'hold', { currentRemainingTime: 100 })], { syncType: 2 }));
    now += 10;
    assert.equal(f.stateChamber2.cookTimeRemaining, 90);
    await poll(ctx, dual([item(1, 'hold', { currentRemainingTime: 100 }), item(2, 'cookStop')], { syncType: 2 }));
    now += 10;
    assert.deepEqual([f.state.lastTimestamp, f.state.cookTimeRemaining], [null, 100]);
  });

  it('sends startMultiCook per chamber', async () => {
    const { m, f } = make(N);
    const cfg = (chamber: number) => ({ chamber, cookSetTime: 600, cookTemp: 200, mode: 'AirFry', recipeId: 14, recipeName: 'Air Fry', recipeType: 3 });
    assert.equal(await f.setMode(600, 390, { tempUnit: 'f', chamber: 2 }), true);
    assert.deepEqual(m.payload, { method: 'startMultiCook', source: 'APP', ...SUB, data: { accountId: 'sample_id', cookConfigs: [cfg(2)], readyStart: true, syncType: 0, tempUnit: 'c', workChamber: 2 } });
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus, f.stateChamber2.recipe], [null, S.READY, 'Air Fry']);
    assert.equal(await f.setMode(600, 200, { chamber: C.BOTH, readyStart: false }), true);
    assert.deepEqual([data(m).cookConfigs, data(m).syncType, data(m).workChamber], [[cfg(1), cfg(2)], 2, 4]);
    assert.deepEqual([f.syncChambers, f.state.cookStatus, f.stateChamber2.cookStatus], [true, S.COOKING, S.COOKING]);
    assert.equal(await f.setMode(600, 200), true);
    assert.equal(f.syncChambers, false);
  });

  it('ends chambers', async () => {
    const ctx = make(N);
    const { m, f } = ctx;
    await poll(ctx, dual([item(1, 'cooking'), item(2, 'cooking')], { syncType: 2, workChamber: 4 }));
    await refuses(ctx, N, () => f.end(C.BOTH));
    assert.equal(await f.end(2), true);
    assert.deepEqual(m.payload, { data: { chamber: 2 }, method: 'endCook', source: 'APP', ...SUB });
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus, f.syncChambers, f.workChamber], [S.COOKING, S.STANDBY, true, 4]);
    assert.equal(await f.end(C.BOTH), true);
    assert.deepEqual([f.state.cookStatus, f.syncChambers, f.workChamber], [S.STANDBY, false, null]);

    await f.setMode(600, 200, { chamber: C.WHOLE });
    assert.equal(f.workChamber, C.WHOLE);
    assert.equal(await f.end(), true);
    assert.deepEqual(data(m), { chamber: 3 });
    assert.equal(f.workChamber, null);
    await f.setMode(600, 200, { chamber: C.WHOLE });
    await f.setMode(600, 200);
    assert.equal(f.workChamber, null);
  });

  it('pauses and resumes on the DC111S', async () => {
    const ctx = make(D);
    const { m, f } = ctx;
    await f.setMode(600, 180, { chamber: C.BOTH, readyStart: false });
    now += 60;
    await refuses(ctx, D, () => f.stop());
    assert.equal(await f.stop(), true);
    assert.deepEqual(m.payload, { data: { chamber: 1 }, method: 'pauseWork', source: 'APP', ...SUB });
    assert.deepEqual([f.state.cookStatus, f.state.cookLastTime, f.stateChamber2.cookStatus], [S.COOK_STOP, 540, S.COOKING]);
    await refuses(ctx, D, () => f.resume());
    assert.equal(await f.resume(C.BOTH), true);
    assert.deepEqual(m.payload, { data: { chamber: 4 }, method: 'resumeWork', source: 'APP', ...SUB });
    assert.deepEqual([f.state.cookStatus, f.state.cookTimeRemaining], [S.COOKING, 540]);
    assert.equal(await f.stop(C.BOTH), true);
    assert.deepEqual([f.state.cookStatus, f.stateChamber2.cookStatus], [S.COOK_STOP, S.COOK_STOP]);
    assert.equal(await f.resume(), true);

    await f.setMode(600, 180);
    assert.equal(await f.stop(), true);
    assert.equal(await f.resume(), true);
    assert.equal(f.state.cookStatus, S.READY);

    (f as any).features = [...f.features, 'whole_chamber'];
    await rejects(ctx, () => f.stop(C.WHOLE));
  });

  it('setChamberModes in sync, off and match', async () => {
    const { m, f } = make(D);
    const a = recipeOf(f, 'airfry', { cookTime: 180, targetTemp: 180 });
    const b = recipeOf(f, 'bake', { cookTime: 300, targetTemp: 160 });
    assert.equal(await f.setChamberModes(a, b), true);
    assert.deepEqual(data(m), { accountId: 'sample_id', readyStart: true, syncType: 2, tempUnit: 'c', workChamber: 4, cookConfigs: [
      { chamber: 1, cookSetTime: 180, cookTemp: 180, mode: 'AirFry', recipeId: 14, recipeName: 'Air Fry', recipeType: 3, shakeTime: 0 },
      { chamber: 2, cookSetTime: 300, cookTemp: 160, mode: 'Bake', recipeId: 9, recipeName: 'Bake', recipeType: 3, shakeTime: 0 }] });
    assert.deepEqual([f.state.cookStatus, f.state.cookTimeRemaining, f.state.totalTimeRemaining, f.syncChambers], [S.READY, 180, 300, true]);

    assert.equal(await f.setChamberModes(a, b, { readyStart: false }), true);
    assert.equal(data(m).readyStart, false);
    assert.deepEqual([f.state.cookStatus, f.state.cookTimeRemaining, f.state.totalTimeRemaining, f.stateChamber2.cookStatus], [S.HOLD, 120, 300, S.COOKING]);

    assert.equal(await f.setChamberModes(a, b, { syncType: SYNC.OFF, readyStart: false }), true);
    assert.deepEqual([data(m).syncType, f.syncChambers, f.state.cookStatus, f.state.totalLastTime], [0, false, S.COOKING, null]);

    assert.equal(await f.setChamberModes(b, null, { syncType: SYNC.MATCH }), true);
    assert.deepEqual(data(m).cookConfigs.map((c: Json) => [c.chamber, c.mode]), [[1, 'Bake'], [2, 'Bake']]);
    assert.deepEqual([data(m).syncType, data(m).readyStart, f.syncChambers], [1, true, false]);
  });

  it('setChamberModes refuses invalid combinations', async () => {
    const ctx = make(D);
    const { m, f } = ctx;
    const a = recipeOf(f);
    const bad = recipeOf(f, 'airfry', { targetTemp: 900 });
    const badId = recipeOf(f, 'airfry', { recipeId: 'x' });
    await rejects(ctx, () => f.setChamberModes(a));
    await rejects(ctx, () => f.setChamberModes(a, null, { syncType: SYNC.OFF }));
    await rejects(ctx, () => f.setChamberModes(a, a, { syncType: SYNC.MATCH }));
    for (const syncType of [3, -1, null, '2']) await rejects(ctx, () => f.setChamberModes(a, a, { syncType: syncType as any }));
    await rejects(ctx, () => f.setChamberModes(a, a, { readyStart: null as any }));
    await rejects(ctx, () => f.setChamberModes(a, { syncType: SYNC.MATCH } as any));
    await rejects(ctx, () => f.setChamberModes(bad, a));
    await rejects(ctx, () => f.setChamberModes(a, bad));
    await rejects(ctx, () => f.setChamberModes(badId, a));
    await rejects(ctx, () => f.setChamberModes(a, badId));
    for (const opts of [{ sync_type: SYNC.OFF }, { ready_start: false }, { chamber: C.BOTH }, { tempUnit: 'c' }]) {
      await rejects(ctx, () => f.setChamberModes(a, a, opts as any), JSON.stringify(opts));
    }
    const { cookMode, ...bare } = a;
    await rejects(ctx, () => f.setChamberModes(bare as any, a));
    await rejects(ctx, () => f.setChamberModes(a, { ...bare, cook_mode: cookMode } as any));
    m.reply(v2({}, 11914000));
    assert.equal(await f.setChamberModes(a, a), false);
    assert.equal(f.lastResponse?.name, 'BYPASS_SYNC_FINISH_FAIL_1');
    assert.deepEqual([f.syncChambers, f.state.cookStatus], [false, null]);
  });

  it('quitSync clears sync', async () => {
    const ctx = make(D);
    const { m, f } = ctx;
    await f.setMode(600, 180, { chamber: C.BOTH });
    await refuses(ctx, D, () => f.quitSync());
    assert.equal(await f.quitSync(), true);
    assert.deepEqual(m.payload, { data: {}, method: 'quitSyncFinish', source: 'APP', ...SUB });
    assert.equal(f.syncChambers, false);
  });
});
