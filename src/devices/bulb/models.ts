import { isDict, nullable, opt, parseModel, toFloat, isPercent, type Json, type Schema } from '../../core/util';

// Response schemas mirroring pyvesync's bulb_models.py and the v1 timer models in bypass_models.py.

export interface ESL100Detail {
  deviceName: string | null;
  name: string | null;
  brightness: number | null;
  activeTime: number | null;
  deviceStatus: string;
  connectionStatus: string;
}
export const ResponseESL100DetailResult: Schema = {
  deviceName: nullable('str'),
  name: nullable('str'),
  brightness: nullable('int', 'brightNess'),
  activeTime: nullable('int'),
  deviceStatus: opt('str', 'off'),
  connectionStatus: opt('str', 'offline'),
};

export interface ESL100CWDetail { light: { brightness: number | null; action: string; colorTempe: number } }
export const ResponseESL100CWDetailResult: Schema = {
  light: { brightness: nullable('int'), action: opt('str', 'on'), colorTempe: opt('int', 0) },
};

export interface ESL100MCStatus {
  colorMode: string; action: string; brightness: number; red: number; green: number; blue: number;
}
export const ResponseESL100MCResult: Schema = {
  colorMode: 'str', action: 'str', brightness: opt('int', 0), red: opt('int', 0), green: opt('int', 0), blue: opt('int', 0),
};

export interface ValcenoStatus {
  colorMode: string; colorTemp: number; brightness: number; hue: number; saturation: number; value: number; enabled: string;
}
export interface ValcenoResponse { result: { result: ValcenoStatus; traceId: string; code: number } }
/** Full envelope: pyvesync parses this response from the top. */
export const ResponseValcenoStatus: Schema = {
  traceId: 'str',
  code: 'int',
  msg: nullable('str'),
  result: {
    result: {
      colorMode: opt('str', ''), colorTemp: opt('int', 0), brightness: opt('int', 0),
      hue: opt('int', 0), saturation: opt('int', 0), value: opt('int', 0), enabled: opt('str', 'off'),
    },
    traceId: opt('str', ''),
    code: opt('int', 0),
  },
};

/** `setLightStatusV2` data. An empty string leaves a field unchanged. */
export interface ValcenoStatusPayload {
  force: number;
  brightness: number | '';
  colorTemp: number | '';
  colorMode: string;
  hue: number | '';
  saturation: number | '';
  value: number | '';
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

/** A 0-100 input as a number, or null when it is missing or out of range. */
export function toPercent(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  return isPercent(value) ? toFloat(value) : null;
}
