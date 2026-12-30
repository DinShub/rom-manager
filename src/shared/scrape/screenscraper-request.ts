import {
  SCREENSCRAPER_BASE_URL,
  SCREENSCRAPER_ENDPOINTS,
  SCREENSCRAPER_SOFTNAME,
} from './screenscraper';
import type { ScraperCredentials } from './screenscraper';

/**
 * Pure request building for the ScreenScraper API (§7.1, §7.2).
 *
 * A request is an endpoint plus a flat bag of query parameters — nothing here
 * touches the network. The HTTP client (`electron/scrape`) turns it into a URL
 * and fetches it; a test asserts the parameters directly; the logger describes
 * it *without the secrets*. Keeping the three concerns apart is what lets the
 * whole matching pipeline be tested without a live key.
 *
 * Passwords ride in the query string because that is the only place the API
 * reads them — so the one rule this module enforces is that the credentials
 * never reach a log: {@link describeScraperRequest} rebuilds the URL with every
 * secret stripped, and it is the only form that should ever be written down.
 */

export interface ScraperRequest {
  /** The `.php` endpoint, e.g. `jeuInfos.php`. */
  readonly endpoint: string;
  /** Query parameters, secrets included — never log this directly. */
  readonly params: Readonly<Record<string, string>>;
}

/** The identifying fields for a `jeuInfos` lookup (§7.2). */
export interface GameInfoQuery {
  /** ScreenScraper's platform id for the system (7.19). */
  readonly systemId: number;
  /** CRC32 as lower-case hex — the primary match key (§7.2). */
  readonly crc?: string;
  readonly md5?: string;
  readonly sha1?: string;
  /** ROM size in bytes; ScreenScraper uses it to disambiguate a CRC. */
  readonly romSize?: number;
  /** ROM file name *with* extension — the filename-search fallback (§7.2). */
  readonly romName?: string;
  /** ScreenScraper's `romtype`; `rom` for a bare file, `iso` for a disc image. */
  readonly romType?: string;
  /** A specific ScreenScraper game id — the manual pick from a search (7.18). */
  readonly gameId?: number;
}

/** The keys whose values are secret and must never be logged. */
export const SECRET_PARAM_KEYS: readonly string[] = ['devpassword', 'sspassword', 'ssid', 'devid'];

/**
 * The parameters every call carries: the developer key, the software name, the
 * member account when present, and JSON output. Built in a fixed order so a
 * test can assert the whole bag deterministically.
 */
function baseParams(credentials: ScraperCredentials): Record<string, string> {
  const params: Record<string, string> = {
    devid: credentials.devid,
    devpassword: credentials.devpassword,
    softname: SCREENSCRAPER_SOFTNAME,
    output: 'json',
  };
  const ssid = credentials.ssid?.trim();
  const sspassword = credentials.sspassword;
  // Both or neither: a member id without its password is not an account the
  // API can act on, and sending a blank one only muddies the auth error.
  if (ssid !== undefined && ssid !== '' && sspassword !== undefined && sspassword !== '') {
    params['ssid'] = ssid;
    params['sspassword'] = sspassword;
  }
  return params;
}

/** The **Test connection** request — reports the account's quota (7.1). */
export function userInfoRequest(credentials: ScraperCredentials): ScraperRequest {
  return { endpoint: SCREENSCRAPER_ENDPOINTS.userInfo, params: baseParams(credentials) };
}

/** The full system list, for building the platform-id table (7.19, Q1). */
export function systemListRequest(credentials: ScraperCredentials): ScraperRequest {
  return { endpoint: SCREENSCRAPER_ENDPOINTS.systemList, params: baseParams(credentials) };
}

/**
 * A `jeuInfos` lookup (§7.2). Passing a `crc` (+ `romSize`) is the hash match;
 * passing only `romName` is the filename fallback. `systemId` scopes both to
 * the ROM's platform so a filename search cannot stray to another console.
 */
export function gameInfoRequest(
  credentials: ScraperCredentials,
  query: GameInfoQuery,
): ScraperRequest {
  const params = baseParams(credentials);
  params['systemeid'] = String(query.systemId);
  params['romtype'] = query.romType ?? 'rom';
  if (query.gameId !== undefined && Number.isFinite(query.gameId)) {
    params['gameid'] = String(Math.trunc(query.gameId));
  }
  if (query.crc !== undefined && query.crc !== '') {
    params['crc'] = query.crc.toLowerCase();
  }
  if (query.md5 !== undefined && query.md5 !== '') {
    params['md5'] = query.md5.toLowerCase();
  }
  if (query.sha1 !== undefined && query.sha1 !== '') {
    params['sha1'] = query.sha1.toLowerCase();
  }
  if (query.romSize !== undefined && Number.isFinite(query.romSize) && query.romSize >= 0) {
    params['romtaille'] = String(Math.trunc(query.romSize));
  }
  if (query.romName !== undefined && query.romName !== '') {
    params['romnom'] = query.romName;
  }
  return { endpoint: SCREENSCRAPER_ENDPOINTS.gameInfo, params };
}

/**
 * Adds the app's credentials to a media URL returned by `jeuInfos` (task 7.13).
 *
 * ScreenScraper's media endpoint authenticates every download the same way the
 * data calls do, but the URL it hands back carries none of the secrets — so the
 * downloader must add them. Only URLs on ScreenScraper's own host are touched; a
 * URL pointing at an external mirror is left exactly as given.
 */
/**
 * ScreenScraper's own host, or a subdomain of it.
 *
 * This decides whether the app's **developer credentials and the user's account
 * password** are appended to a URL, so a bare `endsWith('screenscraper.fr')`
 * was the wrong test: `evil-screenscraper.fr` ends with it and is somebody
 * else's domain, registrable by anyone. A subdomain match needs the dot.
 */
export function isScreenScraperHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === SCREENSCRAPER_HOST || host.endsWith(`.${SCREENSCRAPER_HOST}`);
}

const SCREENSCRAPER_HOST = 'screenscraper.fr';

export function mediaDownloadUrl(rawUrl: string, credentials: ScraperCredentials): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (!isScreenScraperHost(url.hostname)) {
    return rawUrl;
  }
  url.searchParams.set('devid', credentials.devid);
  url.searchParams.set('devpassword', credentials.devpassword);
  url.searchParams.set('softname', SCREENSCRAPER_SOFTNAME);
  const ssid = credentials.ssid?.trim();
  const sspassword = credentials.sspassword;
  if (ssid !== undefined && ssid !== '' && sspassword !== undefined && sspassword !== '') {
    url.searchParams.set('ssid', ssid);
    url.searchParams.set('sspassword', sspassword);
  }
  return url.toString();
}

/** A free-text game search, scoped to a system — the manual pick (7.18). */
export function gameSearchRequest(
  credentials: ScraperCredentials,
  query: { term: string; systemId?: number },
): ScraperRequest {
  const params = baseParams(credentials);
  params['recherche'] = query.term;
  if (query.systemId !== undefined && Number.isFinite(query.systemId)) {
    params['systemeid'] = String(query.systemId);
  }
  return { endpoint: SCREENSCRAPER_ENDPOINTS.gameSearch, params };
}

/** The absolute URL to fetch — secrets included; do not log this. */
export function scraperRequestUrl(
  request: ScraperRequest,
  baseUrl = SCREENSCRAPER_BASE_URL,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(request.params)) {
    search.set(key, value);
  }
  return `${baseUrl}/${request.endpoint}?${search.toString()}`;
}

/**
 * A URL safe to log: the same endpoint and parameters, but every secret value
 * replaced with `***`. This — never {@link scraperRequestUrl} — is what goes in
 * a log line or an error (§7.1, "never logged; redacted in error output").
 */
export function describeScraperRequest(
  request: ScraperRequest,
  baseUrl = SCREENSCRAPER_BASE_URL,
): string {
  const secrets = new Set(SECRET_PARAM_KEYS);
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(request.params)) {
    search.set(key, secrets.has(key) ? '***' : value);
  }
  return `${baseUrl}/${request.endpoint}?${search.toString()}`;
}
