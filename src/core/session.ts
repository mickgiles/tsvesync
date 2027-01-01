import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { API_BASE_URL_EU, API_BASE_URL_US, DEFAULT_REGION, NON_EU_COUNTRY_CODES, regionForCountry } from './const';
import type { Session, SessionStore } from './types';
import { type Json, isDict, toFloat } from './util';

const text = (v: unknown): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/** Unix seconds from a seconds or milliseconds timestamp. */
function seconds(v: unknown): number | null {
  const n = typeof v === 'boolean' ? null : toFloat(v);
  if (n === null || !Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n > 1e11 ? n / 1000 : n);
}

/** Read iat/exp from a JWT without verifying it. */
export function tokenTimes(token: string): { issuedAt: number | null; expiresAt: number | null } {
  const none = { issuedAt: null, expiresAt: null };
  const parts = token.split('.');
  if (parts.length !== 3) return none;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return isDict(payload) ? { issuedAt: seconds(payload.iat), expiresAt: seconds(payload.exp) } : none;
  } catch {
    return none;
  }
}

function knownRegion(v: unknown): 'US' | 'EU' | null {
  const r = text(v)?.toUpperCase();
  if (r === 'US' || r === 'EU') return r;
  // tsvesync 1.x also accepted these as regions.
  return r && NON_EU_COUNTRY_CODES.includes(r) ? 'US' : null;
}

function regionOfUrl(v: unknown): 'US' | 'EU' | null {
  const url = text(v)?.replace(/\/+$/, '').toLowerCase();
  return url === API_BASE_URL_EU ? 'EU' : url === API_BASE_URL_US ? 'US' : null;
}

/** Sessions whose country code was guessed because the source had none. */
const guessedCountry = new WeakSet<Session>();
export const hasGuessedCountry = (s: Session): boolean => guessedCountry.has(s);

export function sameUser(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Validate a stored session. Accepts tsvesync 1.x and pyvesync field names. */
export function normalizeSession(raw: unknown, fallbackCountry?: string): Session | null {
  if (!isDict(raw)) return null;
  const token = typeof raw.token === 'string' && raw.token.trim() ? raw.token : null;
  const accountId = text(raw.accountId ?? raw.account_id ?? raw.accountID);
  if (!token || !accountId) return null;

  const rawRegion = text(raw.region ?? raw.current_region ?? raw.currentRegion)?.toUpperCase() ?? null;
  let countryCode = text(raw.countryCode ?? raw.country_code)?.toUpperCase() ?? null;
  const region = knownRegion(rawRegion) ?? (countryCode ? regionForCountry(countryCode) : null) ?? regionOfUrl(raw.apiBaseUrl)
    ?? regionForCountry(fallbackCountry || DEFAULT_REGION);

  let guessed = false;
  if (!countryCode) {
    if (rawRegion && rawRegion !== 'US' && rawRegion !== 'EU' && NON_EU_COUNTRY_CODES.includes(rawRegion)) countryCode = rawRegion;
    else {
      guessed = true;
      const fallback = fallbackCountry?.toUpperCase() || DEFAULT_REGION;
      countryCode = fallbackCountry || region === 'US' ? fallback : region;
    }
  }

  const times = tokenTimes(token);
  const session: Session = { token, accountId, countryCode, region };
  const terminalId = text(raw.terminalId);
  const username = text(raw.username);
  if (terminalId) session.terminalId = terminalId;
  if (username) session.username = username;
  session.issuedAt = seconds(raw.issuedAt) ?? times.issuedAt;
  session.expiresAt = seconds(raw.expiresAt) ?? times.expiresAt;
  if (guessed) guessedCountry.add(session);
  return session;
}

/** One operation queue per file, shared by every store on that file. */
const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(key: string, op: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(op, op);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;

/** JSON file session store, written atomically with mode 0600. Keeps the terminal id after clear(). */
export class FileSessionStore implements SessionStore {
  private _terminalId: string | null = null;

  constructor(readonly path: string) {}

  private _run<T>(op: () => Promise<T>): Promise<T> {
    return enqueue(resolve(this.path), op);
  }

  private async _read(): Promise<Json | null> {
    let data: string;
    try {
      data = await fs.readFile(this.path, 'utf8');
    } catch (e) {
      if (errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR') return null;
      throw e;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return null; }
    if (!isDict(parsed)) return null;
    this._terminalId = text(parsed.terminalId) ?? this._terminalId;
    return parsed;
  }

  private async _write(content: object): Promise<void> {
    const dir = dirname(this.path);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${basename(this.path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      const handle = await fs.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(content, null, 2) + '\n', 'utf8');
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, this.path);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  /** Resolves null when the file is missing, unreadable as JSON, or holds no complete session. */
  load(): Promise<Session | null> {
    return this._run(async () => normalizeSession(await this._read()));
  }

  save(session: Session): Promise<void> {
    const copy = normalizeSession(session);
    if (!copy) return Promise.reject(new TypeError('Session needs a token and an accountId'));
    return this._run(async () => {
      if (!copy.terminalId) {
        await this._read();
        if (this._terminalId) copy.terminalId = this._terminalId;
      }
      await this._write(copy);
      this._terminalId = copy.terminalId ?? this._terminalId;
    });
  }

  clear(): Promise<void> {
    return this._run(async () => {
      await this._read();
      if (this._terminalId) await this._write({ terminalId: this._terminalId });
      else await fs.rm(this.path, { force: true });
    });
  }

  /** Terminal id remembered from earlier sessions, even after clear(). */
  loadTerminalId(): Promise<string | null> {
    return this._run(async () => {
      await this._read();
      return this._terminalId;
    });
  }
}
