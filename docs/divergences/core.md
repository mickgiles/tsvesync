# Client core

Covers authentication, transport, sessions, rate limiting, discovery and polling (`src/core`).
`test/shared/core-golden.test.ts` replays client traces recorded from pyvesync and adjusts them for the
differences below. Behavior is also checked by the unit tests in `test/core`,
which follow pyvesync's `test_auth.py`, `test_manager_resilience.py`, `test_firmware.py`,
`test_device_container.py`, `test_errors.py` and `test_logs.py`.

## API shape

- `VeSync` takes one options object. The members of pyvesync's `VeSyncAuth` live directly on `VeSync`:
  `send_2fa_email_code` is `sendTwoFactorEmailCode`, `complete_2fa_login` is `completeTwoFactorLogin`,
  `pending_2fa` is `pendingTwoFactor`, `async_call_api` is `callApi`, and `setDeviceTrust` takes the device id
  as a second positional argument.
- `token` and `accountId` return an empty string before login. pyvesync raises `AttributeError`. A throwing
  getter is hazardous in JavaScript; use `isAuthenticated` to check.
- `in_process`, `language`, `measure_unit`, `log_to_file` and the context manager are not ported. They are
  unused internally or replaced by the `logger` option and `close()`.

## Authentication

- At most three server-directed region changes are followed in one login. pyvesync recurses without limit.
- An unknown or missing `currentRegion` in a cross-region response is rejected before the client switches to it.
  The error class is the same as in pyvesync, but pyvesync leaves the client on the invalid region after a
  password login, so every later request fails.
- A successful exchange with a null or empty `token` or `accountID` raises `VeSyncAPIResponseError`. pyvesync
  stores the string `"None"` or an empty string. A null `countryCode` keeps the current country, and a null
  `bizToken` is omitted from the retry.
- Errors for malformed login responses do not include the response body, which can contain tokens.
- `phoneBrand` and `clientInfo` default to `tsvesync` and can be set with `clientName`.
- The terminal id has the same shape as pyvesync's but is derived differently. It can be set per client and is
  kept in the session store, including after the session is cleared.
- The `traceId` counter is per client.
- **`VeSyncLoginError.code` and `reason`.** Login failures keep pyvesync's error classes and messages. In addition,
  `code` holds the VeSync error code behind the failure and `reason` names a known cause: `account_locked`
  (`ACCOUNT_LOCK`, `ACCOUNT_FROZEN`), `too_many_attempts` (`ACCOUNT_TOO_MANY_ATTEMPTS`,
  `TFA_AUTHENTICATION_TOO_FREQUENT`), `invalid_format` (`ACCOUNT_FORMAT_ERROR`) or `region_conflict`. Each is
  `null` when unknown. pyvesync classifies these codes only during two-factor verification, so callers could not tell
  a locked account from a passing failure. Covered by `test/core/login-errors.test.ts`.
- **Automatic re-login pauses after a lockout.** When a password login fails with `account_locked` or
  `too_many_attempts`, automatic re-login waits one hour. pyvesync retries such failures up to three times per
  five minutes, which can prolong a lock. The request still rejects with `VeSyncTokenError`, as in pyvesync, and
  its `cause` is the `VeSyncLoginError`. The client pauses instead of stopping because locks are often temporary
  (VeSync reports an `accountLockTimeInSec`). Explicit `login()` and `reauthenticate()` calls are not held back,
  and a new session ends the pause. Covered by `test/core/login-errors.test.ts`.
- **Access region conflict.** A login refused with a `-11261xxx` code, which pyvesync does not know, gets the
  reason `region_conflict` and a hint to set `countryCode`. The requests and the error class are unchanged, and
  `getErrorInfo()` still reports the code as unknown. tsvesync 1.x repeated the whole login on the other region
  here. Every recorded case (homebridge-tsvesync issue #13, August 2025) followed an inconsistent 1.x request:
  a cross-region retry sent to the original host, or `US` in the first step and `AU` in the second, both sent to
  `smartapi.vesync.com`. The same account got the ordinary redirect when both steps said `US`, and `AU` now starts
  on `smartapi.vesync.eu`, so that retry was not restored. Covered by `test/core/login-errors.test.ts`.
- **`clearCredentials()` during a request.** If a request that was in flight when credentials were cleared comes
  back with a rejected token, it fails with `VeSyncTokenError`. pyvesync logs in again, which undoes the clearing.
  Covered by `test/core/reauth.test.ts`.

## Sessions

- `SessionStore`, `connect()`, `getSession()` and `onSessionChange` replace pyvesync's credential file methods.
  When a store is configured, every successful login is saved. pyvesync saves a renewed token only if the
  credentials were loaded from a file.
- `connect()` restores a stored session only when its `username` matches the configured one (ignoring case).
  A client configured without a username accepts any stored session.
- `FileSessionStore` writes atomically with mode 0600 and reads tsvesync 1.x and pyvesync files.
- `setCredentials` normalizes its input: the region is uppercased, 1.x regions such as `CA` map to `US`, and a
  missing or unknown region is derived from the country. A missing token or account id raises `VeSyncLoginError`.

## Transport

- Requests time out after 15 seconds by default (`timeoutMs`). pyvesync relies on aiohttp's default.
- `apiUrl` can override the base URL, for testing.
- After `close()`, queued and later requests reject with `VeSyncServerError`.
- The server error message omits pyvesync's request to report the error upstream.
- **`-16901xxx` and `-16903xxx` are rate limits.** `getErrorInfo()` classifies these families, which pyvesync
  reports as unknown errors, as `rate_limit_error` under the same name as `-16906xxx` (`REQUEST_TOO_FREQUENT`).
  Requests answered with them reject with `VeSyncRateLimitError` and start the optional backoff. VeSync sends
  `-16903086` with the message "request is too frequent, Please try again later" on polls and commands
  (ioBroker.vesync issue #19, home-assistant/core issues #153846 and #159039), and `-16901086` with "device or ip
  request is too frequent, Please try again later" (homebridge-tsvesync issue #5). The latter message also
  appears on refused logins (pyvesync issue #558, code not recorded). A mapping added by pyvesync later takes
  precedence. Covered by `test/core/errors-logging.test.ts` and `test/core/limiter.test.ts`.

## Discovery and polling

- A device list entry needs only `deviceType` and one of `cid`, `uuid` or `macID`. Envelope fields such as
  `traceId`, `total` and `pageSize`, and descriptive fields such as `deviceRegion` and `isOwner`, are optional.
  Several of pyvesync's own recorded entries lack them. A missing list or an unusable entry still rejects the
  whole response and leaves known devices in place.
- Refreshing updates `deviceName` and `listedConnectionStatus` on existing instances.
- Stale sub-devices are removed by `cid` and `subDeviceNo`. pyvesync removes the first device with that `cid`.
- Devices without a driver are listed in `unsupportedDevices`. Any error thrown while constructing a device
  skips that device; pyvesync skips only on `VeSyncError`.
- A skipped device is built again on every refresh. The first failure for each device is logged as a warning and
  later ones at debug level. pyvesync warns every time. Covered by `test/core/devices.test.ts`.
- The device list `traceId` is generated per request. pyvesync fixes it at import time.
- `pollFilter` can leave devices out of `updateAllDevices`.
- A failed status poll records the failure on `device.lastResponse`. Connection status is left unchanged.
- `updateAllDevices` logs an empty device list at debug level.
- `checkFirmware` raises `VeSyncAPIResponseError` for a malformed response, where pyvesync raises a mashumaro
  error. Descriptive fields are optional and null versions stay null.

## Configuration and logging

- `timeZone` is validated with `Intl`. An invalid zone falls back to `America/New_York` with a warning.
- Logging and redaction are per client. Without a `logger` or `debug`, the client is silent. Redaction also
  covers `verifyEmail`, `deviceCid`, `cidList` and the thermostat PIN `lockPinCode`, and masks known secrets
  wherever they appear.
- Redaction also hides hardware addresses and the Wi-Fi network name, which pyvesync logs in clear text:
  `BTMac` in the device list (pyvesync issues #380 and #390), `wifiName` (#194), `selfSensorMac` in the Sprout
  humidifier status (#452, redacted by Home Assistant's diagnostics), `sensorId` in the Eleva status (#545, where
  it equals the `BTMac`), and any string value that is a MAC address written as six hex pairs joined by colons
  or dashes. Covered by `test/shared/logger.test.ts` and `test/core/errors-logging.test.ts`.

## Rate limiting (off by default)

`rateLimit` adds request spacing, a concurrency cap, exponential backoff after rate-limit responses, and a daily
quota. `VeSyncRateLimitError.reason` says whether VeSync refused (`api`), the client is pausing (`backoff`) or
the quota is spent (`quota`). The quota refuses only background traffic: `update()`, `updateAllDevices()`,
`device.update()` on discovered devices, and work wrapped in `runInBackground()`. Commands and logins always pass.
Requests waiting for a free slot under `maxConcurrent` or `minIntervalMs` are served in order, except that
commands, logins and other foreground requests go ahead of waiting background requests.
