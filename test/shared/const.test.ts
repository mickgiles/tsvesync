import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as C from '../../src/core/const';
import * as enums from '../../src/generated/enums';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const G = golden.const;
const consts = C as unknown as Record<string, any>;

const SHARED = [
  'MAX_API_REAUTH_RETRIES', 'REAUTH_WINDOW_SECONDS', 'API_TOKEN_KEYS', 'ACCOUNT_AUTH_PATH', 'ACCOUNT_DATA_MANAGE_PATH',
  'AUTH_METHOD_CREDENTIALS', 'AUTH_METHOD_EMAIL_CODE', 'AUTH_METHOD_2FA', 'AUTH_METHOD_TRUST_DEVICE',
  'VERIFY_CODE_SOURCE_2FA', 'LOGIN_PATH', 'DEVICE_LIST_PATH', 'FIRMWARE_PATH', 'STATUS_OK', 'DEFAULT_LANGUAGE',
  'API_BASE_URL_US', 'API_BASE_URL_EU', 'REGION_API_MAP', 'NON_EU_COUNTRY_CODES', 'DEFAULT_TZ', 'DEFAULT_REGION',
  'APP_VERSION', 'APP_ID', 'PHONE_OS', 'USER_TYPE', 'CLIENT_TYPE', 'CLIENT_VERSION', 'BYPASS_HEADER_UA',
  'UNKNOWN_ERROR_CODE', 'KELVIN_MIN', 'KELVIN_MAX', 'RGB_STALE_DATA_TIMEOUT', 'RGB_FULL_BRIGHTNESS',
  'DEFAULT_TIMER_ID', 'BYPASS_V1_PATH', 'BYPASS_V2_PATH',
];

describe('constants', () => {
  it('match pyvesync', () => {
    for (const name of SHARED) {
      assert.ok(name in G.constants, `${name} missing from golden`);
      assert.deepEqual(consts[name], G.constants[name], name);
    }
  });
  it('any other constant shared by name matches pyvesync', () => {
    for (const [name, want] of Object.entries(G.constants)) {
      if (name !== 'PHONE_BRAND' && name in consts) assert.deepEqual(consts[name], want, name);
    }
  });
  it('identifies itself as tsvesync', () => assert.equal(C.PHONE_BRAND, 'tsvesync'));
  it('has a sane request timeout', () => assert.ok(C.DEFAULT_TIMEOUT_MS >= 1000 && C.DEFAULT_TIMEOUT_MS <= 120000));
  it('re-exports the generated enums', () => {
    for (const [name, value] of Object.entries(enums)) assert.equal(consts[name], value, name);
  });
});

describe('const helpers', () => {
  const unary = ['regionForCountry', 'isOnStatus', 'statusToInt', 'statusFromInt', 'statusFromBool', 'isNightlightOn',
    'airQualityFromString', 'airQualityFromInt', 'airQualityLabel', 'dryingModeFromInt', 'dryingModeToInt',
    'parseTemperatureUnit'];
  for (const name of unary) {
    it(`${name} matches pyvesync`, () => {
      assert.ok(G[name].length > 0);
      for (const [v, want] of G[name]) assert.equal(consts[name](v), want, `${name}(${JSON.stringify(v)})`);
    });
  }
  for (const name of ['toCelsius', 'toFahrenheit']) {
    it(`${name} matches pyvesync`, () => {
      for (const [v, unit, want] of G[name]) assert.equal(consts[name](v, unit), want, `${name}(${v}, ${unit})`);
    });
  }

  it('handles undefined input', () => {
    assert.equal(C.isOnStatus(undefined), false);
    assert.equal(C.isOnStatus(null), false);
    assert.equal(C.statusFromInt(undefined), 'unknown');
    assert.equal(C.statusFromBool(undefined), 'off');
    assert.equal(C.isNightlightOn(undefined), false);
    assert.equal(C.isNightlightOn(null), false);
    assert.equal(C.airQualityFromString(undefined), -1);
    assert.equal(C.airQualityFromInt(undefined), -1);
    assert.equal(C.airQualityLabel(42), 'unknown');
    assert.equal(C.dryingModeFromInt(undefined), null);
    assert.equal(C.parseTemperatureUnit(undefined), null);
    assert.equal(C.statusToInt('bogus'), -1);
  });

  it('round-trips drying modes and air quality', () => {
    for (const m of Object.values(C.DryingModes)) assert.equal(C.dryingModeFromInt(C.dryingModeToInt(m)), m);
    for (const l of Object.values(C.AirQualityLevel)) assert.equal(C.airQualityFromString(C.airQualityLabel(l)), l);
  });

  // Ported from pyvesync tests/test_purifiers.py::TestAirQualityLevel
  it('maps air quality strings', () => {
    const A = C.AirQualityLevel;
    const cases: [string | null, number][] = [
      ['excellent', A.EXCELLENT], ['very good', A.EXCELLENT], ['good', A.GOOD], ['moderate', A.MODERATE],
      ['fine', A.MODERATE], ['FINE', A.MODERATE], ['poor', A.POOR], ['bad', A.POOR], ['unknown', A.UNKNOWN],
      ['unrecognized', A.UNKNOWN], [null, A.UNKNOWN],
    ];
    for (const [raw, want] of cases) assert.equal(C.airQualityFromString(raw), want, String(raw));
  });

  // Ported from pyvesync tests/test_fryer_units.py
  it('matches temperature units on the first letter', () => {
    for (const raw of ['c', 'celsius', 'Celcius', ' C ']) assert.equal(C.parseTemperatureUnit(raw), 'c');
    for (const raw of ['f', 'fahrenheit', 'Farenheit', 'F']) assert.equal(C.parseTemperatureUnit(raw), 'f');
    assert.equal(C.parseTemperatureUnit('kelvin'), null);
  });
});

describe('defaultTerminalId', () => {
  // The compiled module reads these off the mutable `node:os` exports object.
  const os = createRequire(__filename)('node:os');
  const pattern = new RegExp(G.terminalIdPattern);
  const withHost = (interfaces: unknown, host = 'host-a') => {
    const saved = { networkInterfaces: os.networkInterfaces, hostname: os.hostname };
    os.networkInterfaces = () => interfaces;
    os.hostname = () => host;
    try { return C.defaultTerminalId(); } finally { Object.assign(os, saved); }
  };
  const nic = (mac: string, internal = false) => ({ mac, internal });

  it('has the shape of pyvesync TERMINAL_ID and is stable', () => {
    assert.match(C.defaultTerminalId(), pattern);
    assert.equal(C.defaultTerminalId(), C.defaultTerminalId());
  });
  it('depends on the MAC address and host name', () => {
    const a = withHost({ eth0: [nic('aa:bb:cc:dd:ee:01')] });
    assert.match(a, pattern);
    assert.equal(a, withHost({ eth0: [nic('aa:bb:cc:dd:ee:01')] }));
    assert.notEqual(a, withHost({ eth0: [nic('aa:bb:cc:dd:ee:02')] }));
    assert.notEqual(a, withHost({ eth0: [nic('aa:bb:cc:dd:ee:01')] }, 'host-b'));
  });
  it('skips internal and empty interfaces', () => {
    const want = withHost({ eth0: [nic('aa:bb:cc:dd:ee:01')] });
    const got = withHost({
      none: undefined,
      lo: [nic('11:22:33:44:55:66', true), nic('00:00:00:00:00:00'), nic('')],
      eth0: [nic('aa:bb:cc:dd:ee:01'), nic('aa:bb:cc:dd:ee:02')],
      eth1: [nic('aa:bb:cc:dd:ee:03')],
    });
    assert.equal(got, want);
  });
  it('works without a usable interface', () => {
    const id = withHost({ lo: [nic('00:00:00:00:00:00', true)] });
    assert.match(id, pattern);
    assert.equal(id, withHost({}));
  });
});
