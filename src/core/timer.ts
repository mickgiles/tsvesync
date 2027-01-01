import { clock, nowSeconds } from './util';

export interface TimerOptions {
  /** Total duration in seconds. */
  timerDuration: number;
  action: string;
  id?: number;
  remaining?: number | null;
}

/** Countdown timer. All durations are seconds. */
export class Timer {
  timerDuration: number;
  action: string;
  id: number;
  private _status = 'active';
  private _remain: number;
  private _updateTime = nowSeconds();

  constructor({ timerDuration, action, id = 1, remaining }: TimerOptions) {
    this.timerDuration = timerDuration;
    this.action = action;
    this.id = id;
    this._remain = remaining ?? timerDuration;
  }

  updateTs(): void {
    this._updateTime = nowSeconds();
  }

  get status(): string {
    if (this._status === 'paused' || this._status === 'done') return this._status;
    if (this.timeRemaining <= 0) return (this._status = 'done');
    return 'active';
  }

  get timeRemaining(): number {
    if (this._status === 'paused') return this._remain;
    if (this._status === 'done') return 0;
    const left = this._remain - (clock.now() - this._updateTime);
    return left <= 0 ? 0 : Math.trunc(left);
  }

  get running(): boolean {
    return this.timeRemaining > 0 && this.status === 'active';
  }
  get paused(): boolean {
    return this.status === 'paused';
  }
  get done(): boolean {
    return this.timeRemaining <= 0 || this._status === 'done';
  }

  end(): void {
    this._status = 'done';
    this._remain = 0;
  }
  start(): void {
    if (this._status !== 'paused') return;
    this._updateTime = nowSeconds();
    this._status = 'active';
  }
  pause(): void {
    if (this._status !== 'active') return;
    const left = this.timeRemaining;
    if (left <= 0) return this.end();
    this._status = 'paused';
    this._remain = left;
    this._updateTime = nowSeconds();
  }

  toJSON() {
    return { id: this.id, timerDuration: this.timerDuration, action: this.action, timeRemaining: this.timeRemaining, status: this.status };
  }
}
