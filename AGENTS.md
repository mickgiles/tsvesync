# AGENTS.md

tsvesync is a TypeScript port of [pyvesync](https://github.com/webdjoe/pyvesync). The ported version is in `tools/pyvesync/PIN`. pyvesync is the source of truth for device behavior, payloads and API names. Read `docs/CONTRIBUTING.md` before larger changes.

## Commands

```bash
npm run lint
npm run typecheck
npm test                                  # Full offline suite
npm run test:one -- devices/fan           # Substring of the test path
TRACE='Core300S' npm run test:one -- contract/purifier-core
npm run build && npm run docs:devices     # Regenerate docs/devices.md
npm run sync:pyvesync                     # Regenerate data from pyvesync (Python 3.12+)
```

Run lint, typecheck and tests before finishing. CI also checks that `docs/devices.md` is current.

## Layout

- `src/index.ts`: public exports.
- `src/core/`: client (`manager.ts`), auth, sessions, transport, rate limiting, errors, and the device base class (`base.ts`).
- `src/core/util.ts`: Python-compatible helpers, `clock`, response schemas.
- `src/core/localDevices.ts`: models supported here but not by pyvesync.
- `src/devices/<family>/`: `base.ts` holds the public API, driver files implement it, `index.ts` exports the `drivers` registry.
- `src/cli.ts`: the `tsvesync` command.
- `test/`: `core`, `shared`, `devices`, `contract`, `robustness`. Helpers are in `test/helpers/`.
- `docs/divergences/`: intentional differences from pyvesync.

Do not edit generated files: `dist/`, `src/generated/`, `test/fixtures/pyvesync/`, `test/fixtures/shared/`, `docs/devices.md`.

## Rules

- Check the matching pyvesync code and `docs/divergences/` before changing device behavior.
- Keep pyvesync class names. Convert members from snake_case to camelCase, keep positional parameters in order, and turn keyword-only parameters into a trailing options object.
- Preserve Python semantics with `toInt`, `pyRound`, `truthy` and `isNil`. Use `clock.now()` or `nowSeconds()`, never `Date.now()`.
- Send requests through the helpers on `VeSyncBaseDevice`. Validate responses with schemas.
- Invalid input and refused commands return `false`. Refusals leave state unchanged. Malformed responses are recorded, not thrown. Let `callApi()` errors propagate.
- Unknown values are `null`. Timers are in seconds. Private state fields start with `_`.
- Keep `capabilities` accurate. Do not rename or remove public members or capability keys without a clear reason; `homebridge-tsvesync` depends on them.
- Strict TypeScript. No `any` in `src/` (use `Json` for API data). Use `override`. Add no runtime dependencies.
- Never log secrets. Keep tokens and real identifiers out of fixtures and docs.
- Treat changes to `APP_VERSION`, auth and region routing as client-wide changes in `src/core/`.
- Prefer small, targeted fixes.

## Common tasks

- **New driver**: port the class, register it in the family's `drivers` under its `className`, export it from `src/index.ts`, set capabilities, add tests, regenerate `docs/devices.md`. For purifiers and humidifiers, add the class to `test/helpers/contract-scope.ts`.
- **Model pyvesync lacks**: add it in `src/core/localDevices.ts`. A new entry also needs a fixture in `LOCAL` in `test/helpers/devices.ts`.
- **Failing contract test**: assume the port is wrong. Diverge only for a clear upstream bug or verified hardware behavior. Then adjust expectations with the `correct` hook, add a unit test, and explain it in `docs/divergences/<suite>.md`.
- **New pyvesync release**: update `tools/pyvesync/PIN`, run `npm run sync:pyvesync`, fix failures, drop divergences upstream has fixed, and update the version in `README.md`.

## Tests

Use `node:test` with `MockManager` from `test/helpers/mock.ts`, or `test/core/fake.ts` for the client. Cover success, refusal, invalid input, malformed responses and boundaries. Do not call the live VeSync API or read `.env` files.

## Releases

The version stays in lockstep with `homebridge-tsvesync`. Record user-visible changes in `CHANGELOG.md`.
