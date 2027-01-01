# Core, Vital, Everest Air, Sprout Air and 131 purifiers

Covers `VeSyncAirBypass`, `VeSyncAirBaseV2`, `VeSyncAirSprout`, `VeSyncAir131` and `VeSyncAirRH131`.

## V2 timers

`VeSyncAirBaseV2` (Vital 100S, Vital 200S, Everest Air) and `VeSyncAirSprout` send the V2 timer requests that the
VeSync app uses. pyvesync 3.7.0's `docs/development/timers.md` says its own requests for these models differ from
the app captures and will be corrected. Its `set_timer()` also raises `MissingField` after a successful request,
because it looks for `id` at the top level of the response.

| Method | pyvesync 3.7.0 | tsvesync |
| --- | --- | --- |
| `getTimer` | `getTimer {}`, reads `action` and marks the device on | `getTimerV2 {}`, reads `startAct[0].act` and leaves power state alone |
| `setTimer` | `addTimerV2 {enabled, startAct, tmgEvt: {clkSec}, type, subDeviceNo, repeat}` | `addTimerV2 {startAct: [{type: 'powerSwitch', num: 0, act: 0}], total}` |
| `clearTimer` | `delTimerV2 {id, subDeviceNo: 0}`, or `false` when no timer is known | `delTimerV2 {id}`, using id 1 when no timer is known |

The behavior matches pyvesync's own `VeSyncAirTimerV2`:

- `setTimer` stores the id the response returns, or 1 when there is none. It accepts only the `'off'` action and
  returns `false` for any other, where pyvesync's `VeSyncAirBaseV2` silently ignores the action.
- `setTimer` and `clearTimer` send one request without reading the timer list first.

A status read still handles `timerRemain` as pyvesync's `VeSyncAirBaseV2` does.

`test/contract/purifier-core.test.ts` uses the `correct` hook of the shared contract suite for
`synthetic::LAP-V102S::timer`, `synthetic::LAP-V201S::timer`, `synthetic::EL551S::timer` and
`synthetic::LAP-B851S-WUS::timer`. Each trace is replayed in full. Only the timer steps are rewritten to the
behavior above: the requests, the outcome of `setTimer` and the affected state. The recorded timer list is
translated into the V2 shape. `test/devices/purifier-core.test.ts` covers the replacement directly.

## Other differences

- **Manual level on `VeSyncAirBaseV2` and `VeSyncAirSprout`.** pyvesync's `set_mode('manual')` sends level 1
  whenever `fan_level` is 0, discarding the remembered `fan_set_level`, and otherwise passes `fan_set_level` on
  unchecked, so a value outside `fan_levels` makes the call fail. Real Vital purifiers report a running level of
  0 in idle auto and 255 (stored as 0) while off, next to a valid `manualSpeedLevel` (homebridge-tsvesync issue
  #11). Here `setMode('manual')` sends `state.fanSetLevel` whenever it is one of `fanLevels`, and the lowest
  level otherwise. pyvesync PR #623 made the same correction for `VeSyncAirVitalPet` only, and tsvesync 1.x
  also resumed the remembered level. No recorded contract trace is affected.
- **Manual level on `VeSyncAirBypass`.** pyvesync sends `fan_level or 1`, so any other level outside
  `fan_levels` makes `set_mode('manual')` fail. Here every level outside `fanLevels` falls back to the lowest
  level, as 0 already did. Valid levels are sent unchanged. No recorded contract trace is affected.
- **`state.fanSetLevel` on `VeSyncAirBypass`.** pyvesync fills it with `result.levelNew or 0`. `levelNew` is a
  field of the LV-PUR131S status. Core purifiers report only `level`: none of about 50 Core responses collected
  from upstream issues and logs has `levelNew`, among them pyvesync issues #133, #380, #521 and #632, and
  neither do the three Core units in `test/fixtures/live/account.json` or pyvesync's own Core fixtures. So in
  pyvesync the field is 0 after every status read, even right after `set_fan_speed()` stored a level there. Here
  `state.fanSetLevel` falls back to `level` when `levelNew` is absent or 0, which matches what pyvesync does on
  the LV-PUR131S and LV-RH131S. A nonzero `levelNew` is still used. Every Core contract trace with a successful
  status read is rewritten through the `correct` hook, changing only this state key. The `statusVariants` traces
  add `levelNew` and run unchanged.
- **Power state after Core timer commands.** pyvesync's `VeSyncAirBypass` sets `device_status` to on after
  `get_timer()`, `set_timer()` and `clear_timer()`, although these requests only read, add or delete a
  countdown. Arming a timer on a purifier that is off then showed it as on. Here `state.deviceStatus` is left
  alone, as in pyvesync's newer `VeSyncAirTimerV2`. The requests are unchanged. No recorded contract trace is
  affected, because every recorded Core timer command runs on a purifier that is already on.
- **Sprout Air filter life.** pyvesync's `PurifierSproutResult` has no filter field and its test fixture omits
  one. Responses from a real LAP-B851S-WEU posted in pyvesync PR #332 include `filterLifePercent` (72, and 61 a
  month later), the field every other V2 purifier uses. Here it is stored in `state.filterLife` and
  `capabilities.filterLife` is `true`. A missing or unreadable value gives `null`. No recorded contract trace
  carries the field, though the Sprout Air correction below would cover one. `test/helpers/devices.ts` adds it
  to the fixture for the robustness tests.
- **Sprout Air night light.** pyvesync's model reads `nightlight`, while its own test fixture and the real
  responses in pyvesync PR #332 send `nightLight`, so `nightlight_status` and `nightlight_brightness` always
  stay `None`. Here `nightLight` fills `state.nightlightStatus` and `state.nightlightBrightness`. A missing or
  malformed value is ignored and the rest of the status is still applied. Every Sprout Air contract trace with
  a successful status read is rewritten through the `correct` hook, changing only these state keys.
- **Sprout Air fan levels and modes.** pyvesync's device map gives `VeSyncAirSprout` fan levels 1-3 and the modes
  `sleep`, `manual` and `auto`. That support came from pyvesync PR #332, which includes no command captures. The
  Levoit manual for the LAP-B851S-WNA says "Cycle through fan speeds: 1 (low) to 4 (high), and AU (Auto Mode)" and
  maps the four air quality bands to auto speeds 1-4. The tuct/levoit project also lists four speeds with only
  Manual and Auto. The only sleep feature in the manual is Baby Sleep Mode, a preset with night light and white
  noise, and the real responses in PR #332 report it in a separate `babySleepSwitch` field while `workMode` is
  `auto`. Here `fanLevels` is `[1, 2, 3, 4]` and `modes` is `['manual', 'auto']`. `setFanSpeed(4)` is sent,
  `setFanSpeed()` without an argument steps from 3 to 4, `setMode('manual')` resumes a remembered level 4, and
  `setSleepMode()` and `setMode('sleep')` return `false` without a request. `device.config` still holds
  pyvesync's lists. Every Sprout Air contract trace is rewritten through the `correct` hook to expect these two
  lists. The sleep steps in `test_methods[air_purifiers.LAP-B851S-WUS.['set_sleep_mode']0]`,
  `synthetic::LAP-B851S-WUS::setMode` and `synthetic::LAP-B851S-WUS::shortcuts` are expected to be refused, and
  `setFanSpeed(4)` in `synthetic::LAP-B851S-WUS::setFanSpeed` is expected to succeed.
- **Invalid input returns `false`.** A non-string mode passed to `setMode` or `setNightlightMode` raises
  `AttributeError` in pyvesync. Here it returns `false` without a request.
- **Malformed status is recorded as a bad response.** An LV-PUR131S status with missing fields, an unknown
  `screenStatus`, or an unknown Core `night_light` value raises in pyvesync. Here `getDetails` resolves and records
  an invalid response, so `update()` returns `false`. The resulting state is the same as in pyvesync.

`test/devices/purifier-core.test.ts` covers these differences.

## Additions

- `state.temperatureCelsius` converts `state.temperature` from Fahrenheit. Upstream does not name the Sprout Air
  unit, but its test value 791 (79.1 after dividing by 10) is only plausible as Fahrenheit, and pyvesync documents
  the same encoding as Fahrenheit on humidifiers. When the device reports no temperature, `state.temperature` is 0
  as in pyvesync and `state.temperatureCelsius` is `null`.
- `capabilities` lists the sensors and controls each model really has. `nightlight` is `false` on Sprout Air
  because there is no command to control its light, although its state is read. `autoPreference` is `false` on
  Core 200S because it has no auto mode, and on Everest Air (EL551S). The EverestAir manuals offer "default Auto
  Mode or ECO Auto Mode" and tuct/levoit lists Default and Eco with no room size, while pyvesync applies the Vital
  list (`default`, `efficient`, `quiet`). pyvesync PR #687 notes that the Everest Air request was never captured.
  `autoPreferences` and `setAutoPreference()` on Everest Air behave as in pyvesync, so no contract trace is
  affected. `resetFilter` follows pyvesync's `reset_filter` feature flag.
- `capabilities.lightDetection` is `true` on the Vital 100S (LAP-V102S), although pyvesync's feature list leaves
  out `light_detect` for it. pyvesync first added the light detection commands for this model (commit `8921e4a`,
  June 2023). In pyvesync issue #181 the owner who supplied the captures described the feature and confirmed that
  the command worked. The flag arrived with the 3.0 refactor and was given to the Vital 200S and Everest Air
  only. Real units report the setting enabled in pyvesync issue #344 (US) and homebridge-tsvesync issue #11 (EU),
  and tuct/levoit exposes a Light Detect switch for this model. The control matters because a Vital 100S refuses
  `setDisplay` with 11017000 while light detection is on, and accepts it again once that is off (pyvesync PR
  #351; AspireOne/vital-100s `backend/VESYNC.md`, tested on a LAP-V102S-WEU). `supportsLightDetection` and
  `features` keep pyvesync's value, and `toggleLightDetection()` and `toggleDisplay()` send the same requests,
  so no contract trace is affected.
- `reportsFanSetLevel` tells consumers whether a status read reports the level chosen for manual mode
  separately from the running level. It is `true` on `VeSyncAirBaseV2` and its subclasses, which read
  `manualSpeedLevel` into `state.fanSetLevel` and `fanSpeedLevel` into `state.fanLevel`. It is `false` on the
  Core and 131 purifiers, where both fields hold the same level.
- `statusLagSeconds` is `200` on `VeSyncAirBypass` and all its subclasses, which covers the Core series, and `0`
  on the LV-PUR131S and LV-RH131S. It tells consumers how long a status read can lag behind a command. The VeSync
  cloud answers `getPurifierStatus` from a copy that a command does not refresh: Home Assistant issue #192578
  measured a refresh every 180.8 s on a Vital 100S, and Home Assistant PR #183012 skips polls for 200 s after a
  command, tested on a Vital 200S and a Core 200S. On a US Core 200S and Core 300S, child lock changes took
  between 13 and 186 s to appear, with refreshes about 188 s apart. Home Assistant issue #155633 describes the
  same delay on a Core 200S, and pyvesync PR #569 saw about 2 minutes on a Core 400S. The same value applies to
  Everest Air and Sprout Air, which share the driver. For that long after a local timer change, `refreshTimer()`
  asks for the timer list instead of trusting the countdown in the status. On the Core 300S, `getTimer` showed a
  new timer after 2 s while `timer_remain` in the status still read 0.
