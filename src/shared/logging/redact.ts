/**
 * Secrets (ScreenScraper credentials, §7.1) must never reach a log file, a
 * console, or a crash report. Everything logged goes through `redact` first.
 */

export const REDACTED = '[redacted]';

/** Key fragments that mark a value as secret. Matched case-insensitively. */
const SECRET_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'credential',
  'authorization',
  'devid',
  'devpassword',
  'ssid',
  'sspassword',
];

/** `devpassword=hunter2` or `"password": "hunter2"` embedded in a message. */
const INLINE_SECRET =
  /((?:dev|ss)?(?:password|passwd|secret|token|apikey|api_key|credential|devid|ssid)"?\s*[:=]\s*"?)([^\s&,;"}]+)/gi;

const MAX_DEPTH = 6;

export function isSecretKey(key: string): boolean {
  const normalised = key.toLowerCase();
  return SECRET_KEY_FRAGMENTS.some((fragment) => normalised.includes(fragment));
}

export function redactString(value: string): string {
  return value.replace(INLINE_SECRET, (_match, prefix: string) => `${prefix}${REDACTED}`);
}

/**
 * Returns a structurally-cloneable copy of `value` with every secret replaced.
 * Cycles become `'[circular]'`; anything deeper than `MAX_DEPTH` becomes `'[depth]'`.
 */
export function redact(value: unknown): unknown {
  return redactValue(value, 0, new WeakSet<object>());
}

function redactValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol'
      ? String(value)
      : value;
  }
  if (depth >= MAX_DEPTH) {
    return '[depth]';
  }
  if (seen.has(value)) {
    return '[circular]';
  }
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack === undefined ? undefined : redactString(value.stack),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = isSecretKey(key) ? REDACTED : redactValue(item, depth + 1, seen);
  }
  return result;
}
