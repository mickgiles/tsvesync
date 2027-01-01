# Classic, Dual, LV600S (LUH-A602S) and OasisMist humidifiers

Covers `VeSyncHumid200300S`, `VeSyncHumid200S`, `VeSyncHumid1000S` and the shared `HumidifierState` and
`VeSyncHumidifier` base classes.

## Differences from pyvesync

- **`state.autoEnabled`.** pyvesync computes `self.mode in [HumidifierModes.AUTO, self.mode, HumidifierModes.HUMIDITY]`,
  which is always `True`. Here it is `true` only in `auto` and `humidity` mode. Contract tests ignore this key.

- **V2 timers on `VeSyncHumid1000S`.** pyvesync inherits the V1-style timer requests for the OasisMist 1000S
  (LUH-M101S). Its `docs/development/timers.md` says an EU capture shows the V2 requests and that this will be
  corrected. Here the three timer commands behave exactly as on pyvesync's `VeSyncLV600S`:

  | Method | pyvesync 3.7.0 | tsvesync |
  | --- | --- | --- |
  | `getTimer` | `getTimer {}` | `getTimerV2 {}`, action read from `startAct[0].act` |
  | `setTimer` | `addTimer {action, total}` | `addTimerV2 {startAct: [{type: 'powerSwitch', num: 0, act}], total}` |
  | `clearTimer` | `delTimer {id}`, or `false` when no timer is known | `delTimerV2 {id}`, using id 1 when no timer is known |

  As in pyvesync, a status read on this model ignores `timerRemain`.

- **Timer countdown on `VeSyncHumid200300S` and `VeSyncHumid200S`.** pyvesync's `set_timer()` stores the new timer
  with `remaining=0`, so it reads as done at once, and `get_timer()` stores the full length in place of the
  reported `remain`. `docs/development/timers.md` lists both as defects to be corrected. Here a new timer counts
  down from its full duration and a timer read from the device counts down from `remain`. The requests are
  unchanged.

- **`toggleSwitch()` without an argument on `VeSyncHumid200300S` and `VeSyncHumid200S`.** pyvesync computes
  `toggle = self.state.device_status == DeviceStatus.ON`, which re-sends the current state. Its base class
  documents `None` as "toggle", and every other humidifier class uses `!=`. Here the call flips the power state.
  `turnOn()`, `turnOff()` and calls with an explicit value are unchanged.

- **`setWarmLevel(0)`.** pyvesync sets `warm_mist_enabled = True` after every accepted level, including 0, which
  turns warm mist off. Here `state.warmMistEnabled` becomes `warmLevel > 0`, as pyvesync already does on
  `VeSyncLV600S`. A capture in pyvesync's history (commit `a81423a`, `pyvesync.log`) shows an OasisMist 4.5L
  reporting `warm_level: 0` with `warm_enabled: false`.

- **`state.mistLevel` after `setMistLevel()` on nine-level models.** Both mist fields keep pyvesync's meaning:
  `mistVirtualLevel` is the level chosen in the app and `mistLevel` is the coarser level shown on the unit. After
  an accepted `set_mist_level()`, pyvesync stores the requested level in both, so `mist_level` reads 9 until the
  next status read turns it into 3. Here `state.mistLevel` gets the band the device reports: 1 for levels 1-3,
  2 for 4-6 and 3 for 7-9. In pyvesync PR #121 an owner set 4, 7 and 9 on a Classic 200S and read back 2, 3 and
  3. Every public capture of these models fits the same mapping, for example Classic 300S in homebridge-tsvesync
  #13, LUH-A602S in home-assistant/core #108795, LUH-O451S in pyvesync #487 and commit `a81423a`, and LUH-M101S
  in home-assistant/core #153976. LUH-O451S-WUSR and LUH-M101S-WEUR are assumed to match their siblings. The
  two-level Dual 200S is unchanged. The models are listed in `src/devices/humidifier/model-behavior.ts`, so a
  model added upstream later keeps pyvesync's behavior until its scale is checked.

- **`state.mode` after `setMistLevel()` on the Classic 300S and Dual 200S.** pyvesync leaves the mode unchanged.
  Owners report that these units move to manual when a level is set: the Classic 300S from auto or sleep
  (pyvesync #66) and the Dual 200S (pyvesync #126). Here an accepted level change in auto or sleep sets
  `state.mode` to `'manual'` on the `Classic300S` and `Dual200S` map entries. An unknown mode stays unknown.
  Other models keep their mode in state, because the behavior varies. An LUH-O601S refuses in auto with
  11022000 (homebridge-levoit-humidifiers #67), the LV600S manual says the mist level can be changed while a
  target is set, and there is no direct report for the Classic 200S or the LUH-D301S-WUSR variants.

- **`state.displayStatus` after `toggleDisplay()` on `VeSyncHumid1000S`.** pyvesync updates only
  `display_set_status`, unlike on its other classic humidifiers. Here `state.displayStatus` follows too while
  the unit is on, as it does on `VeSyncHumid200300S`. While the unit is off only the setting changes, because
  a powered-off LUH-M101S reports a dark display even with the setting on (home-assistant/core #153976).

- **`setNightlightBrightness(0)` on `VeSyncHumid1000S`.** pyvesync sends
  `setLightStatus {brightness: 0, nightLightSwitch: 0}` and stores 0. It added that in PR #459, which has no
  tests or captures, and its fixture reports brightness 0 while the light is off. Here the call sends
  `nightLightSwitch: 0` with the last known brightness, or 100 when none is known, and keeps that value in
  `state.nightlightBrightness`. This is what pyvesync does on the Sprout. ghuron/skills
  (`vesync/scripts/vesync.mjs`, commit `2e05381`), tested on an LUH-M101S-WEUR, notes that "with brightness 0
  the humidifier keeps the light as it was" and sends the same request. Real units keep a positive brightness
  while off: 97 in pyvesync #390, 59 and 97 in home-assistant/core #153976 and 54 in
  homebridge-levoit-humidifiers #83. The same method refuses brightness 0 with 11000000 on the Sprout
  (spkesDE/com.spkes.vesync #57) and the NeoClassic 450S (pyvesync PR #556). Read `state.nightlightStatus` to
  tell whether the light is on. Levels above 0 and `toggleNightlight()` are unchanged.

## Contract tests

`test/contract/humidifier-classic.test.ts` uses the `correct` hook of the shared contract suite to rewrite the
expectations of the traces affected by the differences above, other than `autoEnabled`, which is ignored. With
the current fixtures these are `synthetic::*::timer` for all ten models, `synthetic::*::toggleSwitch` for the
eight `VeSyncHumid200300S` and `VeSyncHumid200S` models, and `synthetic::*::setWarmLevel` for the four models
with warm mist. The mist band affects `synthetic::*::setMistLevel` and pyvesync's recorded `set_mist_level`
test for the eight nine-level models. The display change affects `synthetic::*::toggleDisplay` and the recorded
`turn_on_display` and `turn_off_display` tests for the two `VeSyncHumid1000S` models. The night light change
affects the request and `state.nightlightBrightness` in `synthetic::LUH-M101S-WEUR::setNightlightBrightness`.
No recorded trace sets a
mist level in auto or sleep on the Classic 300S or Dual 200S. Each trace is replayed in full against the
behavior above. For `VeSyncHumid1000S` that includes translating the recorded timer list into the V2 shape.
`test/devices/humidifier-classic.test.ts` covers each difference directly.

## Additions

- `state.temperatureCelsius` converts `state.temperature` from Fahrenheit.
- `capabilities` reports the controls each model has. `nightlight` and `nightlightBrightness` describe
  `toggleNightlight()` and `setNightlightBrightness()`. Models with an RGB night light report `rgbNightlight`
  only, because those two commands refuse to run on them.
- `capabilities.autoStop` is `false` on the LV600S (LUH-A602S), although pyvesync lists `auto_stop` for it. The
  unit always stops at its target and has no setting for that. pyvesync added the flag to every existing
  humidifier at once in PR #484, the change that introduced the LUH-A603S without it because that model "doesn't
  have an `auto off`". In the app capture of an LUH-A602S in homebridge-levoit-humidifiers #13, `configuration`
  holds only `auto_target_humidity` and `display`. Both units in home-assistant/core #157210 read the setting as
  off with `auto_stop_target_reached` set. The manual (p. 12) and the app text shown in pyvesync PR #505 describe
  the stop as unconditional. No public report shows `setAutomaticStop` sent to this model.
  `toggleAutomaticStop()` still sends it, as pyvesync does, so no contract trace changes. `state.automaticStop`
  keeps its upstream default of `false`.
- `statusLagSeconds` is `200` on every humidifier. It tells consumers how long a status read can lag behind a
  command. On a US Classic 300S (LUH-A601S-WUSB) auto stop changes took 114 s and 184 s to appear
  in `getHumidifierStatus`. pyvesync PR #502 reports stale values for several minutes on the LUH-O451S-WEU, which is
  why pyvesync ignores RGB night light readings for 180 s, and pyvesync's maintainer describes a server-side
  status cache of about 3 minutes in #563. The other models are assumed to behave alike. For that long after a local timer change, `refreshTimer()` asks for
  the timer list instead of trusting the countdown in the status.
- `rgbNightlightMinBrightness` exposes the minimum of 40 that `setRgbNightlight()` enforces. It is `null` on
  models without an RGB night light.
- `targetModes` lists the modes in which a chosen target humidity applies, the usual one first. It is
  informational: `setHumidity()` still sends the request in any mode, as in pyvesync. Models missing from
  `src/devices/humidifier/model-behavior.ts` get `'humidity'` if they have it and otherwise `'auto'`.

- `mistAdjustableInTargetMode` is `true` on the LV600S (LUH-A602S) and `false` on every other model here and on
  unlisted ones. It is informational too. The LUH-A602S manual (p. 12) says "You can still adjust the mist level,
  the timer, and the warm mist setting after setting the humidity level" and that the unit will "only stop
  misting once the set humidity level is reached". An owner in homebridge-levoit-humidifiers #13 runs mist level 9
  to reach the target faster, and that plugin has skipped the switch to manual for this model since 2022. The
  flag is not derived from warm mist support: the LUH-O601S refuses a level change in auto
  (homebridge-levoit-humidifiers #67) and the LUH-O451S-WEU picks its own level there (tuct/levoit).
- `autoStopBand` gives the offsets from the target, in percentage points, at which the unit stops and resumes
  misting in `targetModes`. A running unit stops at `target + stop` and a stopped one resumes at
  `target + resume`. With `{ stop: 0, resume: 0 }` it resumes below the target. Consumers can use this to
  estimate whether a unit is paused while status reads lag. It is informational: `state.autoStopTargetReached`
  is always what the unit reported. Models missing from `src/devices/humidifier/model-behavior.ts` get 0/0.

### Sources for `targetModes`

| Models | `targetModes` | Evidence |
| --- | --- | --- |
| Classic 300S | `auto`, `sleep` | pyvesync #66: `set_humidity` does nothing outside auto or sleep. The manual says Sleep Mode runs Auto Mode with the display off. |
| Classic 200S | `auto` | The manual describes the target as an Auto Mode setting. The only other mode is manual. |
| Dual 200S, LUH-D301S | `auto` | The manual and homebridge-tsvesync #32: humidity can be selected only in Auto. |
| LV600S (LUH-A602S) | `auto` | The manual: sleep holds a fixed 50-60%, and changing the humidity level ends sleep. |
| OasisMist 4.5L and 600S | `auto` | Commit `a81423a`: 11018000 "sleep mode cannot set target humidity!". The LUH-O451S and LUH-O601S manuals tie the target to Auto Mode and describe sleep as fixed low mist. |
| OasisMist 1000S | `auto` | home-assistant/core #153976: refused with 11016000 in manual and accepted in auto. The LUH-M101S-WUS manual says the target is "used with Auto Mode" and describes sleep as fixed low mist. |

The EU and retail variants of the Dual 200S and OasisMist models are assumed to behave like their siblings.
homebridge-levoit-humidifiers independently treats sleep on the LV600S and OasisMist models the same way.

### Sources for `autoStopBand`

| Models | `stop` / `resume` | Evidence |
| --- | --- | --- |
| Classic 300S | +5 / -5 | The app's Auto-Off setting says the unit "automatically stops when humidity levels reach 5% above your Target Humidity, and resumes if humidity levels drop 5% below Target Humidity" (screenshot in pyvesync #302, posted by a Classic 300S owner). The stock firmware sends the target with target - 5 and target + 5 for auto and sleep (tuct/levoit `devices/levoit-classic-300s/PROTOCOL.md`, Taxom/levoit-classic-300s-uart-protocol `docs/A5_UART_protocol.md`). The manual (p. 13) gives a default range of 40-50% around the factory target of 45%. |
| Dual 200S, LUH-D301S | +5 / -5 | The Dual 200S, LUH-D301S-WEU and LUH-D301S-KEUR manuals use the same wording and the same 40-50% default as the Classic 300S manual. Captures show a `Dual200S` paused at 54% with a 58% target (pyvesync #95), and an LUH-D301S-WUSR with a 40% target running at 42% (homebridge-levoit-humidifiers #44) and paused at 35% (#43). |
| LV600S (LUH-A602S) | 0 / -5 | The manual (p. 12): it stops at the set level and starts again "when the humidity drops to 5% below the set level". The app says the same (pyvesync PR #505). A unit in home-assistant/core #157210 was paused at 68% with a 70% target. |
| Classic 200S | 0 / 0 | The manual (p. 10) gives a single default of 45%, says the unit stops "when the target humidity level is reached" and resumes when humidity "drops below the target humidity level". It has auto stop off by default and mentions no range. The only capture in auto, paused at 42% with a 40% target (pyvesync #114), fits either this or the Classic 300S band. |
| OasisMist 4.5L, 600S and 1000S | 0 / 0 | The LUH-O451S, LUH-O601S and LUH-M101S manuals stop at the target itself (60% by default) and use one table for starting and stopping. A UART capture of an LUH-O451S-WEU shows the stop at exactly 46% with a 46% target, and its firmware sends no band (tuct/levoit `devices/levoit-oasismist-450s`). |

The Classic 200S entry is the least certain. The unit could share the Classic 300S band, but no manual, capture
or owner report found for it says so. For the OasisMist models the resume point rests on the manuals alone. One
LUH-O451S-WEU was still paused one point below its target (vlebourl/custom_vesync #172), and no source gives a
margin. The LUH-D301S-WJP and the OasisMist variants without their own evidence are assumed to match their
siblings.

## pyvesync behavior kept on purpose

- Every request uses POST. See [POST on the Dual 200S](#post-on-the-dual-200s).
- On `VeSyncHumid1000S`, `setMistLevel()` marks the device on. On the other models `setMistLevel()` leaves the
  power state alone.
- `state.displayStatus` follows power and mode changes only on the next status read. Captures show a dark
  display on powered-off units, but clearing it on `turnOff()` alone would leave it wrong after the unit is
  turned back on, and what the display shows then depends on the model and mode. Use `state.displaySetStatus`
  for the setting.
- `setTimer()` accepts any finite duration and any string action. An empty `getTimer()` result leaves the known `state.timer` in place.
- Reported RGB night light values are ignored for 180 seconds after `setRgbNightlight()`. Calling it without
  `power` while the light is off keeps the light off.

### POST on the Dual 200S

From 1.4.9, tsvesync 1.x sent `setHumidityMode` and `setTargetHumidity` with PUT on `Dual200S`,
`LUH-D301S-WUSR`, `LUH-D301S-WJP` and `LUH-D301S-WEU`. 2.0 uses POST, like pyvesync and like every other
request. `test/devices/humidifier-classic.test.ts` checks the method.

**Where PUT came from.** One owner reported on one US unit that POST returned code 0 without changing the
device, and that PUT worked (tsvesync #1 and PR #2). No request logs, firmware version or exact model code were
published, the maintainer had no unit to check, and the regional variants were included by assumption. The verb
was borrowed from homebridge-levoit-humidifiers, which uses PUT for every write on every model. That shows the
endpoint accepts both verbs. Power and mist writes on the same unit worked with POST.

**Evidence that POST works.** pyvesync has driven the Dual 200S with POST since 2021. In pyvesync PR #121
(2022) `set_auto_mode()` on a US `Dual200S` is followed by a read reporting `auto`, and in pyvesync #126 another
owner describes mode and level changes through pyvesync. Later reports from Dual 200S owners using pyvesync or
Home Assistant concern discovery and the night light (pyvesync #265 and PR #616, home-assistant/core #153976).
None mentions ignored mode or target writes, though none shows such a write explicitly.

**Other explanations for the symptom.**

- 1.x checked only the outer response code. A refusal from the device arrives in the inner `result.code` under
  an outer 0, which looks like silent success.
- In homebridge-tsvesync 1.4.8 the humidity slider belonged to the state mapped to manual, and the target was
  sent without entering auto. The same owner notes that humidity cannot be selected in manual
  (homebridge-tsvesync #32).
- That plugin forced manual mode after every power-on and handled concurrent HomeKit writes independently. A
  mist write also moves a Dual 200S to manual. The same race was later fixed for purifiers in
  homebridge-tsvesync #43.
- Status reads lag. Two days earlier the owner saw "Wanted: auto, Actual: manual" and confirmed that 1.4.8,
  which still used POST, fixed it (homebridge-tsvesync #31). The cloud's copy of the status can be about three
  minutes old, and the same symptom on other models turned out to be that delay (pyvesync PR #532).
- PUT shipped together with several plugin fixes, including the corrected mode mapping, switching to manual
  before mist writes, and a guard against stale reads (homebridge-tsvesync #33).

**Remaining risk.** The owner describes a direct comparison that favored PUT, and the only explicit public
proof for POST dates from 2022. If the claim holds, Dual 200S owners cannot change the mode or target. 2.0
removes most of the confounders above: it reports inner errors, and the plugin resolves batched writes into one
intent and enters the right mode first.

**Hardware check.** With a Dual 200S turned on and in manual mode, run `setAutoMode()`, `setHumidity()` with a
new value, and `setManualMode()`. After each command log the result and `lastResponse` and watch the unit
itself. A status read can trail the command by about three minutes (see `statusLagSeconds` above), so call
`update()` every 15 seconds for up to `statusLagSeconds` before concluding that `state.mode` or
`state.targetHumidity` did not change. Record the model code and firmware version with the outcome.

If POST turns out to be ignored, restoring PUT needs an HTTP method option on `callBypassV2()` in
`src/core/base.ts` and a divergence entry here.
