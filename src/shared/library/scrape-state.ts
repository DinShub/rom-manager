import type { MediaType } from './media';
import type { GameMetadata, ScrapeState } from './model';

/**
 * What "scraped" means for a game the app has only looked at, never scraped
 * (§3, §4.2).
 *
 * Until Phase 4 every game was `unscraped`, because nothing could read the
 * metadata that says otherwise. Now that the gamelist reader exists, the state
 * falls out of what is actually there: a description and a cover mean a game
 * was scraped by *something*, whether that was this app, ES-DE, or Skraper.
 *
 * `unmatched` and `error` are verdicts only the scraper can reach (§7.2), so
 * they are never inferred here — and never overwritten by a rescan either.
 */

/**
 * The fields a scraper fills in. `name` is excluded deliberately: ES-DE writes
 * one for every entry it touches, so its presence says nothing.
 */
const SCRAPED_FIELDS = [
  'desc',
  'rating',
  'releasedate',
  'developer',
  'publisher',
  'genre',
  'players',
] as const satisfies readonly (keyof GameMetadata)[];

function hasScrapedMetadata(metadata: GameMetadata): boolean {
  return SCRAPED_FIELDS.some((field) => {
    const value = metadata[field];
    return value !== undefined && value !== '';
  });
}

/** Scraper verdicts survive a rescan; the filesystem cannot re-derive them. */
function isScraperVerdict(state: ScrapeState | undefined): state is 'unmatched' | 'error' {
  return state === 'unmatched' || state === 'error';
}

export function deriveScrapeState(
  metadata: GameMetadata,
  media: Partial<Record<MediaType, string>>,
  previous?: ScrapeState,
): ScrapeState {
  if (isScraperVerdict(previous)) {
    return previous;
  }

  const described = hasScrapedMetadata(metadata);
  const illustrated = Object.keys(media).length > 0;
  if (described && illustrated) {
    return 'scraped';
  }
  return described || illustrated ? 'partial' : 'unscraped';
}
