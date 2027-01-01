#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { TwoFactorAuthMethod } from './core/const';
import { VeSyncInvalidCredentialsError, VeSyncLoginError, VeSyncTokenError, VeSyncTwoFactorError, VeSyncTwoFactorRequiredError } from './core/errors';
import { REDACTED, redactData } from './core/logger';
import { FileSessionStore, VeSync } from './core/manager';
import { sameUser } from './core/session';
import { errorMessage } from './core/transport';
import type { Session, SessionStore, Transport, VeSyncOptions } from './core/types';

const USAGE = `Usage:
  tsvesync login --session <file> [--country XX] [--trust]
      Log in to VeSync, completing two-factor authentication if asked, and save the session.
      --country XX   Two-letter country code of the account (default: detected at login).
      --trust        Trust this device so later logins skip two-factor authentication.
      Credentials come from VESYNC_USERNAME and VESYNC_PASSWORD, or are prompted for.

  tsvesync devices --session <file>
      List the devices on the account with names and identifiers redacted.

  tsvesync help`;

const MAX_ATTEMPTS = 5;
const LABELS: Record<TwoFactorAuthMethod, string> = {
  email: 'Code sent by email',
  otp: 'Authenticator app code',
  backupCode: 'Backup code',
};

export interface CliIO {
  env: Record<string, string | undefined>;
  out(line: string): void;
  err(line: string): void;
  /** Ask for one line of input. Rejects when input ends. */
  ask(prompt: string, hidden?: boolean): Promise<string>;
  transport?: Transport;
  /**
   * Extra options for the VeSync client, such as `clientName` or `apiUrl`.
   * Arguments, environment variables and `transport` take precedence, and `sessionStore` is ignored.
   * `devices` also ignores `username` and `password`.
   */
  clientOptions?: Partial<VeSyncOptions>;
}

function clientOptions(io: CliIO): VeSyncOptions {
  return { ...io.clientOptions, transport: io.transport ?? io.clientOptions?.transport };
}

class CliError extends Error {}
class UsageError extends CliError {}

function expand(path: string): string {
  return resolve(path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path);
}

/** File store that remembers a failed write, which the client itself only logs. */
class CheckedStore implements SessionStore {
  failure: unknown = null;
  constructor(private readonly _inner: FileSessionStore) {}
  load() { return this._inner.load(); }
  clear() { return this._inner.clear(); }
  loadTerminalId() { return this._inner.loadTerminalId(); }
  async save(s: Session): Promise<void> {
    try {
      await this._inner.save(s);
      this.failure = null;
    } catch (e) {
      this.failure = e;
      throw e;
    }
  }
}

async function chooseMethod(io: CliIO, methods: TwoFactorAuthMethod[]): Promise<TwoFactorAuthMethod> {
  if (methods.length === 1) return methods[0];
  io.out('Choose a verification method:');
  methods.forEach((m, i) => io.out(`  ${i + 1}) ${LABELS[m]}`));
  for (;;) {
    const answer = (await io.ask('Method [1]: ')).trim();
    if (!answer) return methods[0];
    const pick = /^\d+$/.test(answer) ? methods[Number(answer) - 1] : methods.find((m) => m.toLowerCase() === answer.toLowerCase());
    if (pick) return pick;
    io.err(`Enter a number from 1 to ${methods.length}.`);
  }
}

function showBackupCode(io: CliIO, client: VeSync, shown: Set<string>): void {
  const code = client.newBackupCode;
  if (!code || shown.has(code)) return;
  shown.add(code);
  io.out(`Your backup code was used. Save this replacement backup code somewhere safe: ${code}`);
}

async function verify(io: CliIO, client: VeSync, shown: Set<string>): Promise<void> {
  io.out('VeSync requires two-factor authentication.');
  const methods = [...(client.pendingTwoFactor?.methods ?? [])];
  let attempts = 0;
  while (methods.length) {
    const method = await chooseMethod(io, methods);
    const sendEmail = async (): Promise<boolean> => {
      try {
        const to = await client.sendTwoFactorEmailCode();
        io.out(`A verification code was sent to ${to || 'your email address'}.`);
        return true;
      } catch (e) {
        if (!(e instanceof VeSyncTwoFactorError) || e.reason !== 'send_limit') throw e;
        io.err(`VeSync will not send another email code right now (${e.message}).`);
        return false;
      }
    };
    if (method === 'email' && !(await sendEmail())) {
      if (methods.length > 1) {
        methods.splice(methods.indexOf(method), 1);
        continue;
      }
      io.out('Enter a code you already received, if you have one.');
    }
    const hints = [method === 'email' ? '"r" to resend' : '', methods.length > 1 ? '"s" to switch method' : ''].filter(Boolean).join(', ');
    for (;;) {
      const code = (await io.ask(`${LABELS[method]}${hints ? ` (${hints})` : ''}: `)).trim();
      if (!code) continue;
      if (code.toLowerCase() === 's' && methods.length > 1) break;
      if (code.toLowerCase() === 'r' && method === 'email') {
        await sendEmail();
        continue;
      }
      try {
        await client.completeTwoFactorLogin(code, method);
        showBackupCode(io, client, shown);
        return;
      } catch (e) {
        showBackupCode(io, client, shown);
        if (!(e instanceof VeSyncTwoFactorError)) throw e;
        if (e.reason === 'challenge_expired') throw new CliError('The verification request expired. Run the login command again.');
        if (e.reason !== 'invalid_code' && e.reason !== 'code_expired') throw e;
        if (++attempts >= MAX_ATTEMPTS) throw new CliError('Too many incorrect codes. Run the login command again.');
        io.err(e.reason === 'code_expired' ? 'That code has expired. Try a new one.' : 'That code was not accepted. Try again.');
      }
    }
  }
  throw new CliError('No verification method is available.');
}

async function login(io: CliIO, file: string, country: string | undefined, trust: boolean): Promise<number> {
  const options = clientOptions(io);
  const username = io.env.VESYNC_USERNAME?.trim() || options.username?.trim() || (await io.ask('VeSync email: ')).trim();
  if (!username) throw new CliError('An email address is required.');
  const password = io.env.VESYNC_PASSWORD || options.password || (await io.ask('VeSync password: ', true));
  if (!password) throw new CliError('A password is required.');

  const store = new CheckedStore(new FileSessionStore(file));
  const previous = await store.load();
  const countryCode = country ?? (options.countryCode?.trim() || (previous && sameUser(previous.username, username) ? previous.countryCode : undefined));
  const client = new VeSync({ ...options, username, password, countryCode, sessionStore: store });
  const shown = new Set<string>();
  let usedTwoFactor = false;
  try {
    try {
      await client.login();
    } catch (e) {
      if (!(e instanceof VeSyncTwoFactorRequiredError)) throw e;
      usedTwoFactor = true;
      await verify(io, client, shown);
    }
    if (store.failure) throw new CliError(`Logged in, but the session could not be saved to ${file}: ${errorMessage(store.failure)}`);
    io.out(`Logged in (region ${client.currentRegion}). Session saved to ${file}`);

    if (trust) {
      try {
        await client.setDeviceTrust(true);
        io.out('This device is now trusted for future logins.');
      } catch (e) {
        io.err(`Could not mark this device as trusted: ${errorMessage(e)}`);
        return 1;
      }
    } else if (usedTwoFactor) {
      io.out('Tip: run again with --trust so future logins from this device can skip verification.');
    }
    return 0;
  } catch (e) {
    if (e instanceof VeSyncInvalidCredentialsError) throw new CliError(`VeSync rejected the email or password (${e.message}).`);
    if (e instanceof VeSyncLoginError && e.reason === 'region_conflict') {
      throw new CliError(`VeSync reported a region conflict for this account (code ${e.code}). Run the login command again with --country XX, using the country of your VeSync account.`);
    }
    throw e;
  } finally {
    showBackupCode(io, client, shown);
    client.close();
  }
}

async function devices(io: CliIO, file: string): Promise<number> {
  const store = new FileSessionStore(file);
  const session = await store.load();
  if (!session) throw new CliError(`No saved session in ${file}. Run: tsvesync login --session ${file}`);
  // Only the saved session is used: no login and nothing written.
  const client = new VeSync({ ...clientOptions(io), username: undefined, password: undefined, sessionStore: undefined });
  try {
    client.setCredentials(session);
    try {
      await client.getDevices();
    } catch (e) {
      if (e instanceof VeSyncTokenError) throw new CliError(`The saved session has expired. Run: tsvesync login --session ${file}`);
      throw e;
    }
    await client.updateAllDevices();
    const report = {
      region: client.currentRegion,
      devices: client.devices.toArray().map((d) => redactData(d.toJSON(true))),
      unsupportedDevices: client.unsupportedDevices.map((d) => ({ ...d, deviceName: REDACTED })),
    };
    io.out(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    client.close();
  }
}

/** Run one command and resolve with the exit code. */
export async function runCli(argv: string[], io: CliIO): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv, allowPositionals: true,
        options: { session: { type: 'string' }, country: { type: 'string' }, trust: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      });
    } catch (e) {
      throw new UsageError(errorMessage(e));
    }
    const { values, positionals } = parsed;
    const [command, ...rest] = positionals;
    if (values.help || command === 'help') {
      io.out(USAGE);
      return 0;
    }
    if (command !== 'login' && command !== 'devices') throw new UsageError(command ? `Unknown command: ${command}` : 'Missing command.');
    if (rest.length) throw new UsageError(`Unexpected argument: ${rest[0]}`);
    if (!values.session) throw new UsageError('--session <file> is required.');
    const file = expand(values.session);
    if (command === 'devices') {
      if (values.country !== undefined || values.trust) throw new UsageError('--country and --trust only apply to login.');
      return await devices(io, file);
    }
    if (values.country !== undefined && !/^[A-Za-z]{2}$/.test(values.country)) throw new UsageError('--country expects a two-letter code such as DE.');
    return await login(io, file, values.country?.toUpperCase(), values.trust === true);
  } catch (e) {
    io.err(errorMessage(e));
    if (e instanceof UsageError) {
      io.err(USAGE);
      return 2;
    }
    return 1;
  }
}

// ---- terminal input ----

type Input = NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?(mode: boolean): unknown };

/** Line reader that hides secret input on a terminal and also works with piped input. */
export function createPrompter(input: Input, output: { write(s: string): unknown }) {
  let buffer = '';
  let ended = false;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  const onData = (chunk: Buffer | string) => { buffer += chunk.toString(); notify(); };
  const onEnd = () => { ended = true; notify(); };
  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', onEnd);
  input.pause();
  const more = () => new Promise<void>((r) => {
    if (ended) return r();
    wake = r;
    input.resume();
  }).then(() => { input.pause(); });

  const readLine = async (): Promise<string> => {
    for (;;) {
      const i = buffer.search(/[\r\n]/);
      if (i >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + (buffer[i] === '\r' && buffer[i + 1] === '\n' ? 2 : 1));
        return line;
      }
      if (ended) {
        if (!buffer) throw new CliError('Input ended before a response was given.');
        const line = buffer;
        buffer = '';
        return line;
      }
      await more();
    }
  };

  const readHidden = async (): Promise<string> => {
    const wasRaw = input.isRaw === true;
    input.setRawMode?.(true);
    let value = '';
    try {
      for (;;) {
        if (!buffer) {
          if (ended) throw new CliError('Input ended before a response was given.');
          await more();
          continue;
        }
        // eslint-disable-next-line no-control-regex
        buffer = buffer.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001bO./g, '');
        const chars = Array.from(buffer);
        buffer = '';
        for (let i = 0; i < chars.length; i++) {
          const ch = chars[i];
          if (ch === '\r' || ch === '\n') {
            buffer = chars.slice(i + (ch === '\r' && chars[i + 1] === '\n' ? 2 : 1)).join('');
            return value;
          }
          if (ch === '\u0003' || (ch === '\u0004' && !value)) throw new CliError('Cancelled.');
          if (ch === '\u007f' || ch === '\b') value = Array.from(value).slice(0, -1).join('');
          else if (ch === '\u0015') value = '';
          else if (ch >= ' ') value += ch;
        }
      }
    } finally {
      input.setRawMode?.(wasRaw);
      output.write('\n');
    }
  };

  return {
    ask(prompt: string, hidden = false): Promise<string> {
      output.write(prompt);
      return hidden && input.isTTY && input.setRawMode ? readHidden() : readLine();
    },
    close(): void {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onEnd);
      input.pause();
    },
  };
}

if (require.main === module) {
  const prompter = createPrompter(process.stdin, process.stderr);
  void runCli(process.argv.slice(2), {
    env: process.env,
    out: (l) => process.stdout.write(l + '\n'),
    err: (l) => process.stderr.write(l + '\n'),
    ask: prompter.ask,
  }).then((code) => {
    prompter.close();
    process.exitCode = code;
  });
}
