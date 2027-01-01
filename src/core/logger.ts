import { inspect } from 'node:util';

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export const REDACTED = '##_REDACTED_##';

const SENSITIVE = new Set([
  'token', 'biztoken', 'authorizecode', 'otpcode', 'emailcode', 'backupcode', 'newbackupcode', 'password',
  'email', 'verifiedemail', 'tk', 'accountid', 'account_id', 'authkey', 'uuid', 'cid', 'cidlist', 'deviceid',
  'terminalid', 'nickname', 'macid', 'wifimac', 'username', 'pin', 'lockpincode',
  'verifyemail', 'devicecid', 'device_id', 'terminal_id', 'biz_token', 'mac_id', 'mac', 'authorization', 'cookie',
  'btmac', 'selfsensormac', 'sensorid', 'wifiname',
]);

const QUOTED_FIELD = /(["']?)([A-Za-z_]+)\1(\s*[:=]\s*)(["'])((?:(?!\4)[^\\]|\\.)+)\4/g;

// A MAC address: six hex pairs joined by colons or by dashes. Bare hex is left alone because other ids look the same.
const MAC_VALUE = /^[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/i;
const QUOTED_MAC = /(["'])[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\2){4}[0-9a-f]{2}\1/gi;

/** Replace sensitive values and MAC addresses inside JSON-like text, e.g. `"token": "abc"`. */
export function redactText(text: string, redact = true): string {
  if (!redact || typeof text !== 'string' || !/[:=-]/.test(text)) return text;
  return text
    .replace(QUOTED_FIELD, (all, q1: string, key: string, sep: string, q2: string) =>
      SENSITIVE.has(key.toLowerCase()) ? `${q1}${key}${q1}${sep}${q2}${REDACTED}${q2}` : all)
    .replace(QUOTED_MAC, `$1${REDACTED}$1`);
}

export function redactValue(value: unknown, redact = true): unknown {
  if (!redact || value === null || value === undefined || value === '') return value;
  return REDACTED;
}

/** Deep copy with sensitive fields and MAC addresses replaced. */
export function redactData(value: unknown, redact = true, depth = 0): unknown {
  if (redact && typeof value === 'string') return value.length === 17 && MAC_VALUE.test(value) ? REDACTED : value;
  if (!redact || value === null || typeof value !== 'object') return value;
  if (depth > 12) return '[depth]';
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (Array.isArray(value)) return value.map((v) => redactData(v, true, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE.has(k.toLowerCase()) && v !== null && v !== '' ? REDACTED : redactData(v, true, depth + 1);
  }
  return out;
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Render structured data in full on one line. `console` itself stops after two levels of nesting. */
function render(arg: unknown): unknown {
  if (arg === null || typeof arg !== 'object' || arg instanceof Error) return arg;
  const proto: unknown = Object.getPrototypeOf(arg);
  if (Array.isArray(arg) || proto === Object.prototype || proto === null) {
    try {
      return JSON.stringify(arg);
    } catch {
      // Circular or BigInt data, which only arrives here with redaction off.
    }
  }
  return inspect(arg, { depth: null, breakLength: Infinity, compact: true, maxArrayLength: null, maxStringLength: null });
}

export function consoleLogger(debug = false): Logger {
  return {
    debug: debug ? (m, ...a) => console.debug(`[tsvesync] ${m}`, ...a.map(render)) : () => {},
    info: (m, ...a) => console.info(`[tsvesync] ${m}`, ...a.map(render)),
    warn: (m, ...a) => console.warn(`[tsvesync] ${m}`, ...a.map(render)),
    error: (m, ...a) => console.error(`[tsvesync] ${m}`, ...a.map(render)),
  };
}

function scrubStrings(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((v) => scrubStrings(v, scrub));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubStrings(v, scrub);
    return out;
  }
  return value;
}

/**
 * Wrap a logger so structured arguments are redacted.
 * `scrub` can additionally mask known secret values inside any text.
 */
export function redactingLogger(inner: Logger, isRedacting: () => boolean, scrub?: (text: string) => string): Logger {
  const text = (s: string) => (scrub ? scrub(redactText(s)) : redactText(s));
  const arg = (a: unknown) => {
    const clean = redactData(a);
    if (typeof clean === 'string') return text(clean);
    return scrub ? scrubStrings(clean, scrub) : clean;
  };
  const wrap = (level: keyof Logger) => (message: string, ...args: unknown[]) =>
    isRedacting() ? inner[level](text(message), ...args.map(arg)) : inner[level](message, ...args);
  return { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}
