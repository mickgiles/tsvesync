import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AirFryerChamber, AirFryerCookStatus } from '../../src/core/const';
import { isNil } from '../../src/core/util';
import {
  FAMILIES, build, caseId, caseRunner, commandNamed, envelope, freezeClock, loaded, modelsOf, prepare, ready, run,
  type KnownIssues, type Model, type Rig,
} from '../helpers/devices';

// Known bugs, run as todo. Keys: `<check> <className> <model> [<detail>]`; `*` and `{a,b}` allowed. Delete when fixed.
const KNOWN_ISSUES: KnownIssues = {};

const check = caseRunner(KNOWN_ISSUES);
freezeClock();

interface Control {
  method: string;
  /** Valid arguments, used when the model has no recorded sample. */
  args?: (dev: any) => any[];
  /** Put the device in a state where the command applies. */
  setup?: (dev: any) => void;
  /** The command takes model-specific arguments, so recorded samples are not reused. */
  custom?: boolean;
  /** Reads resolve with nothing; success means this state field was filled. */
  fills?: string;
  /** No driver of the family has this method. */
  mayBeAbsent?: boolean;
}

const ctl = (method: string, ...args: any[]): Control => ({ method, args: () => args });
const first = (list: readonly any[] | undefined, fallback: any) => (list && list.length ? list[0] : fallback);
const recipe = (dev: any) => dev.getModeRecipe();
const cookIn = (chamber: number): Control => ({
  method: 'setMode', custom: true,
  args: (dev) => [recipe(dev).cookTime, recipe(dev).targetTemp, { chamber, readyStart: false }],
});

const TIMER: Control[] = [ctl('setTimer', 600)];

const CONTROLS: Record<string, Record<string, Control[]>> = {
  purifier: {
    display: [ctl('toggleDisplay', false)],
    childLock: [ctl('toggleChildLock', true)],
    nightlight: [{ method: 'setNightlightMode', args: (d) => [first(d.nightlightModes, 'on')] }],
    lightDetection: [ctl('toggleLightDetection', true)],
    autoPreference: [{ method: 'setAutoPreference', args: (d) => [first(d.autoPreferences, 'default')] }],
    autoModeType: [{ method: 'setAutoModeType', args: (d) => [first(d.autoModeTypes, 'odorShieldQuiet')] }],
    resetFilter: [ctl('resetFilter')],
    buzzer: [ctl('toggleBuzzer', true)],
    autoClean: [ctl('toggleAutoClean', true)],
    aqiLight: [ctl('setAqiLightMode', 'dim')],
    healthProtect: [ctl('setHealthProtectProfile', 'focused_care'), ctl('toggleAdaptiveStart', false), ctl('toggleDynamicManual', false), ctl('toggleDynamicSleep', false)],
    quietPeriod: [ctl('toggleQuietPeriod', true)],
    quietPeriodMode: [ctl('setQuietPeriodMode', 'customized'), ctl('setQuietPeriodTimes', 75600, 25200)],
  },
  humidifier: {
    display: [ctl('toggleDisplay', false)],
    childLock: [ctl('toggleChildLock', true)],
    autoStop: [ctl('toggleAutomaticStop', true)],
    warmMist: [{ method: 'setWarmLevel', args: (d) => [d.warmMistLevels[d.warmMistLevels.length - 1] ?? 1] }],
    nightlight: [ctl('toggleNightlight', true)],
    nightlightBrightness: [ctl('setNightlightBrightness', 40)],
    rgbNightlight: [ctl('setRgbNightlight', true, 60, 255, 0, 0)],
    dryingMode: [ctl('toggleDryingMode', false)],
  },
  dehumidifier: {
    display: [ctl('toggleDisplay', false)],
    childLock: [ctl('toggleChildLock', true)],
  },
  fan: {
    display: [ctl('toggleDisplay', false)],
    childLock: [{ method: 'toggleChildLock', args: () => [true], mayBeAbsent: true }],
    oscillation: [ctl('toggleOscillation', false)],
    oscillationRange: [ctl('setVerticalOscillationRange', { top: 60, bottom: 10 }), ctl('setHorizontalOscillationRange', { left: 30, right: 120 })],
    verticalOscillation: [ctl('toggleVerticalOscillation', false)],
    horizontalOscillation: [ctl('toggleHorizontalOscillation', false)],
    mute: [ctl('toggleMute', false)],
  },
  bulb: {
    brightness: [ctl('setBrightness', 40), { ...ctl('setLevel', 40), custom: true }],
    colorTemp: [ctl('setColorTemp', 40)],
    color: [ctl('setHsv', 120, 50, 80), ctl('setRgb', 10, 120, 240)],
  },
  outlet: {
    nightlight: [{ method: 'setNightlightState', args: (d) => [first(d.nightlightModes, 'on')] }],
    energyHistory: [{ method: 'getWeeklyEnergy', fills: 'weeklyHistory' }],
  },
  switch: {
    brightness: [ctl('setBrightness', 40)],
    indicatorLight: [ctl('toggleIndicatorLight', false)],
    backlightColor: [ctl('setBacklightStatus', true, 255, 0, 0), ctl('setBacklightColor', 10, 120, 240)],
  },
  thermostat: {
    lock: [ctl('toggleLock', true, 1234)],
    eco: [{ method: 'setEcoType', args: (d) => [first(d.ecoTypes, 1)] }],
    fanMode: [{ method: 'setFanMode', args: (d) => [first(d.fanModes, 1)] }],
  },
  fryer: {
    cookFromPreheat: [{ method: 'cookFromPreheat', setup: (d) => { d.state.cookStatus = AirFryerCookStatus.PREHEAT_END; } }],
    resumable: [
      { method: 'stop', setup: (d) => { d.state.cookStatus = AirFryerCookStatus.COOKING; } },
      { method: 'resume', setup: (d) => { d.state.cookStatus = AirFryerCookStatus.COOK_STOP; } },
    ],
    dualChamber: [cookIn(AirFryerChamber.CHAMBER_2)],
    wholeChamber: [cookIn(AirFryerChamber.WHOLE)],
    chamberModes: [{ method: 'setChamberModes', args: (d) => [recipe(d), { ...recipe(d), cookTime: recipe(d).cookTime + 300 }] }],
  },
};

/** Sensor capability -> state fields that carry its reading. */
const SENSORS: Record<string, string[]> = {
  airQuality: ['airQualityLevel'],
  filterLife: ['filterLife'],
  carbonFilterLife: ['carbonFilterLife'],
  pm25: ['pm25'], pm1: ['pm1'], pm10: ['pm10'], voc: ['voc'], co2: ['co2'], no2: ['no2'],
  humidity: ['humidity'],
  temperature: ['temperature', 'temperatureCelsius'],
  energy: ['power', 'voltage'],
  currentTemp: ['currentTemp'],
};

/** Capabilities that are neither a command nor a sensor. */
const OTHER: Record<string, (rig: Rig, on: boolean) => Promise<void>> = {
  // Fryers without preheat ignore `preheatTime` instead of refusing the cook.
  preheat: async ({ m, dev }, on) => {
    const r = recipe(dev);
    assert.equal(await dev.setMode(r.cookTime, r.targetTemp, { preheatTime: 300, readyStart: false }), true);
    assert.equal(m.calls.length, 1);
    assert.equal(dev.state.isInPreheatMode, on, `cook status ${dev.state.cookStatus}`);
  },
};

const UNGATED = 'the flag follows pyvesync\'s feature list, but pyvesync sends this command on every model of the class and the contract traces pin that';

/**
 * Intentional exceptions, keyed `<model or className> <capability>`.
 * For a false control flag, the command is still sent upstream-style. For a true sensor flag, no reading is expected.
 */
const EXCEPTIONS: Record<string, string> = {
  'Core200S autoPreference': 'Core 200S lists auto preferences but has no auto mode (docs/divergences/purifier-core.md)',
  'EL551S autoPreference': 'Everest Air has Default and ECO, not the listed preferences (docs/divergences/purifier-core.md)',
  'VeSyncAirBypass resetFilter': `${UNGATED} (docs/divergences/purifier-core.md)`,
  'VeSyncAirBaseV2 resetFilter': UNGATED,
  'VeSyncAirSprout resetFilter': UNGATED,
  'VeSyncAirSprout lightDetection': UNGATED,
  'LUH-A602S-WUS autoStop': 'the LUH-A602S always stops at its target and has no such setting (docs/divergences/humidifier-classic.md)',
  'VeSyncTowerFan timer': 'real tower fans reject the timer requests pyvesync sends (docs/divergences/fan.md)',
};
const exceptionKey = (m: Model, cap: string): string | undefined =>
  [`${m.model} ${cap}`, `${m.className} ${cap}`].find((k) => k in EXCEPTIONS);

const controlsFor = (family: string, cap: string): Control[] | undefined => (cap === 'timer' ? TIMER : CONTROLS[family]?.[cap]);

async function manual(model: Model, c: Control): Promise<Rig> {
  const rig = await loaded(model);
  if (c.method === 'setTimer') rig.m.answer(envelope(model, model.protocol === 'v2' ? { id: 1 } : { timerID: '1' }));
  c.setup?.(rig.dev);
  return rig;
}

async function works(model: Model, c: Control): Promise<void> {
  const cmd = c.custom ? undefined : commandNamed(model, c.method);
  const prep = cmd && (await prepare(cmd));
  let rig: Rig;
  let result: unknown;
  if (cmd && prep) {
    rig = await ready(cmd, prep);
    result = await run(rig, cmd, prep.sample);
  } else {
    rig = await manual(model, c);
    assert.equal(typeof rig.dev[c.method], 'function', `${c.method} is missing`);
    result = await rig.dev[c.method](...(c.args?.(rig.dev) ?? []));
  }
  if (c.fills) assert.ok(!isNil(rig.dev.state[c.fills]), `${c.method} left ${c.fills} empty`);
  else assert.equal(result, true, `${c.method} returned ${String(result)}`);
  assert.ok(rig.m.calls.length > 0, `${c.method} sent no request`);
}

async function refuses(model: Model, c: Control): Promise<void> {
  const rig = await manual(model, c);
  if (c.mayBeAbsent && typeof rig.dev[c.method] !== 'function') return;
  assert.equal(typeof rig.dev[c.method], 'function', `${c.method} is missing`);
  const result = await rig.dev[c.method](...(c.args?.(rig.dev) ?? []));
  assert.deepEqual(rig.m.calls.map((x) => x.body?.payload?.method ?? x.path), [], `${c.method} sent a request`);
  if (c.fills) assert.ok(isNil(rig.dev.state[c.fills]));
  else assert.equal(result, false, `${c.method} returned ${String(result)}`);
}

const used = new Set<string>();

for (const family of FAMILIES) {
  describe(`capabilities: ${family}`, () => {
    for (const model of modelsOf(family)) {
      const caps: Record<string, boolean> = build(model).dev.capabilities;

      check(caseId('known', model), `${model.model}: every capability is covered`, () => {
        const unknown = Object.keys(caps).filter((k) => !controlsFor(family, k) && !SENSORS[k] && !OTHER[k]);
        assert.deepEqual(unknown, []);
      });

      for (const [cap, on] of Object.entries(caps)) {
        const id = caseId('cap', model, cap);
        const controls = controlsFor(family, cap);
        const excused = exceptionKey(model, cap);
        if (excused && (controls ? !on : on)) {
          used.add(excused);
          it(`${model.model}: ${cap}=${on}`, { skip: EXCEPTIONS[excused] }, () => undefined);
        } else if (controls) {
          check(id, `${model.model}: ${cap}=${on} ${on ? 'works' : 'is refused'}`, async () => {
            for (const c of controls) await (on ? works(model, c) : refuses(model, c));
          });
        } else if (SENSORS[cap] && on) {
          check(id, `${model.model}: ${cap} has a reading`, async () => {
            const { dev } = await loaded(model);
            for (const f of SENSORS[cap]) {
              assert.ok(!isNil(dev.state[f]), `state.${f} is ${String(dev.state[f])}`);
              assert.ok(Number.isFinite(dev.state[f]), `state.${f} is ${String(dev.state[f])}`);
            }
          });
        } else if (OTHER[cap]) {
          check(id, `${model.model}: ${cap}=${on} matches behavior`, async () => OTHER[cap](await loaded(model), on));
        }
      }
    }
  });
}

describe('capabilities: table', () => {
  check('table', 'every exception is still needed', () => {
    assert.deepEqual(Object.keys(EXCEPTIONS).filter((k) => !used.has(k)), []);
  });
});
