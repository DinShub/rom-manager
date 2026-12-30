import type { IndexedGame } from '../library/library-index';
import type { MediaType } from '../library/media';
import type { GameMetadata } from '../library/model';
import { deriveScrapeState } from '../library/scrape-state';
import { planScrape } from './scrape-merge';
import type { ScrapeMergeOptions } from './scrape-merge';
import type { ScrapedGame, ScrapedMedia, ScraperError } from './screenscraper';

/**
 * Carrying out a scrape against a game that may change while it runs (§7.5,
 * task 7.16; review M16).
 *
 * `planScrape` decides what a scrape may change *given* a game. The trap is which
 * game: a scrape spends seconds — sometimes minutes — hashing and downloading,
 * and the store used to plan once from the snapshot it started with and then
 * write that plan wholesale. A name typed, a field marked manual or a cover set
 * while the downloads ran was overwritten by the stale plan, and the shadow
 * cleanup that clears a slot for the new file deleted the cover the user had
 * just chosen.
 *
 * So the plan is **re-made from the game as it is now** at each point of no
 * return: just before each file is placed, and just before the metadata is
 * written. The first plan only decides what is worth *downloading*; it never
 * decides what is written. Whatever the user did in the meantime is simply part
 * of the "existing" the fill-gaps policy already protects.
 *
 * Every effect goes through a port, so this runs against fakes in a spec and
 * against the index, the gamelist store and the disk in the Electron store.
 */

export interface ScrapeExecutionPorts {
  /** The game as the index holds it *now*; `undefined` once it has left. */
  readonly currentGame: () => Promise<IndexedGame | undefined>;
  /** Downloads one file — through the request queue, so throttles and quotas are honoured. */
  readonly fetchMedia: (
    type: MediaType,
    media: ScrapedMedia,
  ) => Promise<{ readonly bytes?: Uint8Array; readonly error?: ScraperError }>;
  /** Places downloaded bytes in a slot, clearing any file that would shadow them. */
  readonly installMedia: (
    game: IndexedGame,
    type: MediaType,
    media: ScrapedMedia,
    bytes: Uint8Array,
  ) => Promise<{ readonly path: string; readonly mtimeMs: number }>;
  /**
   * Writes a game's metadata through the one gamelist seam, which patches the
   * index. `plan` is called with the game as it stands once that write has its
   * turn, so an edit queued ahead of it is seen rather than overwritten.
   */
  readonly writeMetadata: (
    game: IndexedGame,
    plan: (current: IndexedGame) => GameMetadata,
  ) => Promise<void>;
  /** Changes the game's index entry as it is now; `false` when it has left the index. */
  readonly updateGame: (
    game: IndexedGame,
    update: (current: IndexedGame) => IndexedGame,
  ) => Promise<boolean>;
  readonly signal?: AbortSignal;
}

export interface ScrapeExecution {
  readonly filledFields: readonly string[];
  readonly downloaded: readonly MediaType[];
  /** Slots left alone because a file was there — before the scrape, or set during it. */
  readonly skippedMedia: readonly MediaType[];
  readonly failedMedia: readonly MediaType[];
  /** True when the game left the index mid-scrape; nothing further was written. */
  readonly gone: boolean;
}

/** Runs one matched scrape to completion, re-planning against the live game (M16). */
export async function executeScrape(
  candidate: ScrapedGame,
  chosenMedia: Partial<Record<MediaType, ScrapedMedia>>,
  options: ScrapeMergeOptions,
  ports: ScrapeExecutionPorts,
): Promise<ScrapeExecution> {
  const nothing = (gone: boolean, failedMedia: readonly MediaType[] = []): ScrapeExecution => ({
    filledFields: [],
    downloaded: [],
    skippedMedia: [],
    failedMedia,
    gone,
  });

  const start = await ports.currentGame();
  if (start === undefined) {
    return nothing(true);
  }
  // Reaching here means the game matched, so an earlier `unmatched` verdict is
  // stale — clear it to a content-derived state before the writes, or
  // `deriveScrapeState` would preserve the verdict and the fix would never show
  // (§7.2). Only games actually flagged pay this extra patch.
  if (start.scrapeState === 'unmatched') {
    await ports.updateGame(start, (current) => ({
      ...current,
      scrapeState: deriveScrapeState(current.metadata, current.media, undefined),
    }));
  }

  // What is worth fetching. Nothing is written from this plan.
  const wanted = planScrape(start, candidate, chosenMedia, options);
  const skippedMedia: MediaType[] = [...wanted.skippedMedia];
  const failedMedia: MediaType[] = [];
  const fetched: [MediaType, ScrapedMedia, Uint8Array][] = [];
  for (const [type, media] of Object.entries(wanted.mediaToDownload) as [
    MediaType,
    ScrapedMedia,
  ][]) {
    ports.signal?.throwIfAborted();
    const result = await ports.fetchMedia(type, media);
    if (result.error !== undefined || result.bytes === undefined) {
      failedMedia.push(type);
      continue;
    }
    fetched.push([type, media, result.bytes]);
  }

  // Each file is placed only if the slot is *still* the scrape's to fill. A
  // cover the user set while this one downloaded wins, and is not cleared away
  // as a shadow of it.
  const newMedia: Partial<Record<MediaType, string>> = {};
  const newMtimes: Partial<Record<MediaType, number>> = {};
  const downloaded: MediaType[] = [];
  for (const [type, media, bytes] of fetched) {
    ports.signal?.throwIfAborted();
    const now = await ports.currentGame();
    if (now === undefined) {
      return { ...nothing(true, failedMedia), downloaded, skippedMedia };
    }
    if (
      planScrape(now, candidate, { [type]: media }, options).mediaToDownload[type] === undefined
    ) {
      skippedMedia.push(type);
      continue;
    }
    const installed = await ports.installMedia(now, type, media, bytes);
    newMedia[type] = installed.path;
    newMtimes[type] = installed.mtimeMs;
    downloaded.push(type);
  }

  // The metadata, planned against the entry as it stands at the moment of the
  // write: a field typed or marked manual during the scrape is part of
  // "existing" now, and the fill-gaps policy leaves it alone.
  const beforeWrite = await ports.currentGame();
  if (beforeWrite === undefined) {
    return { filledFields: [], downloaded, skippedMedia, failedMedia, gone: true };
  }
  let plan = planScrape(beforeWrite, candidate, {}, options);
  if (plan.metadataChanged) {
    await ports.writeMetadata(beforeWrite, (now) => {
      plan = planScrape(now, candidate, {}, options);
      return plan.metadata;
    });
  }

  // Media last, onto whatever the index holds after the metadata write — only
  // the slots this scrape actually filled.
  if (downloaded.length > 0) {
    const present = await ports.updateGame(beforeWrite, (current) => {
      const media = { ...current.media, ...newMedia };
      return {
        ...current,
        media,
        mediaMtimeMs: { ...current.mediaMtimeMs, ...newMtimes },
        scrapeState: deriveScrapeState(current.metadata, media, current.scrapeState),
      };
    });
    if (!present) {
      return { filledFields: plan.filledFields, downloaded, skippedMedia, failedMedia, gone: true };
    }
  }

  return { filledFields: plan.filledFields, downloaded, skippedMedia, failedMedia, gone: false };
}

/**
 * Whether a scraper miss should flag a game `unmatched` for the needs-attention
 * view (task 7.18; review M17).
 *
 * Only a game with nothing — or only part — scraped. A miss on a game that is
 * already fully scraped says nothing about the game: it is usually one the user
 * fixed by a manual search, whose filename and hash still match nothing, and a
 * batch flagged it `unmatched` again — a verdict `deriveScrapeState` then keeps
 * for good, so the fix never stuck.
 */
export function shouldMarkUnmatched(game: Pick<IndexedGame, 'scrapeState'>): boolean {
  return game.scrapeState === 'unscraped' || game.scrapeState === 'partial';
}
