# Air fryers

Covers `VeSyncAirFryer158`, `VeSyncTurboBlazeFryer`, `VeSyncDualBlazeFryer`, `VeSyncDualBlazeFryerEU`,
`VeSyncAirFryer358` and `VeSyncDualAirFryer`. All contract traces pass, one with a corrected expectation. The `readyStart` default and
the temperature and time checks match pyvesync for every well-typed input.

## Differences from pyvesync

- **Celsius on the EU CS158.** pyvesync has one device map entry for the US and EU CS137/CS158, with Fahrenheit
  as the starting unit, and takes the real unit from each status read. An idle CS158 reports only
  `{"cookStatus": "standby"}` (pyvesync #55 and its `call_json_fryers.py` fixture), so the unit stays Fahrenheit
  until a status read during a cook. Until then most Celsius temperatures are refused and the rest are sent as
  Fahrenheit. Here a fryer with config module `WiFi_AirFryer_CS158-AF_EU` starts in Celsius. In the app capture
  of that module in pyvesync #55, the status and the start request use `"tempUnit": "celsius"` with 175, and
  `configurationsV2` reports `workTempUnit: "c"`. Another owner in the same issue preheated a CS158-AF to 75 °C,
  and pyvesync PR #490 shows a Celsius status without naming the module. pyvesync already gives the EU
  CAF-P583S its own Celsius entry. A unit reported by a later status read still takes over, and callers can
  assign `tempUnit` if their fryer uses the other unit. The US modules `WiFi_SKA_AirFryer137_US` and
  `WiFi_SKA_AirFryer158_US` keep Fahrenheit (pyvesync PR #628 shows Fahrenheit on the first). The other fryers
  report their unit in standby too. No contract trace uses the EU module. The `EU config module` tests in
  `test/devices/fryer.test.ts` cover this.
- **CS158 offline status.** When a status read returns an offline code with `result: null`, pyvesync records the
  error but leaves the fryer online. Here `state.connectionStatus` becomes `offline`, as it does for the same code
  on every other path. `test/contract/fryer.test.ts` corrects that expectation in `synthetic::CS158-AF::errors`.
- **Non-boolean `readyStart`.** pyvesync applies Python truthiness, so `ready_start=None`, `0` or `''` starts
  the cook at once, and the CS137/CS158 driver sends the raw value. Here only `true` and `false` are accepted.
  Leaving the option out keeps the default `true`. Any other value, including `null`, returns `false` without a
  request, so an ambiguous value can never start heating.
- **Misplaced options.** Keyword-only arguments are a trailing options object. If that argument is anything
  other than an object (for example `setModeFromRecipe(recipe, 2)`), the call returns `false` without a request.
  Ignoring it would silently cook in chamber 1.
- **Unknown option keys.** An options object with a key the method does not accept, such as `temp_unit` for
  `tempUnit` or `workChamber` for `chamber`, makes the call return `false` without a request. pyvesync raises
  `TypeError` for an unexpected keyword argument. Ignoring the key would cook with a different temperature, mode,
  chamber or sync type than intended. Keys a method declares are accepted on every fryer, as upstream.
- **Invalid input that raises upstream returns `false` or `null`.** This covers `NaN` and infinite temperatures,
  infinite times, a missing recipe, a recipe without `cookMode` (a required dataclass field upstream), and an
  invalid `recipeId` or `recipeType` on bypassV2 fryers. No request is
  sent in either library. `roundTemperature()` returns `NaN` and `validateTemperature()` returns `false` for
  non-numeric input.
- **`null` recipe name.** On bypassV2 fryers pyvesync sends the string `'None'`. Here the call returns `false`.
- **Booleans as chamber or sync type.** pyvesync accepts `True` as 1 and `False` as 0. Here they are refused.
- **Numeric strings.** The shared converters do not accept Python-only spellings such as `'1_000'`, `'inf'` or
  `'nan'`. Such values are refused.
- **CS137/CS158 without a `uuid`.** pyvesync raises `MissingField` while building the request. Here no request
  is sent, `lastResponse` records a bad response, and commands return `false`.
- **CS137/CS158 status read without a result.** State is handled as upstream, and `lastResponse` now records
  the error code or a bad response so that `update()` explains the failure.
- **Unreadable status.** An unknown cook status or an out-of-range step index is logged and leaves the state
  unchanged, as upstream. `lastResponse` also records a bad response, so `update()` resolves `false` and
  `lastSuccessTs` is not advanced. pyvesync has no boolean result and groups these cases with failed reads
  (`docs/devices/kitchen.md`). On dual-chamber fryers the other chamber and the shared fields are still updated.

## API shape

- `FryerState.lastTimestamp` is a number of unix seconds. pyvesync uses a `datetime`.
- `FryerState` does not expose `device` or `features`, in line with the other state classes.
- Recipes, limits and cook modes are plain objects. The dataclass methods are functions:
  `AirFryerTimeLimits.accepts()` is `acceptsCookTime(limits, seconds)`, `AirFryerModeConfig.limits()` is
  `cookModeTempLimits(mode, unit)` and `AirFryerModeConfig.to_recipe()` is `cookModeToRecipe(mode, unit)`.
- `AirFryerPresets` entries are frozen. Copy one with `{ ...preset, cookTime: 900 }` to change it.
- `setChamberModes()` for `MATCH` takes `null` as its second argument:
  `setChamberModes(recipe, null, { syncType: AirFryerSyncType.MATCH })`.
- `toJSON()` on dual-chamber fryers also includes `stateChamber2`.
- Left out: the deprecated `temperature_interval` and `toggle_switch()`, the unused `ready_start` attribute on
  `VeSyncAirFryer158`, and the unused CS158 request models. The raw `call_158_api()` sender is internal, like
  the other request helpers.

## `capabilities`

`preheat`, `dualChamber` and `wholeChamber` follow the feature flags. `cookFromPreheat`, `resumable` and
`chamberModes` are `true` only where the driver implements those commands. `currentTemp` is `true` on the
CS137/CS158, CAF-DC601S and CAF-P583S. `timer` is always `false` because fryers have no timer commands.

## pyvesync behavior kept on purpose

- On the CS137/CS158, `stop()` and `resume()` are sent in any state, including standby.
- On fryers without per-mode time limits there is no upper limit on cook time, and a boolean time counts as 0
  or 1 second.
- A recipe whose `cookMode` is explicitly `null` uses the default mode.
- On dual-chamber fryers a status entry for an unknown chamber is logged and skipped. `update()` still succeeds.
- `state.readyStart` is unused and always `false`.
