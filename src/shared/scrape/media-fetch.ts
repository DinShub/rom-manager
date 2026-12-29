import { checkMediaBytes, sniffMediaBytes } from './media-bytes';
import { classifyHttpStatus } from './screenscraper-parse';
import type { ScraperError } from './screenscraper';

/**
 * Fetching one scraped media file's bytes (§7.4, task 7.13).
 *
 * It turns every way a download can go wrong into the same typed error the data
 * calls use, so a media download that is throttled, refused or stalled flows
 * through the request queue's backoff and halt exactly like a `jeuInfos` call.
 * Placing the bytes in the library is the Electron half's job
 * (`media-downloader.ts`); this half is pure apart from the injected transport,
 * which is what lets the failure paths below be tested without a network.
 */

/** The `fetch`-shaped transport for binary downloads (Electron `net.fetch`/`fetch`). */
export type BinaryFetch = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Corroborates the sniffed bytes; optional so a stub need not provide it. */
  headers?: { get(name: string): string | null };
  /** Cancelled when the body is not wanted, so its connection is freed. */
  body?: { cancel(): Promise<void> } | null;
}>;

/**
 * How long one media file may take, headers *and* body.
 *
 * There was no limit at all: a CDN that accepted the connection and then went
 * quiet held `scrape:apply` — or a batch's pool slot — for ever (review M15).
 * Longer than a data call's limit, because a gameplay video is tens of
 * megabytes, but finite.
 */
export const MEDIA_FETCH_TIMEOUT_MS = 120_000;

/** How much of a text answer is read for what went wrong. */
const MAX_NOTICE_BYTES = 64 * 1024;

export interface MediaFetchOptions {
  /** The caller's cancellation — rethrown as such, never turned into an error. */
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Fetches a media file's bytes, or the typed error the queue reasons about. */
export async function fetchMediaBytes(
  url: string,
  fetch: BinaryFetch,
  options: MediaFetchOptions = {},
): Promise<{ bytes?: Uint8Array; error?: ScraperError }> {
  const { signal } = options;
  // The caller's signal *and* a timeout, composed — the same arrangement as the
  // data calls: cancelling still cancels, and a stall becomes a retryable error.
  const timeout = AbortSignal.timeout(options.timeoutMs ?? MEDIA_FETCH_TIMEOUT_MS);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);

  const networkError = (): { error: ScraperError } => ({
    error: {
      kind: 'network',
      message: timeout.aborted
        ? 'The media download took too long.'
        : 'Could not download the media file.',
      retryable: true,
    },
  });

  let response: Awaited<ReturnType<BinaryFetch>>;
  try {
    response = await fetch(url, { signal: combined });
  } catch (cause) {
    if (signal?.aborted === true) {
      throw cause;
    }
    return networkError();
  }
  const httpError = classifyHttpStatus(response.status);
  if (httpError !== undefined) {
    void response.body?.cancel().catch(() => undefined);
    return { error: httpError };
  }

  let bytes: Uint8Array;
  try {
    // Inside the try, unlike before: a connection reset halfway through the
    // body is a network failure of this one download, not an exception that
    // takes the whole game — or, in a batch, the whole run — down with it.
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (cause) {
    if (signal?.aborted === true) {
      throw cause;
    }
    return networkError();
  }

  // A 200 is not a promise that the body is a file. ScreenScraper answers with
  // HTML for a quota notice, an outage or an account problem, and those bytes
  // were being written into the library as `<basename>.png` — which *occupies*
  // the media slot, so the fill-gaps policy then considered that artwork done
  // and never fetched the real cover again.
  const verdict = checkMediaBytes(bytes, response.headers?.get('content-type') ?? undefined);
  if (!verdict.ok) {
    // The page usually says which of those it is. Read as the data calls read
    // theirs, a spent quota stops the run instead of being retried game by game.
    const said =
      sniffMediaBytes(bytes) === 'text'
        ? classifyHttpStatus(200, new TextDecoder().decode(bytes.subarray(0, MAX_NOTICE_BYTES)))
        : undefined;
    // Not `auth`: any page with a login link reads as that one.
    if (said !== undefined && said.kind !== 'auth') {
      return { error: said };
    }
    return {
      error: {
        kind: 'bad-response',
        message: verdict.reason ?? 'ScreenScraper returned something that is not a media file.',
        // Retryable: a quota notice and an outage both clear on their own, and
        // the queue's backoff is the right place to wait them out.
        retryable: true,
      },
    };
  }
  return { bytes };
}
