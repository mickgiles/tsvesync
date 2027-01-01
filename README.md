# TSVeSync

tsvesync is a TypeScript library for controlling VeSync smart home devices through the VeSync cloud API. It supports air purifiers, humidifiers, dehumidifiers, fans, outlets and plugs, wall switches, bulbs, thermostats and air fryers.

Version 2 is a port of [pyvesync](https://github.com/webdjoe/pyvesync) 3.7.0, the Python library by Joe Trabulsy, Mark Perdue and contributors. The device list, request formats and most of the API come from that project. The few intentional differences are listed in [docs/divergences](docs/divergences/README.md).

> **This is a beta of version 2.** Install it with `npm install tsvesync@beta`. A plain `npm install tsvesync` still gives you version 1.

- [Supported devices](docs/devices.md)
- [Migrating from 1.x](docs/MIGRATION.md)
- [Changelog](CHANGELOG.md)

## Installation

```bash
npm install tsvesync
```

tsvesync requires Node.js 22.12 or later (22.x, 24.x or 26.x). It has no runtime dependencies and includes its own type definitions. The package is CommonJS and can also be imported from ES modules.

## Quick start

```typescript
import { VeSync } from 'tsvesync';

async function main() {
  const client = new VeSync({
    username: process.env.VESYNC_USERNAME,
    password: process.env.VESYNC_PASSWORD,
  });

  try {
    await client.login();
    await client.update(); // Discover devices and read their status.

    for (const device of client.devices) {
      console.log(`${device.deviceName} (${device.deviceType}): ${device.state.deviceStatus}`);
    }

    const purifier = client.devices.airPurifiers[0];
    if (purifier) {
      await purifier.turnOn();
      await purifier.setSleepMode();
    }
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
```

The examples below assume a connected `client` like this one.

## Authentication

`VeSync` takes a single options object. All options are optional.

| Option | Default | Purpose |
| --- | --- | --- |
| `username`, `password` | none | VeSync account credentials. Can be left out when you only use a saved session. |
| `countryCode` | `'US'` | Two-letter country code of the account. |
| `timeZone` | `'America/New_York'` | IANA time zone sent with requests. An invalid zone falls back to the default. |
| `sessionStore` | none | Where to save and restore the session. See [Sessions](#sessions). |
| `onSessionChange` | none | Called with each new session, and with `null` when credentials are cleared. |
| `terminalId` | derived from the machine | Stable identity of this client. |
| `clientName` | `'tsvesync'` | Name this client reports to VeSync. |
| `timeoutMs` | `15000` | Timeout for each request. |
| `rateLimit` | off | See [Rate limiting](#rate-limiting). |
| `pollFilter` | none | Return `false` to leave a device out of `updateAllDevices()`. |
| `debug`, `logger`, `redact` | off, none, `true` | See [Logging](#logging). |
| `transport`, `apiUrl` | built-in `fetch`, regional URL | Replace the HTTP layer or base URL, mainly for testing. |

### Logging in

`login()` signs in with the username and password. It resolves `true` or rejects with an error:

- `VeSyncInvalidCredentialsError` when VeSync rejects the username or password.
- `VeSyncTwoFactorRequiredError` when a second factor is needed.
- `VeSyncLoginError` for other login failures, including missing credentials.
- `VeSyncServerError` for network failures, server errors, HTTP errors and rate limits.
- `VeSyncAPIResponseError` for a response the client cannot parse.

`VeSyncLoginError` has a `code` property with the VeSync error code behind the failure and a `reason` property:

| `reason` | Meaning |
| --- | --- |
| `'account_locked'` | The account is locked or frozen. |
| `'too_many_attempts'` | VeSync is refusing further login attempts for now. |
| `'invalid_format'` | The username is not in a valid format. |
| `'region_conflict'` | VeSync reported a region conflict. Set `countryCode` to the country of the account. |

Both are `null` when unknown. These four values make up the `LoginErrorReason` type. `VeSyncTwoFactorError` uses its own reasons, listed below, and `VeSyncTwoFactorRequiredError` leaves both properties `null`.

`countryCode` only chooses where login starts. `US`, `CA`, `MX` and `JP` start at `smartapi.vesync.com` and every other code starts at `smartapi.vesync.eu`. If the account belongs to the other region, VeSync says so and the client follows. After login, `client.currentRegion` is `'US'` or `'EU'` and `client.countryCode` is the country VeSync reported.

### Two-factor authentication

When an account needs a second factor, `login()` rejects with `VeSyncTwoFactorRequiredError`. Its `methods` lists what the account offers: `'email'`, `'otp'` (authenticator app) or `'backupCode'`. The challenge stays available as `client.pendingTwoFactor`.

```typescript
import { VeSyncTwoFactorError, VeSyncTwoFactorRequiredError } from 'tsvesync';

try {
  await client.login();
} catch (err) {
  if (!(err instanceof VeSyncTwoFactorRequiredError)) throw err;

  const method = err.methods.includes('otp') ? 'otp' : err.methods[0];
  if (method === 'email') await client.sendTwoFactorEmailCode();

  const code = await askUserForCode(method); // Your own prompt.
  try {
    await client.completeTwoFactorLogin(code, method);
  } catch (e) {
    if (e instanceof VeSyncTwoFactorError && e.reason === 'invalid_code') {
      console.error('Wrong code. The challenge is still open, so you can try again.');
    }
    throw e;
  } finally {
    // A used backup code is replaced. Keep the new one even if a later step failed.
    if (client.newBackupCode) saveBackupCode(client.newBackupCode); // Your own storage.
  }

  await client.setDeviceTrust(true); // Optional: let later logins skip verification.
}
```

- `sendTwoFactorEmailCode()` resolves with the address VeSync reports, or `null`.
- `completeTwoFactorLogin(code, method)` uses the first offered method when `method` is omitted.
- A rejected code raises `VeSyncTwoFactorError`. Its `reason` is one of `invalid_code`, `code_expired`, `send_limit`, `too_many_attempts`, `account_locked`, `challenge_expired` or `unknown`. After `challenge_expired`, call `login()` again.
- `setDeviceTrust()` trusts this client's terminal id. Pass `false` to revoke trust. Trust is tied to that id, so keep it stable with a session store or a fixed `terminalId`.

### Sessions

A session store lets a restarted program reuse its token without logging in again.

```typescript
import { FileSessionStore, VeSync } from 'tsvesync';

const client = new VeSync({
  username: 'me@example.com',
  password: 'secret',
  sessionStore: new FileSessionStore('./vesync-session.json'),
});

await client.connect(); // Restore the saved session, or log in if there is none.
```

`connect()` restores the stored session without contacting VeSync. If VeSync later rejects the token, the client logs in again with the configured password. When a `username` is configured, only a session saved for that same username is restored.

With a store configured, every successful login is saved, including automatic ones. Store failures are logged and do not fail the login.

`FileSessionStore` writes a JSON file readable only by its owner (mode 0600). The file holds a live access token, so keep it private. To store sessions elsewhere, implement `SessionStore` with `load()`, `save()` and `clear()`.

You can also handle sessions yourself:

- `getSession()` returns the current session or `null`.
- `setCredentials(session)` adopts a session.
- `clearCredentials()` forgets the session and clears the store. Requests already in flight do not log in again.
- The `onSessionChange` option reports new sessions.

A client created without a username and password works until its token expires. After that, requests reject with `VeSyncTokenError`.

### Automatic re-login

When VeSync rejects a token, the client logs in again and retries the request once. Concurrent requests share one login. At most three automatic logins are attempted per five-minute window; beyond that, a rejected token raises `VeSyncTokenError`.

If the password is rejected or a second factor is required, automatic re-login stops and `client.authStopReason` becomes `'auth_error'` or `'two_factor_required'`. It resumes after a successful `login()`, `completeTwoFactorLogin()` or `setCredentials()`.

If a login fails with the reason `'account_locked'` or `'too_many_attempts'`, automatic re-login pauses for one hour. The client keeps its session and `authStopReason` stays `null`. Requests whose token is rejected fail with `VeSyncTokenError`, and its `cause` is the `VeSyncLoginError` that describes the lockout. You can still call `login()` or `reauthenticate()` yourself, and any new session ends the pause.

## Command line

The `tsvesync` command completes an interactive login, including two-factor authentication, and saves the session to a file your program can load.

```bash
npx tsvesync login --session ~/.vesync/session.json --trust
npx tsvesync devices --session ~/.vesync/session.json
```

| Command | What it does |
| --- | --- |
| `login --session <file> [--country XX] [--trust]` | Logs in and saves the session. `--country` sets the country code. `--trust` marks this client as trusted. |
| `devices --session <file>` | Reads every device and prints JSON with names and identifiers redacted. |
| `help` | Prints usage. |

`login` reads `VESYNC_USERNAME` and `VESYNC_PASSWORD` from the environment and prompts for whichever is missing. The exit code is 0 on success, 1 on failure and 2 for invalid usage.

Load the saved file with `new FileSessionStore(path)` and `connect()`.

Programs can run the same commands with `runCli(argv, io)` from `tsvesync/cli`. `io.clientOptions` passes extra client options such as `clientName` or `apiUrl`. Command arguments and environment variables take precedence over it.

## Devices

### Discovery and polling

- `getDevices()` fetches the device list. Calling it again keeps existing device objects, updates their names, adds new devices and removes ones that are gone.
- `updateAllDevices()` reads the status of every device concurrently. A failure on one device is recorded on that device and does not stop the others.
- `update()` runs `getDevices()` and then `updateAllDevices()`.
- `device.update()` reads one device and resolves `true` if that worked.

The client does not poll on its own. Call these methods on whatever schedule suits your application.

Devices that have no driver are listed in `client.unsupportedDevices`. `checkFirmware()` fills in `currentFirmVersion` and `latestFirmVersion`, and `device.firmwareUpdate` is `true` when a different version is available.

### Collections

`client.devices` is a `DeviceContainer`. It is iterable and has `size`, `toArray()`, `get(id)`, `has(id)` and `getByName(name, fuzzy?)`.

```typescript
import { VeSyncPurifier } from 'tsvesync';

const bedroom = client.devices.getByName('Bedroom');
if (bedroom instanceof VeSyncPurifier) {
  console.log(bedroom.state.pm25);
}

for (const outlet of client.devices.outlets) {
  await outlet.turnOff();
}
```

`device.id` is the `cid`. For sub-devices such as the sockets of an outdoor plug it is `<cid>_<subDeviceNo>`. `getByName(name, true)` ignores case, spaces and punctuation.

Each family has a typed collection:

| Collection | Type |
| --- | --- |
| `airPurifiers` | `VeSyncPurifier` |
| `humidifiers` | `VeSyncHumidifier` |
| `dehumidifiers` | `VeSyncDehumidifier` |
| `fans` | `VeSyncFanBase` |
| `outlets` | `VeSyncOutlet` |
| `switches` | `VeSyncSwitch` |
| `bulbs` | `VeSyncBulb` |
| `thermostats` | `VeSyncThermostat` |
| `airFryers` | `VeSyncFryer` |

`device.productType` names the family, for example `'purifier'` or `'air fryer'`.

### State

Readings live on `device.state`. They reflect the last status read and any commands sent since.

- `state.deviceStatus` is usually `'on'` or `'off'`. `device.isOn` is the boolean form.
- `state.connectionStatus` is usually `'online'` or `'offline'`. `device.isOnline` is the boolean form.
- Most readings are `null` until known and on models that lack them.
- Many on/off settings are the strings `'on'` and `'off'`. A `*SetStatus` field is the configured setting and the matching `*Status` field is what the device is doing now. For example, `displaySetStatus` and `displayStatus`.
- The scale of `state.temperature` differs between families. Use `state.temperatureCelsius` for a consistent reading.
- `device.lastSuccessTs` is the time of the last successful read, in Unix seconds.
- `device.toJSON()` returns a plain snapshot. `device.toJSON(true)` hides the name and `cid`.

### Capabilities

Every device in a family has the same methods, but models differ in what they can do. Check `device.supports(name)` or `device.capabilities` before offering a control or showing a reading.

```typescript
for (const purifier of client.devices.airPurifiers) {
  console.log(purifier.deviceName, purifier.modes, purifier.fanLevels);
  if (purifier.supports('childLock')) await purifier.turnOnChildLock();
  if (purifier.supports('pm25')) console.log(`PM2.5: ${purifier.state.pm25}`);
}
```

Valid modes and levels are on the device itself, in fields such as `modes`, `fanLevels`, `mistModes`, `mistLevels` and `targetMinmax`. On fans, humidifiers and dehumidifiers the modes are an object: pass its keys to `setMode()`.

`device.features` and `hasFeature()` expose pyvesync's feature flags. Prefer `capabilities`, which accounts for what each driver implements.

[docs/devices.md](docs/devices.md) lists every supported model with its capabilities, modes and ranges.

## Commands and errors

Commands resolve `true` when the device accepted them and `false` otherwise. Most accepted commands update `device.state` right away.

- `turnOn()`, `turnOff()` and `toggleSwitch(on?)` control power. Without an argument, `toggleSwitch()` flips the current state. Thermostats and air fryers have their own controls.
- Many settings follow the same pattern, such as `toggleChildLock(on)`, `turnOnChildLock()` and `turnOffChildLock()`.

`false` means the input was invalid, the model does not support the command, or the device refused it. After a refusal, `device.lastResponse` holds the `name`, `errorType`, `message` and `code`. Invalid input and unsupported commands normally send no request, so in those cases `lastResponse` still describes an earlier call.

Problems that affect the connection or the account reject with a subclass of `VeSyncError`:

| Error | Cause |
| --- | --- |
| `VeSyncServerError` | Network failure, timeout, a server error from VeSync, or a closed client. |
| `VeSyncAPIStatusCodeError` | HTTP status other than 200, available as `status`. |
| `VeSyncRateLimitError` | Rate limit. `reason` is `'api'`, `'backoff'` or `'quota'`. |
| `VeSyncTokenError` | The token was rejected and could not be renewed. `cause` may hold the login error. |
| `VeSyncLoginError` | Login failed. See `code` and `reason`. Base class of the next three. |
| `VeSyncInvalidCredentialsError` | Username or password rejected. |
| `VeSyncTwoFactorRequiredError` | A second factor is required. |
| `VeSyncTwoFactorError` | A verification step failed. See `reason`. |
| `VeSyncAPIResponseError` | Unexpected response to a login, discovery or firmware request. |

```typescript
import { VeSyncLoginError, VeSyncRateLimitError, VeSyncServerError } from 'tsvesync';

const purifier = client.devices.airPurifiers[0];
try {
  if (!(await purifier.setFanSpeed(2))) {
    console.warn('Command failed:', purifier.lastResponse?.message);
  }
} catch (err) {
  if (err instanceof VeSyncRateLimitError) console.warn(`Rate limited (${err.reason})`);
  else if (err instanceof VeSyncServerError) console.warn('VeSync is unreachable');
  else if (err instanceof VeSyncLoginError) console.error('Sign in again');
  else throw err;
}
```

`updateAllDevices()` catches per-device errors and records them on `device.lastResponse`. It rejects only when automatic re-login has stopped. `client.update()` also rejects when discovery fails.

On humidifiers and on most purifiers, VeSync answers status reads from a copy that it refreshes about every three minutes. A command takes effect at once, but `update()` can bring back the old values until the next refresh. `device.statusLagSeconds` is `200` on those models and `0` where no such delay is known. If you poll, keep showing the commanded values for up to that long, or until a read confirms them.

`client.close()` cancels pending requests. Later requests reject.

### Timers

Devices with the `timer` capability support a countdown. Durations are in seconds.

```typescript
const device = client.devices.toArray().find((d) => d.supports('timer'));
if (device) {
  await device.setTimer(3600); // One hour.
  const timer = await device.refreshTimer();
  if (timer) console.log(`Turns ${timer.action} in ${timer.timeRemaining} s`);
  await device.clearTimer();
}
```

`setTimer(seconds, action?)` takes `'on'` or `'off'`. Purifiers only support `'off'`. On other devices the default is the opposite of the current power state. Use `refreshTimer()` to read the timer, because `getTimer()` resolves `null` on many models. Call `refreshTimer()` before `clearTimer()` if the timer may have been set elsewhere. The 7A outlet (`wifi-switch-1.3`) only knows timers set through the same device object.

## Rate limiting

Rate limiting is off by default. Turn it on for long-running programs that poll.

```typescript
import { VeSync } from 'tsvesync';

const client = new VeSync({
  username: 'me@example.com',
  password: 'secret',
  rateLimit: {
    minIntervalMs: 200,
    maxConcurrent: 4,
    backoffMs: 30_000,
    maxBackoffMs: 10 * 60_000,
    dailyQuota: (deviceCount) => 2000 + 500 * deviceCount,
  },
});

console.log(client.stats); // { today, total, quota, backoffUntil }
```

| Option | Default | Effect |
| --- | --- | --- |
| `minIntervalMs` | `0` | Minimum time between the starts of two requests. |
| `maxConcurrent` | unlimited | Maximum number of requests in flight. |
| `backoffMs` | `0` (off) | Pause after VeSync reports a rate limit. The pause doubles each time the limit is hit again and resets after a request that is not rate limited. |
| `maxBackoffMs` | 15 minutes | Longest pause. |
| `dailyQuota` | none | Number of requests per day, or a function of the device count. |

During a backoff pause, all requests fail immediately with `VeSyncRateLimitError` and `reason: 'backoff'`.

Every request counts toward `dailyQuota`. Once it is spent, only background polling is refused, with `reason: 'quota'`. Commands, logins and direct calls to `getDevices()` still go through. Background polling covers `client.update()`, `updateAllDevices()`, `device.update()` and anything wrapped in `client.runInBackground(fn)`. The count resets at local midnight and is kept in memory only.

## Logging

The client is silent by default. `debug: true` logs to the console, including API calls. Pass `logger: consoleLogger()` for info and above, or any object with `debug`, `info`, `warn` and `error` methods.

Tokens, passwords, the thermostat lock PIN, email addresses and device identifiers are redacted from logs. `redact: false` turns that off.

## Examples by family

Each example uses the first device of its family and assumes its status has been read.

### Air purifier

```typescript
const purifier = client.devices.airPurifiers[0];
await purifier.turnOn();
console.log(purifier.state.mode, purifier.state.fanLevel, purifier.state.filterLife);
if (purifier.supports('airQuality')) console.log(purifier.state.airQualityString);

await purifier.setFanSpeed(2); // Switches to manual mode.
if (purifier.modes.includes('auto')) await purifier.setAutoMode();
if (purifier.supports('display')) await purifier.turnOffDisplay();
```

`state.airQualityLevel` runs from 1 (excellent) to 4 (poor).

`state.fanLevel` is the level the fan runs at. Where `purifier.reportsFanSetLevel` is `true`, `state.fanSetLevel` separately holds the level chosen for manual mode, also while the purifier is in another mode or off. It is `false` on Core and 131 purifiers, where both fields hold the same level.

A Vital 100S refuses display commands while light detection is on. Turn that off with `turnOffLightDetection()` first.

### Humidifier

```typescript
const humidifier = client.devices.humidifiers[0];
await humidifier.turnOn();
console.log(humidifier.state.humidity, humidifier.state.targetHumidity, humidifier.state.waterLacks);

await humidifier.setMode(humidifier.targetModes[0]); // 'humidity' on the Superior 6000S, otherwise 'auto'.
await humidifier.setHumidity(50); // Within humidifier.targetMinmax.
if (humidifier.supports('autoStop')) await humidifier.turnOnAutomaticStop();
if (humidifier.supports('warmMist')) await humidifier.setWarmLevel(2);
if (humidifier.supports('nightlight')) await humidifier.turnOnNightlight();
if (humidifier.supports('rgbNightlight')) await humidifier.setRgbNightlight(true, 60, 255, 120, 0);
```

A target humidity applies only in the modes listed in `humidifier.targetModes`. That is `'humidity'` on the Superior 6000S, whose `'auto'` mode picks its own target, `'auto'` and `'sleep'` on the Classic 300S, and `'auto'` on the other models. `setHumidity()` does not change the mode, and some models refuse it in other modes.

`state.autoStopTargetReached` tells whether the unit has paused at its target. `humidifier.autoStopBand` describes where that happens, in percentage points from the target: `{ stop: 5, resume: -5 }` on the Classic 300S and Dual 200S, `{ stop: 0, resume: -5 }` on the LV600S and `{ stop: 0, resume: 0 }` elsewhere. With a 50% target, a Classic 300S stops at 55% and resumes at 45%. Use it to estimate the state while status reads lag. The LV600S always stops at its target and has no `autoStop` setting.

Use `setMistLevel(level)` with a value from `humidifier.mistLevels`, and read the current level from `state.mistVirtualLevel`, which uses the same scale. `state.mistLevel` is the coarser band shown on the unit. On nine-level models it is 1 for levels 1-3, 2 for 4-6 and 3 for 7-9.

What `setMistLevel()` does to the mode depends on the model. Some switch to manual, some refuse outside manual, and some keep their mode. Call `setManualMode()` first to be sure the level is used. The exception is the LV600S, where `humidifier.mistAdjustableInTargetMode` is `true`: there a level set inside the target mode applies and keeps that mode.

`setNightlightBrightness(0)` turns the night light off. The OasisMist 1000S and Sprout keep the previous level in `state.nightlightBrightness`, so read `state.nightlightStatus` to tell whether the light is on.

`setRgbNightlight()` raises brightness below `humidifier.rgbNightlightMinBrightness` (40) to that value.

### Dehumidifier

```typescript
const dehumidifier = client.devices.dehumidifiers[0];
await dehumidifier.turnOn();
await dehumidifier.setMode('auto');
await dehumidifier.setHumidity(45);
console.log(dehumidifier.state.humidity, dehumidifier.state.isDehumidifying);

await dehumidifier.setFanSpeed(2); // Switches to ventilation mode.
```

### Fan

```typescript
const fan = client.devices.fans[0];
await fan.turnOn();
await fan.setNormalMode();
await fan.setFanSpeed(5);
console.log(fan.state.temperatureCelsius);

if (fan.supports('oscillation')) await fan.turnOnOscillation();
if (fan.supports('mute')) await fan.turnOnMute();
if (fan.supports('oscillationRange')) await fan.setHorizontalOscillationRange({ left: 10, right: 80 });
```

`setFanSpeed()` in turbo mode returns the fan to `'normal'`. In other modes `state.mode` keeps its value until the next `update()`, so call `setNormalMode()` first to be sure the level is used.

Fans have no `timer` capability. Tower fans reject the timer commands inherited from pyvesync. To follow a timer started on a tower fan or in the VeSync app, call `update()` and then `refreshTimer()`. [docs/divergences/fan.md](docs/divergences/fan.md#tower-fan-timer) has the details and the requests an owner can try.

### Outlet

```typescript
const outlet = client.devices.outlets[0];
await outlet.turnOn();

if (outlet.supports('energy')) console.log(`${outlet.state.power} W, ${outlet.state.energy} kWh`);
if (outlet.supports('energyHistory')) {
  await outlet.getWeeklyEnergy();
  console.log(`${outlet.state.weeklyHistory?.totalEnergy} kWh this week`);
}
if (outlet.supports('nightlight')) await outlet.setNightlightAuto();
```

`update()` reads current power and energy. History is fetched separately with `getWeeklyEnergy()`, `getMonthlyEnergy()`, `getYearlyEnergy()` or `updateEnergy()` for all three.

### Switch

```typescript
const wallSwitch = client.devices.switches[0];
await wallSwitch.turnOn();

if (wallSwitch.supports('brightness')) await wallSwitch.setBrightness(40);
if (wallSwitch.supports('backlightColor')) await wallSwitch.setBacklightColor(0, 128, 255);
if (wallSwitch.supports('indicatorLight')) await wallSwitch.turnOffIndicatorLight();
```

### Bulb

```typescript
import { kelvinToPercent } from 'tsvesync';

const bulb = client.devices.bulbs[0];
await bulb.turnOn();

if (bulb.supports('colorTemp')) await bulb.setColorTemp(kelvinToPercent(3000));
if (bulb.supports('color')) await bulb.setHsv(220, 80, 100); // Or setRgb(255, 0, 0).
if (bulb.supports('brightness')) await bulb.setLevel(50);
```

Brightness and color temperature run from 0 to 100. For color temperature, 0 is 2700 K and 100 is 6500 K. `setLevel()` dims without leaving color mode, and `bulb.level` reports the value it controls. On the ESL100MC, `setBrightness()` switches to white.

### Thermostat

```typescript
const thermostat = client.devices.thermostats[0];
console.log(thermostat.state.temperatureCelsius, thermostat.state.isHeating, thermostat.state.isCooling);

await thermostat.setModeHeat();
await thermostat.setHeatToTempCelsius(21);
if (thermostat.supports('fanMode')) await thermostat.setFanAuto();
await thermostat.cancelHold();
await thermostat.update(); // Reads the resulting activity and setpoints.
```

`setTempPoint()`, `setHeatToTemp()` and `setCoolToTemp()` use the thermostat's own unit, given by `state.temperatureUnit`. `thermostat.temperatureStep` is the increment in that unit: 1 °F or 0.5 °C. The `Celsius` variants convert, round to that increment and check the range. Modes are numbers from `ThermostatWorkModes`.

`state.isHeating` includes emergency heating. Setting a heat or cool setpoint starts a hold. After a mode change, `setTempPoint()` or `cancelHold()`, call `update()` to see the resulting activity, hold status and setpoints.

### Air fryer

```typescript
import { AirFryerChamber } from 'tsvesync';

const fryer = client.devices.airFryers[0];
console.log(Object.keys(fryer.cookModes), fryer.state.cookStatus, fryer.state.totalTimeRemaining);

// 15 minutes at 190 °C in the default mode.
await fryer.setMode(900, 190, { tempUnit: 'c' });
await fryer.end();

if (fryer.isDualChamber) {
  const recipe = fryer.getModeRecipe();
  if (recipe) await fryer.setModeFromRecipe(recipe, { chamber: AirFryerChamber.CHAMBER_2 });
  console.log(fryer.stateChamber2.cookStatus);
}
```

Times are in seconds. Temperatures are converted to the fryer's unit, rounded to the mode's step and checked against its range. By default a program waits until someone presses start on the fryer. Pass `readyStart: false` only if you intend to start heating immediately. An unrecognized option name makes the call return `false` without sending anything.

`fryer.tempUnit` is `'c'` or `'f'`. It starts as the usual unit for the model and region, such as `'c'` on EU CS158 fryers, and follows the unit that `update()` reads. The CS137/CS158 reports its unit only while a program is active. If yours is set to the other unit, assign it with `fryer.tempUnit = 'c'` before starting a cook.

## Development

```bash
npm install
npm run build        # Compile to dist/
npm test             # Run the offline test suite
npm run test:one -- contract/fan   # Run matching test files
npm run lint
npm run typecheck
```

The tests need no VeSync account. See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) for the architecture and for how to add a device.

### Syncing with pyvesync

The device map, error codes, enums and contract test fixtures are generated from the pyvesync release named in `tools/pyvesync/PIN`. Contract tests replay behavior recorded from pyvesync against this library. Syncing needs Python 3.12 or later, or `uv`.

```bash
npm run sync:pyvesync              # Regenerate from the pinned version
echo 3.8.0 > tools/pyvesync/PIN    # Or move to another release first
npm run sync:pyvesync
npm test
npm run build && npm run docs:devices
```

A weekly GitHub workflow checks the latest pyvesync release and opens an issue when regenerating would change anything. `PYVESYNC_VERSION` holds the version a build is based on. [tools/pyvesync/README.md](tools/pyvesync/README.md) has the details.

## Contributing

Pull requests and [issues](https://github.com/mickgiles/tsvesync/issues) are welcome. Read the [contributing guide](docs/CONTRIBUTING.md) first.

## License

[MIT](LICENSE). The license file includes pyvesync's copyright notice.

## Acknowledgments

tsvesync 2 is a port of [pyvesync](https://github.com/webdjoe/pyvesync), created by Mark Perdue and Joe Trabulsy and maintained by its contributors under the MIT license. Thanks to everyone who worked out how these devices communicate.

The tower fan temperature conversion also draws on [fanctl](https://github.com/ardacelep/fanctl/blob/main/fanctl/backend/vesync.py).
