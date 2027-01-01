# Contributing to tsvesync

tsvesync is a port of [pyvesync](https://github.com/webdjoe/pyvesync). pyvesync is the reference for device behavior, request formats and API names. Before changing how a device behaves, look at what pyvesync does.

## Setup

You need Node.js 22.12 or later. Regenerating data from pyvesync also needs Python 3.12 or later, or `uv`.

```bash
npm install
npm run lint
npm run typecheck
npm test
npm run build
npm run docs:devices -- --check
```

CI runs lint, build, tests and the docs check on Node.js 22, 24 and 26.

To run part of the suite, pass a substring of the test path. Extra arguments go to `node --test`.

```bash
npm run test:one -- devices/fan
npm run test:one -- contract/purifier
TRACE='Core300S::setMode' npm run test:one -- contract/purifier-core
npm run test:one -- devices/fan --experimental-test-coverage
```

All tests run offline. Do not add tests that call the live API.

## Architecture

```text
src/
  index.ts            Public exports
  cli.ts              The `tsvesync` command
  generated/          Device map, error codes and enums generated from pyvesync
  core/               Client, transport, errors, device base class, helpers
  devices/
    index.ts          Driver registry and createDevice()
    <family>/         One directory per device family
test/                 Unit, contract and robustness tests
tools/                pyvesync sync, docs generation, test runner
docs/                 Guides, generated device list, divergences
```

### Core

| File | Contents |
| --- | --- |
| `manager.ts` | `VeSync`: login, re-login, `callApi()`, discovery, polling |
| `auth.ts` | Login flow, cross-region handling, two-factor authentication |
| `session.ts` | Session parsing and `FileSessionStore` |
| `transport.ts` | `fetch` transport and the response checks that raise errors |
| `limiter.ts` | Request spacing, concurrency, backoff and daily quota |
| `errors.ts` | Error classes and API error code lookup |
| `container.ts` | `DeviceContainer` |
| `deviceMap.ts`, `localDevices.ts` | Model lookup and models added by tsvesync |
| `base.ts` | `VeSyncBaseDevice`, `DeviceState` and request helpers for drivers |
| `util.ts` | Python-compatible conversions, clock, response schemas |
| `const.ts`, `colors.ts`, `timer.ts`, `logger.ts`, `types.ts` | Constants, color math, timers, logging, option types |

### How a device is built

1. `VeSync.getDevices()` fetches the device list.
2. `createDevice()` in `src/devices/index.ts` normalizes each entry and calls `getDeviceConfig()`.
3. `getDeviceConfig()` looks in `DEVICE_MAP` for a matching `configModule`, then an exact `deviceType`, then the model family. For a type with at least three dash-separated parts, the family is everything before the last dash.
4. The entry's `className` selects a constructor from the merged `drivers` registries.

`DEVICE_MAP` combines `src/generated/deviceMap.ts` with `src/core/localDevices.ts` and is frozen.

### Device families

Each directory in `src/devices` holds:

- `base.ts`: the family's state class and abstract device class. Together they are the public API. Commands default to returning `this.unsupported(...)`.
- One or more driver files with the concrete classes.
- Response schemas, usually in a `*models.ts` file.
- `index.ts`: exports `drivers`, a map from `className` to constructor.

The dehumidifier keeps all of this in one file, `src/devices/dehumidifier/index.ts`, which is a good first read.

Drivers talk to the API only through `this.manager.callApi()`, normally by way of the helpers on `VeSyncBaseDevice`.

### Driver helpers

| Helper | Use |
| --- | --- |
| `callBypassV2(method, data?, opts?)` | Send a bypassV2 request and get the raw response. |
| `commandV2(name, method, data?, opts?)` | Send a bypassV2 command and get a boolean. |
| `bypassV2Model(name, resp, schema)` | Validate the inner result of a bypassV2 response. |
| `callBypassV1()`, `commandV1()`, `bypassV1Model()` | The same for bypassV1. |
| `requestBody(keys)` | Build a custom body from client and device fields. |
| `processResponse(name, resp)` | Record the outcome and return the response only on success. |
| `parse(name, schema, data)`, `markInvalid(name)` | Validate data, or record a bad response. |
| `invalid(message)`, `unsupported(name)` | Log and return `false`. |
| `validTimerArgs(duration, action?)` | Refuse timer arguments that cannot be sent. |
| `implements(method)` | Whether a driver overrides a base method. |

`update()` decides success from `lastResponse`, so every status read must go through `processResponse()` or one of the helpers built on it. `bypassV2Result()` and `bypassV1Result()` treat a missing result as invalid. Use `processResponse()` where pyvesync only checks for success.

### Response schemas

Schemas in `src/core/util.ts` mirror pyvesync's response models. `parseModel()` returns `null` when a required field is missing or has the wrong type.

```typescript
import { nullable, opt, req, type Schema } from '../../core/util';

export const ExampleStatus: Schema = {
  powerSwitch: 'int',                 // Required.
  humidity: opt('int'),               // Optional, defaults to null.
  level: opt('int', 0),               // Optional with a default.
  mode: nullable('str'),              // Required, may be null.
  brightness: req('int', 'brightNess'), // Read from a different wire key.
  config: opt({ display: 'bool' }),   // Nested object.
  timers: opt([{ id: 'int' }], []),   // List of objects.
};
```

Field types are `int`, `float`, `str`, `bool`, `dict`, `list` and `any`.

## Conventions

### Porting from pyvesync

- Keep pyvesync's class names and hierarchy.
- Convert method and attribute names from snake_case to camelCase: `set_fan_speed` becomes `setFanSpeed`.
- Python properties become getters. Enums are the generated `as const` objects.
- Keep positional parameters in the same order. Keyword-only parameters become one trailing options object.
- Leave out members marked `@deprecated`.
- `None` becomes `null`.

Contract tests depend on these rules, so a renamed member or reordered parameter fails them.

### Python semantics

| Python | TypeScript |
| --- | --- |
| `int(x)` | `toInt(x)` or `Math.trunc(x)` |
| `float(x)` | `toFloat(x)` |
| `round(x)` | `pyRound(x)`, which rounds ties to even |
| `bool(x)`, `if x:` | `truthy(x)` when `x` can be a list or dict |
| `x or y` | `x \|\| y` for numbers and strings. `??` differs when `x` is `0` or `''`. |
| `x is None` | `isNil(x)` |
| `k in d` | `hasKey(d, k)` |
| `time.time()` | `clock.now()` or `nowSeconds()` |

Never call `Date.now()` in a driver. Tests replace `clock.now`.

### Driver behavior

- Invalid input returns `false` without sending a request. Check that numbers are finite.
- A refused command returns `false` and leaves state unchanged, apart from connection status.
- An accepted command normally updates the affected state right away.
- If the cloud's status is known to trail commands, override `statusLagSeconds` so that consumers can wait it out.
- A malformed response is recorded as invalid and does not throw.
- Errors thrown by `callApi()` propagate. Do not catch them in drivers.
- Unknown readings are `null`.
- Timer durations are in seconds.
- Private state fields start with `_`, which keeps them out of `toJSON()`.
- Log through `this.log`. Never log tokens or credentials.

### Capabilities

`capabilities` tells consumers which controls and sensors a device really has. A control is `true` only if the driver implements it for that model, and a sensor only if the model reports it. Override the getter in a driver when the base class gets it wrong. Keep existing keys, because consumers depend on them. Purifier sensors are listed per model in `src/devices/purifier/core-capabilities.ts`.

### Style

- Strict TypeScript. `any` is not allowed in `src/`. Use `Json` for raw API data.
- Mark overriding members with `override`.
- Prefix unused parameters with `_`.
- Document public members with short doc comments, including units and ranges.
- Do not add runtime dependencies.

## Adding a model or driver

### A model pyvesync supports

1. [Sync with the pyvesync release](#syncing-with-pyvesync) that added it. A new model code for an existing driver needs nothing more.
2. For a new driver class, port it into the family's directory. Extend the same parent pyvesync uses.
3. Add any new public commands and state fields to the family's `base.ts`.
4. Register the class in the family's `drivers` and export it from `src/index.ts`.
5. Set its capabilities.
6. If the family's contract tests are split, add the class name to one `only` list in `test/helpers/contract-scope.ts`.
7. Add unit tests in `test/devices/`.
8. Regenerate the device list with `npm run build && npm run docs:devices`.

### A model pyvesync does not support

Consider contributing it to pyvesync first. To support it only here:

- For another code of an existing model, add it to `LOCAL_OVERRIDES` in `src/core/localDevices.ts`, keyed by `setupEntry`. Regional variants that differ only after the last dash already match.
- For a new model, add a full entry to `LOCAL_DEVICE_MAP` in the same file. `setupEntry`, `devTypes` and `configModules` must be unique, and `features` and modes must use known values.
- Add a fixture for a new model to `LOCAL` in `test/helpers/devices.ts`, with a status response and one example call per command. The robustness tests require it.

Local models have no contract tests, so cover them thoroughly with unit tests and say in a comment where the request formats come from. When pyvesync adds the same model, remove the local entry.

### Writing a driver

This sketch shows the usual shape of a driver in `src/devices/purifier/`:

```typescript
import { statusFromBool, statusFromInt } from '../../core/const';
import { opt, type Schema } from '../../core/util';
import { VeSyncPurifier } from './base';

const STATUS: Schema = { powerSwitch: 'int', workMode: 'str', childLockSwitch: opt('int') };

export class VeSyncAirExample extends VeSyncPurifier {
  async getDetails(): Promise<void> {
    const r = this.bypassV2Model('getDetails', await this.callBypassV2('getPurifierStatus'), STATUS);
    if (!r) return;
    this.state.deviceStatus = statusFromInt(r.powerSwitch);
    this.state.mode = r.workMode;
    this.state.childLock = r.childLockSwitch === null ? null : r.childLockSwitch === 1;
  }

  async toggleSwitch(toggle?: boolean | null): Promise<boolean> {
    const on = toggle ?? !this.isOn;
    if (!(await this.commandV2('toggleSwitch', 'setSwitch', { powerSwitch: Number(on), switchIdx: 0 }))) return false;
    this.state.deviceStatus = statusFromBool(on);
    return true;
  }

  override async setMode(mode: string | number): Promise<boolean> {
    if (typeof mode !== 'string' || !this.modes.includes(mode)) return this.invalid(`Invalid mode ${mode}`);
    if (!(await this.commandV2('setMode', 'setPurifierMode', { workMode: mode }))) return false;
    this.state.mode = mode;
    return true;
  }
}
```

Register it in the family's `index.ts`, or in the `drivers-*.ts` file that `index.ts` merges for purifiers and humidifiers:

```typescript
import type { DriverRegistry } from '../../core/base';
import { VeSyncTowerFan, VeSyncPedestalFan } from './drivers';

export const drivers: DriverRegistry = { VeSyncTowerFan, VeSyncPedestalFan };
```

Every registered class must be used by a device map entry.

### Adding a family

A new product type also needs a `ProductType` and map interface in `src/core/deviceMap.ts`, a registry import in `src/devices/index.ts`, a collection in `src/core/container.ts`, exports in `src/index.ts` and a heading in `tools/gen-docs.mjs`. For a pyvesync family, add it to `tools/pyvesync/families.py`, `synthetic.py` and `status_variants.py` as well. The generators stop with an error while `device_map.py` has a family they do not know. Several tests list the known families and will point out what else to update.

## Tests

Tests use `node:test` and `node:assert/strict`.

| Directory | Contents |
| --- | --- |
| `test/core` | Client, auth, sessions, rate limiting and CLI, using the fake API in `fake.ts` |
| `test/shared` | Shared helpers, compared with values from pyvesync in `test/fixtures/shared/golden.json`, and replays of recorded client behavior from `core.json` |
| `test/devices` | Unit tests per driver group |
| `test/contract` | Replays of recorded pyvesync behavior |
| `test/robustness` | Checks run against every model |
| `test/helpers` | Mock manager and test harnesses |
| `test/fixtures` | Generated fixtures and an anonymized capture from a real account |

### Unit tests

`MockManager` in `test/helpers/mock.ts` records requests and serves canned responses. `v2()` and `v1()` build response envelopes. Queued replies are used first, then `fallback`.

```typescript
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { VeSyncDehumidifier } from '../../src/devices/dehumidifier';
import { MockManager, v2 } from '../helpers/mock';

it('sets the target humidity', async () => {
  const m = new MockManager();
  const dev = m.device<VeSyncDehumidifier>('LDH-H251S-WUS');

  m.reply(v2({ powerSwitch: 1, targetHumidity: 40 }));
  assert.equal(await dev.update(), true);

  assert.equal(await dev.setHumidity(50), true);
  assert.deepEqual(m.payload.data, { targetHumidity: 50 });
  assert.equal(dev.state.targetHumidity, 50);

  m.reply(v2({}, 11000000)); // The device refuses.
  assert.equal(await dev.setHumidity(60), false);
  assert.equal(dev.state.targetHumidity, 50);

  m.calls = [];
  assert.equal(await dev.setHumidity(99), false);
  assert.equal(m.calls.length, 0);
});
```

For each command, cover success, refusal, invalid input and boundary values. Also cover malformed status responses and each capability. `test/fixtures/pyvesync/devices.json` has a sample status for every pyvesync model.

### Robustness tests

The suites in `test/robustness` run over every model and check that:

- status reads survive malformed and partial responses;
- refused commands keep state, invalid input does not reach the API, and transport errors propagate;
- each capability matches what the driver does;
- `refreshTimer()` behaves consistently;
- every model has a driver and a fixture, and every contract trace is run;
- responses captured from a real account still parse.

A new capability key must be described in `test/robustness/capabilities.test.ts`. Each suite has a `KNOWN_ISSUES` table for open bugs, which run as todo. Remove the entry when you fix the bug.

## Contract tests

`tools/pyvesync/record_traces.py` records what pyvesync does, both in its own test suite and in generated scenarios for every model. A trace is one device instance and a sequence of steps. Each step holds the method, its arguments, the requests sent, the responses received, the result and the state that changed.

`contractSuite()` in `test/helpers/contract.ts` replays each trace against the TypeScript driver. It freezes the clock, serves the recorded responses and compares:

- the device attributes and initial state;
- the number of requests and their path, method, headers and body;
- the return value, except for `update()` and `getDetails()`;
- every recorded state key after each step.

If pyvesync raised a `VeSync*` error, the driver must throw too. If it raised a Python error such as `KeyError`, the driver may instead resolve with a falsy value. Extra state keys that pyvesync does not have are allowed.

Each file in `test/contract` calls `contractSuite()` once at the top level and is registered in `CONTRACT_SCOPES` in `test/helpers/contract-scope.ts`. `test/contract/coverage.test.ts` fails if a trace is run by no suite or by more than one.

```typescript
import { contractSuite } from '../helpers/contract';
import { CONTRACT_SCOPES } from '../helpers/contract-scope';

contractSuite('purifier', { only: CONTRACT_SCOPES['purifier-ext'].only });
```

pyvesync's fixtures usually hold a single status per model. The generated `synthetic::<model>::statusVariants::<n>` traces add further status reads with other valid values: different modes and levels, each flag on and off, a running countdown, and a device that is off. Related fields get different values, so a driver that reads the wrong one fails.

A failing trace is a porting bug until shown otherwise. Fix the driver first.

### Corrections

When tsvesync intentionally behaves differently, adjust the expectations in the suite. Never edit the fixtures.

| Option | Use |
| --- | --- |
| `correct(trace)` | Rewrite one trace's expectations. This is the usual choice. |
| `adjustCall(call, trace, step)` | Rewrite each recorded request, for example a path. |
| `ignore` | Exclude a state or attribute key everywhere, with a reason. |
| `skip` | Skip traces whose id matches a pattern, with a reason. |

`correct` receives the recorded trace and returns:

- `null` if the trace is unaffected;
- `{ reason, trace: fixed }` to replay a modified copy. The test name gets an `[adjusted: reason]` suffix;
- `{ reason, trace: null }` to skip the trace when it cannot be rewritten.

Add `strict: true` to require exact numbers and exact error handling for that trace.

This simplified version of `test/contract/switch.test.ts` expects invalid colors to be refused:

```typescript
import { isValidRgb, type Json } from '../../src/core/util';
import { contractSuite, type Correction } from '../helpers/contract';

function invalidColor(step: Json): boolean {
  const rgb: unknown[] = step.method === 'setBacklightColor' ? step.args
    : step.method === 'setBacklightStatus' ? step.args.slice(1) : [];
  return rgb.length === 3 && !isValidRgb(rgb[0], rgb[1], rgb[2]);
}

function correct(trace: Json): Correction | null {
  if (!trace.steps.some(invalidColor)) return null;
  const reason = 'Out-of-range colors are refused (docs/divergences/switch.md)';
  const fixed = structuredClone(trace);
  let diverged = false;
  for (const step of fixed.steps as Json[]) {
    if (invalidColor(step)) {
      diverged ||= Object.keys(step.state ?? {}).length > 0;
      Object.assign(step, { calls: [], result: false, state: {} });
    } else if (diverged) {
      return { reason, trace: null }; // A later step may depend on the changed state.
    }
  }
  return { reason, trace: fixed };
}

contractSuite('switch', { correct });
```

Guidelines:

- Change only the affected expectations. Copy the trace with `structuredClone()`.
- `step.state` holds only the keys that changed. If a corrected value differs from pyvesync's, carry it through later steps until something overwrites it.
- Select traces by their content where you can, so the correction survives regenerated fixtures.
- Put the path of the divergence note in `reason`.

`rewriteTrace(reason, edit)` builds a `correct` hook from a function that edits a copy in place and applies it only when something changed. `atTime(now, fn)` freezes the clock for building expected timers, and `sameValue(a, b)` compares serialized values. `test/contract/humidifier-modern.test.ts` is a compact example of carrying state forward.

### Client traces

`tools/pyvesync/gen_core_golden.py` drives pyvesync's `VeSync` client through login, cross-region, two-factor, device trust, discovery, polling, firmware and re-login scenarios. `test/shared/core-golden.test.ts` replays them and compares requests, results, errors and client state. It also checks that every public member of the pyvesync client has a counterpart or is listed as not ported. `TRACE=<regex>` filters these traces too.

Differences described in [docs/divergences/core.md](divergences/core.md) are handled in that file: `adjustCommon()` for those that apply everywhere and `CORRECTIONS` for single traces.

## Recording a divergence

Diverge from pyvesync only for a clear upstream bug, for behavior confirmed on real hardware, or for an addition that consumers need. Consider reporting the bug upstream.

1. Add an entry to the matching file in `docs/divergences/`. The file name matches the contract suite, such as `purifier-core.md`. Client behavior goes in `core.md` and behavior shared by all devices in `shared.md`.
2. Say what pyvesync does, what tsvesync does, and why. Cite evidence such as upstream source, docs, issues or captures.
3. Name the affected contract traces and the unit test that covers the new behavior.
4. Adjust the contract suite and add that unit test.
5. Leave a short comment in the driver at the point of divergence.
6. If you created a new file, add it to [docs/divergences/README.md](divergences/README.md).

A typical entry:

```markdown
- **`toggleSwitch()` without an argument.** pyvesync computes
  `toggle = self.state.device_status == DeviceStatus.ON`, which re-sends the current state.
  Here the call flips the power state, as the base class documents. Calls with an explicit
  value are unchanged.
```

Most files group entries into differences, contract test handling, additions, and surprising pyvesync behavior that was kept on purpose.

## Syncing with pyvesync

```bash
echo 3.8.0 > tools/pyvesync/PIN
npm run sync:pyvesync
git diff --stat
npm test
```

This regenerates `src/generated/`, `test/fixtures/pyvesync/` and `test/fixtures/shared/`. Then:

1. Read the upstream changes between the two versions, especially in `auth.py` and `vesync.py`. The generated traces cover only the flows they script.
2. Update constants in `src/core/const.ts` and any changed behavior.
3. Port new drivers and methods.
4. Revisit each divergence. If upstream fixed the bug, remove the workaround, its correction and its note.
5. Regenerate `docs/devices.md` and update the version in `README.md`.

If a new upstream method needs specific test arguments, add them to `specific_calls()` in `tools/pyvesync/synthetic.py`. New status fields are varied in `tools/pyvesync/status_variants.py`, and new client flows get a scenario in `tools/pyvesync/gen_core_golden.py`. The weekly drift workflow opens an issue that links to the upstream comparison. See [tools/pyvesync/README.md](../tools/pyvesync/README.md).

## Pull requests

- Keep each change focused and explain why it is needed.
- Include tests.
- Update the README, `docs/devices.md` and divergence notes when behavior changes.
- Describe user-visible changes so they can go into `CHANGELOG.md`.
- Remove tokens, email addresses and device identifiers from any captured data.
