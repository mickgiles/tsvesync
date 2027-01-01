# Superior 6000S, Sprout and LV600S (LUH-A603S) humidifiers

Covers `VeSyncSuperior6000S`, `VeSyncSproutHumid` and `VeSyncLV600S`.

## Differences from pyvesync

- **`state.autoEnabled`** (ignored in contract tests). pyvesync computes
  `self.mode in [HumidifierModes.AUTO, self.mode, HumidifierModes.HUMIDITY]`. Because the list contains
  `self.mode`, the result is always `True`, even before the first update. Here it is `true` only in `auto` and
  `humidity` mode. The fix lives in the shared `HumidifierState`.
- **`toggleDryingMode()` without an argument.** The command sets the
  `autoDryingSwitch` setting, which is stored in `state.dryingModeAutoSwitch`. pyvesync picks the new value from
  `drying_mode_status`, which says whether a drying run is in progress. That value never changes as a result of
  the call, so calling it repeatedly sends the same value every time, and with auto drying on and no run in
  progress it can never turn the setting off. Before pyvesync 3, `drying_mode_enabled` read `autoDryingSwitch`;
  the 3.0 refactor pointed it at `dryingState` and based the toggle on that. pyvesync's `DryingModes` docs now
  describe `dryingState` as "not the auto drying switch". Here the call flips
  `state.dryingModeAutoSwitch`. Calls with an explicit `true` or `false`, including `turnOnDryingMode()` and
  `turnOffDryingMode()`, behave exactly as in pyvesync.
- **`state.mistLevel` after `setMistLevel()` on the Superior 6000S and LV600S.** pyvesync stores the requested
  level in both mist fields, although these models report a 1-3 band in `mistLevel`. Here `state.mistLevel`
  gets that band: 1 for levels 1-3, 2 for 4-6 and 3 for 7-9. `state.mistVirtualLevel` is unchanged. Superior
  6000S captures show 3/1, 5/2, 6/2 and 9/3 (pyvesync #420 and #496, homebridge-levoit-humidifiers #100,
  home-assistant.io #41572). No public capture exists for the LUH-A603S. It is assumed to match the LUH-A602S,
  whose manual it shares, including the three mist settings on the unit. The two-level Sprout is unchanged.
  See also [humidifier-classic.md](humidifier-classic.md).
- **`state.displayStatus` after `toggleDisplay()` on the Superior 6000S.** pyvesync updates only
  `display_set_status`. On this model both fields are read from the same `screenState` value, so they can
  disagree only between a command and the next read. Here both are updated, as on pyvesync's Sprout and LV600S.

## Contract tests

`test/contract/humidifier-modern.test.ts` ignores `autoEnabled`. It uses the `correct` hook of the shared
contract suite to rewrite only the affected expectations:

- `synthetic::LEH-S601S::toggleDryingMode` and `synthetic::LEH-B381S::toggleDryingMode`: the `autoDryingSwitch`
  sent by argument-less calls and the resulting `state.dryingModeAutoSwitch`.
- `synthetic::*::setMistLevel` and pyvesync's recorded `set_mist_level` test for `LEH-S601S` and
  `LUH-A603S-WUS`: `state.mistLevel`.
- `synthetic::LEH-S601S::toggleDisplay`, `::shortcuts` and `::whileOff`, and the recorded `turn_on_display` and
  `turn_off_display` tests: `state.displayStatus`.

Each trace is replayed in full, and everything else is still compared with pyvesync.
`test/devices/humidifier-modern.test.ts` covers each difference, including both the argument-less and the
explicit form of `toggleDryingMode()`.

## Structure

- The three classes share two internal base classes for the commands pyvesync repeats in each of them. Their
  public API is unchanged.
- pyvesync's private Sprout helper `_set_nightlight_state()` has a `color_temp` parameter that no caller uses
  and whose value is never stored. It is left out. Night light commands resend the color temperature the device
  reported, or 3500 K when none is known.

## `capabilities`

`childLock` is `true` on the Superior 6000S and the Sprout, which both implement it, although pyvesync's feature
list omits it. `filterLife` and `temperature` are `true` on the same two models. `timer` is `false` on the
Superior 6000S: its status reports a running countdown in `state.timer`, but it has no timer commands.
`autoStop` is `false` on the LV600S (LUH-A603S), which reports auto-stop fields but has no control for them.
The owner who added the model wrote that it "doesn't have an `auto off`" (pyvesync PR #484). The LUH-A602S
reports the same capability value.

## `targetModes`

`targetModes` lists the modes in which a chosen target humidity applies. It is informational: `setHumidity()`
still sends the request in any mode. The shared behavior is described in
[humidifier-classic.md](humidifier-classic.md).

| Model | `targetModes` | Evidence |
| --- | --- | --- |
| Superior 6000S | `humidity` | Owners report that a target can be set only in humidity mode (home-assistant/core #160871, homebridge-levoit-humidifiers #55 and #99). The manual says the app's Auto Home and Auto Away settings cannot be changed. |
| LV600S (LUH-A603S) | `auto` | The manual: sleep holds a fixed 50-60%, and changing the humidity level ends sleep. |
| Sprout | `auto` | The manual ties the target to Auto Mode and describes Baby Sleep Mode as fixed low fan speed. |

The Sprout entry is the least certain. One capture in sleep mode shows the auto-stop flag set
(home-assistant/core #189937), and no report shows whether a target is accepted there. That flag is weak
evidence, since other models report it in manual mode too.

## `autoStopBand`

`autoStopBand` gives the offsets from the target, in percentage points, at which the unit stops and resumes.
It is informational, and `state.autoStopTargetReached` is always what the unit reported. The shared behavior is
described in [humidifier-classic.md](humidifier-classic.md).

| Model | `stop` / `resume` | Evidence |
| --- | --- | --- |
| LV600S (LUH-A603S) | 0 / -5 | The LUH-A603S-WUS manual (p. 12): it stops at the set level and starts again "when the humidity drops to 5% below the set level". |
| Superior 6000S | 0 / 0 | Captures in humidity mode show the stop flag at 50% with a 50% target (pyvesync PR #496) and at 41% with 40% (pyvesync #420). pyvesync's maintainer describes the mode as running "until the target humidity is reached" (pyvesync #302). The LEH-S602S manual says the unit "will stop when the target humidity level is reached". |
| Sprout | 0 / 0 | The manual's table (p. 14) turns the fan off once the humidity reaches the target and uses the same table for starting. |

The Superior 6000S manual covers Auto Mode on the unit, and its table keeps the fan on low above the target. No
source gives a resume point for either evaporative model, so those entries are less certain than the LV600S one.

## `mistAdjustableInTargetMode` and `statusLagSeconds`

- `mistAdjustableInTargetMode` is `true` on the LV600S (LUH-A603S), where the user chooses the mist level inside
  the target mode and changing it keeps that mode. The evidence comes from the LUH-A602S, whose manual it shares;
  see [humidifier-classic.md](humidifier-classic.md). It is `false` on the Superior 6000S, where a chosen fan
  speed in humidity mode depends on a sub-mode the library does not expose, and on the Sprout.
- `statusLagSeconds` is `200`, as on every humidifier (see [humidifier-classic.md](humidifier-classic.md)). Two
  Superior 6000S owners independently report about three minutes of stale status (home-assistant/core #160040 and
  #195087), and pyvesync #592 measured 40 seconds to several minutes on the related LEH-S451S. On the related
  NeoClassic models, pyvesync #538 and #556 report 2 to 5 minutes. The Sprout and LUH-A603S are assumed to behave
  alike. On the LUH-A603S, `refreshTimer()` asks for the timer list for that long after a local timer change. On
  the Superior 6000S it still clears `state.timer` from a zero countdown in the status, because that model has no
  timer commands that a stale read could undo.

## pyvesync behavior kept on purpose

These can surprise callers, so they are listed here.

- `state.displayStatus` follows power and mode changes only on the next status read. On the evaporative models
  power-off can start a drying cycle, and the one capture of a powered-off Superior 6000S with the display
  setting on was taken in sleep mode (pyvesync #522).
- `setMistLevel()` leaves `state.mode` alone. The Superior 6000S accepts a chosen fan speed in humidity mode,
  and the LV600S accepts a mist level while a target is set.
- A status read with a running countdown replaces `state.timer` with a new timer whose duration is the time
  remaining and whose id is 1. A read reporting no countdown leaves `state.timer` in place, and so does an empty
  `getTimer()` result on the LV600S.
- `setTimer()` on the LV600S accepts any finite duration. Any action other than `'on'` is sent as off.
- `setMistLevel()` marks the device on only for the Sprout.
- Sprout `setNightlightBrightness(0)` turns the light off and keeps the previous brightness.
