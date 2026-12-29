/**
 * Session history (§22.8, task 25.4) — promoted from §14's deferred list.
 *
 * The gamelist's `playcount` and `lastplayed` are **unchanged**: that is ES-DE's
 * format and it stays so (§11.6). This is the thing a metadata field cannot be —
 * an append-only list of sessions, each with a start and a duration, living in
 * `userData/play-history.json` beside the settings rather than in anybody's
 * gamelist.
 *
 * Only **managed** launches are recorded. A custom emulator is spawned and
 * forgotten (§11.1), so the app cannot time it, and a history that quietly
 * omitted half someone's play would be worse than no history at all — every
 * surface says so rather than implying completeness.
 *
 * Pure and Node-free: `electron/launch/launch-store.ts` already holds a start
 * time and observes the exit, so it gains only the append.
 */

/** The file, in `userData`. Not in the library: it is not library metadata. */
export const PLAY_HISTORY_FILE = 'play-history.json';

export const PLAY_HISTORY_VERSION = 1;

/** How many sessions are kept; the oldest are pruned past this (§22.8). */
export const PLAY_HISTORY_MAX_ROWS = 5_000;

/**
 * Sessions shorter than this are dropped rather than recorded: a launch that
 * failed to open, or a game closed in the first seconds, is not a play session,
 * and a history full of 3-second rows makes the real ones harder to see.
 */
export const PLAY_SESSION_MIN_MS = 10_000;

/** One finished session. Absolute times, so a moved clock cannot rewrite them. */
export interface PlaySession {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  /** The game's basename — kept so history survives the ROM being renamed. */
  readonly basename: string;
  /** ISO timestamp of the launch. */
  readonly startedAt: string;
  /** How long it ran, in milliseconds. */
  readonly durationMs: number;
}

export interface PlayHistory {
  readonly version: number;
  readonly sessions: readonly PlaySession[];
}

export function emptyPlayHistory(): PlayHistory {
  return { version: PLAY_HISTORY_VERSION, sessions: [] };
}

/**
 * What to do when `play-history.json` could not be loaded (review 2026-12).
 *
 * The store used to treat *every* failure as "no history yet": it cached an
 * empty one, and the next finished session was written over the real file —
 * a locked or briefly unreadable file cost the user their entire history.
 *
 * - `start-empty` — the file does not exist (`ENOENT`): a first run.
 * - `set-aside` — the file was read but is not JSON. It is renamed to
 *   {@link corruptPlayHistoryName} first, so its bytes survive for the user
 *   (or a support request) and only then does an empty history replace it.
 * - `refuse` — anything else (`EBUSY`, `EPERM`, `EISDIR`…): the file may be
 *   perfectly good. Shown as empty for now, never cached, and an append
 *   **fails** rather than overwrite what could not be read.
 */
export type PlayHistoryRecovery = 'start-empty' | 'set-aside' | 'refuse';

export function playHistoryRecovery(failure: {
  /** The read's errno code, when it was the read that failed. */
  readonly code?: string;
  /** True when the bytes were read but did not parse. */
  readonly unparsable?: boolean;
}): PlayHistoryRecovery {
  if (failure.unparsable === true) {
    return 'set-aside';
  }
  return failure.code === 'ENOENT' ? 'start-empty' : 'refuse';
}

/**
 * `play-history.json` → `play-history.json.corrupt-2026-12-03T20-30-00-000Z` —
 * a name that sorts by time and is valid on Windows (no `:`).
 */
export function corruptPlayHistoryName(fileName: string, now: Date): string {
  return `${fileName}.corrupt-${now.toISOString().replace(/[:.]/g, '-')}`;
}

/**
 * Coerces anything at all into a valid history — a hand-mangled or truncated
 * file degrades to whatever rows survive, like every other store (§20.5). A row
 * missing its identity or its timing is dropped; nothing here throws.
 */
export function normalisePlayHistory(value: unknown): PlayHistory {
  if (typeof value !== 'object' || value === null) {
    return emptyPlayHistory();
  }
  const raw = value as Record<string, unknown>;
  const rows = Array.isArray(raw['sessions']) ? raw['sessions'] : [];
  const sessions: PlaySession[] = [];
  for (const row of rows) {
    const session = normaliseSession(row);
    if (session !== undefined) {
      sessions.push(session);
    }
  }
  return { version: PLAY_HISTORY_VERSION, sessions };
}

function normaliseSession(value: unknown): PlaySession | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof raw[key] === 'string' && (raw[key] as string).trim() !== ''
      ? (raw[key] as string).trim()
      : undefined;
  const rootPath = text('rootPath');
  const system = text('system');
  const romPath = text('romPath');
  const startedAt = text('startedAt');
  const durationMs = typeof raw['durationMs'] === 'number' ? raw['durationMs'] : undefined;
  if (rootPath === undefined || system === undefined || romPath === undefined) {
    return undefined;
  }
  if (startedAt === undefined || !Number.isFinite(Date.parse(startedAt))) {
    return undefined;
  }
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  return {
    rootPath,
    system,
    romPath,
    basename: text('basename') ?? '',
    startedAt,
    durationMs: Math.round(durationMs),
  };
}

/**
 * Appends a finished session, oldest pruned past `PLAY_HISTORY_MAX_ROWS`.
 * Returns the history unchanged for a session too short to be one — the caller
 * does not have to decide what counts.
 */
export function recordSession(
  history: PlayHistory,
  session: PlaySession,
  options: { readonly maxRows?: number; readonly minMs?: number } = {},
): PlayHistory {
  const minMs = options.minMs ?? PLAY_SESSION_MIN_MS;
  const normalised = normaliseSession(session);
  if (normalised === undefined || normalised.durationMs < minMs) {
    return history;
  }
  return pruneHistory(
    { version: PLAY_HISTORY_VERSION, sessions: [...history.sessions, normalised] },
    options.maxRows,
  );
}

/** Keeps the newest `maxRows` rows by insertion order — append-only, so the tail. */
export function pruneHistory(history: PlayHistory, maxRows = PLAY_HISTORY_MAX_ROWS): PlayHistory {
  const limit = Math.max(0, Math.floor(maxRows));
  if (history.sessions.length <= limit) {
    return history;
  }
  return {
    version: PLAY_HISTORY_VERSION,
    sessions: history.sessions.slice(history.sessions.length - limit),
  };
}

/** Sessions for one library, newest first — what every view starts from. */
export function sessionsFor(history: PlayHistory, rootPath: string): PlaySession[] {
  const key = rootPath.trim().toLowerCase();
  return history.sessions
    .filter((session) => session.rootPath.trim().toLowerCase() === key)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export interface PlayTotal {
  /** What the rows were grouped by: a ROM path, a system key, or a week. */
  readonly key: string;
  readonly sessions: number;
  readonly totalMs: number;
  /** The most recent session in the group, ISO. */
  readonly lastPlayedAt: string;
  /** The basename of the last session in the group — a label for a game total. */
  readonly label: string;
}

/** Totals per game, longest-played first. */
export function totalsByGame(sessions: readonly PlaySession[]): PlayTotal[] {
  return totalsBy(
    sessions,
    (session) => session.romPath.toLowerCase(),
    (session) => session.basename,
  );
}

/** Totals per system, longest-played first. */
export function totalsBySystem(sessions: readonly PlaySession[]): PlayTotal[] {
  return totalsBy(
    sessions,
    (session) => session.system,
    (session) => session.system,
  );
}

/**
 * Totals per ISO week (`2026-W31`), longest-played first. Weeks start Monday,
 * computed from the session's own timestamp — no locale, no timezone database.
 */
export function totalsByWeek(sessions: readonly PlaySession[]): PlayTotal[] {
  return totalsBy(
    sessions,
    (session) => isoWeekOf(session.startedAt),
    (session) => isoWeekOf(session.startedAt),
  );
}

function totalsBy(
  sessions: readonly PlaySession[],
  keyOf: (session: PlaySession) => string,
  labelOf: (session: PlaySession) => string,
): PlayTotal[] {
  const groups = new Map<
    string,
    { sessions: number; totalMs: number; last: string; label: string }
  >();
  for (const session of sessions) {
    const key = keyOf(session);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        sessions: 1,
        totalMs: session.durationMs,
        last: session.startedAt,
        label: labelOf(session),
      });
      continue;
    }
    existing.sessions += 1;
    existing.totalMs += session.durationMs;
    if (Date.parse(session.startedAt) > Date.parse(existing.last)) {
      existing.last = session.startedAt;
      existing.label = labelOf(session);
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      sessions: group.sessions,
      totalMs: group.totalMs,
      lastPlayedAt: group.last,
      label: group.label,
    }))
    .sort((a, b) => b.totalMs - a.totalMs || a.key.localeCompare(b.key));
}

/** `2026-W31` for an ISO timestamp; the empty string when it cannot be read. */
export function isoWeekOf(timestamp: string): string {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) {
    return '';
  }
  // ISO 8601: Thursday of the same week decides the year and the week number.
  const date = new Date(time);
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = (thursday.getUTCDay() + 6) % 7; // Monday = 0
  thursday.setUTCDate(thursday.getUTCDate() - weekday + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstWeekday + 3);
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * A duration as a person would say it: `1h 24m`, `12m`, `48s`. Never `0h 0m`,
 * and never a decimal — this labels a row, it does not measure anything.
 */
export function formatDuration(durationMs: number): string {
  const total = Math.max(0, Math.round(durationMs / 1000));
  if (total < 60) {
    return `${total}s`;
  }
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** The one-line summary a history view leads with. */
export function describeHistory(sessions: readonly PlaySession[]): string {
  if (sessions.length === 0) {
    return 'No play sessions recorded yet.';
  }
  const totalMs = sessions.reduce((sum, session) => sum + session.durationMs, 0);
  const games = new Set(sessions.map((session) => session.romPath.toLowerCase())).size;
  const count = `${sessions.length} ${sessions.length === 1 ? 'session' : 'sessions'}`;
  const across = `${games} ${games === 1 ? 'game' : 'games'}`;
  return `${count} · ${across} · ${formatDuration(totalMs)} played`;
}
