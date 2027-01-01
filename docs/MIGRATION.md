# Migrating from tsvesync 1.x to 2.0

tsvesync 2.0 is a rewrite based on pyvesync 3.7.0. Most names now follow pyvesync, converted to camelCase. This guide maps the 1.9 API to its 2.0 equivalent.

## Overview

- `VeSync` takes one options object. JavaScript callers must change this too, because the old positional form is silently ignored.
- Device readings moved from the device to `device.state`. Unknown readings are usually `null` instead of `0`, `''` or `NaN`.
- `VeSyncFan` is split into `VeSyncPurifier`, `VeSyncHumidifier`, `VeSyncDehumidifier` and `VeSyncFanBase`.
- `manager.devices` is a `DeviceContainer` with a typed collection per family.
- Login, discovery and transport failures reject with a `VeSyncError` subclass. Invalid input and device refusals resolve `false`.
- `setTimer()` takes seconds. In 1.x it took hours.
- Use `device.supports(capability)` to find out what a device can do.
- Node.js 22.12 or later is required. Only the package root `tsvesync` and `tsvesync/cli` can be imported.

A typical 1.x program looked like this:

```text
const manager = new VeSync(username, password, 'Europe/Berlin', { countryCode: 'DE' });
if (!(await manager.login())) return;
await manager.getDevices();
const fan = manager.fans[0] as VeSyncAirBypass;
await fan.getDetails();
console.log(fan.deviceStatus, fan.speed, fan.airQualityValue);
await fan.changeFanSpeed(2);
await fan.setTimer(1);
```

The same program in 2.0:

```typescript
import { VeSync } from 'tsvesync';

const manager = new VeSync({ username, password, timeZone: 'Europe/Berlin', countryCode: 'DE' });
await manager.login(); // Rejects on failure.
await manager.getDevices();
const purifier = manager.devices.airPurifiers[0];
await purifier.update();
console.log(purifier.state.deviceStatus, purifier.state.fanLevel, purifier.state.pm25);
await purifier.setFanSpeed(2);
await purifier.setTimer(3600);
```

## Client

### Constructor

| 1.x | 2.0 |
| --- | --- |
| `new VeSync(username, password, timeZone, options)` | `new VeSync({ username, password, timeZone, ...options })` |
| `debug`, `debugMode` | `debug` |
| `customLogger` | `logger` |
| `redact`, `apiUrl`, `countryCode`, `sessionStore` | Unchanged |
| `onTokenChange(session)` | `onSessionChange(session \| null)` |
| `region` | Removed. Use `countryCode`. The region is discovered at login. |
| `excludeConfig` | `pollFilter: (device) => boolean`, returning `true` for devices to poll |

### Members

| 1.x | 2.0 |
| --- | --- |
| `login(retries?, delay?)` resolving `false` on failure | `login()` rejecting on failure. There are no automatic retries. |
| `token`, `accountId` (`null` before login) | Read-only, `''` before login. Check `isAuthenticated`. |
| `countryCode` | Read-only `countryCode` |
| `region` | Read-only `currentRegion` |
| `apiBaseUrl` | `REGION_API_MAP[manager.currentRegion]` |
| `username`, `password` | Not exposed |
| `enabled`, `timeZone`, `redact`, `terminalId` | Unchanged |
| `debug` | Constructor option only |
| `appId` | `APP_ID` constant |
| `authFlowUsed`, `apiUrlOverride` | Removed |
| `hydrateSession(session)` | `setCredentials(session)`, which throws `VeSyncLoginError` for an unusable session |
| `restoreClientIdentity({ terminalId })` | `terminalId` option, or let the session store supply it |
| `isTokenExpired()` | Compare `getSession()?.expiresAt` (Unix seconds) with the current time |
| `getDevices()` | `getDevices()`. See below. |
| `update()` | `update()`. `updateAllDevices()` polls without rediscovering. |
| `updateInterval`, `deviceTimeCheck()` | Removed. `update()` always runs, so throttle calls yourself. |
| `energyUpdateInterval` | Removed. It had no effect in 1.x. |
| `devices` (array or `null`) | `devices` (`DeviceContainer`, never `null`). Use `devices.toArray()` for an array. |
| `fans` | `devices.airPurifiers`, `devices.humidifiers`, `devices.dehumidifiers`, `devices.fans` |
| `outlets`, `switches`, `bulbs` | `devices.outlets`, `devices.switches`, `devices.bulbs` |
| `scales` | Removed |
| `createDevice(details)` | Exported function `createDevice(details, manager)` |
| `addDevTest(dev)` | `!devices.deviceExists(cid, subDeviceNo)` |
| `removeOldDevices(list)` | `devices.removeStaleDevices(list)` |
| `VeSync.removeDevTest`, `VeSync.setDevId` | Removed |

### Behavior changes

- **Login.** Only the two-step login flow remains. The legacy fallback, the blind retry on the other region and the retry loop are gone. Region changes happen only when VeSync directs them during login. The "access region conflict" code `-11261022`, which 1.x answered by retrying on the other region, now rejects with a `VeSyncLoginError` whose `reason` is `'region_conflict'`. Set `countryCode` if you see it.
- **Login errors.** `VeSyncLoginError.code` and `reason` identify a locked account, too many attempts, a malformed username and a region conflict. See the [README](../README.md#logging-in).
- **Two-factor authentication.** Accounts with 2FA now raise `VeSyncTwoFactorRequiredError`. See the [README](../README.md#two-factor-authentication).
- **Token renewal.** The client renews a token only after VeSync rejects it with a token error code. It no longer renews ahead of expiry or reacts to HTTP 401 or message text. At most three automatic logins run per five minutes, and they pause for an hour when the account is locked or VeSync reports too many attempts. A failed renewal rejects with `VeSyncTokenError` or a `VeSyncLoginError`.
- **Discovery.** `getDevices()` keeps existing device objects across calls. It resolves `true` for an empty list and `false` only when not logged in. Other failures reject. Devices without a driver appear in `unsupportedDevices`.
- **Model matching.** Every model listed in 1.x is still supported. Unlisted models now match only when they share the model family of a listed one, such as `LAP-C401S-*`. The broad prefix fallback (`LAP`, `LUH`, `ESL`, ...) is gone.
- **Polling.** Devices are polled concurrently, including those listed as offline. To skip offline devices, use `pollFilter: (d) => d.listedConnectionStatus !== 'offline'`.
- **Logging.** The client is silent unless you pass `debug` or `logger`. Loggers are per client. `logger: consoleLogger()` gives output similar to the 1.x default.

### Sessions

The `SessionStore` interface is unchanged, apart from an optional `loadTerminalId()`. 1.x never loaded from the store itself. In 2.0, `connect()` does that.

| 1.x `Session` field | 2.0 |
| --- | --- |
| `token`, `accountId`, `region`, `terminalId`, `issuedAt`, `expiresAt` | Unchanged |
| `countryCode` (optional) | Required. A missing value is filled in at runtime. |
| `apiBaseUrl`, `authFlowUsed`, `appId`, `lastValidatedAt`, `libraryVersion` | Removed. Pass a custom base URL with the `apiUrl` option. |
| none | `username`, used by `connect()` to match the account |

`setCredentials()` and `FileSessionStore` accept 1.x session data. Because 1.x sessions have no `username`, `connect()` ignores them when a username is configured and logs in again, keeping the stored `terminalId`. To reuse a 1.x token, add `username` to the stored data or call `setCredentials()` yourself.

### Other exports

| 1.x | 2.0 |
| --- | --- |
| `Helpers.callApi(path, method, body, headers, manager)` | `manager.callApi(path, method, body, headers)` |
| `Helpers.normalizeAirQuality(value)` | `airQualityFromString()`, `airQualityFromInt()`, `airQualityLabel()` |
| Other `Helpers` methods | Removed |
| `setApiBaseUrl(url)` | `apiUrl` option |
| `isCredentialError(code)`, `isCrossRegionError(code)` and the code lists | Catch `VeSyncInvalidCredentialsError`, or inspect `getErrorInfo(code).errorType`. `getErrorInfo(-11261022)` is unknown; check `VeSyncLoginError.reason` for `'region_conflict'`. |
| `decodeJwtTimestamps(token)` | `getSession()?.issuedAt` and `expiresAt` |
| `DEHUMIDIFIER_MODES`, `DEHUMIDIFIER_HUMIDITY_RANGE`, `DehumidifierMode` | `device.modes`, `device.targetMinmax`, `string` |
| `TowerFanTemperatureDiagnostics` | Removed |
| Imports from `tsvesync/dist/lib/...` | Import from `tsvesync`. All driver classes are exported there. |

## All devices

| 1.x | 2.0 |
| --- | --- |
| `cid`, `deviceName`, `deviceType`, `deviceRegion`, `configModule` | Unchanged |
| `uuid` | `uuid`, `null` when absent |
| `macId` | `macId`, now read from the API's `macID` field |
| `deviceCategory` | `productType` |
| `deviceStatus` | `state.deviceStatus`, or `isOn` |
| `connectionStatus` | `state.connectionStatus`, or `isOnline` |
| `update()` | `update()` |
| `getDetails()` resolving a boolean | `update()`. `getDetails()` now resolves with nothing. |
| `display()`, `displayJSON()` | `toJSON()`, which returns an object |
| `shouldPollDetailsWhenOffline()` | Removed. All devices are polled by default. |
| `hasFeature(name)` | `supports(capability)`. `hasFeature()` remains but uses pyvesync's flags. |
| `details`, `config` (internal) | `state`, and `config` for the device map entry |
| `new SomeDevice(details, manager)` | `createDevice(details, manager)` |

### Errors

1.x turned nearly every failure into `false`, except that several drivers threw a plain `Error` for invalid input.

- Invalid or unsupported input now resolves `false`.
- Network errors, timeouts, non-200 HTTP statuses, rate limits and failed token renewal reject with a `VeSyncError` subclass. Wrap direct device calls in `try`/`catch`.
- A device error nested inside a successful response now counts as a failure. Several 1.x drivers ignored most of these.
- `device.lastResponse` describes the last API outcome.
- On most drivers a failed status read marks the device offline only when VeSync reports it offline.

### Features and capabilities

| 1.x `hasFeature()` | 2.0 |
| --- | --- |
| `'display'` | `supports('display')` |
| `'child_lock'` | `supports('childLock')` |
| `'timer'` | `supports('timer')` |
| `'air_quality'` | `supports('airQuality')` |
| `'filter_life'` | `supports('filterLife')` |
| `'night_light'` | `supports('nightlight')` |
| `'light_detection'` | `supports('lightDetection')` |
| `'auto_mode'`, `'sleep_mode'`, `'pet_mode'`, `'turbo_mode'` | `modes.includes('auto')` and so on. On humidifiers and fans use `'auto' in mistModes` or `'auto' in modes`. |
| `'warm'` | `supports('warmMist')` |
| `'drying'` | `supports('dryingMode')` |
| `'oscillation'`, `'mute'`, `'temperature'` | `supports()` with the same name |
| `'fan_rotate'` | `supportsFanRotate` |
| `'dimmable'`, `'color_temp'`, `'rgb_shift'` | `supports('brightness')`, `supports('colorTemp')`, `supports('color')` |
| `isFeatureSupportedInCurrentMode()` | Removed |

### Timers

| 1.x | 2.0 |
| --- | --- |
| `setTimer(hours)` | `setTimer(seconds, action?)` |
| `clearTimer()` | `clearTimer()` |
| `timer` | `state.timer`, a `Timer` or `null` |
| `timer.duration` | `state.timer.timerDuration`, or `timeRemaining` for the live countdown |
| `timer.action` | `state.timer.action` |

On many models `clearTimer()` returns `false` when no timer is known. Call `await device.refreshTimer()` first to load one set elsewhere.

## Air purifiers

Class: `VeSyncPurifier`. Collection: `devices.airPurifiers`.

| 1.x | 2.0 |
| --- | --- |
| `mode` | `state.mode` (`'unknown'` before the first read) |
| `speed` | `state.fanLevel`. `state.fanSetLevel` is the level chosen for manual mode. |
| none | `reportsFanSetLevel`, `true` where `state.fanSetLevel` is reported separately. It is `false` on Core and 131 purifiers, where `state.fanSetLevel` equals `state.fanLevel`. |
| `filterLife` | `state.filterLife` |
| `screenStatus` | `state.displayStatus`, or `state.displaySetStatus` for the setting |
| `childLock` | `state.childLock` |
| `airQuality`, `airQualityLevel` | `state.airQualityLevel` (1-4, or -1 if unknown) |
| `getNormalizedAirQuality()` | `state.airQualityLevel` and `state.airQualityString` |
| `airQualityValue` | `state.pm25` |
| `pm1`, `pm10`, `aqPercent` | `state.pm1`, `state.pm10`, `state.aqPercent` |
| `nightLight` | `state.nightlightStatus` |
| `lightDetection` (boolean) | `state.lightDetectionSwitch` (`'on'`/`'off'`) |
| `lightDetectionState` (boolean) | `state.lightDetectionStatus` (`'on'`/`'off'`) |
| `autoPreferenceType` | `state.autoPreferenceType` |
| `activeTime` (LV-PUR131S) | `state.activeTime` |
| `getSupportedModes()` | `modes` |
| `getMaxFanSpeed()` | `Math.max(...fanLevels)` |
| `getSupportedAutoPreferences()` | `autoPreferences` |
| `changeFanSpeed(speed)` | `setFanSpeed(speed)` |
| `setMode(mode)` | `setMode(mode)` |
| `autoMode()`, `manualMode()`, `sleepMode()`, `turboMode()`, `petMode()` | `setAutoMode()`, `setManualMode()`, `setSleepMode()`, `setTurboMode()`, `setPetMode()` |
| `setDisplay(on)` | `toggleDisplay(on)` |
| `setChildLock(on)` | `toggleChildLock(on)` |
| `setLightDetection(on)` | `toggleLightDetection(on)` |
| `setAutoPreference(preference?, roomSize?)` | `setAutoPreference(preference, roomSize?)`. The preference is required. |
| `turnOnDisplay()`, `turnOffDisplay()` | Unchanged |
| `setOscillation()`, `automaticStopOn()`, `automaticStopOff()` | Removed from purifiers |

On Vital Pet Pro, the OdorShield profiles moved:

| 1.x | 2.0 |
| --- | --- |
| `getSupportedAutoPreferences()` | `autoModeTypes` |
| `autoPreferenceType` | `state.autoModeType` |
| `setAutoPreference(profile?)` | `setAutoModeType(profile)`, or `setAutoMode()` for the last used profile |

Other changes:

- `setMode('auto')` on a Core 200S returns `false`. 1.x switched to manual.
- `setTimer()` no longer requires the device to be on.
- Except on the 131 models, `toggleDisplay()` updates only `state.displaySetStatus`. `state.displayStatus` follows on the next read.
- Drivers no longer schedule a background refresh after commands.
- LV-PUR131S has no child lock or timer control, and LV-RH131S has no timer control.
- Eleva 300X uses `VeSyncAirEleva` and has no auto preferences. LV-RH131S uses `VeSyncAirRH131`.

## Humidifiers

Class: `VeSyncHumidifier`. Collection: `devices.humidifiers`. `VeSyncSuperior6000S` now extends `VeSyncHumidifier`.

Two 1.x getters had misleading meanings. Check these first:

| 1.x | 2.0 |
| --- | --- |
| `humidity` on `VeSyncHumid200300S` (this was the target) | `state.targetHumidity` |
| `humidity` on other humidifiers, `currentHumidity` | `state.humidity` |
| `targetHumidity` | `state.targetHumidity` |
| `automaticStop` on `VeSyncHumid200300S` and `VeSyncHumid200S` (target reached) | `state.autoStopTargetReached` |
| `automaticStopConfigured`, `automaticStop` on `VeSyncHumid1000S` (the setting) | `state.automaticStop` |

| 1.x | 2.0 |
| --- | --- |
| `mode` | `state.mode` |
| `mistLevel` | `state.mistVirtualLevel`, on the same scale as `setMistLevel()` and `mistLevels`. `state.mistLevel` is the coarse 1-3 band on nine-level models. |
| `waterLacks`, `waterTankLifted`, `humidityHigh` | Same names on `state` |
| `screenStatus` | `state.displaySetStatus` |
| `configuration` | Individual fields: `state.targetHumidity`, `state.automaticStop`, `state.displaySetStatus` |
| `nightLightStatus`, `nightLightBrightness` | `state.nightlightStatus`, `state.nightlightBrightness` |
| `warmLevel` | `state.warmMistLevel` |
| `getSupportedModes()` | `Object.keys(mistModes)` |
| `getMaxFanSpeed()` | `Math.max(...mistLevels)` |
| none | `targetMinmax` (`[min, max]`) |
| none | `targetModes`, the modes in which a target humidity applies |
| none | `mistAdjustableInTargetMode`, `true` where a mist level can be chosen inside those modes (LV600S) |
| none | `autoStopBand`, the `{ stop, resume }` offsets from the target at which the unit stops and resumes misting |
| `setMistLevel(level)`, `changeFanSpeed(level)` | `setMistLevel(level)` |
| `setMode()`, `setAutoMode()`, `setManualMode()`, `setHumidity()` | Unchanged |
| `setDisplay(on)` | `toggleDisplay(on)` |
| `setAutomaticStop(on)` | `toggleAutomaticStop(on)` |
| `automaticStopOn()`, `automaticStopOff()` | `turnOnAutomaticStop()`, `turnOffAutomaticStop()` |
| `setNightLightBrightness(level)` | `setNightlightBrightness(level)` |
| `setNightLight(on, level?)` | `toggleNightlight(on)`, or `setNightlightBrightness(level)` |
| `setWarmLevel(level)` | `setWarmLevel(level)` |

Superior 6000S:

| 1.x | 2.0 |
| --- | --- |
| `temperature` (raw, tenths of °F) | `state.temperature` (°F) or `state.temperatureCelsius` |
| `filterLifePercentage` | `state.filterLife` |
| `dryingModeEnabled` (boolean) | `state.dryingModeAutoSwitch` (`'on'`/`'off'`) |
| `dryingModeState` (`'on'`, `'off'`, `null`) | `state.dryingModeState` (`'on'`, `'pause'`, `'done'`, `null`) |
| `dryingModeLevel` (`'low'`, `'high'`) | `state.dryingModeLevel`, the raw number (`1` was low, `2` high) |
| `dryingModeSecondsRemaining` | `state.dryingModeSecondsRemaining` |
| `setDryingModeEnabled(on)` | `toggleDryingMode(on)` |
| `details` | `state` |

Other changes:

- Modes, mist levels and target ranges are per model. LV600S and OasisMist models accept 40-80%. Classic 200S accepts levels 1-9 and Dual 200S levels 1-2.
- `state.mistLevel` keeps pyvesync's meaning. On nine-level models it is 1 for levels 1-3, 2 for 4-6 and 3 for 7-9. Code that used `mistLevel` from 1.x `VeSyncHumid200300S` or `VeSyncHumid1000S` needs `state.mistVirtualLevel`.
- LV600S reports its humidity mode as `'auto'`. It always stops at its target, so `supports('autoStop')` is `false`.
- Before `setHumidity()`, select a mode from `targetModes`. On the Superior 6000S that is `'humidity'`, so `setAutoMode()` is the wrong choice there.
- Commands no longer re-read the status, as some did in 1.x. `setMistLevel()` records the switch to manual only on the Classic 300S and Dual 200S. On other models call `setManualMode()` first. `state.displayStatus` follows power and mode changes on the next read.
- Warm mist and RGB night light control are now available on models that have them. In 1.x no discovered device used `VeSyncWarmHumidifier`. `rgbNightlightMinBrightness` gives the lowest RGB brightness.
- `setTimer()` without an action flips the current power state. Pass `'off'` for the 1.x behavior.

## Dehumidifiers

Class: `VeSyncDehumidifier`, now abstract. The driver is `VeSyncDehumidifierH251S`. Collection: `devices.dehumidifiers`.

| 1.x | 2.0 |
| --- | --- |
| `mode`, `humidity`, `targetHumidity`, `filterLife`, `childLock`, `workState`, `isDehumidifying`, `tankInPlace`, `errorCodes` | Same names on `state` |
| `speed` | `state.fanLevel` |
| `screenStatus` | `state.displaySetStatus` |
| `displayEnabled` (boolean) | `state.displaySetStatus === 'on'` |
| `humidityRange` (`{ min, max }`) | `targetMinmax` (`[min, max]`) |
| `changeFanSpeed(speed)` | `setFanSpeed(speed)` |
| `autoMode()`, `ventilationMode()` | `setMode('auto')`, `setMode('ventilation')` |
| `setDisplay(on)` | `toggleDisplay(on)` |
| `setChildLock(on)` | `toggleChildLock(on)` |
| `setMode()`, `setHumidity()`, `toggleSwitch()` | Unchanged |

Missing readings are `null` instead of `NaN`. Methods inherited from the purifier classes, such as `turnOnDisplay()`, are gone.

## Tower fans

Class: `VeSyncFanBase`. Driver: `VeSyncTowerFan`. Collection: `devices.fans`.

| 1.x | 2.0 |
| --- | --- |
| `mode` | `state.mode` |
| `speed` | `state.fanSetLevel`. `state.fanLevel` is the level currently running. |
| `temperature` | `state.temperature` (still tenths of °F) |
| `temperatureCelsius` | `state.temperatureCelsius`, `null` when unknown |
| `displayEnabled`, `displayState` | `state.displaySetStatus`, `state.displayStatus` |
| `screenStatus` | `state.displaySetStatus` |
| `oscillationEnabled`, `oscillationState` | `state.oscillationSetStatus`, `state.oscillationStatus` |
| `muteState` | `state.muteStatus` |
| `sleepPreference` | `state.sleepPreferenceType` and the other `state.sleep*` fields |
| `humidity`, `thermalComfort` | Same names on `state`, always `null` |
| `timerRemaining` | `state.timer?.timeRemaining ?? 0`, after `refreshTimer()` |
| `temperatureDiagnostics`, `scheduleCount`, `errorCode` | Removed |
| `getSupportedModes()` | `Object.keys(modes)` |
| `setMode(mode)`, `mode_toggle(mode)` | `setMode(mode)` |
| `setMode('advancedSleep')`, `setMode('manual')`, `setMode('off')` | `setMode('sleep')`, `setMode('normal')`, `turnOff()` |
| `normal_mode()`, `manual_mode()`, `sleep_mode()`, `advanced_sleep_mode()` | `setNormalMode()`, `setManualMode()`, `setSleepMode()`, `setAdvancedSleepMode()` |
| `changeFanSpeed(speed)` | `setFanSpeed(speed)`. In turbo mode `state.mode` becomes `'normal'`. |
| `setOscillation(on)`, `setOscillationOn()`, `setOscillationOff()` | `toggleOscillation(on)`, `turnOnOscillation()`, `turnOffOscillation()` |
| `setDisplay(on)`, `setMute(on)` | `toggleDisplay(on)`, `toggleMute(on)` |
| `setTimer(hours, action?)` | `setTimer(seconds, action?)` |
| `getTimer()` resolving a boolean | `update()` then `refreshTimer()`, resolving the `Timer` or `null` |

The on/off fields are now the strings `'on'` and `'off'`. Compare with `=== 'on'`, because `'off'` is truthy.

`supports('timer')` is `false` because real tower fans reject the timer commands that 1.x and pyvesync use. `setTimer()` and `clearTimer()` still send them. `setTimer()` no longer enforces the 12-hour limit, and `clearTimer()` no longer looks up the timer id.

To read a timer started on the fan or in the VeSync app, call `update()` and then `refreshTimer()`. `update()` alone leaves a cancelled timer in `state.timer`. See [divergences/fan.md](divergences/fan.md#tower-fan-timer).

## Outlets

Class: `VeSyncOutlet`. Collection: `devices.outlets`.

| 1.x | 2.0 |
| --- | --- |
| `getStatus()` | `await update()`, then `state.deviceStatus` |
| `getEnergyUsage()` | `await update()`, then read `state` |
| `(await getEnergyUsage()).power`, `.voltage` | `state.power`, `state.voltage` (numbers) |
| `.energy_today` | `state.energy` |
| `.energy_week`, `.energy_month`, `.energy_year` | `totalEnergy` of `state.weeklyHistory`, `state.monthlyHistory`, `state.yearlyHistory` |
| `updateEnergy()` | `updateEnergy()`, which now fetches all three histories |
| `getWeeklyEnergy()`, `getMonthlyEnergy()`, `getYearlyEnergy()` | Unchanged. Results are in `state.weeklyHistory` and its siblings. |
| `hasNightlight()` | `supports('nightlight')` |
| `turnOnNightlight()`, `turnOffNightlight()` | Unchanged. State is in `state.nightlightStatus`. |
| `subDeviceNo` | `subDeviceNo` on every device, `null` when absent |
| `isSubDevice` | `(subDeviceNo ?? 0) > 0` |

`update()` reads current power and energy but not history. Use `device.id` as a unique key, since both sockets of an outdoor plug share a `cid`. ESW10-USA uses `VeSyncESW10USA` and reports no energy monitoring.

## Switches

Class: `VeSyncSwitch`. Collection: `devices.switches`.

| 1.x | 2.0 |
| --- | --- |
| `activeTime` | `state.activeTime` |
| `isDimmable()` | `supports('brightness')` |
| `brightness` | `state.brightness` |
| `setBrightness(level)` | `setBrightness(level)`. Out-of-range values return `false` instead of being clamped. |
| `indicatorLightStatus` | `state.indicatorStatus` |
| `indicatorLightOn()`, `indicatorLightOff()` | `turnOnIndicatorLight()`, `turnOffIndicatorLight()` |
| `rgbLightStatus` | `state.backlightStatus` |
| `rgbLightValue` | `state.backlightRgb` |
| `rgbColorSet(r, g, b)` | `setBacklightColor(r, g, b)` |
| `rgbColorOn()`, `rgbColorOff()` | `turnOnRgbBacklight()`, `turnOffRgbBacklight()` |
| `getConfig()` | Removed |

Backlight commands on the ESWD16 no longer mark the dimmer as on.

## Bulbs

Class: `VeSyncBulb`. Collection: `devices.bulbs`. `VeSyncBulbXYD0001` is now `VeSyncBulbValcenoA19MC`.

| 1.x | 2.0 |
| --- | --- |
| `getBrightness()` | `state.brightness`, or `level` for the value `setLevel()` controls |
| `getColorTempPercent()` | `state.colorTemp` |
| `getColorTempKelvin()` | `state.colorTempKelvin` |
| `getColorHue()`, `getColorSaturation()`, `getColorValue()` | `state.hsv?.hue`, `state.hsv?.saturation`, `state.hsv?.value` |
| `getRGBValues()` | `state.rgb` |
| `getColorModel()` | `config.colorModel` (`null` for white bulbs) |
| `setBrightness(level)` | `setBrightness(level)`, or `setLevel(level)` to keep color mode |
| `setColorTemp(pct)`, `setColorTemperature(pct)` | `setColorTemp(pct)` |
| `setColor(h, s, v = 100)` | `setHsv(h, s, v)`. All three arguments are required. |
| `setHsv()`, `setRgb()` | Unchanged, and available on every color bulb |
| `enableWhiteMode()` | `setWhiteMode()` |

Every color bulb now reports both HSV and RGB, with hue 0-360 and saturation and value 0-100. 1.x passed the XYD0001's raw 0-10000 hue and saturation through unchanged, so drop any conversion you added for that. Out-of-range values return `false` instead of being clamped. `setWhiteMode()` on the ESL100MC uses full brightness.

## New families

Thermostats (`devices.thermostats`) and air fryers (`devices.airFryers`) have no 1.x counterpart. Neither has `turnOn()`. Code that switches every device should check for `VeSyncBaseToggleDevice`:

```typescript
import { VeSyncBaseToggleDevice } from 'tsvesync';

for (const device of client.devices) {
  if (device instanceof VeSyncBaseToggleDevice) await device.turnOff();
}
```

## Development tooling

The YAML files in `api/`, the `scripts/cli.ts` tool and the `test:*` scripts are gone. `npm test` runs the whole suite. The `tsvesync` command handles login and lists devices.
