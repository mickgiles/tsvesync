# Switches

Covers `VeSyncWallSwitch` (ESWL01, ESWL03) and `VeSyncDimmerSwitch` (ESWD16).
Request shapes for valid commands match pyvesync, including dimmer brightness sent as a string.

## Contract traces

`test/contract/switch.test.ts` uses the `correct` hook of the shared contract suite to correct the expectations
of traces affected by the backlight fixes. They are replayed in full, so their other steps are still
checked. A trace is skipped only when a later step depends on state that has diverged.
`test/devices/switch.test.ts` covers both fixes.

| Trace | Fix involved |
| ----- | ------------ |
| `synthetic::ESWD16::setBacklightStatus` | Invalid backlight color |
| `synthetic::ESWD16::setBacklightColor` | Invalid backlight color |
| `synthetic::ESWD16::shortcuts` | Power state after backlight commands |
| `synthetic::ESWD16::whileOff` | Power state after backlight commands |

## Differences from pyvesync

- **Backlight commands keep the power state.** pyvesync 3 marks the dimmer on after every successful backlight
  command, even `turn_off_rgb_backlight()`. The assignment follows a duplicated `backlight_status` line and
  repeats the ending of `set_brightness`, which points to a copy-paste slip in the 3.0 refactor. pyvesync 2's
  `rgb_color_status` left the power state alone, as does the sibling `toggle_indicator_light`, and the
  docstring mentions only the backlight. Here `state.deviceStatus` is unchanged. tsvesync 1.3.12 had copied the
  upstream behavior for parity.
- **Invalid backlight colors return `false`.** When all three channels are given and one is out of range,
  pyvesync drops the color, still sends the on/off command and returns `True`. Here no request is sent. This
  follows pyvesync's stated rule that out-of-range input returns `False` (`docs/pyvesync3.md`, "Input
  Validation") and matches pyvesync 2. Passing only some of the channels still omits the color, as in pyvesync.
- **A single timer object is read.** A single object in `timers` is treated as a one-item list. pyvesync's
  response model allows a single `counterTimer` object, but its readers accept only lists. The ESL100 uses the
  same endpoint and answers with one object, or `null` when idle, and the ESWL01 also answers `null` when idle
  (`pyvesync.log` in upstream commit `a81423a`). No populated response from a switch is known, so this is a
  safeguard. No contract trace is affected. Covered in `test/devices/switch.test.ts`.
- A non-finite or non-numeric timer duration returns `false` without a request.
- A non-numeric timer id or duration in a response is recorded as an invalid response. pyvesync raises `ValueError`.
- A numeric string passed to `setBrightness` is sent unchanged and stored as a number. Booleans are rejected.
- On the wall switch, an empty response to a timer request is recorded in `lastResponse`. pyvesync returns early
  without recording it. The result and state are the same.

## Additions

- `capabilities` reports `timer`, `brightness`, `indicatorLight` and `backlightColor`.

## Kept from pyvesync

- `getTimer` stores the timer in `state.timer` and resolves `null`. An empty timer list leaves the known timer.
- `supportsBacklight` is `false` on the ESWD16. Its RGB backlight is reported by `supportsBacklightColor`.
