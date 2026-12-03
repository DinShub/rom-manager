/**
 * A bounded picture of an IPC request, for the line a failed handler logs
 * (review 2026-12).
 *
 * The failure line used to carry the whole request. For most channels that is a
 * path and a name; for `library:write-metadata-batch` it is every edit of a
 * whole-library Normalize pass — megabytes in one log line, and the log rotates
 * at 2 MB, so a single failure pushed out the history that would have explained
 * it. What a reader needs is which channel, which library, and the request's
 * *shape*: that is kept, and the bulk is not.
 *
 * - strings longer than `maxString` are cut, with the length that was dropped;
 * - arrays become their length plus the first `maxItems` entries;
 * - objects keep at most `maxKeys` keys, to `maxDepth` levels.
 *
 * Secrets are not this function's business: the logger runs `redact` over
 * everything it writes, this included.
 */

export interface SummaryLimits {
  readonly maxString?: number;
  readonly maxItems?: number;
  readonly maxKeys?: number;
  readonly maxDepth?: number;
}

const DEFAULTS: Required<SummaryLimits> = {
  maxString: 200,
  maxItems: 3,
  maxKeys: 16,
  maxDepth: 3,
};

export function summariseForLog(value: unknown, limits: SummaryLimits = {}): unknown {
  return summarise(value, { ...DEFAULTS, ...limits }, 0);
}

function summarise(value: unknown, limits: Required<SummaryLimits>, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length <= limits.maxString
      ? value
      : `${value.slice(0, limits.maxString)}… (+${value.length - limits.maxString} chars)`;
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol'
      ? String(value)
      : value;
  }
  if (Array.isArray(value)) {
    if (depth >= limits.maxDepth) {
      return `[array of ${value.length}]`;
    }
    const shown = value.slice(0, limits.maxItems).map((item) => summarise(item, limits, depth + 1));
    return value.length <= limits.maxItems ? shown : { length: value.length, first: shown };
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return `[${value.byteLength} bytes]`;
  }
  if (depth >= limits.maxDepth) {
    return '[object]';
  }
  const entries = Object.entries(value);
  const result: Record<string, unknown> = {};
  for (const [key, entry] of entries.slice(0, limits.maxKeys)) {
    result[key] = summarise(entry, limits, depth + 1);
  }
  if (entries.length > limits.maxKeys) {
    result['…'] = `${entries.length - limits.maxKeys} more keys`;
  }
  return result;
}
