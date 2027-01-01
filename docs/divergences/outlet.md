# Outlets and smart plugs

Covers `VeSyncOutlet7A`, `VeSyncOutlet10A`, `VeSyncOutlet15A`, `VeSyncOutdoorPlug`, `VeSyncOutletWHOGPlug`,
`VeSyncBSDOGPlug` and `VeSyncESW10USA`.

## Fixed pyvesync bugs

- **ESO15-TB socket state.** `VeSyncOutdoorPlug.get_details()` applies a socket's `subDeviceStatus` only when
  `isinstance(self.sub_device_no, float)`. The socket number is an `int`, so pyvesync never updates it. Here the
  socket whose `subDeviceNo` matches sets `state.deviceStatus`. When no socket matches, the state is left alone.
- **ESW15 `setTimer` action check.** pyvesync tests `if not action not in [ON, OFF]`, which rejects `'on'`,
  `'off'` and the default action and sends anything else. Here `VeSyncOutlet15A` accepts only `'on'` and `'off'`,
  like every other outlet.
- **Double slash in the timer path.** `VeSyncOutlet15A` and `VeSyncOutdoorPlug` read timers from
  `/cloud/v1/deviceManaged/timer/getTimers`. pyvesync requests `/cloud/v1/deviceManaged//timer/getTimers`.
  Contract tests compare against the corrected path.
- **Energy history without a `uuid`.** pyvesync raises `MissingField`.
  - The 7A, 10A, 15A and outdoor outlets skip the request and keep their stored history. `uuid` is the only
    device identifier in `getLastWeekEnergy` and its siblings, so a request without it cannot succeed.
  - `VeSyncOutletWHOGPlug` and `VeSyncBSDOGPlug` send the yearly request as usual. pyvesync requires `uuid` to
    build that request and then removes it from the body.
- **ESW15 `clearTimer` for a missing timer.** pyvesync means to forget the timer when the server answers that it
  does not exist, but compares against `'TIMER_NOT_EXISTS'` while the error is named `'TIMER_NOT_EXIST'`. Here the
  real name is used. The call still returns `false`.
- **ESO15-TB without a socket number.** pyvesync sends `switchNo: "None"`. Here `toggleSwitch()` returns `false`
  without a request.
- **ESW15 `nightlightAutomode`.** pyvesync 3 reads `nightLightAutoMode`, so the value stays `None`. The API
  spells the field `nightLightAutomode`, as in pyvesync's own fixture (`src/tests/call_json_outlets.py`) and in
  pyvesync before 3.0, whose first versions required that key. Here that spelling is read, with
  `nightLightAutoMode` as a fallback.

### Contract traces

`synthetic::ESO15-TB::errors` and `synthetic::ESW15-USA::timer` depend on the first two bugs, and every ESW15
trace with a successful status read depends on the automode fix. `test/contract/outlet.test.ts` uses the
`correct` hook of the shared contract suite to replay them in full with corrected expectations for
`state.deviceStatus`, the `setTimer` steps and `state.nightlightAutomode`. `test/devices/outlet.test.ts`
covers every fix above.

## 7A timer reads

`GET /v2/device/{cid}/timer` answers with a JSON list. pyvesync's transport and this library's `callApi` both
return only JSON objects, so `VeSyncOutlet7A.getTimer()` cannot see the list. pyvesync then sets the timer to
`None`, which loses the id needed to cancel it. Here `getTimer()` still sends the request but keeps the known
timer until it expires. The parsing code is kept for a transport that delivers the list: an empty list clears
the timer and an unreadable entry keeps it. No contract trace reads a 7A timer while one is known.

`setTimer()` and `clearTimer()` work for a timer set through the same instance. `refreshTimer()` on the 7A sends
no request and keeps that timer until it expires. Timers set elsewhere, such as in the VeSync app, are not seen.

## Other differences

- **A single v1 timer object is read.** `VeSyncOutlet15A` and `VeSyncOutdoorPlug` treat a single object in
  `timers` as a one-item list. pyvesync's response model allows a single `counterTimer` object, but its readers
  accept only lists and drop the known timer. The ESL100 uses the same endpoint and answers with one object, or
  `null` when idle (`pyvesync.log` in upstream commit `a81423a`). The ESO15-TB also answers `null` when idle
  (`test/fixtures/live/account.json`). No populated response from these outlets is known, so this is a
  safeguard. No contract trace is affected. Covered in `test/devices/outlet.test.ts`.
- **ESW10 failed status reads are logged at debug level.** pyvesync logs a warning, which repeats on every poll
  while the plug is offline. The WHOG and thing-model plugs already log the same message at debug level in
  pyvesync, and other error codes still produce a warning from the shared response handling.
- **Malformed responses.** Where pyvesync lets a parse error escape, the error is recorded in `lastResponse` as a
  bad response and prior state is kept. This covers energy history, 7A, 15A and outdoor details, unknown status
  values on the 10A, and non-numeric timer ids or durations. `updateEnergy()` goes on to the next period.
- **Response envelope.** Only `result` is validated. pyvesync also requires `traceId`, `code` and `msg` on some
  responses.
- **Invalid input returns `false`.** A non-string nightlight mode raises in pyvesync. A timer duration that is not
  a finite number is also rejected.
- **`lastResponse` on the 7A.** pyvesync leaves it unset after successful calls. Here success and failure are
  recorded, so `update()` reports whether the status read worked.
- **Time zones.** Energy windows use `manager.timeZone` through `Intl`. `Intl` does not expose the daylight saving
  share of an offset, so the standard offset is the lowest offset in that calendar year. The two agree for nearly
  every zone; they can differ in a year when a zone permanently changes its offset. An unknown zone falls back to UTC, as in pyvesync.
- **Serialization.** `state.toJSON()` includes the energy histories. pyvesync leaves out the monthly and yearly
  ones.
- **Structure.** `VeSyncOutlet15A` and `VeSyncOutdoorPlug` share an internal base class for power and timer
  commands. The deprecated `VeSyncOutdoorPlug.toggle()` is omitted.

## `capabilities`

`energy`, `energyHistory` and `nightlight` follow pyvesync's feature flags. `energyHistory` is also `false` when
no request can be made, such as a classic outlet without a `uuid`. `timer` is `true` on the 7A, 15A, outdoor
and ESW10 outlets.

## pyvesync behavior kept on purpose

- `getTimer()` stores its result in `state.timer` and resolves `null` on every outlet except the ESW10. Use
  `refreshTimer()` to get the timer back.
- `update()` does not fetch energy history. Call `updateEnergy()`.
- `EnergyInfo.timestamp` is in milliseconds on the 7A, 10A, 15A and outdoor outlets and in seconds on the others.
- Missing power, voltage and energy readings become `0` on the 10A and 15A, and stay `null` on WHOG and
  thing-model plugs.
- The 10A does not store `activeTime`.
- Both sockets of an ESO15-TB report the energy readings of the whole plug.
- WHOG, thing-model and ESW10 plugs are marked offline after any failed status read.
