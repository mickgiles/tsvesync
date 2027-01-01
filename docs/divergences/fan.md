# Tower and pedestal fans

Covers `VeSyncTowerFan` (LTF-F422S) and `VeSyncPedestalFan` (LPF-R432S).

## Differences from pyvesync

- **`setFanSpeed()` without an argument.** Both pyvesync classes compute the next level in `new_speed` and
  validate it, then send and store `speed`, which is `None`. The request carries `"manualSpeedLevel": null` and
  `state.fan_level` (and `fan_set_level` on the tower fan) becomes `None`. Here the next level is sent and stored,
  as pyvesync's purifier classes do. Calls with an explicit level send the same request as pyvesync. pyvesync
  PR #694 proposes the same fix.

- **`setFanSpeed()` leaves turbo.** Both pyvesync classes store the new level and leave `state.mode` as it was.
  The Hubitat-VeSync project (level99/Hubitat-VeSync, `ROADMAP.md`) reports for the tower and pedestal fans that
  "A speed change takes the fan out of turbo (confirmed live), so the driver can show `normal` right away." It
  sends the same `setLevel` request. Here an accepted `setFanSpeed()` in turbo mode sets `state.mode` to
  `'normal'`. A refused or invalid call changes nothing. Other modes are left alone, as in pyvesync, because
  there is no confirmed evidence for them. No recorded contract trace changes the speed in turbo mode, though
  the `correct` hook covers one that does.

- **`state.oscillationStatus` on two-axis fans.** pyvesync computes
  `if horizontal and vertical: return horizontal or vertical`. Both values are `DeviceStatus` members, which are
  falsy unless on, so the result is `'on'` when both axes are on and `None` in every other case, and the `or`
  never has an effect. Here the result is `'on'` when either axis is on and otherwise the vertical status, which
  is what the expression gives for plain on/off values. Home Assistant's VeSync integration works around the same
  defect. Tower fans are unaffected.

- **`state.oscillationCoordinates` and `state.oscillationRange`.** pyvesync parses `oscillationCoordinate` and
  `oscillationRange` from the pedestal fan status and declares state for both, but never assigns them. The
  coordinates stay `None` and the range stays all zeros. Here a status read stores both. A missing range keeps
  the previous one. An accepted `setHorizontalOscillationRange()` or `setVerticalOscillationRange()` also
  stores the values it sent for that axis, where pyvesync updates only the on/off status. This affects the
  contract traces that call either method.

- **Settings after tower fan toggles.** `toggleDisplay()`, `toggleOscillation()` and `toggleMute()` write
  `screenSwitch`, `oscillationSwitch` and `muteSwitch`, which a status read reports as `displaySetStatus`,
  `oscillationSetStatus` and `muteSetStatus`. pyvesync updates only the matching `*Status` field, so the setting
  stays stale until the next read. Its purifier classes update `display_set_status` in the same situation, and
  pyvesync PR #692 proposes that for the tower fan display. Here both fields are updated.

## Tower fan timer

`capabilities.timer` and `supportsTimer` are `false` on `VeSyncTowerFan`, because real fans reject the timer
requests pyvesync uses. `getTimer()`, `setTimer()` and `clearTimer()` still send those requests and behave as in
pyvesync, so `synthetic::LTF-F422S::timer` runs unchanged.

Evidence:

- The Hubitat-VeSync project (level99/Hubitat-VeSync) sends the same `setTimer {action, total}` and
  `clearTimer {id}` requests. Its `ROADMAP.md` says: "On an `LTF-F422S-WUS`, VeSync rejects the driver's
  `setTimer` and `clearTimer` requests (inner code -1), so Set Timer and Cancel Timer do nothing, while the
  newer timer read `getTimerV2` answers." Its 2.11 release notes (December 2026, PR #23) list this as a known
  issue. The same project confirmed that `setDisplay` works on that fan.
- Inner code -1 is what this fan answers to a method it does not have. Hubitat-VeSync got it for five other
  unsupported methods, and an LTF-F422S-WUS returned it for the wrong status method in homebridge-tsvesync
  issue #5.
- Nothing shows that the current requests ever worked. pyvesync added them in commit `60e10a0` (April 2025), a
  change across all device families, and has no test or recorded request for them. No other pyvesync class uses
  `setTimer` or `clearTimer`, and neither appears in the list of methods taken from the VeSync app in pyvesync
  issue #242. tsvesync 1.7.0 adopted them without hardware (tsvesync PR #8).
- Related fans point to the V2 timer requests. An app capture from an LPF-R382S pedestal fan shows
  `addTimerV2`, `delTimerV2` and `getTimerV2` (pyvesync issue #630 and PR #634). On the LTF-F362S, which accepts
  the other F422S commands, `getTimer` answered 11030000 (pyvesync PR #673). A Vital 100S, which expects
  `getTimerV2`, answers `getTimer` with the same code (AspireOne/vital-100s `backend/VESYNC.md`).

The direct evidence comes from one US unit. The other regional variants share the driver and are treated alike.

### Reading the countdown

A timer started on the fan or in the VeSync app still shows up. `update()` handles `timerRemain` as pyvesync
does, and `refreshTimer()` then applies that countdown without sending a request:

- A countdown that is within 60 seconds of the known timer advances it and keeps its duration, action and id.
- Any other countdown becomes a new timer whose duration is the time remaining, whose id is 1 and whose action
  is the opposite of the power state.
- A countdown of 0 clears the timer, and so does a timer that has run out.
- A timer changed after the status read is kept. Without a new status read, a running timer is returned as is.

### Requests for an owner to try

The V2 timer requests have not been confirmed on an LTF-F422S. These are the bypassV2 payloads that the Vital
and OasisMist 1000S drivers use. An owner can try them with the fan running:

| Step | Request | Expected result |
| --- | --- | --- |
| 1. Read | `getTimerV2 {}` | `{"timers": []}` while no timer runs |
| 2. Start a one-hour off timer | `addTimerV2 {"startAct": [{"type": "powerSwitch", "num": 0, "act": 0}], "total": 3600}` | Inner code 0 and `{"id": 1}` |
| 3. Check | `getTimerV2 {}` and `getTowerFanStatus {}` | One entry with `id`, `remain`, `total` and `startAct`, and a positive `timerRemain` |
| 4. Cancel | `delTimerV2 {"id": 1}`, with the id from step 2 | Inner code 0, and an empty list afterwards |

`act: 1` would start a timer that turns the fan on, as on the humidifiers. If `addTimerV2` is refused, start a
timer in the VeSync app and read it with `getTimerV2`: its `startAct` shows the shape the fan expects. An app
capture of setting and cancelling a timer is the surest source. Once the requests are confirmed, the driver can
adopt them and offer the timer again.

## Contract tests

`test/contract/fan.test.ts` uses the `correct` hook of the shared contract suite for the traces affected by the
differences above. Each is replayed in full. Only the affected expectations are rewritten: the
`manualSpeedLevel` sent and the state keys named. Everything else is still compared with pyvesync.
`test/devices/fan.test.ts` covers each difference directly.

## Additions

- `state.temperatureCelsius` converts `state.temperature`, which keeps pyvesync's value:
  - Tower fan: the raw reading in tenths of a degree Fahrenheit. A real LTF-F422S reported `780`
    (homebridge-tsvesync issue #5). The `75` in pyvesync's test data was `750` before commit `66a35e1`.
  - Pedestal fan: degrees Fahrenheit, already divided by 10. pyvesync's test data uses the same 75 degree
    default and a `highTemperature` threshold of `806` (80.6 °F, 27 °C). A real LPF-R432S-AEU names the field
    `tempInF` in the device list (pyvesync issue #330).
- `capabilities` reports the controls each model has. `oscillation` means the single `toggleOscillation()`
  control, so it is `false` on the pedestal fan, which reports `horizontalOscillation` and
  `verticalOscillation`. `childLock`, `display` and `mute` are `false` there because no command exists for them,
  although the status reports their values.
- `LTF-F422_WJP` is accepted as an alias of the tower fan, carried over from tsvesync 1.x.

## pyvesync behavior kept on purpose

- `getTimer()` stores the timer in `state.timer` and resolves `null`.
- The tower fan's timer commands send pyvesync's requests. See [Tower fan timer](#tower-fan-timer).
- A status read with `timerRemain` 0, or an empty timer list, leaves the known `state.timer` in place until
  `refreshTimer()` runs. `setTimer()` accepts any finite duration.
- `sleepFallasleepRemain` and `sleepChangeFanLevel` hold on/off/unknown strings.
- `humidity` and `thermalComfort` stay `null`.
- `toggleOscillation()` on the pedestal fan returns `false`, as pyvesync documents.
