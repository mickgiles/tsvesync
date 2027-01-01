import { API_TOKEN_KEYS, STATUS_OK } from './const';
import { type ResponseInfo, VeSyncAPIStatusCodeError, VeSyncError, VeSyncServerError, VeSyncTokenError, parseErrorCode, raiseApiErrors } from './errors';
import type { HttpRequest, HttpResponse, Transport } from './types';
import { type Json, isDict } from './util';

export const errorMessage = (e: unknown): string => {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
};

/** setTimeout that never keeps the process alive. */
export function unrefTimeout(fn: () => void, ms: number): NodeJS.Timeout {
  const t = setTimeout(fn, Math.min(Math.max(0, ms), 2 ** 31 - 1));
  t.unref();
  return t;
}

function timeoutError(ms: number): Error {
  const e = new Error(`Request timed out after ${ms} ms`);
  e.name = 'TimeoutError';
  return e;
}

/** Build a fetch transport. `signal` aborts every request in flight. */
export function createFetchTransport(signal?: AbortSignal): Transport {
  return async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.method.toUpperCase();
    const headers: Record<string, string> = { ...req.headers };
    const hasBody = req.body !== null && req.body !== undefined && method !== 'GET' && method !== 'HEAD';
    if (hasBody && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';

    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = req.timeoutMs > 0 && Number.isFinite(req.timeoutMs)
      ? unrefTimeout(() => { timedOut = true; controller.abort(); }, req.timeoutMs)
      : null;
    try {
      const res = await fetch(req.url, { method, headers, body: hasBody ? JSON.stringify(req.body) : undefined, signal: controller.signal });
      const text = await res.text();
      let body: unknown = null;
      if (text) {
        try { body = JSON.parse(text); } catch { body = null; }
      }
      return { status: res.status, body };
    } catch (e) {
      if (timedOut) throw timeoutError(req.timeoutMs);
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  };
}

export const fetchTransport: Transport = createFetchTransport();

/** The API error behind an exception thrown for a response code. */
const sources = new WeakMap<object, ResponseInfo>();
export const sourceInfo = (e: unknown): ResponseInfo | undefined => (typeof e === 'object' && e !== null ? sources.get(e) : undefined);

export function rememberSource<E extends object>(e: E, info: ResponseInfo | undefined): E {
  if (info) sources.set(e, info);
  return e;
}

/** Throw the typed error for a response, or return its body. */
export function checkResponse(body: unknown, status: number): [Json | null, number] {
  if (status !== STATUS_OK) throw new VeSyncAPIStatusCodeError(status);
  if (!isDict(body)) return [null, status];
  const info = parseErrorCode(body);
  try {
    if (info.errorType === 'token_error') throw new VeSyncTokenError(info.message);
    raiseApiErrors(info);
  } catch (e) {
    if (e instanceof VeSyncError) rememberSource(e, info);
    throw e;
  }
  return [body, status];
}

export function connectionError(e: unknown): VeSyncServerError {
  let detail = errorMessage(e);
  // fetch reports "fetch failed" and keeps the reason in `cause`.
  const cause = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  if (cause instanceof Error) {
    const extra = cause.message || String((cause as Error & { code?: unknown }).code ?? '');
    if (extra && !detail.includes(extra)) detail += ` (${extra})`;
  }
  return new VeSyncServerError(`Error connecting to the VeSync API: ${detail}`, { cause: e });
}

const isTokenKey = (k: string) => (API_TOKEN_KEYS as readonly string[]).includes(k);

/** Token a request was sent with, if any. */
export function requestToken(body: Json | null, headers: Record<string, string> | null): string | null {
  for (const part of [body, headers]) {
    for (const key of API_TOKEN_KEYS) {
      const token: unknown = part?.[key];
      if (typeof token === 'string' && token) return token;
    }
  }
  return null;
}

export function withToken<T extends Json>(part: T | null, token: string): T | null {
  if (part === null) return null;
  const out: Json = {};
  for (const [k, v] of Object.entries(part)) out[k] = isTokenKey(k) ? token : v;
  return out as T;
}
