import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { type CliIO, createPrompter, runCli } from '../../src/cli';
import { REDACTED } from '../../src/core/logger';
import { FileSessionStore } from '../../src/core/manager';
import type { VeSyncOptions } from '../../src/core/types';
import { ACCOUNT, AUTH, AUTH_OK, BAD_PASSWORD, CHALLENGE, DEVICES, EMAIL, EU, FakeApi, LOGIN, MemLog, MemStore, NEW, TERMINAL, US, PASS, SERVER_ERROR, TOKEN_ERROR, TRUST, TRUST_OK, USER, VERIFY, body, challenge, deviceList, emailSent, item, loginOk, session, status, verified } from './fake';

const ENV = { VESYNC_USERNAME: USER, VESYNC_PASSWORD: PASS };

describe('cli', () => {
  let dir: string;
  let file: string;
  let api: FakeApi;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tsvesync-cli-')); file = join(dir, 'session.json'); api = new FakeApi(); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function run(args: string[], answers: string[] = [], env: Record<string, string> = ENV, extra: Partial<CliIO> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const asked: { prompt: string; hidden: boolean }[] = [];
    const queue = [...answers];
    const code = await runCli(args, {
      env, out: (l) => out.push(l), err: (l) => err.push(l), transport: api.transport,
      ask: async (prompt, hidden = false) => {
        asked.push({ prompt, hidden });
        const a = queue.shift();
        if (a === undefined) throw new Error('no more input');
        return a;
      },
      ...extra,
    });
    return { code, out: out.join('\n'), err: err.join('\n'), asked };
  }
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));

  it('prints usage', async () => {
    assert.equal((await run(['--help'])).code, 0);
    assert.match((await run(['help'])).out, /tsvesync login --session/);
    for (const args of [[], ['nope'], ['login'], ['login', '--session', file, '--country', 'Germany'], ['login', '--bogus'], ['devices', '--session', file, '--trust'], ['login', 'extra', '--session', file]]) {
      const r = await run(args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.err, /Usage:/);
    }
  });

  it('logs in with environment credentials', async () => {
    api.reply(AUTH_OK, loginOk());
    const r = await run(['login', '--session', file]);
    assert.equal(r.code, 0);
    assert.equal(r.asked.length, 0);
    assert.deepEqual([saved().token, saved().username], [NEW, USER]);
    assert.ok(!r.out.includes(NEW) && !r.out.includes(PASS));
  });

  it('prompts for credentials with a hidden password', async () => {
    api.reply(AUTH_OK, loginOk(NEW, { countryCode: 'DE' }));
    const r = await run(['login', '--session', file, '--country', 'de'], [` ${USER} `, PASS], {});
    assert.equal(r.code, 0);
    assert.deepEqual(r.asked.map((a) => a.hidden), [false, true]);
    assert.equal(api.sent[0].host, EU);
    assert.equal(api.sent[0].json.email, USER);
    assert.equal(api.sent[0].json.password, createHash('md5').update(PASS).digest('hex'));
  });

  it('reuses the stored terminal and country', async () => {
    await new FileSessionStore(file).save(session({ countryCode: 'FR', region: 'EU', username: USER, terminalId: 'kept-terminal' }));
    api.reply(AUTH_OK, loginOk());
    await run(['login', '--session', file]);
    assert.deepEqual([api.sent[0].json.terminalId, api.sent[0].json.userCountryCode], ['kept-terminal', 'FR']);
  });

  it('reports failures', async () => {
    api.reply(BAD_PASSWORD);
    const r = await run(['login', '--session', file]);
    assert.equal(r.code, 1);
    assert.match(r.err, /rejected the email or password/);
    assert.equal(existsSync(file), false);
    assert.equal((await run(['login', '--session', file], [''], {})).code, 1);
    assert.equal((await run(['login', '--session', file], [USER, ''], {})).code, 1);
  });

  it('fails when the session cannot be saved', async () => {
    writeFileSync(join(dir, 'blocker'), '');
    api.reply(AUTH_OK, loginOk());
    const r = await run(['login', '--session', join(dir, 'blocker', 's.json')]);
    assert.equal(r.code, 1);
    assert.match(r.err, /could not be saved/);
  });

  it('walks through email verification and trusts the device', async () => {
    api.reply(CHALLENGE, emailSent('s***@example.com'), body(-11231000), emailSent(), verified(), loginOk(), TRUST_OK);
    const r = await run(['login', '--session', file, '--trust'], ['9', '', '', '000000', 'r', '123 456']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(api.paths, [AUTH, EMAIL, VERIFY, EMAIL, VERIFY, LOGIN, TRUST]);
    assert.equal(api.sent[4].json.emailCode, '123456');
    assert.match(r.out, /s\*\*\*@example.com/);
    assert.match(r.out, /trusted/);
    assert.match(r.err, /not accepted/);
    assert.equal(saved().token, NEW);
    assert.equal(api.last.json.deviceId, saved().terminalId);
  });

  it('shows the replacement backup code', async () => {
    api.reply(CHALLENGE, verified({ newBackupCode: '50736284' }), loginOk());
    const r = await run(['login', '--session', file], ['backupcode', '09817263']);
    assert.equal(r.code, 0);
    assert.equal(r.out.split('50736284').length, 2);
    assert.match(r.out, /--trust/);
  });

  it('shows the replacement backup code even if login then fails', async () => {
    api.reply(CHALLENGE, verified({ newBackupCode: '50736284' }), SERVER_ERROR);
    const r = await run(['login', '--session', file], ['3', '09817263']);
    assert.equal(r.code, 1);
    assert.match(r.out, /50736284/);
  });

  it('switches methods', async () => {
    api.reply(CHALLENGE, body(-11214000), verified(), loginOk());
    const r = await run(['login', '--session', file], ['1', '2', 's', '1', '123456']);
    assert.equal(r.code, 0, r.err);
    assert.equal(api.sent[2].json.otpCode, '123456');
  });

  it('accepts an earlier email code when sending is limited', async () => {
    api.reply(challenge({ mfaMethodList: ['email'] }), body(-11214000), verified(), loginOk());
    assert.equal((await run(['login', '--session', file], ['123456'])).code, 0);
  });

  for (const [code, re] of [[-11252000, /expired/], [-11247000, /Account locked/], [-11256000, /Too many/]] as const) {
    it(`stops on ${code}`, async () => {
      api.reply(challenge({ mfaMethodList: ['otp'] }), body(code));
      const r = await run(['login', '--session', file], ['123456']);
      assert.equal(r.code, 1);
      assert.match(r.err, re);
    });
  }

  it('gives up after repeated wrong codes', async () => {
    api.reply(challenge({ mfaMethodList: ['otp'] }), ...Array(5).fill(body(-11217000)));
    const r = await run(['login', '--session', file], Array(5).fill('1'));
    assert.equal(r.code, 1);
    assert.match(r.err, /Too many incorrect codes/);
  });

  it('keeps the session when trust fails', async () => {
    api.reply(AUTH_OK, loginOk(), body(-1));
    const r = await run(['login', '--session', file, '--trust']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Could not mark/);
    assert.equal(saved().token, NEW);
  });

  it('lists devices with identifiers redacted', async () => {
    await new FileSessionStore(file).save(session({ username: USER }));
    api.reply(deviceList(item('secret-cid', { deviceName: 'Private Room' }), item('other-cid', { deviceName: 'Hidden Grill', deviceType: 'AG500-CS' })), status());
    const r = await run(['devices', '--session', file], [], {});
    assert.equal(r.code, 0, r.err);
    const report = JSON.parse(r.out);
    assert.equal(report.devices[0].cid, REDACTED);
    assert.equal(report.devices[0].state.humidity, 55);
    assert.equal(report.unsupportedDevices[0].deviceType, 'AG500-CS');
    for (const s of ['secret-cid', 'other-cid', 'Private Room', 'Hidden Grill', USER, ACCOUNT, 'sample_tk']) assert.ok(!r.out.includes(s), s);
  });

  it('lists models that report sensor and Bluetooth addresses', async () => {
    const fixtures = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/pyvesync/devices.json'), 'utf8'));
    const sprout = fixtures['LEH-B381S'];
    const eleva = fixtures['LAP-C341S'];
    sprout.details.result.result.sensorContent.selfSensorMac = 'aa:bb:cc:00:00:05';
    eleva.details.result.result.sensorInfos[0].sensorId = 'aa:bb:cc:00:00:07';
    const deviceProp = { connectionStatus: 'online', wifiMac: 'aa:bb:cc:00:00:01', BTMac: 'aa:bb:cc:00:00:03', wifiName: 'HomeNet-5G' };
    await new FileSessionStore(file).save(session());
    api.reply(deviceList({ ...sprout.device, deviceProp }, { ...eleva.device, deviceProp }));
    api.handler = (req) => (req.json.cid === sprout.device.cid ? sprout : eleva).details;
    const r = await run(['devices', '--session', file], [], {});
    assert.equal(r.code, 0, r.err);
    const { devices } = JSON.parse(r.out);
    assert.deepEqual(devices.map((d: any) => [d.model, d.lastResponse.code]), [[sprout.device.deviceType, 0], [eleva.device.deviceType, 0]]);
    for (const d of devices) assert.ok(!JSON.stringify(d.state).includes(REDACTED), d.model);
    assert.ok(!/aa:bb:cc|HomeNet/.test(r.out));
  });

  it('explains missing and expired sessions', async () => {
    assert.match((await run(['devices', '--session', file])).err, /No saved session/);
    await new FileSessionStore(file).save(session());
    api.reply(TOKEN_ERROR);
    const r = await run(['devices', '--session', file]);
    assert.equal(r.code, 1);
    assert.match(r.err, /expired/);
    assert.deepEqual(api.paths, [DEVICES]);
  });

  it('points to --country after a region conflict', async () => {
    api.reply(AUTH_OK, body(-11261022, 'access region conflict error.', { result: null }));
    const r = await run(['login', '--session', file]);
    assert.equal(r.code, 1);
    assert.match(r.err, /region conflict.*-11261022.*--country/);
  });

  describe('clientOptions', () => {
    const md5 = (v: string) => createHash('md5').update(v).digest('hex');

    it('applies to login', async () => {
      const logger = new MemLog();
      const seen: unknown[] = [];
      api.reply(AUTH_OK, loginOk(), TRUST_OK);
      const clientOptions: Partial<VeSyncOptions> = {
        clientName: 'homebridge-tsvesync', apiUrl: 'https://proxy.test', terminalId: TERMINAL, timeoutMs: 1234, logger,
        onSessionChange: (s) => seen.push(s?.token),
      };
      const r = await run(['login', '--session', file, '--trust'], [], ENV, { clientOptions });
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(api.sent.map((q) => [q.host, q.json.clientInfo, q.json.terminalId, q.timeoutMs]), Array(3).fill(['proxy.test', 'homebridge-tsvesync', TERMINAL, 1234]));
      assert.ok(logger.text.includes('API CALL'));
      assert.deepEqual(seen, [NEW]);
    });

    it('applies to devices', async () => {
      await new FileSessionStore(file).save(session({ username: USER }));
      api.reply(deviceList(item()), status());
      const r = await run(['devices', '--session', file], [], {}, { clientOptions: { clientName: 'other', apiUrl: 'https://proxy.test', timeZone: 'Europe/Berlin' } });
      assert.equal(r.code, 0, r.err);
      assert.deepEqual([api.sent[0].host, api.sent[0].json.phoneBrand, api.sent[0].json.timeZone], ['proxy.test', 'other', 'Europe/Berlin']);
    });

    it('supplies a transport unless one is given directly', async () => {
      const other = new FakeApi().reply(AUTH_OK, loginOk(), deviceList());
      const clientOptions = { transport: other.transport };
      assert.equal((await run(['login', '--session', file], [], ENV, { transport: undefined, clientOptions })).code, 0);
      assert.equal((await run(['devices', '--session', file], [], ENV, { transport: undefined, clientOptions })).code, 0);
      assert.deepEqual(other.paths, [AUTH, LOGIN, DEVICES]);
      api.reply(AUTH_OK, loginOk());
      assert.equal((await run(['login', '--session', file], [], ENV, { clientOptions })).code, 0);
      assert.equal(api.sent.length, 2);
    });

    it('supplies credentials and country that arguments and the environment override', async () => {
      const clientOptions = { username: ` ${USER} `, password: PASS, countryCode: 'de' };
      api.reply(AUTH_OK, loginOk(NEW, { countryCode: 'DE' }), AUTH_OK, loginOk());
      const r = await run(['login', '--session', file], [], {}, { clientOptions });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.asked.length, 0);
      assert.deepEqual([api.sent[0].host, api.sent[0].json.email, api.sent[0].json.password, api.sent[0].json.userCountryCode], [EU, USER, md5(PASS), 'DE']);

      const overridden = { username: 'other@example.com', password: 'other', countryCode: 'DE' };
      assert.equal((await run(['login', '--session', file, '--country', 'CA'], [], ENV, { clientOptions: overridden })).code, 0);
      assert.deepEqual([api.sent[2].host, api.sent[2].json.email, api.sent[2].json.password, api.sent[2].json.userCountryCode], [US, USER, md5(PASS), 'CA']);
    });

    it('falls back when credentials and country are empty', async () => {
      await new FileSessionStore(file).save(session({ countryCode: 'FR', region: 'EU', username: USER }));
      api.reply(AUTH_OK, loginOk());
      const r = await run(['login', '--session', file], [USER, PASS], {}, { clientOptions: { username: '', password: '', countryCode: '' } });
      assert.equal(r.code, 0, r.err);
      assert.equal(api.sent[0].json.userCountryCode, 'FR');
    });

    it('cannot replace the session file or log in from devices', async () => {
      const store = new MemStore();
      const clientOptions = { sessionStore: store, username: USER, password: PASS };
      api.reply(AUTH_OK, loginOk(), TOKEN_ERROR);
      assert.equal((await run(['login', '--session', file], [], ENV, { clientOptions })).code, 0);
      assert.equal(saved().token, NEW);
      const r = await run(['devices', '--session', file], [], {}, { clientOptions });
      assert.equal(r.code, 1);
      assert.match(r.err, /expired/);
      assert.deepEqual(api.paths, [AUTH, LOGIN, DEVICES]);
      assert.deepEqual([store.loads, store.saves], [0, 0]);
    });
  });

  it('runs as an executable', () => {
    const r = spawnSync(process.execPath, [join(__dirname, '../../src/cli.js'), 'devices', '--session', file], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No saved session/);
  });
});

describe('prompter', () => {
  const make = (tty: boolean) => {
    const input = Object.assign(new PassThrough(), { isTTY: tty, isRaw: false, setRawMode(m: boolean) { input.isRaw = m; return input; } });
    let shown = '';
    const p = createPrompter(input, { write: (s: string) => { shown += s; } });
    return { input, p, shown: () => shown };
  };

  it('reads piped lines', async () => {
    const { input, p } = make(false);
    input.end('one\r\ntwo\nthree');
    assert.deepEqual([await p.ask('a'), await p.ask('b', true), await p.ask('c')], ['one', 'two', 'three']);
    await assert.rejects(p.ask('d'), /Input ended/);
    p.close();
  });

  it('hides typed secrets', async () => {
    const { input, p, shown } = make(true);
    const answer = p.ask('Password: ', true);
    assert.equal(input.isRaw, true);
    input.write('junk\u0015s3cX\u007f');
    input.write('r\u001b[Det\r');
    assert.equal(await answer, 's3cret');
    assert.equal(input.isRaw, false);
    assert.equal(shown(), 'Password: \n');
    const next = p.ask('Again: ', true);
    input.write('\u0003');
    await assert.rejects(next, /Cancelled/);
    assert.equal(input.isRaw, false);
    p.close();
  });
});
