# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0-beta.2] - 2027-01-01

### Added
- **Auto Stop Band**: `autoStopBand` on humidifiers gives the offsets from the target at which each model stops and resumes misting.
- **Fan Set Level**: `reportsFanSetLevel` on purifiers says whether the model reports `state.fanSetLevel` separately from `state.fanLevel`.

### Changed
- **Tower Fan Timer**: The tower fan (LTF-F422S) reports `capabilities.timer` as `false`, because real fans reject pyvesync's timer commands. `refreshTimer()` still follows a timer started on the fan or in the VeSync app.
- **LV600S Auto Stop**: `capabilities.autoStop` is `false` on the LUH-A602S, which always stops at its target and has no setting for it.

### Fixed
- **ESL100 Timers**: Timers are read from the single-object response real bulbs send, so `refreshTimer()` finds them and `clearTimer()` can cancel them. The ESW15, ESO15-TB and wall switches accept the same shape.
- **EU CS158 Fryers**: EU CS158 air fryers start in Celsius, so a cook can be started from an idle fryer.
- **XYD0001 Color**: `setHsv()` and `setRgb()` apply the requested brightness.
- **Vital 100S**: The LAP-V102S reports the `lightDetection` capability.
- **Core Purifiers**: `state.fanSetLevel` holds the reported fan level after a status read.
- **Fan Turbo Mode**: `setFanSpeed()` on a tower or pedestal fan in turbo mode sets `state.mode` to `'normal'`.
- **OasisMist 1000S Night Light**: `setNightlightBrightness(0)` turns the light off and keeps the previous brightness.
- **Debug Logging**: `debug: true` prints complete API requests and responses. Logs redact Bluetooth and sensor MAC addresses and the Wi-Fi network name.
- **Repeated Warnings**: An offline ESW10 no longer logs a warning on every poll, and a device that cannot be set up is reported once.

## [2.0.0-beta.1] - 2027-01-01

tsvesync has been rewritten as a port of [pyvesync](https://github.com/webdjoe/pyvesync) 3.7.0. The public API changed throughout. See the [migration guide](docs/MIGRATION.md).

### Added
- **New Devices**: The Levoit Aura thermostat, Cosori air fryers (CS137/CS158, CS358, TurboBlaze, Dual Blaze, CAF-TF101S/TF102S and Turbo Tower Pro), the LPF-R432S pedestal fan, Sprout Air, Vital Pet and Eleva 500X purifiers, the Sprout and LV600S (LUH-A603S) humidifiers, and WHOG, BSDOG and other smart plugs.
- **Two-Factor Authentication**: Complete login with an email, authenticator or backup code, and mark the client as trusted with `setDeviceTrust()`.
- **Sessions**: `connect()` restores a saved session or logs in. `FileSessionStore` keeps the session in a private file and remembers the terminal ID.
- **Command Line**: `tsvesync login` signs in interactively, including two-factor authentication, and saves a session. `tsvesync devices` prints redacted device details.
- **Capabilities**: `device.capabilities` and `device.supports()` report the controls and sensors each model really has.
- **Status Lag**: `device.statusLagSeconds` tells how long VeSync can report old status after a command, which is about three minutes on humidifiers and most purifiers.
- **Rate Limiting**: Optional request spacing, concurrency limit, backoff after rate-limit responses and a daily quota for background polling. `stats` reports usage.
- **Typed Errors**: `VeSyncError` subclasses for login, token, rate-limit, server and response failures. `device.lastResponse` describes the outcome of the last device request.
- **More Controls**: Countdown timers on outlets, switches and bulbs, `refreshTimer()` to read them on any device, night light and filter reset on purifiers, warm mist and RGB night lights on humidifiers, buzzer and self-cleaning on Vital Pet, and Health Protect and quiet period settings on Eleva.
- **Unit Helpers**: `temperatureCelsius` readings, Celsius thermostat setters, and `setLevel()` to dim a bulb without leaving color mode.
- **Client Features**: `checkFirmware()`, `unsupportedDevices`, `updateAllDevices()`, `pollFilter`, configurable `timeoutMs`, `clientName` and `transport`, and `close()`.
- **pyvesync Sync**: `npm run sync:pyvesync` regenerates the device map, error codes, enums and test fixtures from a pinned pyvesync release. A weekly workflow opens an issue when upstream changes.

### Changed
- **Breaking Change**: `VeSync` takes a single options object. `customLogger` is now `logger`, `onTokenChange` is `onSessionChange`, and `excludeConfig` is replaced by `pollFilter`.
- **Breaking Change**: Device readings live on `device.state`, and unknown values are usually `null`. Method names follow pyvesync, for example `setFanSpeed()` and `toggleChildLock()`.
- **Breaking Change**: `manager.devices` is a `DeviceContainer` with typed collections such as `devices.airPurifiers`. `VeSyncFan` is split into purifier, humidifier, dehumidifier and fan classes.
- **Breaking Change**: Failed logins, failed discovery and transport errors reject with an error. Invalid input and refused commands resolve `false`.
- **Breaking Change**: `setTimer()` takes seconds instead of hours.
- **Breaking Change**: Requires Node.js 22.12 or later. Only the package root and `tsvesync/cli` can be imported.
- Requests and response parsing follow pyvesync for the models it supports. Intentional differences are documented in [docs/divergences](docs/divergences/README.md).
- Discovery keeps existing device instances across refreshes. Devices are polled concurrently, including those listed as offline.
- Automatic re-login is shared between concurrent requests, limited to three attempts per five minutes, and stops when credentials are rejected or two-factor authentication is needed.
- 1.x sessions can still be loaded. `connect()` reuses a stored session only if it names the configured account.
- Logging is silent by default, configured per client, and redacts secrets and identifiers.
- The library has no runtime dependencies and uses the built-in `fetch`.

### Fixed
- Device errors nested inside a successful response are treated as failures.
- Accepted commands update local state on most devices, including power on Core purifiers.
- Outlets, wall switches, the ESL100 and the LV-PUR131S use the endpoints pyvesync uses. ESW10-USA and LV-RH131S have their own drivers.
- Humidifier modes, mist levels and target ranges are specific to each model, and the OasisMist 1000S receives the commands it expects.
- Cancelling a timer on Core and Vital purifiers and on humidifiers uses `delTimer` or `delTimerV2` with the timer ID.
- XYD0001 hue and saturation are converted between the standard ranges and the device's 0–10000 scale.
- `macId` is read from the correct API field.

### Removed
- **Breaking Change**: The legacy login fallback, login retry loop, `region` option and cross-region retry during discovery.
- `Helpers`, `setApiBaseUrl`, error code helpers, `decodeJwtTimestamps`, `updateInterval` and other 1.x-only members.
- The broad prefix fallback that assigned unknown models to an unrelated driver.
- Child lock and timer control on the LV-PUR131S, timer control on the LV-RH131S, and energy monitoring on the ESW10-USA, which pyvesync does not support.
- The YAML API specs, the interactive `scripts/cli.ts` tool and the `axios` and `js-yaml` dependencies.

### Tests
- `npm test` runs an offline `node:test` suite. Contract tests replay behavior recorded from pyvesync, and robustness tests exercise every model with malformed responses and invalid input.

### Documentation
- Rewrote the README and added a [migration guide](docs/MIGRATION.md), a [contributing guide](docs/CONTRIBUTING.md) and a generated [device list](docs/devices.md).

## [1.9.1] - 2026-12-25

### Fixed
- **Vital Pet Pro** ([#14](https://github.com/mickgiles/tsvesync/pull/14)) now reports power, mode, speed, PM2.5 and filter life through the bypassV2 purifier API. Previously, a running LAP-P501S could appear off. The model-specific `VeSyncAirBaseV2` subclass covers all five regional variants listed in pyvesync.
- Use the last known OdorShield profile for Auto, defaulting to Balanced. Manual restores the last manual speed (1–3). Display and child lock preserve device preferences. Timer commands use the V2 API. Device errors leave the last confirmed state intact.

### Tests
- Added `npm run test:vital-pet-pro` to CI for discovery, payloads, status parsing and rejected commands.

## [1.9.0] - 2026-12-25

### Added
- **Levoit LDH-H251S-WUS** ([#13](https://github.com/mickgiles/tsvesync/pull/13)) joins the fans collection as `VeSyncDehumidifier`. Control power, target humidity (35–70%), Auto and Ventilation modes, fan speed (1–3), display and child lock. Setting the fan speed switches to Ventilation.
- Read humidity, compressor activity, filter life, tank presence and device error codes. Missing humidity, target and filter readings return `NaN` so callers can distinguish them from zero.

### Tests
- Added `npm run test:dehumidifier` to CI for discovery, status parsing, request payloads, input validation and device-level errors.

## [1.8.1] - 2026-12-16

### Changed
- Declare Node.js 26 support and test it in CI ([#12](https://github.com/mickgiles/tsvesync/pull/12)).

## [1.8.0] - 2026-12-04

### Added
- **Eleva 300X Support** ([#11](https://github.com/mickgiles/tsvesync/pull/11)): Map `LAP-C341S-WUS`, `LAP-C341S-WUSZ` and `LAP-C341S-WEU` to `VeSyncAirBaseV2` with four manual speed levels, sleep/manual/auto modes and PM2.5/PM10 air quality. The spec is in `api/vesyncfan/LAP-C341S-WUSZ.yaml`, following pyvesync's `VeSyncAirEleva`. Unlisted `LAP-C341S` regional variants resolve through a `LAP-C341S` prefix fallback instead of the first LAP class.

### Tests
- **Eleva Coverage**: New `test:eleva` script, run in CI, checks the regional registrations and config, routes an unlisted `LAP-C341S-WJP` through device discovery, and asserts the exact power, speed and mode payloads.

## [1.7.2] - 2026-11-06

### Fixed
- **Tower Fan Temperature Parsing** ([homebridge-tsvesync #52](https://github.com/mickgiles/homebridge-tsvesync/issues/52)): Accept integer-formatted temperature strings, matching the latest pyvesync `TowerFanResult` deserialization. Keep missing and invalid readings unavailable instead of converting them to a false zero.

### Added
- **Safe Temperature Diagnostics**: Expose status-response presence, temperature-field presence, value type, and a finite numeric value for targeted Homebridge logging, without exposing full responses or device/account identifiers.

## [1.7.1] - 2026-11-06

### Fixed
- **VeSync Login App ID** ([homebridge-tsvesync #50](https://github.com/mickgiles/homebridge-tsvesync/issues/50)): Use VeSync's official `eldodkfj` app ID for `appID` and `sourceAppID` instead of a random value. Unsupported app IDs can fail the authorization-code exchange with `-11265129` ("login temporary auth code expired"), followed by a misleading "app version is too low" error from the legacy fallback.
- **Saved Session Migration**: Ignore historical random app IDs when restoring sessions or reusing the identity from expired credentials. Preserve the installation's terminal ID, and save the official app ID with refreshed sessions.

### Tests
- **Authentication App ID Coverage**: Require the official app ID in the offline cloud fixture and cover fresh login, recovery from a rejected saved token, and expired-session identity migration.

## [1.7.0] - 2026-11-05

### Fixed
- **LTF-F422S Tower Fan Controls** ([homebridge-tsvesync #5](https://github.com/mickgiles/homebridge-tsvesync/issues/5)): Use `setOscillationSwitch` with `oscillationSwitch`, `setDisplay` with `screenSwitch`, and the tower-specific `setTimer`/`getTimer`/`clearTimer` commands. Reject nested device errors before changing local state. Preserve timer IDs when cancelling, including timers recovered after restart.
- **Tower Fan Modes And Readback**: Support Normal, Auto, Turbo, and Sleep (`advancedSleep` on the wire), validate all 12 speeds, update accepted state immediately, and report mode, display, oscillation, mute, online status, and timer countdown from polling.
- **Japanese Tower Fan Model**: Recognize `LTF-F422S-WJP` while retaining the legacy `LTF-F422_WJP` alias. Remove the unsupported night-light capability.

### Added
- **Tower Fan Sensors And Metadata**: Add `temperatureCelsius` (the wire value is Fahrenheit times ten), configured display/oscillation getters, mute control, supported-mode metadata, and the public `VeSyncTowerFan` export. The existing raw `temperature` getter remains compatible.
- **Offline Tower Fan Regression Checks**: `npm run test:tower-fan` verifies all five model identifiers against explicit wire contracts and YAML fixtures, including both switch directions, modes, every speed, temperature conversion, timer recovery, and failure-state preservation.

## [1.6.1] - 2026-07-27

### Changed
- **Version Sync With homebridge-tsvesync 1.6.1**: Aligns the library version with the plugin's HomeKit name-sanitization fix ([homebridge-tsvesync #46](https://github.com/mickgiles/homebridge-tsvesync/issues/46)). That fix is entirely in the plugin layer — there are no functional library changes in this release, and the plugin's `tsvesync` dependency is repinned to 1.6.1 to keep the paired versions identical.

## [1.6.0] - 2026-07-27

### Fixed
- **🔒 Core-Series Child Lock Payload Corrected**: `VeSyncAirBypass.setChildLock()` sent `{state: <bool>}`, which the VeSync cloud does not recognize for this method; it now sends `{child_lock: <bool>}`, matching `pyvesync` and the VeSync app. Verified live against Core 200S and Core 300S hardware: the new payload round-trips through the cloud, the old one was silently ignored.
- **🔒 Vital/Everest Child Lock Uses The Correct Switch Payload**: `VeSyncAirBaseV2` inherited the Core-series setter and its payload, but the Vital 100S/200S and Everest Air report child lock as `childLockSwitch: 0|1` and expect the same key on writes (as `pyvesync` sends). A dedicated override now sends `{childLockSwitch: 0|1}`, uses the family's tolerant `checkV2Response` handling, and soft-fails on the feature-not-supported code `11000000` like the Core path.
- **👁️ Immediate Read-Back After Setting Child Lock**: Successful `setChildLock()` calls wrote `details.childLock` (camelCase) while the `childLock` getter reads `details.child_lock`, so the getter kept returning the stale value until the next poll and UI toggles snapped back. Both the Core and 131 setters now update the key the getter actually reads.
- **🔤 LV-PUR131S Child Lock String Parsing**: The 131 API reports `childLock` as `'on'`/`'off'` strings; `'off'` is truthy, so the device always read as locked. The parser now maps `'on'` (or boolean `true`) to locked and everything else to unlocked. Note child lock for LV-PUR131S is a tsvesync extension — `pyvesync` has no implementation for this model.

### Changed
- **🌀 LTF-F422S Tower Fans No Longer Advertise `child_lock`**: The tower-fan API neither reports nor accepts child lock (`pyvesync` parity: its LTF details model has no such field), yet the feature lists claimed it — `hasFeature('child_lock')` returned `true` and `setChildLock()` sent a payload the device ignores while reporting success. The feature is removed, so `setChildLock()` on an LTF now throws `Child lock not supported` instead of faking success.

### Tests
- **Child Lock Parity Coverage**: Adds `test/child-lock-parity.test.ts` (`npm run test:child-lock`) pinning the per-family request contracts against `pyvesync`, immediate getter read-back, the `11000000` soft-fail and hard-error paths, 131 string/boolean parsing, the LTF refusal, and that no background details refresh is scheduled.

## [1.5.2] - 2026-07-26

### Fixed
- **🌀 Core 200S/300S Fan Levels Corrected To Three**: `Core200S`, `Core300S`, `LAP-C201S-AUSR`, `LAP-C202S-WUSR`, `LAP-C301S-WJP`, `LAP-C302S-WUSB`, and `LAP-C301S-WAAA` declared `levels: [1, 2, 3, 4]`, but the hardware is Low/Med/High with sleep as a *mode* rather than a fourth level. `changeFanSpeed(4)` reported success while the device settled at 3, so callers mapping a UI control across the level range produced two identical top positions. Now matches `pyvesync`, which declares `fan_levels=list(range(1, 4))` for these models. The Core 400S/600S and LAP-C401S/C601S families keep four levels, which is correct for them.
- **⚡ Commanded Fan Speed Reflected Immediately**: `VeSyncAirBypass.changeFanSpeed()` now writes the accepted speed through to `details.speed`, sets `details.mode` to `manual`, and marks the device `on` — mirroring `pyvesync`'s `set_fan_speed`, which sets `fan_level`, `fan_set_level`, `mode`, and `device_status` after a successful `setLevel`. The `bypassV2` path already did this; the `airBypass` path did not, so callers read a stale speed until the next `getDetails()` and any UI slider snapped back to the previously reported value. State is only updated when the API call succeeds.

### Changed
- **📦 Editor Backup Files Excluded From The Published Package**: The `files` allowlist now excludes `*.bak`, `*.orig`, and `*.rej` anywhere in the tree. `src/**/*` had been shipping a stale `src/lib/fans/airBypass.ts.bak` — git-ignored, so never in the repository, but present in every published tarball since it was created and by now well over a year out of date. Excluding the patterns rather than just deleting the file stops any future backup or merge artifact from reaching npm.

## [1.5.1] - 2026-07-25

### Fixed
- **🔑 Token Refresh Retry Uses The New Token**: Requests retried after a re-login now rebuild their auth fields from the manager. Auth material is snapshotted into the request body and headers when they are built, so a retry previously re-sent the *rejected* token and failed with the very same token error that triggered the retry — making the recovery path a no-op. Only keys already present with a non-empty value are replaced, leaving auth-flow payloads that deliberately send empty `token`/`accountID` untouched.
- **🔒 Auth-Flow Requests No Longer Self-Deadlock**: Requests that are part of the authentication flow now skip the re-login retry via a new `skipAuthRetry` option. `login()` de-duplicates on an in-flight promise, so triggering a re-login from inside the auth flow made that promise await itself and never settle — a silent hang rather than an error.
- **📱 Stable Terminal Identity Across Logins**: The terminal id is generated once per installation, persisted with the session, and reused on every login instead of being regenerated. VeSync binds issued tokens to it via a `terminalId` JWT claim, so a fresh id made each login look like a brand-new device and triggered VeSync's "new login to your account" notifications.
- **⏱️ Expired Tokens Refreshed Before Use**: `update()` now checks the token's `exp` claim up front and re-authenticates when it has already passed, instead of spending a device-list request to be told the token expired. The check is deliberately conservative — a token that cannot be decoded, or that carries no `exp`, is left for the API to accept or reject.

### Changed
- **Clearer Session Recovery Logging**: Token-error retries log at debug while in progress and report the outcome afterward — `info` when re-authentication recovered automatically, `warn` when the request still failed. Failed re-authentication now logs an actionable error naming the credentials and country code as the things to check.

### Added
- **`restoreClientIdentity()`**: Lets a caller adopt the terminal/app id from a persisted session whose credentials it is discarding, so a fresh login still presents the same client to VeSync.
- **`isTokenExpired(skewSeconds)`**: Exposes the `exp`-claim check, with a default 60-second skew.

### Tests
- **Token Refresh Retry Coverage**: Adds `test/token-refresh-retry.test.ts` (`npm run test:token-refresh`) covering retry-with-refreshed-token, auth-flow retry suppression, terminal id stability across logins and hydration, and the expired-token pre-check.

## [1.5.0] - 2026-07-18

### Changed
- **Homebridge Release Version Sync**: Aligns the library version with homebridge-tsvesync 1.5.0 for the new Vital purifier Pet Mode switch; the existing `pet_mode` capability and `petMode()` API are unchanged.

## [1.4.11] - 2026-07-08

### Fixed
- **Vital/Everest Offline Detail Polling**: Allows LAP-V and LAP-EL bypassV2 purifiers to poll details even when the device list reports them offline, because their detail endpoint can recover current state more reliably than the list connection status while generic offline devices still skip avoidable detail calls.

### Tests
- **Offline Polling Opt-In Coverage**: Extends the Everest parity harness to verify Vital/Everest purifiers refresh details while generic offline devices remain skipped.

## [1.4.10] - 2026-07-07

### Fixed
- **Offline Device Detail Polling**: Skips detail refreshes for devices already marked offline by the VeSync device list, reducing avoidable API calls and noisy failures while preserving cached state until the device returns online.

## [1.4.9] - 2026-03-30

### Fixed
- **💧 Dual 200S Humidifier Write Method**: Scoped `bypassV2` `PUT` writes for `setMode()` and `setHumidity()` to Dual 200S / LUH-D301S variants only, because those models can silently ignore `POST` even when VeSync reports success. This fixes confirmed humidifier writes without changing behavior for unaffected models.

## [1.4.8] - 2026-03-27

### Changed
- Version sync with homebridge-tsvesync for the Dual 200S humidifier stale-refresh write fix (no functional library changes).

## [1.4.7] - 2026-02-02

### Changed
- Version sync with homebridge-tsvesync (no functional changes).

## [1.4.6] - 2026-01-25

### Fixed
- **🔑 Token Expiration Recovery (-11001022)**: Treats `-11001022` ("the token has expired") as a token error and performs a one-time re-login + retry, including cases where the API returns HTTP 200 with an error code in the response body.

## [1.4.5] - 2026-01-19

### Changed
- **🧩 Node 24 Compatibility**: Relaxed `engines.node` to allow installation on Node 24.x (no runtime changes).

## [1.4.4] - 2026-01-19

### Changed
- Version sync with homebridge-tsvesync (no functional changes).

## [1.4.3] - 2025-12-21

### Fixed
- **🌍 Cross-Region Session + Device Discovery Reliability**: Improved parity with pyvesync so persisted sessions and device discovery stay on the correct VeSync endpoint.
  - Normalizes hydrated sessions to derive the API base URL from stored region/country code (pyvesync-style), while preserving explicit API URL overrides
  - Retries device list once on cross-region responses using the server-provided region when available
- **🔑 Token Invalidation Recovery**: Treats `-11001000` (invalid/expired token) as a token error and performs a one-time re-login + device list retry (pyvesync-style).

### Changed
- **📝 Parity Notes + Diagnostics**: Expanded comments and docs around pyvesync auth/device discovery behavior to reduce confusion when reviewing payload differences (e.g., Step 2 omits `appID/sourceAppID`).

## [1.4.2] - 2025-12-09

### Changed
- Version sync with homebridge-tsvesync (no functional changes).

## [1.4.1] - 2025-12-09

### Fixed
- **🌡️ Core 300S/400S/600S Air Quality Sensor**: Added missing `air_quality` feature to all LAP-C301S, LAP-C302S, LAP-C401S, and LAP-C601S device configurations
  - LAP variant device codes (e.g., LAP-C401S-WUSR) now properly report air quality sensors in HomeKit
  - Resolves issue where Core 400S and other LAP variants did not show air quality sensor despite hardware support
  - All LAP-C series devices with air quality hardware now correctly expose air quality characteristics
- **🔧 Air Quality API Field Compatibility**: Added fallback support for multiple VeSync API response field formats
  - Now supports both snake_case (`air_quality`, `air_quality_value`) and PascalCase (`AQLevel`, `PM25`) field names
  - Handles different device firmware versions that use varying API field naming conventions
  - Improves air quality data reliability across different Core series device variants

### Added
- **🔍 Enhanced Air Quality Debug Logging**: Comprehensive diagnostic logging for air quality data parsing
  - Logs all available air quality API fields for troubleshooting device-specific issues
  - Helps identify which API response fields contain air quality data for different firmware versions
  - Additional debug logging for PM1, PM10, and AQ percentage fields when available
- **🎯 Smart Device Type Fallback Matching**: Implemented intelligent substring matching for LAP variant device codes
  - Automatically maps unknown LAP variant codes (e.g., "LAP-C401S-WUSR") to base model configurations
  - Supports future regional variants without requiring code changes
  - Includes comprehensive model number mappings for Core, Vital, LV-PUR, and Everest series
  - Provides future-proof device configuration lookup with detailed debug logging

### Changed
- **📊 LAP Device Configuration**: Updated all LAP-C series device configs to include air_quality feature
  - LAP-C301S-WJP, LAP-C302S-WUSB, LAP-C301S-WAAA (Core 300S variants)
  - LAP-C401S-WJP, LAP-C401S-WUSR, LAP-C401S-WAAA (Core 400S variants)
  - LAP-C601S-WUS, LAP-C601S-WUSR, LAP-C601S-WEU (Core 600S variants)

## [1.4.0] - 2025-10-26

### Added
- **🧪 Everest Parity Harness**: Introduced `test/everest-air-parity.test.ts` plus an `npm run test:everest` shortcut so we can continuously validate Everest Air behavior against the pyvesync reference models.
- **🚀 Convenience APIs**: `VeSyncAirBaseV2` now exposes `turboMode()` and `petMode()` helpers mirroring pyvesync’s public surface.

### Changed
- **⚙️ Mode & Preference Metadata**: Expanded `fanConfig` with explicit mode lists and auto preference arrays for Vital and Everest purifiers so downstream consumers can mirror pyvesync capabilities without hard-coding constants.
- **🌀 BypassV2 Mode Handling**: Normalized mode requests to lowercase, routed manual requests through `changeFanSpeed`, and cached turbo/auto sentinel state exactly the way pyvesync does—keeping state in sync even when the cloud reports fanSpeedLevel `255`.
- **📈 Everest Sensor Fields**: Ensured PM1/PM10/AQ percent readings and manual speed snapshots are persisted during mode and speed changes, closing gaps that previously caused the plugin to lose context after turbo/auto transitions.

### Tests
- **✅ Homebridge Interop**: Coordinated with the plugin suite to cover auto-sentinel mapping and turbo error handling, giving us cross-project regression coverage for the new behaviors.

## [1.3.13] - 2025-10-23

### Added
- **🌬️ Air Quality Helper**: Introduced `Helpers.normalizeAirQuality` and `VeSyncFan.getNormalizedAirQuality()` so pyvesync-style categorical levels are available alongside raw PM2.5 readings.

### Changed
- **📊 Purifier Metadata**: Bypass, AirBaseV2, and Air131 devices now persist normalized air quality level/label fields from the VeSync API to keep downstream consumers in lockstep with pyvesync.

## [1.3.12] - 2025-10-22

### Fixed
- **🧿 RGB & Indicator State Parity**: ESWD16 backlight updates now mark the dimmer as on, matching pyvesync so HomeKit stops flipping back to off after faceplate colour changes.

### Changed
- **🧾 Trace ID Alignment**: Bypass requests mint the same `APP…` trace IDs as pyvesync, eliminating the intermittent 400 responses VeSync emitted when random trace formats were used.

## [1.3.11] - 2025-10-22

### Fixed
- **🔌 ESWD16 Power & Brightness**: Replaced the deprecated `/dimmer/v1/*` calls with the bypass-v1 payloads (`dimmerPowerSwitchCtl`, `dimmerBrightnessCtl`) so HomeKit toggles and dimming succeed again.
- **💡 Indicator State**: Syncs indicator and RGB status from the cloud snapshot, eliminating stale state after third-party control.

### Changed
- **🧱 Request Builder**: Centralized the dimmer request body generation to include account, region, and trace metadata so future ESWD16 endpoints stay aligned with pyvesync.

## [1.3.10] - 2025-10-21

### Fixed
- **💡 ESL Bulb API Parity**: ESL100, ESL100CW, and ESL100MC devices now send the same `/SmartBulb/v1` and `/cloud/v2` payloads as pyvesync so power, brightness, and color updates succeed again.
- **📥 State Refresh Accuracy**: Normalized bypass responses so brightness, color temperature, and RGB state reflect the latest values returned by VeSync instead of stale snapshots.

### Changed
- **🎨 Bulb Color Helpers**: Added shared HSV→RGB conversion plus `setColorTemperature`, `setColor`, and getter helpers on the base `VeSyncBulb` to simplify downstream integrations.
- **🧭 Feature Detection**: Exposed `hasFeature` and color model metadata to match pyvesync, keeping the TypeScript surface aligned for consumers such as homebridge-tsvesync.

## [1.3.9] - 2025-10-05

### Fixed
- **🗻 EverestAir Power Control**: Updated bypassV2 requests to use `powerSwitch` payloads so EverestAir purifiers now toggle reliably from HomeKit and CLI scripts.
- **🎚️ Manual Speed Selection**: Align `setLevel` payloads with pyvesync, restoring manual fan speed control across EverestAir and Vital-series purifiers while keeping Core-series behavior unchanged.

### Changed
- **🤖 Auto-State Normalization**: Treat the `fanSpeedLevel` auto sentinel consistently so HomeKit surfaces the correct auto state instead of showing 100% rotation when the purifier is self-managing.

## [1.3.8] - 2025-09-19

### Fixed
- **🆔 UUID Parity for ESWD16**: All dimmer API requests now send the device UUID just like pyvesync, restoring on/off and indicator actions for the ESWD16 wall dimmer.
- **🔆 Brightness Payload Accuracy**: Brightness updates are transmitted as numeric values, ensuring the cloud accepts level changes triggered from HomeKit.
- **🌈 RGB Safety Checks**: RGB commands now normalize outgoing values so the locator ring reliably reflects HomeKit hue and saturation updates.

### Changed
- **📦 Library Surface**: `VeSyncDimmerSwitch` is exported from the top-level bundle, enabling downstream projects to access the ESWD16 helper directly.

## [1.3.7] - 2025-09-19

### Changed
- **🔗 Version Synchronization**: Aligned library version with homebridge-tsvesync v1.3.7; no code changes were required.

## [1.3.5] - 2025-09-19

### Changed
- **🔗 Release Alignment**: Version bump to keep tsvesync synchronized with homebridge-tsvesync v1.3.6. No library code changes; existing ESWD16 dimmer, RGB, and locator light APIs remain intact.

## [1.3.4] - 2025-09-18

### Changed
- **🔗 Release Alignment**: Version bump to keep tsvesync in lock-step with homebridge-tsvesync v1.3.4. Library APIs for ESWD16 dimmer brightness, RGB indicator, and locator light control remain unchanged and fully compatible.

## [1.3.3] - 2025-01-05

### Changed
- **📦 Version Synchronization**: Updated to 1.3.3 to maintain alignment with homebridge-tsvesync v1.3.3 enhancements
- **🔄 Cross-Project Compatibility**: Full support for timeout chain fixes and enhanced session management in homebridge-tsvesync
- **📚 Documentation**: Comprehensive release notes including all changes from 1.2.0 onwards

### Summary of Features from v1.2.0 onwards

This version maintains full compatibility with all session management features introduced in v1.2.0 and enhanced through v1.3.3, supporting the comprehensive timeout chain improvements added in homebridge-tsvesync v1.3.3.

#### Session Management System (v1.2.0-1.3.3)
- **🔐 Complete Session Persistence**: Comprehensive token lifecycle management with SessionStore interface
- **⏰ Advanced Proactive Token Refresh**: Intelligent JWT token refresh before expiration with enhanced scheduling (Enhanced in v1.3.0)
- **🔄 Automatic Token Refresh**: Session hydration and refresh across application restarts
- **📊 JWT Token Support**: Built-in JWT decoding for expiration and issuance timestamp extraction with normalized precision (Enhanced in v1.3.2)
- **🔔 Event System**: onTokenChange callbacks for real-time session state monitoring
- **🛡️ Secure Storage**: Session data persistence with proper file permissions (0o600)
- **🚫 Concurrent Login Protection**: Promise-based coordination prevents simultaneous login attempts
- **🌍 Cross-Region Resilience**: Enhanced authentication failure handling across US/EU regions
- **🎯 Timeout Chain Compatibility**: Support for extended timeout scenarios with chained timers (v1.3.3)

Full changelog: https://github.com/mickgiles/tsvesync/blob/main/CHANGELOG.md

## [1.3.2] - 2025-01-05

### Fixed
- **🔧 JWT Timestamp Precision Normalization**: Enhanced JWT token timestamp handling for consistent processing
  - **📊 Timestamp Standardization**: Automatically normalizes millisecond timestamps to seconds for consistent handling
  - **🛡️ Edge Case Prevention**: Fixes compatibility issues with tokens that use millisecond precision (>1e11)
  - **⚡ Improved Reliability**: Ensures accurate token expiration calculations across different token formats
  - **🔄 Backward Compatibility**: Maintains support for both second and millisecond timestamp formats

### Enhanced
- **📈 Session Management Robustness**: Improved session persistence and validation flows
  - **🔍 Enhanced Error Handling**: Better error messages and logging for session hydration failures
  - **💾 Optimized Persistence**: Best-effort session saving immediately after successful authentication
  - **📝 Detailed Logging**: Comprehensive debug information for session lifecycle events
  - **🛡️ Validation Improvements**: Enhanced session validation with better timestamp handling

### Technical Details
- **🏗️ Timestamp Normalization**: Automatic detection and conversion of millisecond timestamps to seconds
- **📊 Consistent Processing**: All JWT timestamp operations now use normalized second-precision values
- **🔄 Compatibility Layer**: Maintains compatibility with both timestamp formats from different VeSync regions
- **⚡ Performance**: Optimized session management with reduced overhead and better error recovery

## [1.3.1] - 2025-09-04

### Fixed
- **🔧 Enhanced Token Expiration Detection**: Improved authentication reliability and error handling
  - **⚡ Prioritized HTTP Status Codes**: Token expiration detection now prioritizes HTTP 401/419 status codes over message content
  - **🎯 Refined Pattern Matching**: Improved regex pattern for token expired message detection to be more precise
  - **🛡️ Streamlined Error Logic**: Simplified authentication failure detection for better reliability
  - **📈 Better Error Handling**: Enhanced handling of authentication-related errors across different scenarios

### Changed
- **🔄 Authentication Flow Optimization**: Improved token expiration detection sequence for more reliable re-authentication
- **📊 Error Code Priority**: HTTP status codes (401, 419) now take precedence over error message parsing
- **🎯 Pattern Specificity**: More specific regex pattern for token expired messages reduces false positives

### Technical Details
- **🏗️ Detection Sequence**: Reordered token expiration checks to prioritize HTTP status codes first
- **🔧 Regex Enhancement**: Updated token expired pattern from general `/token|login/i` to specific `/token\s*expired/i`
- **📦 Error Handling**: Maintained backward compatibility while improving detection accuracy
- **⚡ Performance**: Reduced false positive detections for more efficient re-authentication

## [1.3.0] - 2025-09-04

### Added
- **🚀 Enhanced Session Management**: Advanced token lifecycle management for homebridge-tsvesync integration
  - **⏰ Proactive Token Refresh Support**: Full compatibility with homebridge-tsvesync v1.3.0 proactive token refresh
  - **🔄 Advanced Scheduling Integration**: Supports intelligent refresh scheduling based on JWT token lifetime
  - **📊 Enhanced JWT Decoding**: Built-in support for accurate token lifetime tracking with issuance time (iat)
  - **🔔 Callback System**: Comprehensive onTokenChange callback support for real-time session monitoring
  - **🛡️ Reliability Features**: Foundation for uninterrupted long-running Homebridge sessions

### Changed
- **📦 Version Synchronization**: Updated to v1.3.0 to maintain alignment with homebridge-tsvesync enhancements
- **🔄 API Compatibility**: Enhanced session management APIs to support advanced token refresh strategies
- **📚 Documentation**: Comprehensive release notes including all token refresh enhancements

### Enhanced
- **🔐 Session Persistence**: Improved session persistence system with enhanced reliability
  - **🎯 Token Lifecycle**: Advanced token lifecycle management with proactive refresh support
  - **📈 Integration**: Seamless integration with homebridge-tsvesync proactive token refresh system
  - **⚡ Performance**: Optimized for long-running applications with intelligent refresh scheduling
  - **🛡️ Stability**: Enhanced session stability for continuous operation environments

### Summary of All Features from v1.2.0 onwards

This version maintains full compatibility with all session management features and adds comprehensive support for the advanced proactive token refresh capabilities in homebridge-tsvesync v1.3.0.

#### Session Management System (v1.2.0-1.3.0)
- **🔐 Complete Session Persistence**: Comprehensive token lifecycle management with SessionStore interface
- **⏰ Proactive Token Refresh**: Advanced JWT token refresh before expiration (Enhanced in v1.3.0)
- **🔄 Automatic Token Refresh**: Session hydration and refresh across application restarts
- **📊 JWT Token Support**: Built-in JWT decoding for expiration and issuance timestamp extraction
- **🔔 Event System**: onTokenChange callbacks for real-time session state monitoring
- **🛡️ Secure Storage**: Session data persistence with proper file permissions (0o600)
- **🚫 Concurrent Login Protection**: Promise-based coordination prevents simultaneous login attempts
- **🌍 Cross-Region Resilience**: Enhanced authentication failure handling across US/EU regions

Full changelog: https://github.com/mickgiles/tsvesync/blob/main/CHANGELOG.md

## [1.2.2] - 2025-09-04

### Changed
- **📦 Version Synchronization**: Updated to 1.2.2 to maintain alignment with homebridge-tsvesync enhancements
- **🔄 Compatibility**: Full support for proactive token refresh functionality in homebridge-tsvesync
- **📚 Documentation**: Comprehensive release notes including all changes from 1.2.0 onwards

### Summary of Features from v1.2.0 onwards

This version maintains full compatibility with the enhanced session management features introduced in v1.2.0 and supports the proactive token refresh capabilities added in homebridge-tsvesync v1.2.2.

#### Session Management System (v1.2.0)
- **🔐 Complete Session Persistence**: Comprehensive token lifecycle management with SessionStore interface
- **🔄 Automatic Token Refresh**: Session hydration and refresh across application restarts
- **📊 JWT Token Support**: Built-in JWT decoding for expiration and issuance timestamp extraction
- **🔔 Event System**: onTokenChange callbacks for real-time session state monitoring
- **🛡️ Secure Storage**: Session data persistence with proper file permissions (0o600)
- **🚫 Concurrent Login Protection**: Promise-based coordination prevents simultaneous login attempts
- **🌍 Cross-Region Resilience**: Enhanced authentication failure handling across US/EU regions

Full changelog: https://github.com/mickgiles/tsvesync/blob/main/CHANGELOG.md

## [1.2.1] - 2025-09-04

### Changed
- **📦 Re-release**: Version 1.2.1 re-release with comprehensive release notes from 1.2.0
- **📝 Documentation**: Enhanced release documentation and changelog formatting
- **🔄 Version Alignment**: Synchronized version numbers across tsvesync and homebridge-tsvesync

## [1.2.0] - 2025-09-04

### Added
- **🔐 Session Management System**: Comprehensive session persistence and token lifecycle management
  - **💾 Session Persistence**: New `Session` and `SessionStore` interfaces for persistent authentication state
  - **🔄 Token Lifecycle**: Automatic session hydration and token refresh across application restarts
  - **📊 JWT Decoding**: Built-in JWT token parsing to extract expiration and issued timestamps
  - **🔔 Event System**: `onTokenChange` callbacks for session state monitoring
  - **🛡️ Secure Storage**: Session data persistance with proper file permissions (0o600)

- **⚡ Enhanced Authentication Flow**: Improved login reliability and concurrency management
  - **🚫 Concurrent Login Protection**: Prevents multiple simultaneous login attempts with promise-based coordination
  - **🔄 Smart Re-authentication**: Enhanced token expiration detection with broader HTTP status code handling
  - **🌍 Cross-Region Resilience**: Better handling of authentication failures across US/EU regions
  - **📝 Detailed Error Messages**: Comprehensive error messaging for authentication troubleshooting

### Changed
- **🔧 API Integration**: Enhanced authentication system with session callbacks
  - **📦 Export Surface**: Added session utilities (`Session`, `SessionStore`, `decodeJwtTimestamps`) to public API
  - **🔗 Event Integration**: Support for `sessionStore` and `onTokenChange` parameters in VeSync constructor
  - **🛡️ Token Validation**: Improved token expiration detection with HTTP 401/419 status code handling
  - **🔄 State Management**: Automatic session state emission on successful authentication

### Fixed
- **🔒 Authentication Reliability**: Enhanced token expiration and re-authentication logic
  - **⏰ Expiration Detection**: More comprehensive token expiration detection patterns
  - **🔄 Auto-Retry Logic**: Improved automatic re-login on authentication failures
  - **🌐 Multi-Region Support**: Better cross-region error handling and fallback mechanisms
  - **📊 State Consistency**: Consistent authentication state management across library lifecycle

### Technical Details
- **🏗️ New Session Architecture**: Complete session persistence layer with secure file-based storage
- **🔧 Constructor Enhancement**: New optional `sessionStore` and `onTokenChange` parameters
- **📦 JWT Utilities**: Built-in JWT decoding without external dependencies
- **🔄 Promise Coordination**: Login method now uses promise-based concurrency control
- **🛡️ Enhanced Validation**: Improved HTTP status code and message pattern recognition for auth failures

## [1.1.2] - 2025-09-03

### Changed
- **🔄 Synchronized Release**: Version bump to v1.1.2 to align with homebridge-tsvesync v1.1.2 sleep mode enhancements
  - **🌙 Enhanced Sleep Mode Support**: This version supports the improved sleep mode speed control in homebridge-tsvesync v1.1.2
  - **🎛️ Better Speed Mapping**: Improved compatibility with enhanced speed control logic in the homebridge plugin
  - **📱 HomeKit UX**: The homebridge plugin v1.1.2 now provides better sleep mode integration and speed control
  - **🔧 Performance Optimizations**: Support for consolidated and optimized speed conversion logic

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and fully backward compatible
- **🔗 Cross-Project Alignment**: This version aligns with homebridge-tsvesync v1.1.2 sleep mode control improvements
- **📦 Publishing**: Published to npm to enable homebridge-tsvesync v1.1.2 dependency alignment
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All device methods continue to work as expected with enhanced HomeKit sleep mode functionality

## [1.1.1] - 2025-08-30

### Changed
- **🔄 Synchronized Release**: Version bump to v1.1.1 to align with homebridge-tsvesync v1.1.1 patch release
  - **⚡ HomeKit Responsiveness**: This version supports the enhanced on/off functionality in homebridge-tsvesync v1.1.1
  - **🎯 Immediate Feedback**: Improved compatibility with instant HomeKit UI feedback while API calls are processed
  - **🛡️ Error Recovery**: Support for error handling with state reversion in the homebridge plugin
  - **🔧 Speed Restoration**: Enhanced speed restoration logic for Air131 and other device models
  - **📱 Better UX**: The homebridge plugin v1.1.1 now provides more responsive device control

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and fully backward compatible
- **🔗 Cross-Project Alignment**: This version aligns with homebridge-tsvesync v1.1.1 on/off improvements
- **📦 Publishing**: Published to npm to enable homebridge-tsvesync v1.1.1 dependency alignment
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All device methods continue to work as expected with enhanced HomeKit responsiveness

## [1.1.0] - 2025-08-29

### Changed
- **🔄 Synchronized Release**: Version bump to v1.1.0 to align with homebridge-tsvesync v1.1.0 major improvements
  - **🆕 Air Quality Sensor Separation**: This version supports the new separated air quality sensor functionality in homebridge-tsvesync v1.1.0
  - **🎯 Core Series Enhancement**: Improved compatibility with enhanced Core series filter life detection in the homebridge plugin
  - **🔧 API Stability**: All core tsvesync functionality remains stable while supporting enhanced HomeKit integration features
  - **📱 HomeKit Benefits**: The homebridge plugin v1.1.0 now provides separated air quality sensors and improved service hierarchy

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and fully backward compatible
- **🔗 Cross-Project Alignment**: This version aligns with homebridge-tsvesync v1.1.0 which includes significant air purifier improvements
- **📦 Publishing**: Published to npm to enable homebridge-tsvesync v1.1.0 dependency alignment
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All air purifier device methods continue to work as expected with enhanced HomeKit integration

## [1.0.123] - 2025-08-29

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.123
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.123 which contains Core300S HomeKit controls display fixes
  - **📱 HomeKit Enhancement**: The homebridge plugin now sets AirPurifier service as primary service for proper control display
  - **🔧 Technical Improvement**: Plugin v1.0.123 adds proper service hierarchy with AirQualitySensor linked as secondary service
  - **📊 Core300S Fix**: Homebridge plugin v1.0.123 resolves Core300S showing info page instead of controls in HomeKit
  - **🛡️ Service Hierarchy**: Plugin now uses correct setPrimaryService() configuration for all air purifiers

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.123 includes comprehensive Core300S HomeKit display improvements
  - **✅ Control Display**: Core300S devices now show control settings instead of info page in HomeKit
  - **🔧 Service Configuration**: Plugin uses proper primary service setup with linked secondary services
  - **🛡️ Backward Compatibility**: All existing device support continues to work with enhanced HomeKit display

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.123 Core300S HomeKit display fixes
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All air purifier device methods continue to work as expected with enhanced HomeKit integration

## [1.0.122] - 2025-08-29

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.122
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.122 which contains Core300S HomeKit tile fixes
  - **📱 HomeKit Integration**: The homebridge plugin now always registers filter characteristics for all air purifiers
  - **🔧 Technical Enhancement**: Plugin v1.0.122 uses consistent filter characteristic setup approach like reference implementations
  - **📊 Core300S Fix**: Homebridge plugin v1.0.122 resolves missing filter and mode settings in Core300S HomeKit tile
  - **🛡️ Universal Approach**: Plugin now uses unified characteristic setup for all air purifiers

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.122 includes comprehensive Core300S HomeKit tile improvements
  - **✅ Device Compatibility**: Core300S devices now show all expected filter and mode characteristics in HomeKit
  - **🔧 Technical Enhancement**: Plugin uses always-register approach for filter characteristics like proven reference plugins
  - **🛡️ Backward Compatibility**: All existing device support continues to work with enhanced HomeKit integration

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.122 Core300S HomeKit tile fixes
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All air purifier device methods continue to work as expected with enhanced HomeKit integration

## [1.0.121] - 2025-08-29

### Fixed
- **🎯 Core200S Speed Level Configuration**: Updated Core200S to have 4 speed levels [1, 2, 3, 4] instead of 3
  - **✅ Sleep Mode Support**: Sleep mode is now correctly treated as speed level 1, matching reference plugin behavior
  - **🔧 Technical Enhancement**: Aligns with proven working implementation from reference homebridge-levoit-air-purifier plugin
  - **📱 HomeKit Impact**: Ensures proper speed control and display in HomeKit for Core200S devices
  - **🛡️ Backward Compatibility**: All existing functionality preserved while fixing speed level handling

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.121
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.121 which contains simplified HomeKit characteristic setup
  - **📊 HomeKit Integration**: The homebridge plugin now uses a much simpler, more reliable characteristic setup approach
  - **📚 Library Enhancement**: Core200S speed levels updated to match working reference implementation
  - **🔧 Plugin Improvement**: Homebridge plugin v1.0.121 eliminates complex characteristic handling in favor of proven approach

### Technical Notes
- **📚 Speed Level Update**: Core200S levels changed from [1, 2, 3] to [1, 2, 3, 4] in fanConfig
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.121 simplified characteristic setup improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Reference Alignment**: Changes based on analysis of working homebridge-levoit-air-purifier plugin

## [1.0.120] - 2025-08-29

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.120
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.120 which contains comprehensive Core300S debugging and characteristic display improvements
  - **📊 HomeKit Integration**: The homebridge plugin now has extensive debugging capabilities and enhanced Core300S support
  - **📚 Library Status**: No changes to tsvesync library itself - all device methods continue to work correctly
  - **🔧 Plugin Enhancement**: Homebridge plugin v1.0.120 includes enhanced diagnostic logging, improved characteristic handling, and Core300S-specific fixes

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.120 includes comprehensive Core300S fixes and enhanced debugging
  - **✅ Device Compatibility**: Core300S and other air purifier devices have improved characteristic detection and setup
  - **🔧 Technical Enhancement**: Plugin now has extensive logging and debugging capabilities for troubleshooting device issues
  - **🛡️ Backward Compatibility**: All existing device support continues to work as before

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.120 comprehensive debugging and Core300S improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All air purifier device methods continue to work as expected with enhanced HomeKit integration

## [1.0.119] - 2025-08-29

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.119
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.119 which fixes Core300S HomeKit characteristic display
  - **📊 HomeKit Integration**: The homebridge plugin now properly displays filter life and mode characteristics for Core300S devices
  - **📚 Library Status**: No changes to tsvesync library itself - all device methods continue to work correctly
  - **🔧 Plugin Enhancement**: Homebridge plugin v1.0.119 removes Core300S from special rotation speed handling that was disrupting AirPurifier service

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.119 resolves Core300S filter life and mode characteristic display issues
  - **✅ Device Compatibility**: Core300S devices now properly show all expected features in HomeKit tile
  - **🔧 Technical Enhancement**: Plugin now uses standard rotation speed setup for Core300S, preserving service integrity
  - **🛡️ Backward Compatibility**: Core200S continues to work with its special handling as before

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.119 Core300S characteristic display improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All Core series device methods continue to work as expected with proper HomeKit integration

## [1.0.118] - 2025-08-28

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.118
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.118 which fixes Core300S filter characteristics in HomeKit
  - **📊 HomeKit Integration**: The homebridge plugin now properly displays filter life and mode characteristics for Core300S devices
  - **📚 Library Status**: No changes to tsvesync library itself - all device methods continue to work correctly
  - **🔗 Plugin Enhancement**: Homebridge plugin v1.0.118 fixes characteristic setup to ensure filter life and mode controls appear in HomeKit

## [1.0.117] - 2025-08-28

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.117
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.117 which fixes Core300S device classification
  - **📊 Device Classification**: The homebridge plugin now uses case-insensitive device type detection for Core, Vital, and EverestAir series
  - **📚 Library Status**: No changes to tsvesync library itself - all device type methods continue to work correctly
  - **🔗 Plugin Enhancement**: Homebridge plugin v1.0.117 fixes Core300S recognition as AirBypass device for full feature support

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.117 resolves Core300S mode switch and filter life display issues
  - **✅ Device Compatibility**: Core300S and other mixed-case device types now properly classified in HomeKit
  - **🔧 Detection Enhancement**: Plugin now handles device types like "Core300S" (mixed case) vs "CORE300S" (uppercase)
  - **🛡️ Future-Proofing**: Case-insensitive detection prevents similar issues with other device models

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.117 device classification improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Device Support**: All Core series device methods continue to work as expected with mixed or uppercase type strings

## [1.0.116] - 2025-08-28

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.116
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.116 which fixes Core300S and other Core series filter life detection
  - **🏠 Filter Integration**: The homebridge plugin now has enhanced device type detection for Core series air purifiers
  - **📚 Library Status**: No changes to tsvesync library itself - all device detection methods continue to work correctly
  - **🔗 Plugin Enhancement**: Homebridge plugin v1.0.116 improves Core series device type pattern matching for filter life support

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.116 resolves filter life display issues for Core300S and variants
  - **✅ Device Compatibility**: All Core series air purifiers now properly show filter life characteristics in HomeKit
  - **🔧 Detection Enhancement**: Plugin now handles Core series models that report without "Core" prefix (e.g., "300S" instead of "Core300S")
  - **🧹 Pattern Matching**: Enhanced device type detection for LAP-C301S, LAP-C302S, and other Core series variants

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.116 Core series detection improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Filter Support**: All Core series device filter life methods continue to work as expected

## [1.0.115] - 2025-08-28

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.115
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.115 which fixes filter life display in HomeKit
  - **🏠 Filter Integration**: The homebridge plugin now properly displays filter life characteristics on air purifier accessories
  - **📚 Library Status**: No changes to tsvesync library itself - all filter life methods continue to work correctly
  - **🔗 Plugin Enhancement**: Homebridge plugin v1.0.115 moves filter characteristics from separate service to main AirPurifier service

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📱 HomeKit Benefits**: Homebridge plugin v1.0.115 resolves filter life display issues in Home app
  - **✅ Device Compatibility**: All VeSync air purifiers continue to work correctly with improved filter characteristic handling
  - **🔧 Service Architecture**: Plugin now uses HomeKit-compatible service structure for filter life display
  - **🧹 Migration Support**: Automatic cleanup of old filter services during plugin updates

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.115 filter life display improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations
- **🎛️ Filter Support**: All device filter life methods (`filterLife`, `details.filter_life`) continue to work as expected

## [1.0.114] - 2025-08-28

### Changed
- **🔄 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.114
  - **🎯 Related Fix**: This release corresponds to homebridge-tsvesync v1.0.114 which fixes air quality sensor detection issues
  - **📚 Library Status**: No changes to tsvesync library itself - all methods including `hasFeature()` continue to work correctly
  - **🔗 Plugin Integration**: The homebridge plugin v1.0.114 now properly handles synchronous feature detection methods
  - **⚙️ Proxy Compatibility**: Ensures compatibility with improved API proxy handling in homebridge-tsvesync

### Fixed
- **🔄 Version Synchronization**: Maintains synchronized versioning with homebridge-tsvesync per project requirements
  - **📊 Plugin Benefits**: Homebridge plugin v1.0.114 resolves phantom air quality service issues on devices without sensors
  - **✅ Device Compatibility**: All VeSync devices continue to work correctly with improved feature detection in the plugin
  - **🔍 Diagnostic Improvements**: Plugin now has cleaner logging while maintaining debug capability

### Technical Notes
- **📚 Library Integrity**: All tsvesync core functionality remains unchanged and stable
- **🔗 Cross-Project**: This version aligns with homebridge-tsvesync v1.0.114 air quality detection improvements
- **📦 Publishing**: Will be published to npm to enable homebridge-tsvesync dependency update
- **🔄 Compatibility**: Maintains full backward compatibility with all existing implementations

## [1.0.113] - 2025-08-28

### Fixed
- **🔗 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.113
  - **🚨 Critical Stability Fix**: Related to the resolution of crash issues introduced in homebridge-tsvesync v1.0.112
  - **⚙️ Proxy Chain Safety**: The homebridge plugin now uses synchronous wrapper functions instead of direct returns for bypassed methods
  - **📋 Library Status**: All tsvesync library methods continue to work correctly - the crashes were in the homebridge plugin's proxy handling
  - **🎯 Maintained Functionality**: Core 200S air quality detection fix remains active while preventing crashes

### Changed
- **🔄 Version Synchronization**: Bumped version to maintain compatibility with homebridge-tsvesync v1.0.113
  - **✅ Library Integrity**: This library's methods including `hasFeature()` continue to work correctly
  - **🔧 Plugin Integration**: The homebridge plugin v1.0.113 now safely handles bypassed methods without crashes
  - **📱 Device Compatibility**: All supported VeSync devices maintain proper functionality
  - **🛡️ Enhanced Safety**: Plugin proxy now uses safer synchronous wrapper approach for bypassed methods

### Technical Notes
- **✅ Library Functionality**: All tsvesync methods work as expected - no changes needed in the core library
- **🔗 Plugin Integration**: The homebridge plugin v1.0.113 resolves crash issues while maintaining all library compatibility
- **📱 Device Support**: Confirmed working with all supported VeSync devices including Core series, Vital series, and LAP series
- **🎉 Resolution**: The v1.0.112 crash issue has been resolved through improved proxy safety in homebridge-tsvesync v1.0.113

## [1.0.112] - 2025-08-28

### Fixed
- **🔗 Synchronized Release**: Version bump to maintain synchronization with homebridge-tsvesync v1.0.112
  - **🎯 Core 200S Air Quality Fix**: Related to the definitive fix for Core 200S air quality phantom service issue in homebridge-tsvesync v1.0.112
  - **⚙️ Technical Details**: The homebridge plugin now correctly handles the bypass logic to ensure `hasFeature('air_quality')` returns actual boolean values
  - **📋 Library Status**: All tsvesync device methods work correctly - the issue was in homebridge plugin's API proxy wrapper logic

### Changed
- **🔄 Version Synchronization**: Bumped version to maintain compatibility with homebridge-tsvesync v1.0.112
  - **⚠️ Critical Fix**: The definitive Core 200S air quality detection fix is implemented in homebridge-tsvesync v1.0.112
  - **🔧 Library Integrity**: This library's feature detection methods work correctly and are now properly handled by the plugin
  - **🎯 Confirmed Functionality**: `hasFeature('air_quality')` method returns correct boolean values for all device types

### Technical Notes
- **✅ Library Functionality**: All tsvesync device methods including `hasFeature()` work correctly and return the expected synchronous types
- **🔗 Plugin Integration**: The homebridge plugin v1.0.112 now correctly bypasses rate limiting for configuration methods before async wrapping
- **📱 Device Compatibility**: Confirmed working with Core 200S (no air quality), Core 300S+ (with air quality), and all other supported VeSync devices
- **🎉 Resolution**: The phantom air quality service issue has been definitively resolved through proper proxy bypass logic

## [1.0.111] - 2025-08-28

### Fixed
- **🔧 Core 200S Air Quality Detection**: Related to the definitive fix for Core 200S air quality phantom service issue in homebridge-tsvesync
  - The root cause was in the homebridge plugin's API proxy wrapper, not in this library
  - This version bump maintains synchronization with homebridge-tsvesync v1.0.111
  - The `hasFeature('air_quality')` method in tsvesync correctly returns boolean values - the issue was that homebridge-tsvesync was inadvertently converting them to Promises via the rate limiting proxy

### Changed
- **Version Synchronization**: Bumped version to maintain compatibility with homebridge-tsvesync v1.0.111
  - No functional changes in this release - the definitive air quality detection fix is implemented in homebridge-tsvesync
  - This library's feature detection methods work correctly and now properly bypass rate limiting in the plugin

### Technical Notes
- **Library Functionality**: All tsvesync device methods including `hasFeature()` work correctly and return the expected types
- **Plugin Integration**: The homebridge plugin now correctly handles synchronous configuration methods without wrapping them in rate limiting
- **Device Support**: Confirmed working with Core 200S (no air quality), Core 300S+ (with air quality), and all other supported devices

## [1.0.110] - 2025-08-28

### Changed
- Version bump to maintain synchronization with homebridge-tsvesync v1.0.110
- No functional changes in this release - enhanced diagnostic logging features are in homebridge-tsvesync

## [1.0.109] - 2025-08-28

### Changed
- Version bump to maintain synchronization with homebridge-tsvesync v1.0.109
- No functional changes in this release - air quality service improvements are in homebridge-tsvesync

## [1.0.108] - 2025-08-28

### Changed
- Version bump to maintain synchronization with homebridge-tsvesync v1.0.108
- No functional changes in this release - air quality fixes were already included in v1.0.107

## [1.0.107] - 2025-08-28

### Fixed
- **Air Quality Sensor Configuration**: Updated device configurations to accurately reflect which air purifier models have hardware air quality sensors
  - Removed `air_quality` feature from LAP-C series devices (LAP-C201S, LAP-C202S, LAP-C301S, LAP-C302S, LAP-C401S, LAP-C601S variants)
  - Removed `air_quality` feature from Core200S devices without sensors
  - Removed `air_quality` feature from LV-RH131S humidifier (does not have air quality sensor)
  - Kept `air_quality` feature for devices with confirmed hardware sensors (Core300S/400S/600S, Vital series, EverestAir series, LV-PUR131S)
  - Prevents HomeKit from displaying invalid air quality data for devices without physical sensors
  - Eliminates user confusion from non-functional air quality readings on devices lacking hardware support

## [1.0.106] - 2025-08-26

### Fixed
- **CRITICAL: Endpoint Switching Bug**: Fixed bug that broke device discovery for international accounts
  - After successful authentication, the system now maintains the endpoint that authenticated successfully
  - Previously, the code would switch endpoints after authentication based on country code mapping, invalidating the auth token
  - This fixes AU/NZ/Asia-Pacific accounts that authenticate via EU endpoint but have different country codes
  - Added warning logs when country code doesn't match the successful authentication region instead of breaking the connection
  - The fix is dynamic: if auth succeeds on US, it stays on US; if auth succeeds on EU, it stays on EU
  - Resolves authentication and device discovery issues for international users whose accounts authenticate via unexpected regional endpoints

## [1.0.105] - 2025-08-26

### Changed
- Version bump to maintain synchronization with homebridge-tsvesync v1.0.105
- No functional changes in this release

## [1.0.104] - 2025-08-26

### Added
- **International Account Support**: Full support for accounts worldwide with country code configuration
  - New `countryCode` parameter in VeSync constructor for specifying account country
  - Smart endpoint selection based on country codes (EU countries → EU endpoint, others → US endpoint)
  - Support for 40+ European country codes automatically routed to EU endpoint
  - Comprehensive error messages when country code configuration is needed
  - Country code detection helpers for better user guidance

### Changed
- **Enhanced Error Messages**: Clear, actionable error messages for authentication failures
  - When both regions fail, displays helpful country code configuration instructions
  - Shows common country codes (AU, NZ, JP, etc.) in error messages for quick reference
  - Warning messages when country code mismatch is detected with fix instructions
  - Improved cross-region error detection and user guidance

### Fixed
- **Australian/New Zealand Authentication**: AU and NZ accounts now work with US endpoint + country codes
  - Discovered that AU/NZ accounts use US endpoint but require their specific country codes
  - Fixed authentication for all Asia-Pacific region accounts
  - Removed invalid .cn endpoint attempts

### Documentation
- Added comprehensive international account support documentation
- Added country code configuration examples for common countries
- Updated README with detailed setup instructions for international users
- Added troubleshooting guide for country code related errors

## [1.0.103] - 2025-08-25

### Fixed
- **CRITICAL: EU Authentication Finally Working**: EU accounts that start with US region (default in Homebridge) now correctly authenticate by automatically switching to EU region when a cross-region error is detected
  - Simplified cross-region error handling in Step 2 authentication to immediately return 'cross_region_retry'
  - When error -11261022 is received, immediately retry entire auth flow with alternate region instead of attempting token-based retry
  - Removed complex token retry logic that was preventing proper region switching
  - EU accounts now authenticate in approximately 2.5 seconds with automatic region detection
  - Resolves critical issue where EU accounts were failing with "access region conflict error" even after previous fix attempts
- **Improved Bad Credential Handling**: Enhanced authentication error detection for faster failure response
  - Invalid credentials now fail fast in 0.1-1.3 seconds (previously took up to 7.5 seconds)
  - System detects credential error codes and stops retrying immediately:
    - -11201129: "account or password incorrect"
    - -11202129: "the account does not exist"  
    - -11000129: "illegal argument" (empty credentials)
  - Clear error messages for authentication failures with specific error code recognition
  - Eliminates unnecessary retry loops for obviously bad credentials, improving user experience

### Changed
- **Enhanced Cross-Region Error Handling**: Streamlined authentication flow for EU users
  - Step 2 authentication now immediately detects cross-region errors and triggers region switching
  - Improved API endpoint updates when switching regions during authentication
  - Better region switching logic with proper endpoint configuration in VeSync class
  - Enhanced debugging output for authentication flow troubleshooting

### Added
- **Authentication Error Constants**: New constants.ts module with comprehensive error code definitions
  - Added CREDENTIAL_ERROR_CODES array with error codes for invalid credentials
  - Added CROSS_REGION_ERROR_CODES array with cross-region authentication error codes
  - Added isCredentialError() and isCrossRegionError() helper functions for error detection
  - Enhanced src/index.ts exports to include new constants and helper functions
  - Improved error handling throughout authentication flow with centralized error code management

## [1.0.102] - 2025-08-25

### Fixed
- **EU Authentication Resolution**: Complete fix for EU accounts using correct regional endpoint and country code
  - EU accounts now authenticate successfully using smartapi.vesync.eu endpoint with proper 'DE' country code
  - Fixed Step 2 authentication for EU accounts - was using incorrect 'US' country code instead of 'DE'
  - Resolves authentication failures for European users who were getting cross-region conflicts
  - Enhanced authentication flow tracking to identify which method (legacy vs new) was used for debugging
- **Enhanced Authentication Compatibility**: Full compatibility with pyvesync PR #340 and dev-2.0 branch
  - Improved cross-region authentication error handling with proper country code mapping
  - Added support for constructor options object pattern with region parameter for better flexibility
  - Enhanced API endpoint management for regional authentication scenarios
  - Better debugging capabilities for authentication flow troubleshooting

### Changed
- **Constructor Options Enhancement**: Added support for options object pattern in VeSync constructor
  - New constructor signature supports `new VeSync(username, password, timezone, options)` with region parameter
  - Maintains backward compatibility with existing constructor patterns
  - Options object allows setting region, debugMode, redact, and other configuration parameters
- **Regional Authentication**: Improved region detection and endpoint management
  - Enhanced country code to region mapping for automatic endpoint selection
  - Better tracking of authentication flow used (legacy vs new) for debugging purposes
  - Improved API base URL management with regional endpoint support

### Added
- **Authentication Test Suite**: Comprehensive test files for validation
  - Added `test/test-multi-auth.ts` for testing multiple authentication flows and regions
  - Added `test/test-eu-debug.ts` for detailed EU authentication debugging
  - Added `test/test-eu-step1.ts` and `test/test-eu-step2.ts` for step-by-step EU auth testing
  - Test files provide comprehensive validation of new authentication improvements

## [1.0.101] - 2025-08-24

### Fixed
- **Critical Cross-Region Authentication Bug**: Fixed timing issue in authentication retry logic
  - Fixed `setApiBaseUrl()` restoration happening before retry attempts instead of after
  - Resolves `-11261022 "access region conflict error"` for EU and international accounts
  - Ensures retry attempts happen on the same endpoint before URL restoration
  - Significantly improves authentication success rates for non-US new accounts
  - Enhanced retry mechanism with proper request body structure for region change tokens

## [1.0.100] - 2025-08-23

### Fixed
- **Cross-Region Authentication Retry Logic**: Fixed critical timing issue in authentication flow retry mechanism
  - Fixed setApiBaseUrl() restoration timing - was being called too early preventing successful retry attempts
  - Now properly restores API base URL only after all retry attempts complete for both success and failure cases
  - Enhanced debug logging for cross-region retry attempts with additional context information
  - Resolves authentication failures for EU accounts where retry mechanism was not working despite script indicating success

## [1.0.99] - 2025-08-18

### Fixed
- **Cross-Region Authentication**: Enhanced authentication flow with automatic cross-region retry logic (matches pyvesync PR #340)
  - Added cross-region error handling in `authNewFlow()` method with automatic retry using region change tokens
  - Improved authentication reliability for international users experiencing cross-region errors
  - Enhanced Step 2 authentication with `regionChange` parameter support for seamless region switching
  - Added comprehensive logging for cross-region authentication debugging and troubleshooting

## [1.0.98] - 2025-08-17

### Fixed
- **Authentication Flow Enhancements**: Improved new VeSync authentication flow implementation (PR #340 compatibility)
  - Fixed bizToken handling in authentication requests to properly handle null values
  - Enhanced two-step authentication flow with automatic fallback to legacy authentication
  - Added proper terminalId generation and consistency between authentication steps
  - Improved authentication request payload structure to match VeSync API requirements
- **Authentication Testing**: Updated authentication test script to handle null bizToken correctly
  - Enhanced test suite with better error handling and multiple account testing support
  - Added comprehensive authentication flow validation for both new and legacy flows

## [1.0.97] - 2025-08-16

### Added
- **Enhanced Authentication Flow**: Implemented new two-step VeSync authentication system
  - Added support for authorize code and bizToken authentication flow
  - Implemented automatic fallback to legacy authentication for backward compatibility
  - Added comprehensive cross-region authentication error handling
- **Regional API Support**: Full support for regional VeSync API endpoints
  - Added automatic US/EU endpoint detection based on user country codes
  - Implemented cross-region error handling with automatic region switching
  - Enhanced regional API routing for improved global user experience
- **Authentication Test Suite**: Added comprehensive authentication testing framework
  - Created `test/test-auth.ts` with multiple authentication flow validation
  - Added support for testing new authentication flow, legacy flow, and EU region detection
  - Enhanced debugging capabilities for authentication troubleshooting

### Changed
- **API Version Compatibility**: Updated APP_VERSION to 5.6.60 for latest VeSync API compatibility
- **Authentication Architecture**: Redesigned authentication system for improved reliability
  - Enhanced VeSync class constructor with automatic region detection
  - Improved login method with multi-attempt retry logic and intelligent fallback
  - Added session-unique APP_ID generation for improved authentication security
- **Regional Support**: Enhanced regional API handling throughout the library
  - Added country code to region mapping for automatic endpoint selection
  - Improved API base URL management with regional endpoint support
  - Enhanced error handling for cross-region authentication scenarios
- **Documentation**: Updated README.md with recent authentication and regional improvements

### Fixed
- **Authentication Reliability**: Resolved authentication issues across different regions
  - Fixed "app version is too low" errors with updated API version
  - Improved handling of authentication failures with intelligent retry mechanisms
  - Enhanced token and account ID validation and error recovery
- **Cross-Region Support**: Fixed authentication issues for international users
  - Resolved cross-region authentication errors with automatic region switching
  - Improved EU region support with proper endpoint routing
  - Enhanced error code handling for regional API compatibility

### Technical Details
- Added comprehensive helper functions for new authentication flow in `helpers.ts`
- Implemented session-unique APP_ID generation for enhanced authentication security
- Enhanced VeSync class with regional support and improved authentication logic
- Added extensive logging and debugging capabilities for authentication troubleshooting
- Improved error handling with specific error code recognition and response

## [1.0.96] - 2025-08-09

### Changed
- Version synchronization release to align with homebridge-tsvesync v1.0.96
- No functional changes in this release

## [1.0.95] - 2025-08-09

### Added
- **Air Quality Monitoring**: Comprehensive air quality monitoring support for all air purifiers
  - Added PM1, PM10, and air quality percentage (AQ%) properties to VeSyncFan base class
  - Extended air quality data parsing in VeSyncAirBypass and VeSyncAirBaseV2 implementations
  - Enhanced air quality value extraction from device APIs
  - New getter methods: `airQualityValue`, `pm1`, `pm10`, `aqPercent` in addition to existing `airQuality`
- **Filter Life Tracking**: Enhanced filter life monitoring with robust data parsing
  - Added support for different filter life data formats (object with percent vs direct numeric values)
  - Enhanced filter life parsing for Air131 devices with proper object handling
  - Improved fallback mechanisms for filter life data extraction
  - Added comprehensive logging for filter life data parsing and debugging
- **Feature Detection**: Added 'filter_life' feature flag to all supported air purifier device configurations
  - Enabled filter_life feature for Core Series (Core200S, Core300S, Core400S, Core600S)
  - Enabled filter_life feature for LAP Series devices (all regional variants)
  - Enabled filter_life feature for LV Series devices (LV-PUR131S, LV-RH131S)

### Changed
- **API Response Parsing**: Enhanced parsing robustness for device detail extraction
  - Improved VeSyncAirBypass to parse additional air quality properties (PM1, PM10, AQ%)
  - Enhanced VeSyncAirBaseV2 filter life parsing with better logging and fallback handling
  - Updated VeSyncAir131 to handle complex filter life object structures from API responses
- **Data Type Flexibility**: Improved type handling for air quality and filter life data
  - Changed air_quality property type from string-only to string|number for broader compatibility
  - Updated filter_life property type to handle both direct numbers and object formats
  - Enhanced getter methods to handle various data formats gracefully
- **Device Information Display**: Enriched device info output with comprehensive air quality data
  - Updated `displayInfo()` and `toDict()` methods to show PM1, PM10, AQ%, and air quality values
  - Enhanced formatting and units display (μg/m³ for particulate matter, % for percentages)

### Fixed
- **Filter Life Data Parsing**: Resolved inconsistent filter life reporting across device types
  - Fixed Air131 devices returning filter life as objects vs direct values
  - Improved error handling for missing or malformed filter life data
  - Enhanced logging to help troubleshoot filter life parsing issues
- **Air Quality Data Extraction**: Fixed missing air quality data from API responses
  - Improved extraction of PM1, PM10, and AQ% values from device responses
  - Added proper fallback handling for devices that don't provide all air quality metrics
- **Type Safety**: Enhanced type safety for optional device properties
  - Improved null/undefined checking for air quality and filter life properties
  - Added proper default value handling for missing device data

### Technical Details
- Enhanced VeSyncFan base class with extended details interface supporting air quality monitoring
- Improved logging throughout air quality and filter life parsing for better debugging
- Added comprehensive fallback mechanisms for different API response formats
- Enhanced device configuration with universal filter_life feature support across air purifier models

## [1.0.90] - 2025-07-31

### Removed
- **Breaking Change**: Removed all regional API endpoint functionality
- Removed `REGIONAL_ENDPOINTS` constants and `TIMEZONE_REGION_MAP`
- Removed `getRegionalEndpoint()` and `setRegionalEndpoint()` functions
- All users now use the US endpoint (`https://smartapi.vesync.com`) only
- Timezone parameter is kept for backward compatibility but no longer affects API endpoint selection

### Changed
- Simplified API configuration to always use US endpoint
- Updated error messages to remove references to regional API issues

## [1.0.89] - 2025-07-30

### Fixed
- **Critical**: Fixed authentication issues for German and European users
- Resolved "app version is too low" error (code -11012022) that prevented EU users from logging in
- Fixed regional API endpoint detection and automatic routing based on timezone
- Improved error handling and logging for authentication failures

### Added
- Comprehensive regional API endpoint support (US, EU, Asia)
- Automatic timezone-to-region mapping for proper API endpoint selection
- Enhanced timezone coverage for all European, Asian, and Oceania regions
- Improved logging for API calls and authentication debugging
- Specific error code handling for various authentication failure scenarios

### Changed
- Reverted APP_VERSION to 2.8.6 for regional compatibility (was 5.6.53)
- Enhanced API call logging with detailed request/response information
- Improved regional endpoint detection logic in VeSync constructor
- Updated helpers.ts with comprehensive timezone mapping

### Technical Details
- Added `REGIONAL_ENDPOINTS` constants for US, EU, and Asia endpoints
- Added `TIMEZONE_REGION_MAP` with comprehensive coverage of global timezones
- Added `getRegionalEndpoint()` and `setRegionalEndpoint()` functions
- Enhanced error handling in `Helpers.callApi()` method
- Improved constructor logic in VeSync class for proper endpoint initialization

## [1.0.88] - 2025-07-30

### Fixed
- Fixed "app version is too low" API error by updating to VeSync app version 5.6.53
- Improved API compatibility and authentication reliability

### Changed
- Updated APP_VERSION constant to match latest VeSync mobile app
- Enhanced error handling for API version compatibility issues

## [1.3.4] - 2025-09-18

### Changed
- **🔗 Release Alignment**: Version bump to keep tsvesync in lock-step with homebridge-tsvesync v1.3.4. Library APIs for ESWD16 dimmer brightness, RGB indicator, and locator light control remain unchanged and fully compatible.


The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
