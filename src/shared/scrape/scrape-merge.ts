import type { MediaType } from '../library/media';
import type { GameMetadata } from '../library/model';
import { pickByPreference } from './region';
import type { ScrapedGame, ScrapedMedia } from './screenscraper';

/**
 * The re-scrape policy: fill gaps only (§7.5, tasks 7.14/7.15).
 *
 * This is the module that decides what a scrape is *allowed* to change, and it
 * is where §7.5's promise lives: a field that already has a value is never
 * overwritten, a media file that already exists is never replaced, and a field
 * the user edited by hand (4.6's `manualFields`) is protected even from an
 * explicit overwrite. Only two deliberate actions widen that — a per-game
 * "re-scrape and overwrite" and a per-slot "replace this artwork" (7.15) — and
 * both are inputs here, not exceptions buried in the writer.
 *
 * Pure: existing entry plus scraped candidate in, a plan of exactly what to
 * write and download out. The store (7.16) just executes the plan.
 */

/** Fields a scrape may fill, resolved from the candidate before merging. */
const FILLABLE_FIELDS = [
  'name',
  'desc',
  'developer',
  'publisher',
  'genre',
  'players',
  'rating',
  'releasedate',
] as const satisfies readonly (keyof GameMetadata)[];

export type ScrapeMode = 'fill-gaps' | 'overwrite';

export interface ScrapeMergeOptions {
  /** `fill-gaps` (default, §7.5) or the explicit per-game overwrite (7.15). */
  readonly mode?: ScrapeMode;
  /** Region preference for names, dates and art (§7.3). */
  readonly regionChain: readonly string[];
  /** Language preference for description and genre (§7.3). */
  readonly languageChain: readonly string[];
  /** Slots the user chose to replace outright — "Replace this artwork" (7.15). */
  readonly replaceMediaTypes?: readonly MediaType[];
}

export interface ScrapePlan {
  /** The game's complete new metadata — the writer replaces wholesale (§6). */
  readonly metadata: GameMetadata;
  /** Whether any field actually changed; a no-op scrape is "skipped" (7.17). */
  readonly metadataChanged: boolean;
  /** Field names this scrape filled or overwrote — for the run summary. */
  readonly filledFields: readonly string[];
  /** The media to fetch, per slot — gaps, plus any slot being replaced. */
  readonly mediaToDownload: Partial<Record<MediaType, ScrapedMedia>>;
  /** Slots left untouched because a file was already there (§7.5). */
  readonly skippedMedia: readonly MediaType[];
}

/**
 * The metadata a candidate offers, region/language-resolved (§7.3) — before any
 * merge policy applies. Empty fields are omitted, not written blank (§6).
 */
export function scrapedMetadata(
  candidate: ScrapedGame,
  chains: { regionChain: readonly string[]; languageChain: readonly string[] },
): GameMetadata {
  const name = pickByPreference(candidate.names, chains.regionChain, (n) => n.region)?.text;
  const desc = pickByPreference(candidate.synopsis, chains.languageChain, (s) => s.lang)?.text;
  const genre = pickByPreference(candidate.genres, chains.languageChain, (g) => g.lang)?.text;
  const date = pickByPreference(candidate.releaseDates, chains.regionChain, (d) => d.region)?.text;
  const releasedate = date === undefined ? undefined : toIsoBasicDate(date);

  return {
    ...(isEmptyText(name) ? {} : { name: name!.trim() }),
    ...(isEmptyText(desc) ? {} : { desc: desc!.trim() }),
    ...(isEmptyText(candidate.developer) ? {} : { developer: candidate.developer!.trim() }),
    ...(isEmptyText(candidate.publisher) ? {} : { publisher: candidate.publisher!.trim() }),
    ...(isEmptyText(genre) ? {} : { genre: genre!.trim() }),
    ...(isEmptyText(candidate.players) ? {} : { players: candidate.players!.trim() }),
    ...(candidate.rating === undefined ? {} : { rating: candidate.rating }),
    ...(releasedate === undefined ? {} : { releasedate }),
  };
}

/**
 * Plans a scrape against a game's current state (§7.5). The result names exactly
 * the metadata to write and the media to download; nothing else is touched.
 */
export function planScrape(
  existing: { readonly metadata: GameMetadata; readonly media: Partial<Record<MediaType, string>> },
  candidate: ScrapedGame,
  chosenMedia: Partial<Record<MediaType, ScrapedMedia>>,
  options: ScrapeMergeOptions,
): ScrapePlan {
  const mode = options.mode ?? 'fill-gaps';
  const scraped = scrapedMetadata(candidate, options);
  const manual = new Set(existing.metadata.manualFields ?? []);

  const metadata: GameMetadata = { ...existing.metadata };
  const filledFields: string[] = [];

  for (const field of FILLABLE_FIELDS) {
    const offered = scraped[field];
    if (offered === undefined) {
      continue; // the scrape has nothing for this field
    }
    if (manual.has(field)) {
      continue; // hand-edited — protected even under overwrite (§7.5, §8.1)
    }
    const current = existing.metadata[field];
    const fill = mode === 'overwrite' || isEmptyField(current);
    if (fill && !sameValue(current, offered)) {
      assignField(metadata, field, offered);
      filledFields.push(field);
    }
  }

  const { download, skipped } = planMedia(
    existing.media,
    chosenMedia,
    mode,
    options.replaceMediaTypes,
  );

  return {
    metadata,
    metadataChanged: filledFields.length > 0,
    filledFields,
    mediaToDownload: download,
    skippedMedia: skipped,
  };
}

/** Which media to fetch (§7.5): every gap, plus any slot deliberately replaced. */
function planMedia(
  existingMedia: Partial<Record<MediaType, string>>,
  chosen: Partial<Record<MediaType, ScrapedMedia>>,
  mode: ScrapeMode,
  replaceMediaTypes: readonly MediaType[] = [],
): { download: Partial<Record<MediaType, ScrapedMedia>>; skipped: MediaType[] } {
  const replace = new Set(replaceMediaTypes);
  const download: Partial<Record<MediaType, ScrapedMedia>> = {};
  const skipped: MediaType[] = [];

  for (const [type, media] of Object.entries(chosen) as [MediaType, ScrapedMedia][]) {
    const present = existingMedia[type] !== undefined;
    const forced = mode === 'overwrite' || replace.has(type);
    if (!present || forced) {
      download[type] = media;
    } else {
      skipped.push(type);
    }
  }
  return { download, skipped };
}

/**
 * ScreenScraper's `YYYY-MM-DD` (or a bare year) → ES-DE's ISO-basic
 * `YYYYMMDDT000000` (§6). Returns `undefined` for anything without a year.
 */
export function toIsoBasicDate(text: string): string | undefined {
  const match = /(\d{4})(?:[-/](\d{1,2}))?(?:[-/](\d{1,2}))?/.exec(text.trim());
  if (match === null) {
    return undefined;
  }
  const year = match[1]!;
  const month = clampPart(match[2], 1, 12);
  const day = clampPart(match[3], 1, 31);
  return `${year}${month}${day}T000000`;
}

function clampPart(value: string | undefined, min: number, max: number): string {
  const parsed = value === undefined ? min : Math.min(max, Math.max(min, Number(value)));
  return String(Number.isFinite(parsed) ? parsed : min).padStart(2, '0');
}

function isEmptyText(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

function isEmptyField(value: GameMetadata[keyof GameMetadata]): boolean {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b;
}

/** Assigns a resolved value to the right-typed metadata field. */
function assignField(
  metadata: GameMetadata,
  field: (typeof FILLABLE_FIELDS)[number],
  value: unknown,
): void {
  if (field === 'rating') {
    metadata.rating = value as number;
  } else {
    metadata[field] = value as string;
  }
}
