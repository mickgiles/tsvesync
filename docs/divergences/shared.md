# Shared behavior

- **Non-finite numbers are refused.** `setTimer`, `setAutoPreference` and the pedestal fan's oscillation range
  setters return `false` without a request when given `NaN`, `Infinity` or a value of the wrong type. pyvesync
  would pass such values on, and JSON would turn them into `null`. Finite values and string actions are handled as
  in pyvesync. No contract trace is affected.
- **`device.id`** is the `cid`, with `_<subDeviceNo>` appended only for sub-device numbers of 1 and up. Some single
  devices, such as the ESL100MC, report `subDeviceNo: 0`.
- **`refreshTimer()`** is an addition that brings `state.timer` up to date on every driver, including those whose
  `getTimer()` resolves `null` or keeps a stale timer.
- **`statusLagSeconds`** and **`capabilities`** are additions for consumers such as the Homebridge plugin.
  `statusLagSeconds` is `CLOUD_STATUS_LAG_SECONDS` (200) on humidifiers and on every purifier except the 131
  models, where the VeSync cloud is known to answer status reads from a copy refreshed about every 3 minutes.
  `update()` still applies what the cloud reports. The value is `0` on all other devices, for which no such
  delay has been reported.
- **`firmwareUpdate`** is `false` until a firmware check has run. pyvesync returns `true` before that and marks the
  property as unfinished.
- **Response parsing** rejects `null` for required string fields, where pyvesync produces the text `'None'`.
