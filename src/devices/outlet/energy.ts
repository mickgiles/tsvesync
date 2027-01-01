import { pyRound, toInt } from '../../core/util';
import type { EnergyHistory, EnergyInfo } from './base';
import type { ELECConsumeMonth, ELECConsumeRecord } from './models';

export const ENERGY_HISTORY_MAP: Readonly<Record<string, string>> = {
  week: 'getLastWeekEnergy', month: 'getLastMonthEnergy', year: 'getLastYearEnergy',
};
export const SECONDS_PER_DAY = 86400;
/** Seconds between `fromDay` and `toDay`. Both ends are included, giving 7 or 30 daily buckets. */
export const ENERGY_HISTORY_OFFSET_WHOGPLUG: Readonly<Record<string, number>> = {
  week: 6 * SECONDS_PER_DAY, month: 29 * SECONDS_PER_DAY,
};
export const ENERGY_HISTORY_DAYS_THING_MODEL: Readonly<Record<string, number>> = { week: 7, month: 30 };
export const ENERGY_HISTORY_DECIMALS = 4;

// ---- time zones ----

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatter(timeZone: string): Intl.DateTimeFormat | null {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
    } catch {
      f = null;
    }
    formatters.set(timeZone, f);
  }
  return f;
}

export const isKnownTimeZone = (timeZone: unknown): timeZone is string =>
  typeof timeZone === 'string' && timeZone !== '' && formatter(timeZone) !== null;

/** UTC offset in seconds at unix time `ts`. Unknown zones count as UTC. */
function utcOffset(ts: number, timeZone: string): number {
  const f = isKnownTimeZone(timeZone) ? formatter(timeZone) : null;
  if (!f) return 0;
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(ts * 1000)) p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) / 1000 - ts;
}

const standardOffsets = new Map<string, number>();

/** UTC offset without daylight saving time: the lowest offset seen during that calendar year. */
function standardOffset(ts: number, timeZone: string): number {
  const year = new Date(ts * 1000).getUTCFullYear();
  const key = `${timeZone}|${year}`;
  let low = standardOffsets.get(key);
  if (low === undefined) {
    low = Infinity;
    // Twice a month, so short breaks in daylight saving time (e.g. Ramadan) are not missed.
    for (let month = 0; month < 12; month++) {
      for (const day of [1, 15]) low = Math.min(low, utcOffset(Date.UTC(year, month, day) / 1000, timeZone));
    }
    standardOffsets.set(key, low);
  }
  return Math.min(low, utcOffset(ts, timeZone));
}

const floorDay = (ts: number): number => Math.floor(ts / SECONDS_PER_DAY) * SECONDS_PER_DAY;

/** Unix time of local midnight on the day containing `ts`. */
function localMidnight(ts: number, timeZone: string): number {
  const wall = floorDay(ts + utcOffset(ts, timeZone));
  const before = utcOffset(wall - SECONDS_PER_DAY, timeZone);
  const early = wall - before;
  if (utcOffset(early, timeZone) === before) return early;
  const after = utcOffset(wall + SECONDS_PER_DAY, timeZone);
  const late = wall - after;
  // When midnight falls in a gap, keep the pre-transition offset as Python does.
  return utcOffset(late, timeZone) === after ? late : early;
}

// ---- windows and totals ----

/**
 * `[fromDay, toDay]` for a getEnergyHistory request. `toDay` is midnight UTC on the local date,
 * found with the standard offset, so during daylight saving time 00:00-01:00 still counts as the day before.
 */
export function energyHistoryBounds(now: number, offset: number, timeZone: string): [number, number] {
  const ts = Math.trunc(now);
  const toDay = floorDay(ts + standardOffset(ts, timeZone));
  return [toDay - offset, toDay];
}

/** `[startTs, endTs]` for a getELECConsumeByPeriod request: local midnight minus `days - 1` fixed days, up to now. */
export function thingModelEnergyBounds(now: number, days: number, timeZone: string): [number, number] {
  const ts = Math.trunc(now);
  return [localMidnight(ts, timeZone) - (days - 1) * SECONDS_PER_DAY, ts];
}

export function energyHistoryTotal(energyInfos: readonly EnergyInfo[]): number {
  return pyRound(energyInfos.reduce((sum, info) => sum + info.energyKWH, 0), ENERGY_HISTORY_DECIMALS);
}

/** History without cost data, totalled from its entries. */
export function summedHistory(energyInfos: EnergyInfo[]): EnergyHistory {
  return {
    energyInfos, energyConsumptionOfToday: null, costPerKWH: null, maxEnergy: null,
    totalEnergy: energyHistoryTotal(energyInfos),
  };
}

/**
 * Sum hourly records into `days` buckets, newest first. A record is stamped at the end of its hour,
 * so one stamped exactly at midnight belongs to the day before.
 */
export function thingModelDailyEnergy(records: readonly ELECConsumeRecord[], todayStart: number, days: number): EnergyHistory {
  const totals = new Array<number>(days).fill(0);
  for (const { recordTimeStamp: t, electricalEnergy } of records) {
    const day = t > todayStart ? 0 : Math.floor((todayStart - t) / SECONDS_PER_DAY) + 1;
    if (day < days) totals[day] += electricalEnergy;
  }
  return summedHistory(totals.map((total, n) => ({
    timestamp: todayStart - n * SECONDS_PER_DAY, energyKWH: pyRound(total, ENERGY_HISTORY_DECIMALS), money: null,
  })));
}

/** 23:59:59 UTC on the last day of a `YYYY-MM` month, or null if malformed. */
function monthEnd(value: string): number | null {
  const parts = value.split('-');
  if (parts.length !== 2) return null;
  const year = toInt(parts[0]);
  const month = toInt(parts[1]);
  if (year === null || month === null || year < 1 || year > 9999 || month < 1 || month > 12) return null;
  const d = new Date(0);
  d.setUTCFullYear(year, month, 1);
  return d.getTime() / 1000 - 1;
}

/** Yearly history from monthly totals. Returns the offending month when one is malformed. */
export function monthlyHistory(months: readonly ELECConsumeMonth[]): EnergyHistory | { invalidMonth: string } {
  const infos: EnergyInfo[] = [];
  for (const m of months) {
    const timestamp = monthEnd(m.month);
    if (timestamp === null) return { invalidMonth: m.month };
    infos.push({ timestamp, energyKWH: m.ELECConsume, money: null });
  }
  return summedHistory(infos);
}
