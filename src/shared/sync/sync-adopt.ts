import { pathKey } from '../library/paths';
import { SAVE_FILE_DIRECTORY, SAVE_STATE_DIRECTORY } from './save-layout';
import type { SyncthingFolderConfig } from './syncthing-config';

/**
 * Using the Syncthing setup the user already has (task 27.12).
 *
 * Phase 27 as first built asked one question — *does Syncthing have a folder at
 * the path I chose?* — and, finding none, offered to create one. For anyone who
 * had already set this up by hand that is the wrong question in the wrong
 * direction: they have working folders, a paired device, and saves in flight,
 * and the app proposed a brand-new folder beside them.
 *
 * So this asks the inverse: **which of Syncthing's existing folders are already
 * this user's save folders?** It is a pure ranking over what Syncthing reports
 * and where RetroArch actually writes, so the answer is testable and the app
 * never guesses on a live setup.
 *
 * Two arrangements are recognised, and neither is more correct than the other:
 *
 * - **Two folders** — `…/saves` and `…/states` shared separately. This is what
 *   RetroArch's own layout produces, what the manual described before the app
 *   could do any of this, and what a hand-built setup almost always looks like.
 * - **One folder** — a `<shared>` root with `file/` and `state/` inside, mirroring
 *   muOS's own `save/` parent (§23.4). This is what the app creates when there is
 *   nothing to adopt.
 *
 * Adoption never rewrites the folder it adopts. What is wrong with it for save
 * syncing is **reported** (§23.4), because it belongs to whoever made it.
 */

/** One folder Syncthing already has that looks like a save folder. */
export interface AdoptionMatch {
  readonly folderId: string;
  readonly label: string;
  readonly path: string;
  /**
   * The directory the app would write to — the folder itself, or the child of it
   * that RetroArch actually uses when the folder sits above the save directory.
   */
  readonly directory: string;
  /** Why this folder was matched, in the user's words. */
  readonly reason: string;
  /** §23.4's checks against the folder, unchanged and unfixed. */
  readonly problems: readonly string[];
  readonly deviceIds: readonly string[];
}

export interface AdoptionProposal {
  /** The folder holding save files. */
  readonly saves: AdoptionMatch;
  /** The folder holding savestates — the same folder in the one-folder shape. */
  readonly states: AdoptionMatch;
  /** True when both kinds live in one Syncthing folder (`<shared>/file`+`state`). */
  readonly combined: boolean;
  /**
   * True when adopting leaves saves exactly where they already land. This is the
   * property that matters: it means saying yes changes nothing about the user's
   * files, only what the app promises about them.
   */
  readonly keepsCurrentSaves: boolean;
  /** Devices already sharing these folders — nothing to pair (§23.11). */
  readonly pairedDeviceIds: readonly string[];
  readonly summary: string;
}

export interface AdoptionInput {
  /** Every folder Syncthing has, as `GET /rest/config` or `config.xml` reports it. */
  readonly folders: readonly SyncthingFolderConfig[];
  /** Where the user's RetroArch writes saves today (`savefile_directory`, resolved). */
  readonly retroarchSaveDir?: string;
  readonly retroarchStateDir?: string;
  /** This machine's own device id, so it is never offered as a peer. */
  readonly myId?: string;
  /** §23.4's problems, per folder id — passed in so the wording lives in one place. */
  readonly problemsFor?: (folder: SyncthingFolderConfig) => readonly string[];
}

/**
 * The best existing setup to adopt, or `undefined` when there is nothing that
 * plainly belongs to the user's saves.
 *
 * Deliberately conservative: it matches only on where RetroArch **actually
 * writes**, never on a folder merely called "saves". A wrong match here would
 * point the app's launches into somebody's unrelated synced folder, which is a
 * worse outcome than asking them to set it up.
 */
export function proposeAdoption(input: AdoptionInput): AdoptionProposal | undefined {
  const usable = input.folders.filter((folder) => folder.id !== '' && folder.path !== '');
  const problemsFor = input.problemsFor ?? ((): readonly string[] => []);

  // The one-folder shape first: a folder that *is* the parent of the save and
  // state directories, i.e. RetroArch writes to `<folder>/file` and
  // `<folder>/state`. That is the app's own arrangement, adopted back.
  const combined = matchCombined(usable, input);
  if (combined !== undefined) {
    // Two matches, not one. They share a Syncthing *folder* — that is what
    // `combined` means — but they are two different **directories** inside it,
    // and `AdoptionMatch.directory` is what `adopt()` writes into
    // `sync.saveDir` / `sync.stateDir` and what a managed launch then pins.
    //
    // Both sides used to carry `folder.path`, the shared root, so RetroArch was
    // pointed one level above where its saves actually live — despite this
    // branch having matched precisely *because* they live in `<folder>/file`
    // and `<folder>/state`. The evidence for the match was thrown away in
    // making the proposal out of it.
    return proposal(
      describe(combined.folder, combined.saveDirectory, combined.reason, problemsFor),
      describe(combined.folder, combined.stateDirectory, combined.reason, problemsFor),
      true,
      true,
      input.myId,
    );
  }

  const saves = matchDirectory(usable, input.retroarchSaveDir);
  const states = matchDirectory(usable, input.retroarchStateDir);
  if (saves === undefined || states === undefined) {
    return undefined;
  }
  return proposal(
    describe(saves.folder, saves.directory, saves.reason, problemsFor),
    describe(states.folder, states.directory, states.reason, problemsFor),
    saves.folder.id === states.folder.id,
    true,
    input.myId,
  );
}

/**
 * A folder that is the muOS-shaped parent of both directories.
 *
 * Returns the two **subdirectories** as well as the folder, because they are
 * what RetroArch has to be pointed at — the folder root holds neither saves nor
 * states, only the two folders that do.
 */
function matchCombined(
  folders: readonly SyncthingFolderConfig[],
  input: AdoptionInput,
):
  | {
      folder: SyncthingFolderConfig;
      saveDirectory: string;
      stateDirectory: string;
      reason: string;
    }
  | undefined {
  const saveDir = input.retroarchSaveDir;
  const stateDir = input.retroarchStateDir;
  if (saveDir === undefined || stateDir === undefined) {
    return undefined;
  }
  for (const folder of folders) {
    const expectedSave = join(folder.path, SAVE_FILE_DIRECTORY);
    const expectedState = join(folder.path, SAVE_STATE_DIRECTORY);
    if (samePath(expectedSave, saveDir) && samePath(expectedState, stateDir)) {
      return {
        folder,
        // The user's own spelling, not the one reconstructed here: this is the
        // path that ends up in settings and in `--appendconfig`, and Q17 says a
        // path the user chose is used exactly as they wrote it.
        saveDirectory: saveDir,
        stateDirectory: stateDir,
        reason: 'Syncthing already syncs this folder, and your saves are inside it',
      };
    }
  }
  return undefined;
}

/** The folder that is, or contains, a directory RetroArch writes to. */
function matchDirectory(
  folders: readonly SyncthingFolderConfig[],
  directory: string | undefined,
): { folder: SyncthingFolderConfig; directory: string; reason: string } | undefined {
  if (directory === undefined || directory.trim() === '') {
    return undefined;
  }
  // Exact first — the strongest possible signal, and the common case.
  const exact = folders.find((folder) => samePath(folder.path, directory));
  if (exact !== undefined) {
    return {
      folder: exact,
      directory,
      reason: 'Syncthing already syncs exactly this folder',
    };
  }
  // Then the nearest ancestor, so the deepest (most specific) folder wins over a
  // broad one that happens to contain everything.
  const containing = folders
    .filter((folder) => contains(folder.path, directory))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return containing === undefined
    ? undefined
    : {
        folder: containing,
        directory,
        reason: `Syncthing already syncs ${containing.path}, which contains it`,
      };
}

function describe(
  folder: SyncthingFolderConfig,
  directory: string,
  reason: string,
  problemsFor: (folder: SyncthingFolderConfig) => readonly string[],
): AdoptionMatch {
  return {
    folderId: folder.id,
    label: folder.label === '' ? folder.id : folder.label,
    path: folder.path,
    directory,
    reason,
    problems: problemsFor(folder),
    deviceIds: folder.deviceIds,
  };
}

function proposal(
  saves: AdoptionMatch,
  states: AdoptionMatch,
  combined: boolean,
  keepsCurrentSaves: boolean,
  myId?: string,
): AdoptionProposal {
  const paired = [...new Set([...saves.deviceIds, ...states.deviceIds])].filter(
    (id) => myId === undefined || id !== myId,
  );
  return {
    saves,
    states,
    combined,
    keepsCurrentSaves,
    pairedDeviceIds: paired,
    summary: summarise(saves, states, combined, paired.length),
  };
}

/**
 * The offer, in one sentence. It leads with the fact that changes the decision —
 * **nothing moves** — because the alternative the app would otherwise propose is
 * a new folder, and someone reading quickly needs to know these are not the same
 * thing.
 */
function summarise(
  saves: AdoptionMatch,
  states: AdoptionMatch,
  combined: boolean,
  pairedCount: number,
): string {
  const where = combined
    ? `"${saves.label}"`
    : saves.folderId === states.folderId
      ? `"${saves.label}"`
      : `"${saves.label}" and "${states.label}"`;
  const peers =
    pairedCount === 0
      ? ''
      : ` ${pairedCount === 1 ? 'The device it is already shared with stays' : `The ${pairedCount} devices they are already shared with stay`} paired.`;
  return (
    `Syncthing is already syncing your saves through ${where}. ` +
    `Using ${combined || saves.folderId === states.folderId ? 'it' : 'them'} moves nothing and ` +
    `changes nothing on the device — the app just writes its saves where they already go.${peers}`
  );
}

function samePath(a: string, b: string): boolean {
  return pathKey(normalise(a)) === pathKey(normalise(b));
}

/** True when `directory` is inside `parent` — not merely a string prefix of it. */
function contains(parent: string, directory: string): boolean {
  const base = pathKey(normalise(parent));
  const child = pathKey(normalise(directory));
  return base !== '' && child.length > base.length && child.startsWith(`${base}/`);
}

function join(base: string, child: string): string {
  return `${normalise(base)}/${child}`;
}

function normalise(value: string): string {
  const path = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}
