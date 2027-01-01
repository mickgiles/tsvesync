import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe } from 'node:test';
import { VeSyncBaseDevice } from '../../src/core/base';
import { DEVICE_MAP, getDeviceConfig, type DeviceMapEntry } from '../../src/core/deviceMap';
import type { Json } from '../../src/core/util';
import { DRIVERS, createDevice } from '../../src/devices';
import { PYVESYNC_VERSION } from '../../src/generated/deviceMap';
import * as api from '../../src/index';
import { CONTRACT_SCOPES, inContractScope, type ContractScope } from '../helpers/contract-scope';
import { MODELS, caseId, caseRunner, familyTraces, type KnownIssues } from '../helpers/devices';
import { MockManager, ROOT, fixture } from '../helpers/mock';

// Known bugs, run as todo. Keys are case ids such as `driver <className> <model>`. Delete when fixed.
const KNOWN_ISSUES: KnownIssues = {};

const check = caseRunner(KNOWN_ISSUES);
const load = createRequire(__filename);
/** Directory of the compiled sources next to this test. */
const COMPILED_SRC = resolve(__dirname, '../../src');


function rawFor(entry: DeviceMapEntry, extra: Json): Json {
  const base = MODELS.find((m) => m.model === entry.setupEntry)?.device
    ?? { cid: 'CID', uuid: 'UUID', deviceName: 'Test', connectionStatus: 'online', deviceStatus: 'on', configModule: entry.configModules[0] ?? 'CM' };
  return { ...base, deviceType: entry.devTypes[0] ?? base.deviceType ?? entry.setupEntry, ...extra };
}

describe('coverage: device map', () => {
  const m = new MockManager();

  check('map unique', 'setup entries are unique', () => {
    const names = DEVICE_MAP.map((e) => e.setupEntry);
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), []);
  });

  check('map unused', 'every registered driver is used by the map', () => {
    const used = new Set(DEVICE_MAP.map((e) => e.className));
    assert.deepEqual(Object.keys(DRIVERS).filter((k) => !used.has(k)), []);
  });

  check('map fixtures', 'fixtures match the device map and the pinned pyvesync version', () => {
    assert.equal(fixture('pyvesync/manifest.json').pyvesyncVersion, PYVESYNC_VERSION);
    assert.deepEqual(MODELS.filter((x) => !x.config).map((x) => x.model), []);
    for (const x of MODELS) assert.equal(x.className, x.config!.className, x.model);
  });

  for (const entry of DEVICE_MAP) {
    const who = { className: entry.className, model: entry.setupEntry };
    check(caseId('driver', who), `${entry.setupEntry}: has a driver and constructs for every variant`, () => {
      const Driver = DRIVERS[entry.className];
      assert.equal(typeof Driver, 'function', `no driver registered as ${entry.className}`);
      assert.ok(entry.devTypes.length + entry.configModules.length > 0, 'entry matches nothing');

      const verify = (raw: Json, label: string) => {
        assert.equal(getDeviceConfig(raw.deviceType, raw.configModule), entry, `${label} resolves to another entry`);
        const dev = createDevice(raw, m);
        assert.ok(dev instanceof VeSyncBaseDevice, `${label} did not construct`);
        assert.ok(dev instanceof Driver, `${label} built ${dev.constructor.name}`);
        assert.equal(dev.config, entry);
        assert.equal(dev.productType, entry.productType);
        assert.ok(dev.state, `${label} has no state`);
        assert.equal(typeof dev.getDetails, 'function');
        JSON.stringify(dev.toJSON(true));
      };
      for (const deviceType of entry.devTypes) verify(rawFor(entry, { deviceType }), deviceType);
      for (const configModule of entry.configModules) {
        verify(rawFor(entry, { configModule }), configModule);
        verify(rawFor(entry, { configModule, deviceType: 'unlisted' }), `${configModule} alone`);
      }
    });
    check(caseId('fixture', who), `${entry.setupEntry}: has a fixture`, () => {
      const f = MODELS.find((x) => x.model === entry.setupEntry);
      assert.ok(f, 'add a fixture for this model');
      assert.ok(f.details, 'fixture has no status body');
      assert.equal(getDeviceConfig(f.device.deviceType, f.device.configModule), entry);
    });
  }
});

// ---- contract coverage ----

const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** Scopes of the contract test files that really call `contractSuite` for their registered family. */
function activeScopes(): ContractScope[] {
  const dir = join(ROOT, 'test/contract');
  const scopes: Record<string, ContractScope> = CONTRACT_SCOPES;
  return readdirSync(dir).filter((f) => f.endsWith('.test.ts')).flatMap((f) => {
    const scope = scopes[f.slice(0, -'.test.ts'.length)];
    if (!scope) return [];
    const src = stripComments(readFileSync(join(dir, f), 'utf8'));
    const call = /^contractSuite\(\s*['"]([^'"]+)['"]/m.exec(src);
    return call?.[1] === scope.family ? [scope] : [];
  });
}

describe('coverage: contract tests', () => {
  const families = Object.keys(fixture('pyvesync/manifest.json').families);
  const scopes = activeScopes();

  check('contract files', 'every registered contract suite exists and runs', () => {
    assert.equal(scopes.length, Object.keys(CONTRACT_SCOPES).length);
  });

  for (const family of families) {
    check(`contract ${family}`, `${family}: every fixture class is exercised`, () => {
      const mine = scopes.filter((s) => s.family === family);
      const covered = new Set<string>();
      const classes = new Set(MODELS.filter((m) => m.family === family).map((m) => m.className));
      for (const t of familyTraces(family)) {
        classes.add(t.className);
        if (mine.some((s) => inContractScope(t, s.only))) covered.add(t.className);
      }
      assert.deepEqual([...classes].filter((c) => !covered.has(c)), []);
    });
  }
});

// ---- public exports ----

describe('coverage: public exports', () => {
  const src = stripComments(readFileSync(join(ROOT, 'src/index.ts'), 'utf8'));
  const decls = [...src.matchAll(/export\s+(type\s+)?(\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g)]
    .map(([, typeOnly, what, from]) => ({ typeOnly: Boolean(typeOnly), what, from }));
  const exported = api as Record<string, unknown>;

  check('exports defined', 'every runtime export has a value', () => {
    const names = Object.keys(exported).filter((k) => k !== '__esModule');
    assert.ok(names.length > 20);
    assert.deepEqual(names.filter((k) => exported[k] === undefined), []);
  });

  check('exports source', 'every export declared in src/index.ts resolves', () => {
    assert.equal(decls.length, (src.match(/^export\b/gm) ?? []).length, 'unrecognized export statement in src/index.ts');
    const owner = new Map<string, string>();
    const claim = (name: string, from: string, value: unknown) => {
      assert.notEqual(value, undefined, `${name} is not exported by ${from}`);
      assert.ok(name in exported, `${name} from ${from} is missing`);
      assert.equal(exported[name], value, `${name} from ${from} is shadowed by ${owner.get(name) ?? 'another export'}`);
      owner.set(name, from);
    };
    for (const { typeOnly, what, from } of decls) {
      const target = resolve(ROOT, 'src', from);
      const file = [`${target}.ts`, join(target, 'index.ts')].find((f) => existsSync(f));
      assert.ok(file, `${from} does not exist`);
      const names = what.startsWith('{')
        ? what.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
          const [orig, alias = orig] = x.replace(/^type\s+/, '').split(/\s+as\s+/);
          return { orig, alias, type: typeOnly || /^type\s/.test(x) };
        })
        : [];
      for (const n of names.filter((x) => x.type)) {
        const text = readFileSync(file, 'utf8');
        assert.match(text, new RegExp(`export\\s+(?:declare\\s+)?(?:abstract\\s+)?(?:interface|type|class|enum|const)\\s+${n.orig}\\b|export\\s+(?:type\\s*)?\\{[^}]*\\b${n.orig}\\b|export\\s+\\*`), `${n.orig} is not exported by ${from}`);
      }
      if (typeOnly) continue;
      const mod = load(resolve(COMPILED_SRC, from));
      if (what === '*') {
        for (const k of Object.keys(mod)) if (k !== '__esModule' && k !== 'default') claim(k, from, mod[k]);
      } else if (what.startsWith('*')) {
        assert.ok(exported[what.split(/\s+/).pop()!], `${what} from ${from} is missing`);
      } else {
        for (const n of names.filter((x) => !x.type)) claim(n.alias, from, mod[n.orig]);
      }
    }
  });
});
