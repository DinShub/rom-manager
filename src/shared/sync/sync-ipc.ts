import type { CoreMismatch, GameSaves, OrphanSave } from './save-layout';
import type { AdoptionProposal } from './sync-adopt';
import type { SaveMigrationPlan } from './save-migration';
import type { SyncthingFolderConfig } from './syncthing-config';
import type { SaveConflict, SyncthingPresence, TransferSummary } from './sync-status';

/**
 * The save-sync IPC surface (§23.14, task 27.8).
 *
 * Shapes only, in `src/shared` so both processes import one definition —
 * `launch-ipc.ts`'s arrangement, and for the same reason: a channel cannot be
 * reshaped on one side alone.
 *
 * Every call here is **invoke-style and bounded**, like `export:scan-target`
 * (§19.9), and none of them is a task. That is deliberate: a task is a
 * cancellable unit of work the app performs, and the app is not performing the
 * transfer — offering to cancel Syncthing's work would be a button that lies
 * (§23.11).
 */

/** A peer the saves folder is shared with. */
export interface SyncPeer {
  readonly id: string;
  readonly name: string;
  /** **Offline is a normal state**, named as such (§23.11) — never an error. */
  readonly connected: boolean;
  /** `notSharing` until the device accepts; `valid` once it has. */
  readonly remoteState?: string;
}

/** Everything Settings ▸ Saves & sync renders in one answer. */
export interface SyncStatus {
  readonly presence: SyncthingPresence;
  /**
   * The folder the app created (or would create) — the root whose `file/` and
   * `state/` children hold the two kinds. Not the whole story once a pair is
   * adopted, which is why {@link saveDir} and {@link stateDir} exist.
   */
  readonly sharedSavesPath: string;
  /**
   * Where saves and savestates go **right now**, as two separate directories.
   *
   * Two, not one, because saves and savestates are always two directories —
   * `<shared>/file` and `<shared>/state` for a folder the app made, and two
   * unrelated paths for an adopted pair. Reporting only the first left the
   * savestates folder invisible and unchangeable (task 27.13).
   *
   * When save syncing is not configured these are RetroArch's **own**
   * directories, which is informative rather than a promise: the app is not
   * choosing them, it is telling the user where its launches will land.
   */
  readonly saveDir?: string;
  readonly stateDir?: string;
  /** True when the two above are folders the user already had, not ones the app made. */
  readonly adopted: boolean;
  /**
   * True once save syncing is set up. Until it is, the app does **not** touch
   * RetroArch's save directories at all (task 27.12) — so this is the difference
   * between "the app decides where saves go" and "the app is staying out of it".
   */
  readonly configured: boolean;
  /**
   * A setup Syncthing already has that plainly holds this user's saves (task
   * 27.12). Present only while unconfigured, and offering it is strictly better
   * than proposing a new folder: adopting moves nothing and re-pairs nothing.
   */
  readonly adoption?: AdoptionProposal;
  readonly folderId: string;
  readonly folder?: SyncthingFolderConfig;
  /** What is wrong with the folder for save syncing — empty when nothing is. */
  readonly folderProblems: readonly string[];
  readonly transfer?: TransferSummary;
  readonly peers: readonly SyncPeer[];
  /** Q31: saves in the old `userData` folders, offered with a preview. */
  readonly migration?: { readonly plan: SaveMigrationPlan; readonly summary: string };
}

export interface ConfigureFolderResult {
  readonly ok: boolean;
  /** `adopted` when a folder already covered the path — never replaced (§23.5). */
  readonly action: 'created' | 'adopted' | 'failed';
  readonly folderId: string;
  readonly problems: readonly string[];
  readonly message: string;
}

export interface WriteIgnoresResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface PairRequest {
  readonly rootPath: string;
  /** A muOS card in a reader — the id is read from it (§23.12). */
  readonly cardRoot?: string;
  /** Or pasted off the device's own screen, validated before use (§23.11). */
  readonly deviceId?: string;
  readonly name?: string;
}

export interface PairResult {
  readonly ok: boolean;
  readonly deviceId?: string;
  readonly message: string;
  readonly source?: 'card' | 'pasted';
  /** Whether the derived id was checked against the card's own config (§23.11). */
  readonly check?: 'confirmed' | 'unconfirmed' | 'mismatch';
}

/** §23.9's payload: what the saves folder holds, joined to the library. */
export interface SaveScanResult {
  readonly matched: readonly GameSaves[];
  readonly orphans: readonly OrphanSave[];
  readonly coreMismatches: readonly CoreMismatch[];
  /** Expected, not anomalous — the user played in two places (§23.5). */
  readonly conflicts: readonly SaveConflict[];
}

export interface MigrateSavesResult {
  readonly moved: number;
  /** Left alone because a save was already at the destination — never overwritten. */
  readonly skipped: number;
  /**
   * Could not be moved and are still in the old folder, so not being synced.
   * Carried separately so the renderer can tell "moved your saves" from a run
   * that moved nothing or lost some along the way (review M20).
   */
  readonly failed: number;
  readonly message: string;
}
