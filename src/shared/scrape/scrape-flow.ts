import type { MediaType } from '../library/media';
import type { GameMetadata } from '../library/model';
import type { ScrapeMode } from './scrape-merge';

/**
 * The request/response shapes of the interactive single-game scrape flow (§7.4,
 * tasks 7.16/7.18), shared by the IPC contract, the main-process store, and the
 * renderer so all three agree on one vocabulary.
 *
 * The flow is two steps on purpose: a **match** looks the game up and reports
 * exactly which media types ScreenScraper offers for it (§7.4), then an
 * **apply** downloads the chosen ones and writes the metadata under the fill-gaps
 * policy (§7.5). The matched game itself never crosses to the renderer — the
 * main process caches it between the two calls — so no media URL or credential
 * leaves the main process.
 */

export type ScrapeMatchOutcome = 'matched' | 'unmatched' | 'unsupported' | 'error';

export interface ScrapeMatchRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
}

export interface ScrapeMatchResult {
  readonly outcome: ScrapeMatchOutcome;
  /** How the match was found — shown so the user can trust it (§7.2). */
  readonly matchedVia?: 'hash' | 'filename';
  /** The resolved display name of the matched game. */
  readonly gameName?: string;
  /** Every media slot the game offers a file for (§7.4). */
  readonly offered?: readonly MediaType[];
  /** Slots the game already has on disk — the "replace this?" hints (7.15). */
  readonly existingMedia?: readonly MediaType[];
  /** The metadata the scrape would offer, before the fill-gaps policy applies. */
  readonly metadataPreview?: GameMetadata;
  /** A human-readable reason for `unmatched` / `unsupported` / `error`. */
  readonly message?: string;
}

export interface ScrapeApplyRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  /** The media slots the user chose to download (§7.4). */
  readonly mediaTypes: readonly MediaType[];
  /** `fill-gaps` (default, §7.5) or an explicit overwrite (7.15). */
  readonly mode?: ScrapeMode;
  /** Slots to replace even though a file exists — "Replace this artwork" (7.15). */
  readonly replaceMediaTypes?: readonly MediaType[];
  /** A specific game id chosen from a manual search (7.18); else the last match. */
  readonly gameId?: number;
}

export interface ScrapeApplyResult {
  /** False when the game could not be matched at apply time (a stale cache). */
  readonly matched: boolean;
  readonly filledFields: readonly string[];
  readonly downloaded: readonly MediaType[];
  readonly skippedMedia: readonly MediaType[];
  readonly failedMedia: readonly MediaType[];
  readonly message?: string;
}

export interface ScrapeSearchRequest {
  readonly rootPath: string;
  readonly system: string;
  readonly romPath: string;
  readonly term: string;
}

/** One row in the manual-search picker (7.18). */
export interface ScrapeCandidate {
  readonly gameId: number;
  readonly name: string;
}

export interface ScrapeSearchResult {
  readonly candidates: readonly ScrapeCandidate[];
  readonly message?: string;
}
