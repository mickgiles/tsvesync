# Vital Pet and Eleva purifiers

Covers `VeSyncAirTimerV2`, `VeSyncAirVitalPet`, `VeSyncAirVitalPetPro`, `VeSyncAirEleva` and `VeSyncAirEleva500`.
Every contract trace for these classes runs unchanged. None is skipped and no state key is ignored.

## Differences from pyvesync

- **Enum arguments.** `setAqiLightMode`, `setHealthProtectProfile` and `setQuietPeriodMode` accept a member name
  (case-insensitive) or the member's integer value. pyvesync accepts only `IntEnum` members and rejects plain
  integers. TypeScript represents these enums as plain numbers, so a valid integer is treated as the enum member.
  Integers outside the enum are still rejected.
- **Invalid input returns `false`.** A non-string passed to `setMode` or `setAutoModeType` raises `AttributeError`
  in pyvesync. An unknown name stored by hand in `state.healthProtectProfile` or `state.quietPeriodMode` raises
  `KeyError`. Here both cases return `false` without sending a request, following the library's convention for
  invalid input.

## Additions

- `statusLagSeconds` is `200`, inherited from `VeSyncAirBypass` (see [purifier-core.md](purifier-core.md)). It
  tells consumers how long a status read can lag behind a command. pyvesync documents a lag of about 3 minutes for
  Eleva but has no attribute for it. pyvesync issue #545 measured 184 s on an Eleva 300X, and in pyvesync PR #532
  two Vital Pet Pro units showed a change between 120 and 180 s after the command.
- `reportsFanSetLevel` is `true`, inherited from `VeSyncAirBaseV2` (see [purifier-core.md](purifier-core.md)).
  These drivers read `manualSpeedLevel` into `state.fanSetLevel`, apart from the running `state.fanLevel`.
- `capabilities` lists the sensors and controls each model really has. `carbonFilterLife` is `true` on both Eleva
  drivers, whose purifiers track a separate carbon filter in `state.carbonFilterLife`, and `false` on every other
  purifier.
