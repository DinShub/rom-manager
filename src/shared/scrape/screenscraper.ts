import type { MediaType } from '../library/media';

/**
 * The ScreenScraper API v2 (`api2`), expressed as protocol constants and the
 * normalised shapes the rest of Phase 7 works with (§7).
 *
 * Everything here is Node-free: the request builder and the response parser are
 * pure functions over these types, so the whole matching pipeline is unit-tested
 * against fixtures and a mock server (7.20) and only the HTTP call itself needs
 * the Electron main process — the same split every other subsystem uses.
 *
 * ScreenScraper's JSON is famously irregular — a field is a string here and an
 * object there, regions and languages are tagged inconsistently, numbers arrive
 * as strings — so the parser (`screenscraper-parse.ts`) is written to survive
 * it the way the gamelist reader survives ES-DE's quirks: take what parses, and
 * never throw on a shape it did not expect.
 */

/** The API root. Every endpoint is a `.php` under it, answered as JSON. */
export const SCREENSCRAPER_BASE_URL = 'https://api.screenscraper.fr/api2';

/**
 * The `softname` every call identifies itself with. ScreenScraper ties the
 * developer quota to the pair (devid, softname), so it is a constant of the
 * application, not something the user configures.
 */
export const SCREENSCRAPER_SOFTNAME = 'rommanager';

/** The two endpoints Phase 1 of scraping needs (§7.1, §7.2). */
export const SCREENSCRAPER_ENDPOINTS = {
  /** Account quota and thread allowance — the **Test connection** call (7.1). */
  userInfo: 'ssuserInfos.php',
  /** The game lookup: hash first, filename fallback (§7.2). */
  gameInfo: 'jeuInfos.php',
  /** A free-text game search — the manual pick for unmatched games (7.18). */
  gameSearch: 'jeuRecherche.php',
  /** The full system list, used to build the platform-id table (7.19, Q1). */
  systemList: 'systemesListe.php',
} as const;

/**
 * The four credentials the user supplies (§7.1).
 *
 * `devid`/`devpassword` are the application author's key; `ssid`/`sspassword`
 * are the member account that raises the quota and thread limit, and are
 * optional — a dev-only call still works, at the lowest allowance.
 */
export interface ScraperCredentials {
  readonly devid: string;
  readonly devpassword: string;
  readonly ssid?: string;
  readonly sspassword?: string;
}

/** A value tagged with the region it belongs to (names, release dates). */
export interface RegionText {
  /** Lower-cased region code, e.g. `us`, `eu`, `jp`, `wor`, `ss`. */
  readonly region: string;
  readonly text: string;
}

/** A value tagged with the language it is written in (synopsis, genre). */
export interface LangText {
  /** Lower-cased language code, e.g. `en`, `fr`, `de`. */
  readonly lang: string;
  readonly text: string;
}

/**
 * The account's standing, parsed from `ssuserInfos` (§7.6).
 *
 * `maxThreads` is the concurrency the request queue must honour and never
 * exceed (7.5); the request counts are what a hard stop on daily quota is
 * measured against (7.6).
 */
export interface ScraperAccountInfo {
  /** The member login, echoed back — proof the ssid/sspassword were accepted. */
  readonly id: string;
  /** Contributor level (`niveau`); shown, not acted on. */
  readonly level?: string;
  /** Simultaneous requests the account may run. At least 1. */
  readonly maxThreads: number;
  readonly requestsToday: number;
  readonly maxRequestsPerDay: number;
  /** Failed requests today — ScreenScraper counts these against a separate cap. */
  readonly requestsKoToday?: number;
  readonly maxRequestsKoPerDay?: number;
  readonly maxRequestsPerMin?: number;
  /** The member's preferred region, a sensible last resort for media (§7.3). */
  readonly preferredRegion?: string;
  /** The member's preferred language, a last resort for text. */
  readonly preferredLanguage?: string;
}

/**
 * One media file ScreenScraper offers for a game (§7.4).
 *
 * `type` is our slot; `ssType` is what the API called it, kept so a re-scrape
 * or a debug log can say exactly which of ScreenScraper's ~30 media kinds a file
 * came from. A media whose `ssType` maps to no library slot is dropped by the
 * parser, so every entry here is one the app can actually store. A `crc` lets a
 * download be verified and a same-bytes file skipped.
 */
export interface ScrapedMedia {
  /** The raw ScreenScraper media type, e.g. `box-2D`, `ss`, `wheel`. */
  readonly ssType: string;
  /** The library media slot it maps to (§2, §7.4). */
  readonly type: MediaType;
  /** Lower-cased region code; absent for region-agnostic media like a manual. */
  readonly region?: string;
  /** File extension without the dot, e.g. `png`, `mp4`, `pdf`. */
  readonly format: string;
  readonly url: string;
  readonly crc?: string;
  readonly md5?: string;
  readonly size?: number;
}

/**
 * A game matched by the scraper, normalised from `jeuInfos` (§7.2).
 *
 * Region- and language-tagged fields are kept as lists rather than resolved
 * here: which name or date wins depends on the ROM's filename tags and the
 * user's region chain (§7.3), which is `region.ts`'s job, not the parser's.
 */
export interface ScrapedGame {
  /** ScreenScraper's own game id — the stable handle for a re-scrape. */
  readonly gameId: string;
  readonly names: readonly RegionText[];
  readonly synopsis: readonly LangText[];
  readonly developer?: string;
  readonly publisher?: string;
  readonly players?: string;
  /** Normalised to 0..1 from ScreenScraper's out-of-20 `note` (§6 rating). */
  readonly rating?: number;
  readonly releaseDates: readonly RegionText[];
  /** The first genre's localised names; ES-DE keeps a single genre string. */
  readonly genres: readonly LangText[];
  readonly media: readonly ScrapedMedia[];
}

/**
 * How a ScreenScraper call turned out, when it did not return a clean result.
 *
 * The queue (7.5, 7.6) branches on this: `retryable` kinds back off and retry,
 * `quota`/`auth` stop the whole run with a message, and `not-found` is a normal
 * miss the match pipeline handles by falling back to a filename search (§7.2).
 */
export type ScraperErrorKind =
  | 'auth' // devid/devpassword or ssid/sspassword rejected — stop, tell the user
  | 'not-found' // jeuInfos found no game — fall back to filename, then unmatched
  | 'rate-limit' // too many requests right now — back off and retry
  | 'quota' // the day's request allowance is spent — hard stop (§7.6)
  | 'maintenance' // the API is closed for non-members or maintenance
  | 'server' // a 5xx — transient, back off and retry
  | 'network' // the request never completed (offline, DNS, timeout)
  | 'bad-response' // HTTP 200 but the body could not be parsed
  | 'unknown';

export interface ScraperError {
  readonly kind: ScraperErrorKind;
  readonly status?: number;
  readonly message: string;
  /** Whether the queue should back off and try again, or give up on this call. */
  readonly retryable: boolean;
}

/**
 * ScreenScraper's media-type names → our eleven slots (§2, §7.4).
 *
 * The API exposes far more kinds than the library keeps; anything not mapped
 * here is offered to no slot and simply ignored. Where several API types feed
 * one slot (a wheel and a marquee are both marquees), the API's own preference
 * is preserved by `media-selection.ts`, which sees `ssType` too.
 */
export const SS_MEDIA_TYPE_MAP: Readonly<Record<string, MediaType>> = {
  'box-2D': 'covers',
  'box-2D-back': 'backcovers',
  'box-3D': '3dboxes',
  'support-2D': 'physicalmedia',
  'support-2D-back': 'physicalmedia',
  'support-texture': 'physicalmedia',
  ss: 'screenshots',
  screenshot: 'screenshots',
  sstitle: 'titlescreens',
  'screenshot-title': 'titlescreens',
  fanart: 'fanart',
  wheel: 'marquees',
  'wheel-hd': 'marquees',
  'wheel-carbon': 'marquees',
  'wheel-steel': 'marquees',
  marquee: 'marquees',
  screenmarquee: 'marquees',
  'screenmarquee-hd': 'marquees',
  mixrbv1: 'miximages',
  mixrbv2: 'miximages',
  manuel: 'manuals',
  manual: 'manuals',
  video: 'videos',
  'video-normalized': 'videos',
} as const;

/**
 * The ScreenScraper media type most preferred for each slot, so a game offering
 * several sources for one slot lands on the best one deterministically.
 * `media-selection.ts` uses this to break ties after region preference.
 */
export const SS_MEDIA_TYPE_PREFERENCE: Readonly<Record<MediaType, readonly string[]>> = {
  covers: ['box-2D'],
  backcovers: ['box-2D-back'],
  '3dboxes': ['box-3D'],
  physicalmedia: ['support-2D', 'support-texture', 'support-2D-back'],
  screenshots: ['ss', 'screenshot'],
  titlescreens: ['sstitle', 'screenshot-title'],
  fanart: ['fanart'],
  marquees: ['wheel-hd', 'wheel', 'wheel-carbon', 'wheel-steel', 'marquee', 'screenmarquee'],
  miximages: ['mixrbv2', 'mixrbv1'],
  manuals: ['manuel', 'manual'],
  videos: ['video-normalized', 'video'],
};

/** ScreenScraper's out-of-20 rating scale (§6 stores rating as 0..1). */
export const SCREENSCRAPER_RATING_MAX = 20;

/** Lower-cases and trims a region/language tag; `''` becomes `undefined`. */
export function normaliseTag(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed === '' ? undefined : trimmed;
}
