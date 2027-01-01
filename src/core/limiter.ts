import { AsyncLocalStorage } from 'node:async_hooks';
import { VeSyncRateLimitError, VeSyncServerError } from './errors';
import type { Logger } from './logger';
import type { RateLimitOptions, RequestStats } from './types';
import { clock } from './util';

const DEFAULT_MAX_BACKOFF_MS = 15 * 60 * 1000;

const nowMs = () => Math.round(clock.now() * 1000);
const positive = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export const closedError = () => new VeSyncServerError('VeSync client is closed');

/** Ticket for one admitted request. */
export interface Admission {
  /** Backoff generation the request started in. */
  epoch: number;
  release(): void;
}

interface Waiter { start(): void; reject(e: Error): void; background: boolean }

/** Queue a waiter. Foreground requests go ahead of every background request; each group keeps its order. */
function enqueue(queue: Waiter[], w: Waiter): void {
  const at = w.background ? -1 : queue.findIndex((q) => q.background);
  if (at < 0) queue.push(w);
  else queue.splice(at, 0, w);
}

/** Per-client request pacing, backoff and daily budget. */
export class RateLimiter {
  private readonly _minInterval: number;
  private readonly _maxConcurrent: number;
  private readonly _backoff: number;
  private readonly _maxBackoff: number;
  private readonly _quota: RateLimitOptions['dailyQuota'];
  private readonly _background = new AsyncLocalStorage<boolean>();
  private readonly _scoped: boolean;

  private _lastNow = -Infinity;
  private _nextSlot = 0;
  private _active = 0;
  private readonly _queue: Waiter[] = [];
  /** Requests waiting for a reserved start time, next first. */
  private readonly _sleeping: Waiter[] = [];
  /** One timer per reserved start time. */
  private readonly _timers = new Set<NodeJS.Timeout>();
  private _closed = false;

  private _backoffUntil = 0;
  private _backoffLevel = 0;
  private _epoch = 0;

  private _day = '';
  private _today = 0;
  private _total = 0;
  private _quotaLogged = false;

  constructor(opts: RateLimitOptions = {}, private readonly _deviceCount: () => number = () => 0, private readonly _log?: Logger) {
    this._minInterval = positive(opts.minIntervalMs);
    this._maxConcurrent = Math.floor(positive(opts.maxConcurrent)) || Infinity;
    this._backoff = positive(opts.backoffMs);
    this._maxBackoff = Math.max(this._backoff, positive(opts.maxBackoffMs) || DEFAULT_MAX_BACKOFF_MS);
    this._quota = opts.dailyQuota;
    this._scoped = (this._quota !== undefined && this._quota !== null) || this._minInterval > 0 || this._maxConcurrent < Infinity;
  }

  /** Run `fn` with its requests marked as background polling (or not). */
  scope<T>(background: boolean, fn: () => T): T {
    if (!this._scoped) return fn();
    return this._background.run(background, fn);
  }

  get inBackground(): boolean {
    return this._background.getStore() === true;
  }

  /** Current time. When the clock is set back, pending deadlines move with it so waits keep their length. */
  private _now(): number {
    const now = nowMs();
    if (now < this._lastNow) {
      const jump = this._lastNow - now;
      this._nextSlot -= jump;
      this._backoffUntil -= jump;
    }
    this._lastNow = now;
    return now;
  }

  private _roll(now: number): void {
    const day = localDay(now);
    if (day !== this._day) {
      this._day = day;
      this._today = 0;
      this._quotaLogged = false;
    }
  }

  private _limit(): number | null {
    if (this._quota === undefined || this._quota === null) return null;
    const q = typeof this._quota === 'function' ? this._quota(this._deviceCount()) : this._quota;
    return typeof q === 'number' && Number.isFinite(q) ? Math.max(0, q) : null;
  }

  get stats(): RequestStats {
    const now = this._now();
    this._roll(now);
    return { today: this._today, total: this._total, quota: this._limit(), backoffUntil: this._backoffUntil > now ? this._backoffUntil : null };
  }

  private _check(background: boolean): void {
    if (this._closed) throw closedError();
    const now = this._now();
    this._roll(now);
    if (this._backoffUntil > now) {
      throw new VeSyncRateLimitError(`VeSync API rate limit exceeded; pausing requests for ${Math.ceil((this._backoffUntil - now) / 1000)} s`, 'backoff');
    }
    if (background) {
      const limit = this._limit();
      if (limit !== null && this._today >= limit) {
        const msg = `Daily VeSync request quota reached (${this._today}/${limit}); background polling paused`;
        if (!this._quotaLogged) {
          this._quotaLogged = true;
          this._log?.warn(msg);
        }
        throw new VeSyncRateLimitError(msg, 'quota');
      }
    }
  }

  /** Wait for a turn and count the request. Waiting foreground requests go before background ones. */
  async acquire(background = this.inBackground): Promise<Admission> {
    this._check(background);
    if (this._active >= this._maxConcurrent) {
      await new Promise<void>((resolve, reject) => enqueue(this._queue, { start: resolve, reject, background }));
    } else {
      this._active++;
    }
    try {
      if (this._minInterval > 0) {
        const now = this._now();
        const slot = Math.max(now, this._nextSlot);
        this._nextSlot = slot + this._minInterval;
        if (slot > now) await this._sleep(slot - now, background);
      }
      this._check(background);
    } catch (e) {
      this._release();
      throw e;
    }
    this._today++;
    this._total++;
    let done = false;
    return {
      epoch: this._epoch,
      release: () => {
        if (done) return;
        done = true;
        this._release();
      },
    };
  }

  private _release(): void {
    const next = this._queue.shift();
    if (next) next.start();
    else this._active--;
  }

  private _sleep(ms: number, background: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // Ref'd on purpose: a caller is awaiting this request. close() clears it.
      const timer = setTimeout(() => {
        this._timers.delete(timer);
        // Each reserved time goes to whoever is first in line by then.
        this._sleeping.shift()?.start();
      }, Math.min(ms, 2 ** 31 - 1));
      this._timers.add(timer);
      enqueue(this._sleeping, { start: resolve, reject, background });
    });
  }

  private _drop(error: () => Error): void {
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    for (const w of [...this._queue.splice(0), ...this._sleeping.splice(0)]) w.reject(error());
  }

  /** Record how VeSync answered an admitted request. */
  report(admission: Admission, rateLimited: boolean): void {
    if (this._backoff <= 0 || admission.epoch !== this._epoch) return;
    if (!rateLimited) {
      this._backoffLevel = 0;
      return;
    }
    const pause = Math.min(this._backoff * 2 ** this._backoffLevel, this._maxBackoff);
    if (pause < this._maxBackoff) this._backoffLevel++;
    this._epoch++;
    this._backoffUntil = this._now() + pause;
    this._log?.warn(`VeSync rate limit hit; pausing requests for ${Math.ceil(pause / 1000)} s`);
    // Queued requests would only fail later.
    this._drop(() => new VeSyncRateLimitError(`VeSync API rate limit exceeded; pausing requests for ${Math.ceil(pause / 1000)} s`, 'backoff'));
  }

  close(): void {
    this._closed = true;
    this._drop(closedError);
  }
}
