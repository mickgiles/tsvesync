# Bulbs

Covers `VeSyncBulbESL100`, `VeSyncBulbESL100CW`, `VeSyncBulbESL100MC` and `VeSyncBulbValcenoA19MC` (XYD0001).
Request shapes for valid commands match pyvesync, except for XYD0001 color commands.

## Contract traces

`test/contract/bulb.test.ts` finds the traces affected by the fixes below and corrects their expectations through
the `correct` hook of the shared contract suite. Each one is replayed in full, so its unaffected steps are still
checked. A trace is skipped only when a later step depends on state that has diverged and cannot be rewritten.

| Trace | Fix involved |
| ----- | ------------ |
| `synthetic::ESL100MC::setHsv` | Color comparison |
| `synthetic::ESL100MC::setRgb` | Color comparison, invalid RGB |
| `synthetic::ESL100MC::setStatus` | Color comparison, invalid RGB |
| `synthetic::ESL100MC::errors` | Power state from `action` |
| `synthetic::ESL100::timer` | ESL100 timer reading |
| `synthetic::XYD0001::errors` | Rejected toggle, hue rounding |
| `synthetic::XYD0001::setHsv`, `::setRgb`, `::setStatus` and the upstream `set_hsv` test | HSV value in `brightness` |
| Every other XYD0001 trace that reads a hue | Hue rounding |

## ESL100MC

- **Colors are compared by value.** pyvesync's `Color` is a dataclass whose only field is an `InitVar`, so any two
  colors compare equal. Once a color was known and the bulb was on, every `set_rgb`, `set_hsv` and `set_status`
  color change returned `True` without sending anything. Here the red, green and blue values are compared.
- **Redundant commands also require the same color mode.** pyvesync skips a brightness command when the value
  matches `state.brightness`, even in color mode. Color commands always send brightness 100, so `set_white_mode()`
  usually did nothing after a poll. In the same way, re-selecting the last color after switching to white was
  skipped. A command now counts as redundant only when the bulb is already in the target mode.
- **Invalid RGB returns `false`.** With an out-of-range channel, pyvesync sends a full-brightness white command,
  returns `True` and leaves `state.color_mode` stale. pyvesync's own migration notes (`docs/pyvesync3.md`,
  "Input Validation") say `set_rgb(300, 0, -50)` should return `False`, which is what happens here.
- **Power state is read from `action`.** pyvesync requires `action` in the status response and never uses it, so
  changes made elsewhere were not seen. `on` and `off` are now applied to `state.deviceStatus`. Other values are
  ignored.

## ESL100

- **`getTimer` reads the timer.** A real ESL100 answers `timer/getTimers` with a single `counterTimer` object
  in `timers`, and with `null` when no timer is set. This is visible in `pyvesync.log`, committed upstream in
  `a81423a` (April 2025). pyvesync's response model allows that single object and its reader is written for it,
  but the reader first returns unless `timers` is a list, and then checks whether the whole list is a timer
  item. It therefore never stores a timer, and the same log shows it reporting "No timers found". Here a single
  object is read as a one-item list and the first item is used, as on every other device. Lists and the
  `counterTime` shape of the ESL100CW and ESWD16 are accepted too. A single object that carries both keys is
  read as `counterTimer`, the only single-object shape in pyvesync's model. `synthetic::ESL100::timer` uses a
  list. The captured shape is covered in `test/devices/bulb.test.ts`.
- **The redundant-brightness check uses the current level.** pyvesync compares the request with
  `self.supports_brightness`, a boolean. Setting brightness to 1 while the bulb was on was therefore always
  skipped. The request is now compared with `state.brightness`, as pyvesync 2 and the other bulbs do.
- **Fractional brightness is truncated.** pyvesync raises `InvalidFieldValue`. Truncation matches the other bulbs.

## XYD0001

- **Color commands send the HSV value in `brightness`.** `setHsv`, `setRgb` and `setStatus` with a full color
  put the value in the `brightness` field and leave `value` empty. pyvesync 3 does the opposite. Responses are
  still read from `value`. The author of the upstream driver, who tested it on the bulb, noted in pyvesync PR
  #138 that "color value is actually set by the brightness parameter when color_mode = hsv", and in PR #151
  (commit `d998567`) fixed `set_hsv` "because the API expectes the `Value` paramter in the `brightness` field,
  but then it send the status back of `Value` in the actual `Value` field". pyvesync 2 kept that fix. The
  pyvesync 3 refactor (`bf8f9fb`) moved the level back to `value` under the unchanged comment "the api expects
  the hsv Value in the brightness parameter". The maintainer asked for a test of `set_hsv` in issue #284 and
  released without one. A later documentation pass (`cec4c0e`) reworded the comment to match the code. In
  `setStatus`, `colorValue` takes precedence over `brightness`, as in pyvesync 2 and 3. Covered in
  `test/devices/bulb.test.ts`.
- **A rejected toggle keeps the prior power state.** pyvesync sets `state.device_status` to `off` whenever
  `toggle_switch` fails, so a failed `turn_off` looked successful. This is left over from older code that marked
  the bulb offline and off on any error.
- **Hue is rounded to the nearest degree when read.** The bulb takes hue on a 0-10000 scale, and encoding
  truncates: 200 is sent as 5555, which decodes to 199.98. pyvesync 2 kept that fractional value. pyvesync 3
  still rounds it to two decimals and then lets `HSV` truncate it to 199, so 280 of the 361 hues read back one
  degree low, including the 222 of pyvesync's own fixture. Rounding recovers every hue that was sent. Requests
  are unchanged, and hues outside 0-360 are still rejected. Covered in `test/devices/bulb.test.ts`.
- **Malformed status responses do not throw.** pyvesync lets `MissingField` and `InvalidFieldValue` escape. Here
  the response is recorded as invalid, prior state is kept, and commands return `false`.
- `_check_color_state` is not ported. pyvesync reaches it only with invalid HSV values, and both of its outcomes
  make `set_status` return `False`.

## General

- A single timer object is accepted on the ESL100CW as well, because both bulbs share the parser. pyvesync
  ignores it there. No contract trace is affected.
- A non-finite or non-numeric timer duration returns `false` without a request.
- A non-numeric timer id or duration in a response is recorded as an invalid response. pyvesync raises `ValueError`.
- Numeric strings are accepted for brightness and color temperature, as in pyvesync, but are stored as numbers.
  Booleans are rejected.

## Additions

- `setLevel(brightness)` dims a bulb without changing its color mode. It defaults to `setBrightness`. On the
  ESL100MC in color mode, where `setBrightness` forces white, it rescales the current color through its HSV value
  and remembers the original color so repeated changes do not drift. The level in effect is then
  `state.hsv.value`; `state.brightness` keeps pyvesync's meaning. The XYD0001 keeps the default because its
  `brightness` command does not change mode and also sets the color value.
- `level` on `VeSyncBulb` reports the value `setLevel` controls: `state.hsv.value` on the ESL100MC in color
  mode and `state.brightness` everywhere else. It is `null` when unknown.
- `capabilities` reports `timer`, `brightness`, `colorTemp` and `color`.

## Kept from pyvesync

- `getTimer` stores the timer in `state.timer` and resolves `null`.
- On the XYD0001, `setColorHue`, `setColorSaturation`, `setColorValue` and `setColorMode('color')` always return
  `false`. pyvesync 3 deliberately requires all three HSV values. `state.colorMode` holds the raw value, which is
  `hsv` on real bulbs although `state.colorModes` lists `color`.
