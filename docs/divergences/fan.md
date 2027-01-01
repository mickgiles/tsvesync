# Tower and pedestal fans

Covers `VeSyncTowerFan` (LTF-F422S) and `VeSyncPedestalFan` (LPF-R432S).

## Differences from pyvesync

- **`setFanSpeed()` without an argument.** Both pyvesync classes compute the next level in `new_speed` and
  validate it, then send and store `speed`, which is `None`. The request carries `"manualSpeedLevel": null` and
  `state.fan_level` (and `fan_set_level` on the tower fan) becomes `None`. Here the next level is sent and stored,
  as pyvesync's purifier classes do. Calls with an explicit level are unchanged. pyvesync PR #694 proposes the
  same fix.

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
- A status read with `timerRemain` 0, or an empty timer list, leaves the known `state.timer` in place.
  `setTimer()` accepts any finite duration.
- `sleepFallasleepRemain` and `sleepChangeFanLevel` hold on/off/unknown strings.
- `humidity` and `thermalComfort` stay `null`.
- `toggleOscillation()` on the pedestal fan returns `false`, as pyvesync documents.
