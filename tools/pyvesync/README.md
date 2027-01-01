# pyvesync sync tools

These scripts generate tsvesync's static data and contract-test fixtures from [pyvesync](https://github.com/webdjoe/pyvesync).

## Usage

```bash
tools/pyvesync/sync.sh                 # regenerate from the version in PIN
tools/pyvesync/sync.sh 3.8.0           # regenerate from another tag, branch or commit
PYVESYNC_SRC=../pyvesync tools/pyvesync/sync.sh   # use a local checkout
```

`sync.sh` clones pyvesync into a temporary directory, creates a virtualenv with Python 3.12 or newer
(using `uv` when available, or `$PYTHON`), installs the dependencies, and runs the generators.
Output is deterministic: the clock is fixed, `TZ=UTC` and `PYTHONHASHSEED=0` are set.

To move to a new release, write its tag to `PIN`, run `sync.sh`, read the upstream changes, then run `npm test`.

## Files

| File | Purpose |
| --- | --- |
| `PIN` | pyvesync version the checked-in output was generated from. |
| `families.py` | The known `device_map` families. Every generator fails when upstream has a family or entry missing here. |
| `gen_static.py` | Writes `src/generated/*.ts` (device map, error codes, enums). |
| `gen_shared_golden.py` | Writes `test/fixtures/shared/golden.json`, expected values for the shared helper tests. |
| `gen_core_golden.py` | Writes `test/fixtures/shared/core.json`, traces of login and client behavior. Add scenarios in `build()`. |
| `record_traces.py` | Writes `test/fixtures/pyvesync/`. |
| `trace_core.py` | Instruments pyvesync and serializes calls and state. |
| `driver.py` | Runs devices against canned responses and replays every trace to verify it. |
| `synthetic.py` | Builds `devices.json` and the synthetic traces. Add argument choices for new methods here. |
| `status_variants.py` | Builds the `statusVariants` traces. Add new status fields here. |
| `drift_summary.py` | Markdown summary of regenerated changes, used by `.github/workflows/pyvesync-drift.yml`. |

Run the recorder directly with a Python that has pyvesync's dependencies and pytest installed:

```bash
python tools/pyvesync/record_traces.py <pyvesync checkout> <tsvesync root> [-v] [--only recorded|synthetic] [-k EXPR]
```

## Fixtures

- `manifest.json`: pyvesync version, commit, and trace and step counts per family.
- `devices.json`: for every device map entry, a device-list item, a `get_details` response and a generic success response.
- `<family>.json`: one trace per line. Each trace is one device instance: its initial state, capabilities, and the
  sequence of method calls with the API requests made, responses received, results and state changes.

Traces come from two sources:

- **Recorded** from pyvesync's own test suite, with ids like `test_fans::TestFans::test_details[...]`.
  Tests that patch internals, touch private members, pass unserializable values, or do not replay identically are
  skipped and summarized at the end of the run (`-v` lists them all).
- **Synthetic**, with ids like `synthetic::<setupEntry>::<label>`. Every entry gets traces for `getDetails`, each
  supported command with valid and invalid arguments, `timer`, `shortcuts` (argument-less commands), `unsupported`,
  `errors`, `whileOff` and one or two `statusVariants::<n>`. Synthetic traces set `"raises": true`, so responses
  pass through pyvesync's transport-level error checks.

Status variants read further statuses derived from the upstream fixture, with other valid modes, levels, readings
and flags. Each flag follows its own on/off pattern across the reads. A variant that makes pyvesync log a warning
is dropped and reported.

Identical traces are kept once. `traceId`, `terminalId` and `mobileId` are replaced with placeholders, and
timestamps are unix seconds. The replay harness is `test/helpers/contract.ts`.

## Client traces

`test/fixtures/shared/core.json` holds one trace per line. Each drives a `VeSync` client through a scripted HTTP
session, so requests pass through the real `async_call_api`. Steps record requests, responses, the result or error,
and the client state that changed. Defaults are omitted: `method` is `post`, `status` is 200, and request fields
shared by every call to an endpoint live in `bodyTemplates`. The machine-specific terminal id is replaced with a
fixed one and `traceId` keeps only its shape.

`test/shared/core-golden.test.ts` replays the traces and adjusts them for documented divergences. A warning about
unscripted or unused responses means a scenario no longer matches upstream behavior.

## Drift check

`.github/workflows/pyvesync-drift.yml` runs weekly and on demand. It regenerates from the latest pyvesync release
and opens or updates a GitHub issue when the output differs or regeneration fails. The issue links to the upstream
comparison and asks for a manual review of `auth.py` and `vesync.py`. The workflow never commits.
