import type { RGB } from '../../core/colors';
import { isDict, nullable, opt, parseModel, type Json, type Schema } from '../../core/util';

// Response schemas mirroring pyvesync's switch_models.py and the v1 timer models in bypass_models.py.

/** Full envelope: pyvesync parses switch details from the top. `result` is resolved separately. */
export const ResponseSwitchDetails: Schema = { traceId: 'str', code: 'int', msg: nullable('str'), result: opt('any') };

export interface SwitchResult { deviceStatus: string; connectionStatus: string; activeTime: number }
const InternalSwitchResult: Schema = { deviceStatus: 'str', connectionStatus: 'str', activeTime: 'int' };

export interface DimmerResult extends SwitchResult {
  devicename: string; brightness: number; indicatorlightStatus: string; rgbStatus: string; rgbValue: RGB;
}
const InternalDimmerDetailsResult: Schema = {
  devicename: 'str',
  brightness: 'int',
  indicatorlightStatus: 'str',
  rgbStatus: 'str',
  rgbValue: { red: 'int', green: 'int', blue: 'int' },
  deviceStatus: 'str',
  connectionStatus: 'str',
  activeTime: opt('int', 0),
  timer: opt('any'),
  schedule: opt('any'),
  deviceImg: opt('str'),
};

export type SwitchDetails = { kind: 'dimmer'; result: DimmerResult } | { kind: 'switch'; result: SwitchResult };

/** Resolve the details union in mashumaro's order: dimmer first, then plain switch. */
export function parseSwitchResult(result: unknown): SwitchDetails | null {
  const dimmer = parseModel<DimmerResult>(InternalDimmerDetailsResult, result);
  if (dimmer) return { kind: 'dimmer', result: dimmer };
  const plain = parseModel<SwitchResult>(InternalSwitchResult, result);
  return plain ? { kind: 'switch', result: plain } : null;
}

// ---- v1 timers ----

export interface SetTimerV1 { timerID: string; conflictTimerIds: string[] | null }
export const ResultV1SetTimer: Schema = { timerID: 'str', conflictTimerIds: opt(['str']) };
export const ResultV1GetTimerList: Schema = { timers: opt('any') };

const TimeItemV1: Schema = { timerID: 'str', counterTime: 'str', action: 'str', status: 'str', resetTime: 'str', uuid: 'str' };
const TimerItemV1: Schema = { timerID: 'str', counterTimer: 'str', action: 'str', status: 'str', resetTime: 'str' };

export type TimerShape = 'counterTime' | 'counterTimer';
export interface TimerV1 { shape: TimerShape; timerID: string; seconds: string; action: string }

/**
 * Resolve the `timers` union of a v1 timer list in mashumaro's order.
 * A single object, the form the ESL100 answers with, becomes a one-item list.
 * Returns an empty list when absent or unrecognized.
 */
export function parseTimerListV1(timers: unknown): TimerV1[] {
  const shapes: [TimerShape, Schema][] = [['counterTime', TimeItemV1], ['counterTimer', TimerItemV1]];
  let items = timers;
  if (isDict(timers)) {
    // pyvesync's readers ignore a single object. Its union declares only `counterTimer` for one, so try that first.
    items = [timers];
    shapes.reverse();
  }
  if (!Array.isArray(items) || items.length === 0) return [];
  for (const [shape, item] of shapes) {
    const list = parseModel<{ timers: Json[] }>({ timers: [item] }, { timers: items });
    if (list) return list.timers.map((t) => ({ shape, timerID: t.timerID, seconds: t[shape], action: t.action }));
  }
  return [];
}
