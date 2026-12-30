import { isMediaType } from '../library/media';
import { SCREENSCRAPER_RATING_MAX, SS_MEDIA_TYPE_MAP, normaliseTag } from './screenscraper';
import type {
  LangText,
  RegionText,
  ScrapedGame,
  ScrapedMedia,
  ScraperAccountInfo,
  ScraperError,
  ScraperErrorKind,
} from './screenscraper';

/**
 * Turning ScreenScraper's replies into the normalised shapes the rest of the
 * pipeline works with (§7.2, §7.4).
 *
 * The reader is deliberately forgiving, for the same reason the gamelist reader
 * is: the API's JSON varies by game, by media, and by the age of the record —
 * a name is an array here and an object there, a number arrives as a string, a
 * whole section is sometimes absent — and a scraper that threw on the first
 * unexpected shape would fail on real libraries while passing every fixture.
 * Every helper answers `undefined` rather than throwing, and the top-level
 * parsers keep whatever they could read.
 */

/**
 * Classifies an HTTP outcome into the error the queue acts on (§7.6).
 *
 * Returns `undefined` for a clean `200` the parser should read. ScreenScraper
 * is inconsistent about whether a problem shows up as a status code or a French
 * error sentence in the body, so both are consulted — the body wins when it
 * names a condition, because a proxy in front of the API sometimes flattens
 * everything to `200` or `500`.
 */
export function classifyHttpStatus(status: number, body?: string): ScraperError | undefined {
  // A 431 says exactly what it is; its body mentions a quota too, and would swap
  // its own message for the other quota's.
  const fromBody =
    body === undefined || status === UNRECOGNISED_QUOTA_STATUS ? undefined : classifyBody(body);
  if (fromBody !== undefined) {
    return { ...fromBody, status };
  }
  if (status === 200) {
    return undefined;
  }
  const kind = statusKind(status);
  return { kind, status, message: statusMessage(kind, status), retryable: isRetryable(kind) };
}

/**
 * `431` is ScreenScraper's *other* daily quota: too many ROMs it could not
 * recognise today ("nettoyez vos roms et revenez demain"). It was read as a
 * momentary thread limit, so every remaining game backed off and retried four
 * times against an answer that cannot change before tomorrow, and the run never
 * halted (review M14). It is a quota — it stops the run — with its own message,
 * because the remedy (fix the unrecognised ROMs) is not the 430 one.
 */
const UNRECOGNISED_QUOTA_STATUS = 431;

function statusKind(status: number): ScraperErrorKind {
  switch (status) {
    case 400:
      return 'bad-response';
    case 401:
    case 403:
      return 'auth';
    case 404:
      return 'not-found';
    case 429: // thread allowance momentarily exceeded — ease off and retry
      return 'rate-limit';
    case 430: // the day's request quota is spent
    case UNRECOGNISED_QUOTA_STATUS: // the day's unrecognised-ROM quota is spent
      return 'quota';
    case 423:
    case 426:
      return 'maintenance';
    default:
      return status >= 500 ? 'server' : 'unknown';
  }
}

/** ScreenScraper often answers `200`/`500` with a French sentence; read it. */
function classifyBody(body: string): Omit<ScraperError, 'status'> | undefined {
  const text = body.toLowerCase();
  // A body that is obviously the JSON payload is not an error sentence.
  if (text.includes('"response"') || text.includes('"ssuser"') || text.includes('"jeu"')) {
    return undefined;
  }
  if (/quota|dépass|depass|exceeded|limite/.test(text) && /jour|day|scrape|requ/.test(text)) {
    return {
      kind: 'quota',
      message: 'Your ScreenScraper request quota for today is used up.',
      retryable: false,
    };
  }
  if (/ferm|closed|maintenance|indisponible/.test(text)) {
    return {
      kind: 'maintenance',
      message: 'ScreenScraper is closed or under maintenance.',
      retryable: true,
    };
  }
  if (/login|identifiant|mot de passe|password|erreur.*(dev|membre)/.test(text)) {
    return { kind: 'auth', message: 'ScreenScraper rejected the credentials.', retryable: false };
  }
  return undefined;
}

function statusMessage(kind: ScraperErrorKind, status: number): string {
  switch (kind) {
    case 'auth':
      return 'ScreenScraper rejected the credentials.';
    case 'not-found':
      return 'ScreenScraper has no match for this ROM.';
    case 'rate-limit':
      return 'ScreenScraper is throttling requests; easing off.';
    case 'quota':
      return status === UNRECOGNISED_QUOTA_STATUS
        ? 'ScreenScraper’s daily limit on unrecognised ROMs is used up; try again tomorrow.'
        : 'Your ScreenScraper request quota for today is used up.';
    case 'maintenance':
      return 'ScreenScraper is closed or under maintenance.';
    case 'server':
      return `ScreenScraper had a server error (HTTP ${status}).`;
    case 'bad-response':
      return `ScreenScraper rejected the request (HTTP ${status}).`;
    default:
      return `ScreenScraper returned HTTP ${status}.`;
  }
}

function isRetryable(kind: ScraperErrorKind): boolean {
  return kind === 'rate-limit' || kind === 'server' || kind === 'maintenance' || kind === 'network';
}

/**
 * Parses `ssuserInfos` into the account's standing (§7.6). `undefined` when the
 * body is not a recognisable user record — which the caller reads as an auth
 * failure, since a valid call always echoes the member back.
 */
export function parseAccountInfo(json: unknown): ScraperAccountInfo | undefined {
  const user = asRecord(pick(json, 'response', 'ssuser')) ?? asRecord(pick(json, 'ssuser'));
  if (user === undefined) {
    return undefined;
  }
  const id = asString(user['id']) ?? asString(user['login']) ?? '';
  const maxThreads = Math.max(1, asNumber(user['maxthreads']) ?? 1);

  return {
    id,
    ...(asString(user['niveau']) === undefined ? {} : { level: asString(user['niveau']) }),
    maxThreads,
    requestsToday: asNumber(user['requeststoday']) ?? 0,
    maxRequestsPerDay: asNumber(user['maxrequestsperday']) ?? 0,
    ...(asNumber(user['requestskotoday']) === undefined
      ? {}
      : { requestsKoToday: asNumber(user['requestskotoday']) }),
    ...(asNumber(user['maxrequestskoperday']) === undefined
      ? {}
      : { maxRequestsKoPerDay: asNumber(user['maxrequestskoperday']) }),
    ...(asNumber(user['maxrequestspermin']) === undefined
      ? {}
      : { maxRequestsPerMin: asNumber(user['maxrequestspermin']) }),
    ...(normaliseTag(user['favregion']) === undefined
      ? {}
      : { preferredRegion: normaliseTag(user['favregion']) }),
    ...(normaliseTag(user['favlangue']) === undefined
      ? {}
      : { preferredLanguage: normaliseTag(user['favlangue']) }),
  };
}

/**
 * Parses `jeuInfos` into a normalised game (§7.2). `undefined` when the response
 * carries no game — the match pipeline reads that as a miss, not a failure.
 */
export function parseGame(json: unknown): ScrapedGame | undefined {
  const jeu = asRecord(pick(json, 'response', 'jeu'));
  return jeu === undefined ? undefined : parseGameRecord(jeu);
}

/**
 * The candidates from a `jeuRecherche` search (task 7.18). Each is a full game
 * record, so the manual picker can show names and even preview media.
 */
export function parseSearchResults(json: unknown): ScrapedGame[] {
  const jeux = pick(json, 'response', 'jeux');
  if (!Array.isArray(jeux)) {
    return [];
  }
  const games: ScrapedGame[] = [];
  for (const item of jeux) {
    const record = asRecord(item);
    if (record !== undefined) {
      games.push(parseGameRecord(record));
    }
  }
  return games;
}

/** Normalises one `jeu` record — shared by the lookup and the search (§7.2). */
function parseGameRecord(jeu: Record<string, unknown>): ScrapedGame {
  return {
    gameId: asString(jeu['id']) ?? '',
    names: regionTexts(jeu['noms'] ?? jeu['nom']),
    synopsis: langTexts(jeu['synopsis']),
    ...(textOf(jeu['developpeur']) === undefined ? {} : { developer: textOf(jeu['developpeur']) }),
    ...(textOf(jeu['editeur']) === undefined ? {} : { publisher: textOf(jeu['editeur']) }),
    ...(textOf(jeu['joueurs']) === undefined ? {} : { players: textOf(jeu['joueurs']) }),
    ...(ratingOf(jeu['note']) === undefined ? {} : { rating: ratingOf(jeu['note']) }),
    releaseDates: regionTexts(jeu['dates']),
    genres: firstGenreNames(jeu['genres']),
    media: parseMediaList(jeu['medias']),
  };
}

/** The media descriptors, mapped to our slots and dropping the unmapped ones. */
export function parseMediaList(value: unknown): ScrapedMedia[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const media: ScrapedMedia[] = [];
  for (const item of value) {
    const record = asRecord(item);
    const ssType = asString(record?.['type']);
    const url = asString(record?.['url']);
    const mapped = ssType === undefined ? undefined : SS_MEDIA_TYPE_MAP[ssType];
    // A media whose ScreenScraper type maps to no library slot is of no use —
    // there is nowhere to store it — so it is dropped rather than carried.
    if (
      record === undefined ||
      url === undefined ||
      url === '' ||
      mapped === undefined ||
      !isMediaType(mapped)
    ) {
      continue;
    }
    media.push({
      ssType: ssType!,
      type: mapped,
      ...(normaliseTag(record['region']) === undefined
        ? {}
        : { region: normaliseTag(record['region']) }),
      format: (asString(record['format']) ?? extensionFromUrl(url) ?? '').toLowerCase(),
      url,
      ...(asString(record['crc']) === undefined
        ? {}
        : { crc: asString(record['crc'])!.toLowerCase() }),
      ...(asString(record['md5']) === undefined
        ? {}
        : { md5: asString(record['md5'])!.toLowerCase() }),
      ...(asNumber(record['size']) === undefined ? {} : { size: asNumber(record['size']) }),
    });
  }
  return media;
}

/** Systems from `systemesListe`, for the platform-id table (7.19). */
export function parseSystemList(json: unknown): { id: number; names: string[] }[] {
  const list = pick(json, 'response', 'systemes');
  if (!Array.isArray(list)) {
    return [];
  }
  const systems: { id: number; names: string[] }[] = [];
  for (const item of list) {
    const record = asRecord(item);
    const id = asNumber(record?.['id']);
    if (record === undefined || id === undefined) {
      continue;
    }
    const noms = asRecord(record['noms']);
    const names = noms === undefined ? [] : Object.values(noms).map(asString).filter(isString);
    systems.push({ id, names });
  }
  return systems;
}

// --- shape helpers: every one answers `undefined` rather than throwing --------

/** Reads `value.text` (the common `{ id, text }` wrapper) or a bare string. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : value.trim();
  }
  const record = asRecord(value);
  return record === undefined ? undefined : asString(record['text']);
}

/**
 * Region-tagged values as a list. Handles the array form
 * `[{ region, text }, …]` and the object-map form `{ nom_us: '…' }` older
 * records still use.
 */
function regionTexts(value: unknown): RegionText[] {
  if (typeof value === 'string') {
    return value.trim() === '' ? [] : [{ region: '', text: value.trim() }];
  }
  if (Array.isArray(value)) {
    const result: RegionText[] = [];
    for (const item of value) {
      const record = asRecord(item);
      const text = asString(record?.['text']);
      if (text !== undefined) {
        result.push({ region: normaliseTag(record?.['region']) ?? '', text });
      }
    }
    return result;
  }
  const record = asRecord(value);
  if (record === undefined) {
    return [];
  }
  // `{ text }` singleton, or `{ nom_us: '…', nom_eu: '…' }`.
  const single = asString(record['text']);
  if (single !== undefined) {
    return [{ region: normaliseTag(record['region']) ?? '', text: single }];
  }
  const result: RegionText[] = [];
  for (const [key, item] of Object.entries(record)) {
    const text = asString(item);
    if (text !== undefined) {
      result.push({ region: normaliseTag(key.split('_').pop()) ?? '', text });
    }
  }
  return result;
}

/** Language-tagged values as a list (`synopsis`), array or object-map form. */
function langTexts(value: unknown): LangText[] {
  if (typeof value === 'string') {
    return value.trim() === '' ? [] : [{ lang: '', text: value.trim() }];
  }
  if (Array.isArray(value)) {
    const result: LangText[] = [];
    for (const item of value) {
      const record = asRecord(item);
      const text = asString(record?.['text']);
      if (text !== undefined) {
        result.push({ lang: normaliseTag(record?.['langue'] ?? record?.['lang']) ?? '', text });
      }
    }
    return result;
  }
  const record = asRecord(value);
  if (record === undefined) {
    return [];
  }
  const single = asString(record['text']);
  if (single !== undefined) {
    return [{ lang: normaliseTag(record['langue'] ?? record['lang']) ?? '', text: single }];
  }
  const result: LangText[] = [];
  for (const [key, item] of Object.entries(record)) {
    const text = asString(item);
    if (text !== undefined) {
      result.push({ lang: normaliseTag(key.split('_').pop()) ?? '', text });
    }
  }
  return result;
}

/** The first genre's localised names — ES-DE keeps a single genre string. */
function firstGenreNames(value: unknown): LangText[] {
  if (!Array.isArray(value) || value.length === 0) {
    return [];
  }
  // Prefer the genre flagged principal, else the first one.
  const principal = value.find((item) => asString(asRecord(item)?.['principale']) === '1');
  const genre = asRecord(principal ?? value[0]);
  return genre === undefined ? [] : langTexts(genre['noms'] ?? genre['nom']);
}

/** ScreenScraper's out-of-20 `note` → a 0..1 rating, or `undefined`. */
function ratingOf(value: unknown): number | undefined {
  const text = textOf(value);
  if (text === undefined) {
    return undefined;
  }
  const note = Number(text.replace(',', '.'));
  if (!Number.isFinite(note) || note <= 0) {
    return undefined;
  }
  return Math.min(1, Math.max(0, note / SCREENSCRAPER_RATING_MAX));
}

function extensionFromUrl(url: string): string | undefined {
  const match = /[?&]format=([a-z0-9]+)/i.exec(url) ?? /\.([a-z0-9]{2,4})(?:$|[?&#])/i.exec(url);
  return match?.[1]?.toLowerCase();
}

/** Walks a chain of keys through nested records; `undefined` if any is missing. */
function pick(value: unknown, ...keys: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    const record = asRecord(current);
    if (record === undefined) {
      return undefined;
    }
    current = record[key];
  }
  return current;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Coerces a string or a finite number to a trimmed string; else `undefined`. */
function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : value.trim();
  }
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

/** Coerces a number, or a numeric string (ScreenScraper's usual form). */
function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
