import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import {
  VeSyncAPIResponseError, VeSyncAPIStatusCodeError, VeSyncError, VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncRateLimitError,
  VeSyncServerError, VeSyncTokenError, VeSyncTwoFactorError, getErrorInfo, isCritical, parseErrorCode, raiseApiErrors,
} from '../../src/core/errors';
import { REDACTED, redactData, redactText, redactValue, redactingLogger, silentLogger } from '../../src/core/logger';
import { VeSync } from '../../src/core/manager';
import { ERROR_CODES } from '../../src/generated/errorCodes';
import { ACCOUNT, AUTH_OK, CHALLENGE, MemLog, NEW, OLD, PASS, Reply, SUCCESS, TERMINAL, TRUST_OK, USER, deviceList, item, loginOk, setup, status, verified } from './fake';

describe('error codes', () => {
  it('parses nested and odd codes', () => {
    const inner = parseErrorCode({ traceId: 'T', code: 0, msg: 'ok', result: { traceId: 'T', code: -11300030, result: null } });
    assert.deepEqual([inner.errorType, inner.code, inner.deviceOnline], ['device_offline', -11300030, false]);
    assert.equal(parseErrorCode({ code: null, msg: null }).errorType, 'unknown_error');
    const odd = parseErrorCode({ code: 'abc', msg: 'oops' });
    assert.equal(odd.errorType, 'unknown_error');
    assert.match(odd.message, /oops/);
    const unknown = parseErrorCode({ code: 0, msg: 'ok', result: { code: 11923000, msg: 'af_iot_bypass_end_cook', result: {} } });
    assert.deepEqual([unknown.name, unknown.errorType, unknown.code], ['UNKNOWN', 'unknown_error', 11923000]);
    assert.match(unknown.message, /af_iot_bypass_end_cook/);
    assert.equal(parseErrorCode({ code: 0, result: { errorCode: 11 } }).errorType, 'device_offline');
    assert.equal(parseErrorCode({ code: 0, result: [{ code: 11 }] }).errorType, 'device_offline');
    assert.equal(parseErrorCode({ code: 0 }).errorType, 'success');
  });

  it('looks up codes by family', () => {
    assert.equal(getErrorInfo(11923000).message, 'Unknown error');
    assert.deepEqual([getErrorInfo('abc', 'oops').name, getErrorInfo('abc').code], ['UNKNOWN', null]);
    const i = getErrorInfo(11910123, 'busy');
    assert.deepEqual([i.name, i.code], ['BYPASS_LEFT_ZONE_COOKING', 11910123]);
    assert.ok(i.message.endsWith(' - busy'));
    assert.equal(getErrorInfo(11005000).message, 'Device is off');
    assert.equal(isCritical(11005000), true);
    getErrorInfo(11923000, 'first');
    assert.ok(!getErrorInfo(11923000, 'second').message.includes('first'));
    for (const code of [-11000129, -11261022, -11012022, 4001004]) assert.equal(getErrorInfo(code).name, 'UNKNOWN');
  });

  const limits: [number, string][] = [
    [-16901000, 'device or ip request is too frequent, Please try again later'],
    [-16903000, 'request is too frequent, Please try again later'],
  ];
  for (const [family, msg] of limits) {
    it(`classifies the ${String(family).slice(0, -3)}xxx family as a rate limit`, () => {
      const seen = family - 86;
      for (const code of [family, seen, family - 999, String(seen)]) {
        const i = getErrorInfo(code, msg);
        assert.deepEqual([i.name, i.errorType, i.code, i.deviceOnline], ['REQUEST_TOO_FREQUENT', 'rate_limit_error', Number(code), true]);
        assert.equal(i.message, `Request too frequent - ${msg}`);
        assert.equal(isCritical(code), false);
        assert.throws(() => raiseApiErrors(i), VeSyncRateLimitError);
      }
      assert.equal(parseErrorCode({ traceId: '1', code: seen, msg, result: null }).errorType, 'rate_limit_error');
      assert.equal(parseErrorCode({ code: 0, result: { code: seen } }).errorType, 'rate_limit_error');
      for (const code of [family + 1, family - 1000, -seen]) assert.equal(getErrorInfo(code).name, 'UNKNOWN');
    });
  }

  const codes: [number, string, string][] = [
    [-11265000, 'request_error', 'LOGIN_AUTH_CODE_EXPIRED'], [-11265129, 'request_error', 'LOGIN_AUTH_CODE_EXPIRED'],
    [-11257129, 'two_factor_required', 'REQUIRES_2FA_AUTHENTICATION'], [-11231000, 'two_factor_error', 'TFA_VERIFICATION_CODE_NOT_MATCH'],
    [-11256000, 'two_factor_error', 'TFA_AUTHENTICATION_TOO_FREQUENT'], [-11212000, 'two_factor_error', 'ACCOUNT_INCORRECT_VERIFICATION_CODE'],
    [-11213000, 'two_factor_error', 'ACCOUNT_TOO_MANY_ATTEMPTS'], [-11214000, 'two_factor_error', 'ACCOUNT_SEND_TEN_VERIFICATION_CODE'],
    [-11217000, 'two_factor_error', 'ACCOUNT_VERIFICATION_CODE_EXPIRED'], [-11247000, 'two_factor_error', 'ACCOUNT_LOCK'],
    [-11248000, 'two_factor_error', 'ACCOUNT_FROZEN'], [-11264000, 'two_factor_error', 'VERIFICATION_CODE_SEND_RESTRICTED'],
    [-11252000, 'biz_token_error', 'BIZ_TOKEN_EXPIRED'], [-11253000, 'biz_token_error', 'BIZ_TOKEN_INVALID'], [-11008129, 'biz_token_error', 'INVALID_BIZ_TOKEN'],
    [-11260022, 'cross_region', 'CROSS_REGION_ERROR'],
  ];
  for (const [code, type, name] of codes) {
    it(`passes ${code} through to auth`, () => {
      const i = getErrorInfo(code);
      assert.deepEqual([i.code, i.errorType, i.name], [code, type, name]);
      raiseApiErrors(i);
    });
  }

  it('classifies two-factor failures', () => {
    const reasons: [number, string][] = [[-11231000, 'invalid_code'], [-11212000, 'invalid_code'], [-11217000, 'code_expired'], [-11214000, 'send_limit'], [-11264000, 'send_limit'],
      [-11256000, 'too_many_attempts'], [-11213000, 'too_many_attempts'], [-11247000, 'account_locked'], [-11248000, 'account_locked'], [-11252000, 'challenge_expired'],
      [-11253000, 'challenge_expired'], [-11008000, 'challenge_expired'], [-11008129, 'challenge_expired'], [-1, 'unknown']];
    for (const [code, reason] of reasons) {
      const i = getErrorInfo(code);
      const e = new VeSyncTwoFactorError(i);
      assert.deepEqual([e.reason, e.code, e.message], [reason, code, i.message]);
    }
    for (const [code, e] of Object.entries(ERROR_CODES)) {
      if (e.errorType === 'two_factor_error' || e.errorType === 'biz_token_error') assert.notEqual(new VeSyncTwoFactorError(getErrorInfo(code)).reason, 'unknown', code);
    }
  });

  it('builds typed errors', () => {
    assert.throws(() => raiseApiErrors(getErrorInfo(-11003000)), VeSyncRateLimitError);
    assert.throws(() => raiseApiErrors(getErrorInfo(-11201000)), VeSyncInvalidCredentialsError);
    assert.throws(() => raiseApiErrors(getErrorInfo(-11102000)), VeSyncServerError);
    const e = new VeSyncInvalidCredentialsError('x');
    assert.ok(e instanceof VeSyncLoginError && e instanceof VeSyncError && e instanceof Error);
    assert.equal(e.name, 'VeSyncInvalidCredentialsError');
    assert.equal(new VeSyncTokenError(' ').message, 'Token expired or invalid - Re-authentication required');
    assert.equal(new VeSyncAPIResponseError().message, 'Unexpected VeSync API response.');
    assert.equal(new VeSyncAPIStatusCodeError().message, 'VeSync API returned an unknown status code');
  });
});

describe('redaction', () => {
  const sensitive = { email: 'user@example.com', token: 'sample_tk', authorizeCode: 'sample_auth_code', bizToken: 'sample_challenge', verifiedEmail: 'verified@example.com', verifyEmail: 'v2@example.com', otpCode: '012345', emailCode: '654321', backupCode: '09817263', newBackupCode: '50736284', accountID: 'sample_id', cid: 'sample_cid', deviceCid: 'fw_cid', uuid: 'sample_uuid', deviceId: 'sample_device_id', terminalId: 'sample_terminal_id', nickName: 'sample_nickname', password: 'pw-value', tk: 'tk-value', lockPinCode: '4821' };

  it('redacts structured data and text', () => {
    const out = redactData({ nested: [sensitive] }) as any;
    const text = redactText(JSON.stringify(sensitive, null, 2));
    const compact = redactText(JSON.stringify(sensitive));
    for (const [k, v] of Object.entries(sensitive)) {
      assert.equal(out.nested[0][k], REDACTED, k);
      assert.ok(!text.includes(v) && !compact.includes(v), k);
    }
    assert.equal(redactData(sensitive, false), sensitive);
    assert.equal(redactText('plain text'), 'plain text');
  });

  for (const value of ['ABCD 1234', 'AB"CD 1234', 'AB\\']) {
    it(`redacts the whole value ${value}`, () => {
      assert.deepEqual(JSON.parse(redactText(JSON.stringify({ backupCode: value, method: 'authBy2fa' }))), { backupCode: REDACTED, method: 'authBy2fa' });
    });
  }

  it('redacts single values', () => {
    assert.deepEqual([redactValue('a'), redactValue(null), redactValue(''), redactValue('a', false)], [REDACTED, null, '', 'a']);
  });

  it('wraps every level', () => {
    const inner = new MemLog();
    let on = true;
    const l = redactingLogger(inner, () => on);
    for (const lvl of ['debug', 'info', 'warn', 'error'] as const) l[lvl]('m {"token":"zzz"}', { token: 'yyy' }, '{"cid":"xxx"}');
    assert.ok(!/zzz|yyy|xxx/.test(inner.text));
    on = false;
    l.info('m', { token: 'yyy' });
    assert.ok(inner.text.includes('yyy'));
  });

  it('never logs secrets during login, 2FA, trust and discovery', async () => {
    const { api, m, log } = setup({}, false);
    api.reply(CHALLENGE, verified({ newBackupCode: '50736284' }), loginOk(), TRUST_OK, deviceList(item('cid-secret-1', { deviceName: 'Hall' })), SUCCESS, new Reply(500));
    await assert.rejects(m.login());
    await m.completeTwoFactorLogin('09817263', 'backupCode');
    await m.setDeviceTrust(true, 'other-terminal');
    await m.getDevices();
    await m.callApi('/v1/device/cid-secret-1/detail', 'get', null, { tk: NEW, accountId: ACCOUNT });
    await assert.rejects(m.callApi('/v1/device/cid-secret-1/detail', 'get'));
    m.logger.warn(`driver says ${NEW} for ${USER} with ${PASS}`);
    assert.ok(log.text.includes('authBy2fa') && log.text.includes('trustOrRevokeDevice'));
    assert.ok(log.text.includes(`Login successful for user: ${REDACTED}`) || log.text.includes(`login successful for user: ${REDACTED}`));
    const hash = createHash('md5').update(PASS).digest('hex');
    for (const s of [PASS, hash, USER, NEW, ACCOUNT, TERMINAL, 'CHALLENGE_TOKEN', 'AUTHORIZATION_CODE', '09817263', '50736284', 'other-terminal', 'cid-secret-1']) {
      assert.ok(!log.text.includes(s), `leaked ${s}`);
    }
  });

  it('redacts the thermostat lock PIN', async () => {
    const { api, m, log } = setup();
    api.reply(deviceList(item('cid-thermo', { deviceType: 'LTM-A401S-WUS' })), status({}));
    await m.getDevices();
    assert.equal(await m.devices.thermostats[0].toggleLock(true, '4821'), true);
    assert.equal(api.last.json.payload.data.lockPinCode, '4821');
    assert.ok(log.text.includes(`"lockPinCode":"${REDACTED}"`), log.text);
    assert.ok(!log.text.includes('"4821"'));
  });

  it('redacts MAC addresses and Wi-Fi names in API logs', async () => {
    const { api, m, log } = setup();
    const prop = { powerSwitch: 1, connectionStatus: 'online', wifiMac: 'aa:bb:cc:00:00:01', BTMac: 'aa:bb:cc:00:00:03', wifiName: 'HomeNet-5G', wifiRssi: -61 };
    api.reply(deviceList(item('cid-mac', { deviceProp: prop })), status({
      powerSwitch: 1, humidity: 55,
      sensorContent: { selfSensorMac: 'aa:bb:cc:00:00:05', selfSensorStatus: 'on' },
      sensorInfos: [{ sensorId: 'aa:bb:cc:00:00:07', sensorType: 2 }],
      future: { peer: 'AA:BB:CC:00:00:09', at: '12:30:45' },
    }));
    await m.update();
    assert.equal(m.devices.get('cid-mac')!.macId, 'aa:bb:cc:00:00:01');
    for (const k of ['wifiMac', 'BTMac', 'wifiName', 'selfSensorMac', 'sensorId', 'peer']) assert.ok(log.text.includes(`"${k}":"${REDACTED}"`), k);
    assert.ok(!/aa:bb:cc|HomeNet/i.test(log.text), log.text);
    for (const kept of ['"wifiRssi":-61', '"selfSensorStatus":"on"', '"sensorType":2', '"at":"12:30:45"']) assert.ok(log.text.includes(kept), kept);
  });

  it('redacts malformed responses in debug logs', async () => {
    const { api, m, log } = setup();
    api.reply(deviceList({ cid: 'cid-not-for-logs' }));
    await assert.rejects(m.getDevices());
    assert.ok(log.text.includes('Full Response'));
    assert.ok(!log.text.includes('cid-not-for-logs'));
  });

  it('can be switched off at runtime', async () => {
    const { api, m, log } = setup({ redact: false }, false);
    api.reply(AUTH_OK, loginOk(OLD));
    await m.login();
    assert.ok(log.text.includes(`Login successful for user: ${USER}`));
    m.redact = true;
    log.lines = [];
    api.reply(SUCCESS);
    await m.callApi('/x', 'post', { token: OLD });
    assert.ok(!log.text.includes(OLD));
  });

  it('is silent by default and logs to the console with debug', async () => {
    assert.equal(new VeSync({}).logger, silentLogger);
    const spy = mock.method(console, 'debug', () => {});
    try {
      const m = new VeSync({ debug: true, transport: async () => ({ status: 200, body: SUCCESS }) });
      await m.callApi('/x', 'post', { token: 'console-secret' });
      assert.equal(spy.mock.callCount(), 1);
      assert.ok(!JSON.stringify(spy.mock.calls[0].arguments).includes('console-secret'));
    } finally { spy.mock.restore(); }
  });

  it('writes whole API responses to stdout with debug', () => {
    const list = deviceList(item('cid-stdout', { deviceName: 'Listed Device' }));
    const script = `
      const { VeSync } = require(${JSON.stringify(join(__dirname, '../../src/core/manager.js'))});
      const [list, status] = ${JSON.stringify([list, status({ powerSwitch: 1, humidity: 57 })])};
      const transport = async (req) => ({ status: 200, body: req.url.endsWith('/devices') ? list : status });
      const m = new VeSync({ debug: true, transport });
      m.setCredentials({ token: 'stdout-token', accountId: 'acct-1', countryCode: 'US', region: 'US' });
      m.update().then(() => m.close());`;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /"deviceName":"Listed Device"/);
    assert.match(r.stdout, /"humidity":57/);
    assert.doesNotMatch(r.stdout, /\[Object\]|\[Array\]|cid-stdout|stdout-token/);
  });
});
