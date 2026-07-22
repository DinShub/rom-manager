/**
 * Parser for the `systeminfo.txt` ES-DE drops into every `Roms/<system>/`
 * folder (§2.1) — the authoritative source of system identity.
 *
 * The format is blank-line-separated blocks of `Key:` on its own line followed
 * by one or more value lines:
 *
 * ```
 * System name:
 * gba
 *
 * Supported file extensions:
 * .gba .GBA .zip .ZIP
 * ```
 *
 * Nothing here throws. A file that has been hand-edited into nonsense yields a
 * `SystemInfo` with whatever survived, and the caller falls back per field.
 */

export const SYSTEM_INFO_FILE_NAME = 'systeminfo.txt';

export const SYSTEM_INFO_KEYS = {
  systemName: 'System name',
  fullName: 'Full system name',
  extensions: 'Supported file extensions',
  scrapePlatform: 'Platform (for scraping)',
  themeFolder: 'Theme folder',
} as const;

export interface SystemInfo {
  readonly systemName?: string;
  readonly fullName?: string;
  /** Lower-cased, dot-prefixed, de-duplicated, in file order. */
  readonly extensions: readonly string[];
  readonly scrapePlatform?: string;
  readonly themeFolder?: string;
  /**
   * Every block the file contained, verbatim and in order. Launch commands are
   * ignored in Phase 1 (§2.1) but kept here rather than thrown away.
   */
  readonly fields: Readonly<Record<string, readonly string[]>>;
}

/** A line that is only a key: `Full system name:`. */
const KEY_ONLY = /^(\S.*?):$/;
/**
 * A key with its value on the same line. The key charset is deliberately
 * narrow — value lines are launch commands full of `%VARS%` and paths, and
 * must never be mistaken for keys.
 */
const KEY_WITH_VALUE = /^([A-Za-z][A-Za-z0-9 ()/_-]{0,48}):[ \t]+(\S.*)$/;

export function parseSystemInfo(text: string): SystemInfo {
  const fields: Record<string, string[]> = {};
  let current: string[] | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }

    const keyOnly = KEY_ONLY.exec(line);
    const keyWithValue = keyOnly === null ? KEY_WITH_VALUE.exec(line) : null;
    const key = keyOnly?.[1] ?? keyWithValue?.[1];

    if (key !== undefined) {
      // A repeated key appends rather than replaces, so nothing is lost.
      current = fields[key] ?? (fields[key] = []);
      const inlineValue = keyWithValue?.[2];
      if (inlineValue !== undefined) {
        current.push(inlineValue.trim());
      }
      continue;
    }

    current?.push(line);
  }

  return {
    systemName: firstValue(fields, SYSTEM_INFO_KEYS.systemName),
    fullName: firstValue(fields, SYSTEM_INFO_KEYS.fullName),
    extensions: normaliseExtensions(fields[SYSTEM_INFO_KEYS.extensions] ?? []),
    scrapePlatform: firstValue(fields, SYSTEM_INFO_KEYS.scrapePlatform)?.toLowerCase(),
    themeFolder: firstValue(fields, SYSTEM_INFO_KEYS.themeFolder),
    fields,
  };
}

/**
 * `.agb .AGB .bin .BIN .zip` → `['.agb', '.bin', '.zip']`.
 *
 * ES-DE lists both cases of every extension; matching is case-insensitive here,
 * so the list collapses to lower case. Tokens may be separated by whitespace,
 * commas or semicolons, and a missing leading dot is added.
 */
export function normaliseExtensions(lines: Iterable<string>): string[] {
  const seen = new Set<string>();
  const extensions: string[] = [];

  for (const line of lines) {
    for (const rawToken of line.split(/[\s,;]+/)) {
      const token = rawToken
        .replace(/^["']|["']$/g, '')
        .trim()
        .toLowerCase();
      if (token === '' || token === '.' || /[\\/]/.test(token)) {
        continue;
      }
      const extension = token.startsWith('.') ? token : `.${token}`;
      if (!seen.has(extension)) {
        seen.add(extension);
        extensions.push(extension);
      }
    }
  }

  return extensions;
}

function firstValue(fields: Record<string, string[]>, key: string): string | undefined {
  const value = fields[key]?.[0]?.trim();
  return value === undefined || value === '' ? undefined : value;
}
