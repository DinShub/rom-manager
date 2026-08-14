import type { IpcError } from './errors';
import type { LibraryChangeSummary, LibraryDiff } from '../library/diff';
import type { ExportFormat, ExportScope, ExportTarget } from '../library/export-plan';
import type { MuosArtwork, MuosSdSlot } from '../muos/muos-plan';
import type { MuosPanel } from '../muos/artwork-scale';
import type { CollisionMode, ImportOverride } from '../library/import-plan';
import type { CoreInstallChoice } from '../launch/launch-ipc';
import type { GameRef, LibraryIndex } from '../library/library-index';
import type { MediaType } from '../library/media';
import type { ScrapeMode } from '../scrape/scrape-merge';

/**
 * Long-running work (scan, hash, scrape, export) never blocks an IPC call.
 * The renderer starts a task, receives streamed events, and may cancel it.
 */

/** Task kinds grow as features land; `diagnostics:selftest` exercises the plumbing. */
export const TASK_KINDS = [
  'diagnostics:selftest',
  'library:scan',
  'library:scan-bios',
  'library:export',
  'library:import',
  'library:hash',
  'library:scrape',
  'library:prepare-launch',
] as const;

/**
 * `incremental` reuses the persisted index (§5.5) and degrades to a first scan
 * when there is none; `rebuild` deliberately throws it away and recomputes
 * everything, which is the escape hatch when an index has drifted.
 */
export type LibraryScanMode = 'incremental' | 'rebuild';

/** Payload for `library:scan` — a full scan, or one scoped to systems (3.9). */
export interface LibraryScanPayload {
  readonly rootPath: string;
  readonly systems?: readonly string[];
  readonly mode?: LibraryScanMode;
  /**
   * The index revision the renderer currently holds. When it matches the one
   * the scan started from, the result carries a diff instead of the whole
   * index — a few hundred bytes rather than a few megabytes (§5.4).
   */
  readonly baseRevision?: string;
}

/** How a scan actually ran, which is not always how it was asked to run. */
export type LibraryScanOutcome = 'first-scan' | 'incremental' | 'rebuild' | 'system';

export interface LibraryScanResult {
  readonly outcome: LibraryScanOutcome;
  readonly rootPath: string;
  readonly revision: string;
  readonly scannedAt: string;
  readonly durationMs: number;
  readonly summary: LibraryChangeSummary;
  /** The whole index — sent when the renderer has no matching base to patch. */
  readonly index?: LibraryIndex;
  /** Sent instead of `index` when it has: apply this and keep the UI in place. */
  readonly diff?: LibraryDiff;
}

/** Payload for `library:scan-bios` (§10.5, task 12.3) — MD5s the BIOS folder. */
export interface LibraryBiosScanPayload {
  readonly rootPath: string;
}

/** The end-of-run summary of a BIOS scan: what was found and how it identified. */
export interface LibraryBiosScanResult {
  readonly biosPath: string;
  readonly files: number;
  /** Files freshly MD5'd this run. */
  readonly hashed: number;
  /** Files whose hash was reused from the previous inventory (§5.5). */
  readonly reused: number;
  readonly present: number;
  readonly misnamed: number;
  readonly bad: number;
  readonly unknown: number;
  /** Systems whose required BIOS are unsatisfied — the header badge (§10.6). */
  readonly unsatisfiedSystems: number;
}

/**
 * Payload for `library:export` (§9). The main process resolves the scope against
 * the persisted index and plans the export itself, so only the scope, the
 * destination, and the overwrite choice cross IPC — never the (large) file list.
 */
export interface LibraryExportPayload {
  readonly rootPath: string;
  /** Which layout to write — ES-DE's tree (§9) or muOS's (§18). Defaults to ES-DE. */
  readonly format?: ExportFormat;
  readonly scope: ExportScope;
  readonly target: ExportTarget;
  readonly overwrite: boolean;
  /** Carry the BIOS the exported systems need, so the package is playable (§10.7). */
  readonly includeBios?: boolean;
  /** Also carry bad/unknown BIOS files — the explicit override (§10.7). */
  readonly includeUnidentifiedBios?: boolean;
  /** muOS-only options (§18.3–§18.5), ignored for an ES-DE export. */
  readonly muos?: MuosExportPayloadOptions;
}

/** The muOS-format choices carried across IPC (§18.12). */
export interface MuosExportPayloadOptions {
  readonly artwork?: readonly MuosArtwork[];
  readonly descriptions?: boolean;
  readonly displayNames?: boolean;
  readonly favourites?: boolean;
  /** §22.7 (task 25.3): write each custom collection as a muOS collection too. */
  readonly customCollections?: boolean;
  /** §22.9 (task 26.1): re-encode artwork down to what a handheld panel shows. */
  readonly downscaleArtwork?: boolean;
  /** Which panel that downscale fits — muOS spans 640×480 to 720p. */
  readonly artworkPanel?: MuosPanel;
  /** §22.10 (task 26.2): one `.m3u` entry per multi-disc game. */
  readonly multiDiscPlaylists?: boolean;
  readonly sdSlot?: MuosSdSlot;
}

/** The end-of-run summary (task 9.7): what was written, skipped, and how big. */
export interface LibraryExportResult {
  readonly target: ExportTarget;
  readonly format: ExportFormat;
  readonly games: number;
  readonly filesWritten: number;
  readonly filesSkipped: number;
  /** Generated side files written — gamelists for ES-DE, `.txt`/`.json`/`.cfg` for muOS. */
  readonly documentsWritten: number;
  readonly bytesWritten: number;
}

/**
 * Payload for `library:import` (§8.5, task 14.6). The chosen files/folders plus
 * the preview's per-source overrides (target system, collision rule) cross IPC;
 * the main process re-lists archives, re-plans and executes.
 */
export interface LibraryImportPayload {
  readonly rootPath: string;
  readonly paths: readonly string[];
  readonly overrides?: readonly ImportOverride[];
  readonly defaultCollision?: CollisionMode;
}

/** The end-of-run summary (task 14.6): added / skipped / failed, and touched systems. */
export interface LibraryImportResult {
  readonly added: number;
  readonly skippedDuplicate: number;
  readonly skippedCollision: number;
  /** Items left without a resolved target system, so not imported. */
  readonly skippedUnresolved: number;
  readonly failed: number;
  /** System keys that gained at least one game. */
  readonly systems: readonly string[];
}

/**
 * Payload for `library:hash` (§7.2, tasks 7.7–7.9). Computes the CRC-32 the
 * scraper matches by, streamed and cancellable. Scoped to systems, or the whole
 * library; `force` re-hashes even files that already have a cached hash.
 */
export interface LibraryHashPayload {
  readonly rootPath: string;
  readonly systems?: readonly string[];
  readonly force?: boolean;
}

export interface LibraryHashResult {
  readonly hashed: number;
  readonly skipped: number;
  readonly failed: number;
}

/**
 * Payload for `library:scrape` — the batch scrape (task 7.17). The renderer
 * resolves the selection to game refs and the media preset; the main process
 * matches, downloads and writes each game, honouring the fill-gaps policy (§7.5)
 * and the account's thread allowance (§7.6).
 */
export interface LibraryScrapePayload {
  readonly rootPath: string;
  readonly games: readonly GameRef[];
  /** Which media slots to download for each game — the remembered preset (7.12). */
  readonly mediaTypes: readonly MediaType[];
  /** `fill-gaps` (default, §7.5) or an explicit overwrite (7.15). */
  readonly mode?: ScrapeMode;
  /** Configured region preference, prepended to each ROM's inferred chain (§7.3). */
  readonly regionChain?: readonly string[];
}

/** The end-of-run summary (task 7.17): scraped / skipped / unmatched / failed. */
export interface LibraryScrapeResult {
  readonly scraped: number;
  readonly skipped: number;
  readonly unmatched: number;
  readonly failed: number;
  /** Games left unmatched, for the needs-attention list (7.18). */
  readonly unmatchedGames: readonly GameRef[];
  /** Set when the run was halted early by a quota or auth failure (§7.6). */
  readonly stoppedReason?: string;
}

/**
 * Payload for `library:prepare-launch` (§11.5, tasks 13.3–13.4, 13.10). Ensures
 * managed RetroArch and the recommended cores for the given present systems —
 * one system before a first launch, or all of them for the "Prepare launching"
 * batch. Downloads/extraction stream progress and are cancellable.
 */
export interface LibraryPrepareLaunchPayload {
  readonly rootPath: string;
  readonly systems: readonly string[];
  /**
   * An explicit core per system (§21.4, task 21.8) — what the core picker chose.
   * Given one, the task installs exactly this set instead of deriving it from the
   * table; existing callers pass nothing and behave exactly as before.
   */
  readonly cores?: readonly CoreInstallChoice[];
  /**
   * §22.3 (task 23.4): install into a RetroArch the app cannot write to by
   * elevating **only** the final batch move — one UAC prompt for the whole run.
   * Set only by the picker's explicit *Install as administrator*.
   */
  readonly elevate?: boolean;
}

/** The end-of-run summary of a prepare-launch: what was fetched vs already present. */
export interface LibraryPrepareLaunchResult {
  /** True when RetroArch itself was downloaded this run (false when already present). */
  readonly retroarchInstalled: boolean;
  /** Cores downloaded this run. */
  readonly coresInstalled: number;
  /** Cores that were already present. */
  readonly coresPresent: number;
  /** How many systems were in scope (managed, non-standalone). */
  readonly systems: number;
  /**
   * Present only on an elevated run (§22.3, task 23.4). A **declined** UAC
   * prompt is a normal outcome, not a failed task: nothing was written, the
   * downloads are kept, and the caller falls back to §21.4's managed install.
   */
  readonly elevated?: ElevatedInstallOutcome;
}

/** What the single elevated batch move did (§22.3). */
export type ElevatedInstallOutcome =
  | { readonly status: 'moved'; readonly moved: number }
  | { readonly status: 'declined' }
  | { readonly status: 'failed'; readonly moved: number; readonly detail: string };

export type TaskKind = (typeof TASK_KINDS)[number];

/**
 * `cancelling` is the state between asking a task to stop and it having
 * stopped. It exists because the two are not the same moment: `cancel()` used
 * to mark a task terminal and drop it immediately, while the runner carried on
 * — an in-flight copy or index write finishing *after* the app considered the
 * task over, with nothing left listening to say so.
 */
export type TaskStatus = 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed';

export interface TaskProgress {
  /** Units of work finished so far. */
  readonly completed: number;
  /** Total units, when known up front. */
  readonly total?: number;
  /** Short human-readable description of the current step. */
  readonly message?: string;
}

export interface TaskStartRequest {
  readonly kind: TaskKind;
  readonly payload?: unknown;
}

export interface TaskHandle {
  readonly taskId: string;
  readonly kind: TaskKind;
}

interface TaskEventBase extends TaskHandle {
  /** Monotonic per-task sequence number; lets the renderer drop stale events. */
  readonly sequence: number;
}

export interface TaskStartedEvent extends TaskEventBase {
  readonly type: 'started';
}

export interface TaskProgressEvent extends TaskEventBase {
  readonly type: 'progress';
  readonly progress: TaskProgress;
}

export interface TaskCompletedEvent extends TaskEventBase {
  readonly type: 'completed';
  readonly result: unknown;
}

export interface TaskFailedEvent extends TaskEventBase {
  readonly type: 'failed';
  readonly error: IpcError;
}

/** Asked to stop, not yet stopped. Not terminal — the runner still holds it. */
export interface TaskCancellingEvent extends TaskEventBase {
  readonly type: 'cancelling';
}

export interface TaskCancelledEvent extends TaskEventBase {
  readonly type: 'cancelled';
}

export type TaskEvent =
  | TaskStartedEvent
  | TaskProgressEvent
  | TaskCancellingEvent
  | TaskCompletedEvent
  | TaskFailedEvent
  | TaskCancelledEvent;

export type TerminalTaskEvent = TaskCompletedEvent | TaskFailedEvent | TaskCancelledEvent;

export function isTerminalTaskEvent(event: TaskEvent): event is TerminalTaskEvent {
  return event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled';
}

export function isTaskKind(value: unknown): value is TaskKind {
  return typeof value === 'string' && (TASK_KINDS as readonly string[]).includes(value);
}

/** A human label for a task kind — the global task surface's row title (10.3). */
export function taskKindLabel(kind: TaskKind): string {
  switch (kind) {
    case 'library:scan':
      return 'Scanning library';
    case 'library:scan-bios':
      return 'Scanning BIOS';
    case 'library:export':
      return 'Exporting';
    case 'library:import':
      return 'Importing games';
    case 'library:hash':
      return 'Hashing ROMs';
    case 'library:scrape':
      return 'Scraping';
    case 'library:prepare-launch':
      return 'Preparing launcher';
    case 'diagnostics:selftest':
      return 'Self-test';
  }
}
