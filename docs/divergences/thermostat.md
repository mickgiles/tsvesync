# Thermostats

Covers `VeSyncAuraThermostat` (LTM-A401S-WUS). pyvesync has no tests for this driver. All requests are unchanged.

## Differences from pyvesync

- **`getConfiguration()` works.** Each entry in `reminderList` and `alarmList` has a `code` that identifies the
  reminder or alarm (100 to 151). pyvesync's response check searches the whole body for non-zero `code` values
  and treats these as API errors, so `state.configuration` stays `None` whenever either list has an entry. Here
  those two lists are left out of the error check. Errors in the response envelope are handled as before.

- **`state.isRunning` before the first status read.** pyvesync computes `work_status != OFF`, which is `True`
  while `work_status` is `None`. Here it is `false` while `workStatus` is `null`.

- **`state.isHeating` during emergency heating.** pyvesync counts only `HEATING`, so with `EM_HEATING`
  `is_running` is `True` while `is_heating` and `is_cooling` are both `False`. The Aura manual describes the
  matching mode, Auxiliary Heat, as one that "warms up the room faster". Here `isHeating` is `true` for both.
  `state.workStatus` still tells them apart.

- **Unknown work and fan modes.** `ThermostatWorkModes` and `ThermostatFanModes` are the only thermostat enums
  in pyvesync that raise `ValueError` for an unknown value. The exception escapes `get_details()` and can leave
  the state half updated. Here an unknown `workMode` or `fanMode` is stored as reported, like every other
  thermostat code, and unknown entries in `supportMode` are left out of `supportedWorkModes`.

- **State after accepted commands.** pyvesync leaves thermostat state unchanged after every command, unlike its
  fan, purifier, humidifier, outlet, switch and bulb drivers. Here an accepted command updates the field it sets: `workMode`, `fanMode`, `ecoType`,
  `lockStatus`, `heatToTemp` and `coolToTemp`. Two related fields follow, so that the state stays consistent:
  - `setHeatToTemp()` and `setCoolToTemp()` send `holdStatus: 1`, so `scheduleOrHold` moves from `ON_SCHEDULE`
    to `ON_HOLD`. Other values are left alone.
  - Turning off sets `workStatus` to `OFF`, because the manual says Off "turns off heating and cooling". A
    change to any other mode clears `workStatus` to `null`, since only the device knows whether it will run.

  `setTempPoint()` and `cancelHold()` change no state, because their effect on the reported fields is not
  known. `holdEndTime` and `fanStatus` also wait for the next read, which replaces all of these values.

- **Fractional setpoints.** pyvesync reads `heatToTemp` and `coolToTemp` as integers, truncating 20.5 to 20,
  although its setters accept floats and the device steps by 0.5 °C. Here fractions are kept.

- **Arguments and invalid input.** `setFanMode()` and `setEcoType()` take plain numbers; pyvesync raises
  `AttributeError` unless given an enum member. A non-numeric PIN string raises `ValueError` in pyvesync and a
  fractional PIN is sent as `"12.5"`; both return `false` here. A setpoint that is not a finite number also
  returns `false`.

## Contract tests

Every recorded trace starts before the first status read, so `isRunning` affects all of them.
`test/contract/thermostat.test.ts` uses the `correct` hook of the shared contract suite to replay each one in
full with only the affected state expectations rewritten. Requests, results and all other state are still
compared with pyvesync. The `workStatus` changes affect `synthetic::LTM-A401S-WUS::setMode`, `::shortcuts`,
`::errors` and `::statusVariants::1`, which also covers emergency heating. No recorded trace sets a setpoint
while on schedule.
`test/devices/thermostat.test.ts` covers each difference directly.

## Additions

- `state.temperatureCelsius`, `state.heatToTempCelsius` and `state.coolToTempCelsius` convert from
  `state.temperatureUnit`. They are `null` while the value or the unit is unknown.
- `setTempPointCelsius()`, `setHeatToTempCelsius()` and `setCoolToTempCelsius()` convert to the device unit,
  round to the nearest 1 °F or 0.5 °C, and call the matching setter. Values outside the range return `false`.
  If no status has been read yet, they read it first to learn the unit.
- `temperatureRangeCelsius` is `{ min, max }` for those setters.
- `temperatureStep` is that increment in the device unit: 1 in Fahrenheit, 0.5 in Celsius.
- `setFanCirculate()` is an alias of `setFanCiruclate()`.
- `capabilities` reports `lock`, `eco` and `fanMode`.

### Source of the limits

pyvesync defines no setpoint limits. The range and increments come from the specifications in the
[Levoit Aura user manual](https://files.vesync.com/desc/LEVOIT_AURA_THERMOSTAT_USER_MANUAL.pdf): 32–99 °F in
steps of 1 °F and 0–37 °C in steps of 0.5 °C. Before the unit is known, the Fahrenheit limits are used.

The `safetyTempLow` and `safetyTempHigh` fields in pyvesync's sample status are not used. The manual describes
them as a user-chosen range for alerts (default 35–105 °F), which extends past what can be set.

The only available sample status is in Fahrenheit. That the API reports and accepts values in Celsius when
`tempUnit` is `c` is assumed from the field's presence.

## pyvesync behavior kept on purpose

- `setTempPoint()`, `setHeatToTemp()` and `setCoolToTemp()` send any finite number without range checks.
- `state.deviceStatus` keeps the value from the device list.
- `batteryLevel` and `filterLife` stay `null`.
