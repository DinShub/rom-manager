import type { LibraryIndex, IndexedGame } from '../library/library-index';
import type { SystemEntry } from '../library/model';
import type { MediaType } from '../library/media';
import type { ExportDocument, ExportFile, ExportPlan, ExportScope } from '../library/export-plan';
import { planBiosFiles, posix, resolveExportGames } from '../library/export-plan';
import { artworkTargetsFor } from './artwork-scale';
import type { MuosPanel } from './artwork-scale';
import { MUOS_DISC_DIRECTORY, planDiscGroups, titleOf, withoutDiscMarkers } from './multi-disc';
import type { DiscGroup } from './multi-disc';
import { normaliseCollections } from '../library/collections';
import { extensionOf, fileNameOf, samePath } from '../library/paths';
import type { MuosBios, MuosSystem } from './muos-systems';
import { resolveMuosSystem } from './muos-systems';

/**
 * Planning a **muOS** export (§18, tasks 16.3–16.10).
 *
 * The muOS twin of `export-plan.ts`, and pure like it: it decides *what* a muOS
 * package contains — which folder each system is written as, which catalogue its
 * artwork resolves to, which media file lands where under the muOS name it must
 * take, and the text/JSON/collection side files muOS reads instead of a
 * `gamelist.xml` — and produces an {@link ExportPlan} the shared executor runs.
 * The renderer runs the very same function for a live preview, exactly as it does
 * §9's planner.
 *
 * Copying bytes is not the value here; getting three joins right is (§18):
 *   1. folder → system → core, via muOS's own auto-assign (`resolveMuosSystem`),
 *      so a plain folder name gets a working emulator with no on-device fiddling;
 *   2. basename → artwork, which muOS matches **case-sensitively**, so every media
 *      file is renamed to the ROM's exact basename on the way out (§18.1);
 *   3. the gamelist's two useful surfaces — `<desc>` and `<name>` — into the
 *      `text/` files and `name/*.json` maps muOS actually reads (§18.4).
 *
 * Nothing here filters the user's scope: an unrecognised system is exported as a
 * plain folder and *flagged* in the preflight, never dropped (§18.2, step 3).
 */

// --- Fixed muOS locations (§18.1, §18.13) -----------------------------------

/** The one content folder muOS looks for on each mount; everything below is free. */
const MUOS_ROMS_DIRECTORY = 'ROMS';
const MUOS_CATALOGUE_DIRECTORY = 'MUOS/info/catalogue';
const MUOS_NAME_DIRECTORY = 'MUOS/info/name';
const MUOS_COLLECTION_DIRECTORY = 'MUOS/info/collection';
const MUOS_BIOS_DIRECTORY = 'MUOS/bios';
/** The catalogue that holds folder-level labels and descriptions (§18.4). */
const MUOS_FOLDER_CATALOGUE = 'Folder';
const FAVOURITES_COLLECTION = 'Favourites';

// --- Options (§18.3–§18.6, §18.12) ------------------------------------------

/** The artwork sets muOS reads, each fed from a fallback chain of ES-DE media (§18.3). */
export type MuosArtwork = 'box' | 'preview' | 'splash' | 'grid' | 'video';

/** Which SD slot the card will be mounted in — decides the collection's paths (§18.5). */
export type MuosSdSlot = 'sd1' | 'sd2';

export interface MuosExportOptions {
  /** Which artwork sets to copy; defaults to `box` + `preview` (§18.3). */
  readonly artwork?: readonly MuosArtwork[];
  /** Write `<desc>` → `text/<basename>.txt`. Default on. */
  readonly descriptions?: boolean;
  /** Write `<name>` → `name/<folder>.json` and the folder labels. Default on. */
  readonly displayNames?: boolean;
  /** Write the `favorite` games into a muOS `Favourites` collection. Default off (§18.5). */
  readonly favourites?: boolean;
  /**
   * Also write each custom collection (§22.7, task 25.3) as its own muOS
   * collection — the same `.cfg` document as favourites, under the collection's
   * own name. Native, because a muOS collection is exactly this and nothing
   * more; on ES-DE a collection only scopes what is exported (Q2).
   */
  readonly customCollections?: boolean;
  /** Which slot the card mounts in — only matters with `favourites`. Default SD1. */
  readonly sdSlot?: MuosSdSlot;
  /**
   * §22.9 (task 26.1): downscale artwork for the device's panel. A ceiling
   * only — an image already smaller than its target is copied untouched.
   */
  readonly downscaleArtwork?: boolean;
  /**
   * Which panel the downscale fits — the targets are only meaningful against a
   * screen size, and muOS spans 640×480 to 720p. Defaults to the smaller one.
   */
  readonly artworkPanel?: MuosPanel;
  /**
   * §22.10 (task 26.2): write a `.m3u` for each multi-disc game and move its
   * discs into a folder the device does not browse, so a two-disc game shows as
   * one entry. Opt-in, muOS only, and a group of one is never touched.
   */
  readonly multiDiscPlaylists?: boolean;
  /** Carry the BIOS the exported systems need to `MUOS/bios/` (§18.6). */
  readonly includeBios?: boolean;
  /** Also carry bad/unknown BIOS files — the explicit override (§10.7). */
  readonly includeUnidentifiedBios?: boolean;
}

export const DEFAULT_MUOS_ARTWORK: readonly MuosArtwork[] = ['box', 'preview'];

/** The on-device mount point for each SD slot (§18.5). */
const SLOT_MOUNT: Readonly<Record<MuosSdSlot, string>> = {
  sd1: '/mnt/mmc',
  sd2: '/mnt/sdcard',
};

/**
 * The source media that feeds each muOS artwork set, first present one winning
 * (§18.3). `text` and the folder labels are handled separately — they come from
 * the gamelist, not from a media file.
 */
const ARTWORK_CHAINS: Readonly<Record<MuosArtwork, readonly MediaType[]>> = {
  box: ['covers', '3dboxes', 'miximages', 'titlescreens'],
  preview: ['miximages', 'screenshots', 'titlescreens'],
  splash: ['screenshots', 'fanart', 'titlescreens'],
  grid: ['covers', 'miximages'],
  video: ['videos'],
};

// --- The system override map (§18.2, step 2; task 16.3) ---------------------

/**
 * The handful of ES-DE keys muOS spells differently or does not alias. Kept
 * **separate from the generated table** (`muos-systems.ts`) on purpose, so
 * regenerating that table from a new muOS release never clobbers these — they are
 * a property of *our* system names, not of muOS's (§18.2). A key here is renamed
 * to the muOS alias and its games merge into that folder.
 */
const MUOS_OVERRIDES: Readonly<Record<string, string>> = {
  zxspectrum: 'zxs',
  mame: 'arcade',
  fbneo: 'arcade',
  amiga600: 'amiga',
  amiga1200: 'amiga',
  amigacd32: 'amiga',
};

/** How one ES-DE system resolves onto muOS (§18.2, the three steps). */
export interface ResolvedMuosSystem {
  /** The ES-DE folder key as scanned, e.g. `megadrive`. */
  readonly esdeKey: string;
  /** The folder written under `ROMS/`, e.g. `megadrive`, or `arcade` after a rename. */
  readonly folder: string;
  /** The muOS system, or `undefined` when the bundled index has no entry (step 3). */
  readonly system?: MuosSystem;
  /** Set when a step-2 override renamed the folder (`mame` → `arcade`). */
  readonly renamedFrom?: string;
}

/**
 * Resolves one ES-DE system key the way the device would (§18.2):
 *  1. muOS already aliases the key → keep the folder as-is;
 *  2. an override renames it to a muOS alias → rename and merge;
 *  3. muOS knows no system → export as a plain folder, unresolved (flagged later).
 */
export function resolveExportSystem(esdeKey: string): ResolvedMuosSystem {
  const direct = resolveMuosSystem(esdeKey);
  if (direct !== undefined) {
    return { esdeKey, folder: esdeKey, system: direct };
  }
  const override = MUOS_OVERRIDES[esdeKey.toLowerCase()];
  if (override !== undefined) {
    return { esdeKey, folder: override, system: resolveMuosSystem(override), renamedFrom: esdeKey };
  }
  return { esdeKey, folder: esdeKey };
}

// --- The preflight report (§18.9, task 16.10) -------------------------------

export interface MuosSystemReport {
  readonly esdeKey: string;
  readonly folder: string;
  /** The catalogue artwork resolves to, or `undefined` when unsupported. */
  readonly catalogue?: string;
  /** The core muOS auto-assigns, `mu-` prefix stripped for reading. */
  readonly core?: string;
  readonly games: number;
  /** True when muOS's bundled index resolved a system for the folder. */
  readonly supported: boolean;
  /** Set when a step-2 override renamed the folder. */
  readonly renamedFrom?: string;
  /** Other ES-DE keys that share this folder (a merge, §18.2). */
  readonly mergedFrom?: readonly string[];
  /** muOS's expected BIOS for this system, cross-checked against the inventory (§18.6). */
  readonly bios?: readonly MuosBiosCheck[];
}

/** One muOS-expected BIOS file and whether the library's inventory has its MD5 (§18.6). */
export interface MuosBiosCheck extends MuosBios {
  readonly present: boolean;
}

/** A destination two source files both claim — reported, never silently overwritten (§18.2). */
export interface MuosCollision {
  readonly path: string;
  readonly sources: readonly string[];
}

/**
 * A multi-disc set the `.m3u` option (§22.10) left as separate entries. Its
 * discs are exported exactly as they would be with the option off — nothing is
 * dropped or half-grouped — and the reason is said here instead.
 */
export interface MuosUngroupedDiscSet {
  /** The playlist the set would have had, e.g. `ROMS/psx/Final Fantasy VII.m3u`. */
  readonly path: string;
  readonly reason: MuosUngroupedReason;
  /** The ROMs left where they are. */
  readonly sources: readonly string[];
}

/**
 * - `existing-playlist`: the library has its own `.m3u` for this title, which
 *   names the discs where they are — moving them would break it.
 * - `ambiguous-discs`: two discs claim one place (two formats, or two releases
 *   whose tags do not tell them apart), so no order is right.
 * - `illegal-name`: the playlist's own name is one the card cannot store (§18.7).
 * - `collision`: something else already claims the playlist's path (see `collisions`).
 */
export type MuosUngroupedReason =
  'existing-playlist' | 'ambiguous-discs' | 'illegal-name' | 'collision';

export interface MuosCollectionInfo {
  readonly name: string;
  readonly mount: string;
  readonly games: number;
  readonly samplePath?: string;
}

export interface MuosPreflight {
  readonly systems: readonly MuosSystemReport[];
  readonly collisions: readonly MuosCollision[];
  /** Games with no source for the `box` set — they list but show no art (§18.9). */
  readonly gamesWithoutBox: number;
  /** Videos skipped for not being `.mp4` (§18.3). */
  readonly skippedVideos: number;
  /** ROM basenames skipped for holding a FAT32-illegal character (§18.7). */
  readonly illegalNames: readonly string[];
  /** Multi-disc sets the `.m3u` option left as separate discs, and why (§22.10). */
  readonly ungroupedDiscSets: readonly MuosUngroupedDiscSet[];
  /** Present when the favourites collection is on — its mount and a sample path (§18.5). */
  readonly collection?: MuosCollectionInfo;
  /** `name/folder.json` only shows with the device's *Friendly Folder Names* on (§18.4). */
  readonly friendlyFolderNames: boolean;
}

// --- The planner (§18.11) ----------------------------------------------------

/** Characters (and trailing dot/space) FAT32/exFAT cannot store in a name (§18.7). */
const FAT32_ILLEGAL = /[<>:"/\\|?*]|[. ]$/;

/**
 * A collection name as a folder on the card (§22.7 over §18.7).
 *
 * Unlike a ROM basename — which is *skipped* when FAT32 cannot store it, because
 * renaming somebody's file is not this app's business — a collection name is the
 * app's own label, so it is sanitised rather than dropped: the games in it
 * matter more than the punctuation in its name.
 */
function sanitiseMuosName(name: string): string {
  return name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/[. ]+$/, '')
    .trim();
}

interface FolderGroup {
  readonly resolved: ResolvedMuosSystem;
  readonly systemEntry?: SystemEntry;
  readonly esdeKeys: string[];
  readonly games: IndexedGame[];
}

/** A ROM offered to the multi-disc grouping, carried back out with its group. */
interface DiscGame {
  readonly basename: string;
  readonly fileName: string;
  readonly game: IndexedGame;
}

/**
 * One entry the device lists — a game on its own, or (§22.10) a multi-disc set
 * whose entry is its `.m3u`. Every side file is keyed to an entry, never to a
 * file: the playlist is what the user sees, so it is what gets the art, the
 * description, the name and the collection slot, once.
 */
interface MuosEntry {
  /** The basename muOS joins on: the ROM's, or the playlist's. */
  readonly basename: string;
  /** The file the device lists, under `ROMS/<folder>/`. */
  readonly fileName: string;
  /** The games behind it, the one whose data wins first; a set's discs before their tracks. */
  readonly members: readonly IndexedGame[];
  /** Set for a multi-disc set. */
  readonly discGroup?: DiscGroup<DiscGame>;
}

export function planMuosExport(
  index: LibraryIndex,
  scope: ExportScope,
  options: MuosExportOptions = {},
): ExportPlan {
  const artwork = new Set(options.artwork ?? DEFAULT_MUOS_ARTWORK);
  const artworkTargets = artworkTargetsFor(options.artworkPanel);
  const withDescriptions = options.descriptions !== false;
  const withDisplayNames = options.displayNames !== false;
  const withFavourites = options.favourites === true;
  const mount = SLOT_MOUNT[options.sdSlot ?? 'sd1'];

  const games = resolveExportGames(index, scope);
  const systemEntries = new Map(index.systems.map((system) => [system.key, system]));

  // Group games by the muOS folder they will land in, so a step-2 rename or a
  // shared muOS system genuinely merges (mame + fbneo → arcade). Insertion order
  // follows the index's display order, so the plan and preflight are stable.
  const groups = new Map<string, FolderGroup>();
  const orderedEsdeKeys: string[] = [];
  for (const game of games) {
    const resolved = resolveExportSystem(game.system);
    const folderKey = resolved.folder.toLowerCase();
    let group = groups.get(folderKey);
    if (group === undefined) {
      group = {
        resolved,
        systemEntry: systemEntries.get(game.system),
        esdeKeys: [],
        games: [],
      };
      groups.set(folderKey, group);
    }
    if (!group.esdeKeys.includes(game.system)) {
      group.esdeKeys.push(game.system);
      orderedEsdeKeys.push(game.system);
    }
    group.games.push(game);
  }

  const files: ExportFile[] = [];
  const documents: ExportDocument[] = [];
  let romBytes = 0;
  let gamesWithoutBox = 0;
  let skippedVideos = 0;
  const illegalNames: string[] = [];
  // Keyed by the lower-cased destination (FAT32 is case-insensitive), but the
  // original-case path is kept for the report so it reads like the file it names.
  const collisions = new Map<string, { path: string; sources: Set<string> }>();
  // lower-cased dest path → who claimed it, and what it holds
  const claimed = new Map<string, { source: string; identity: string }>();
  const ungroupedDiscSets: MuosUngroupedDiscSet[] = [];
  let placedGames = 0;

  // Description/name/collection accumulators, grouped by catalogue and folder so
  // merged systems share one catalogue and one `name/<folder>.json` (§18.4).
  const nameByFolder = new Map<string, Record<string, string>>();
  const collectionEntries: { path: string; content: string }[] = [];
  let favouriteCount = 0;
  let collectionSample: string | undefined;

  /**
   * Claims a destination. A second claim with the same `identity` — the same
   * source file, or the same text — is a `duplicate`: one write serves both, so
   * it is no collision (a `Game.cue` and `Game.bin` share their cover). Anything
   * else already there is a `collision`, recorded for the preflight.
   */
  const claim = (
    destination: string,
    source: string,
    identity: string = source,
  ): 'claimed' | 'duplicate' | 'collision' => {
    const key = destination.toLowerCase();
    const existing = claimed.get(key);
    if (existing !== undefined) {
      if (existing.identity === identity) {
        return 'duplicate';
      }
      const entry = collisions.get(key) ?? {
        path: destination,
        sources: new Set<string>([existing.source]),
      };
      entry.sources.add(source);
      collisions.set(key, entry);
      return 'collision';
    }
    claimed.set(key, { source, identity });
    return 'claimed';
  };

  for (const folderKey of [...groups.keys()]) {
    const group = groups.get(folderKey)!;
    const { resolved } = group;
    const catalogue = resolved.system?.catalogue || undefined;
    const romFolder = posix(MUOS_ROMS_DIRECTORY, resolved.folder);

    // A FAT32-illegal name would be rejected by the card mid-copy, so skip the
    // whole game here rather than write a file that cannot land (§18.7).
    const exportable: IndexedGame[] = [];
    for (const game of group.games) {
      const romFileName = fileNameOf(game.romPath);
      if (FAT32_ILLEGAL.test(game.basename) || FAT32_ILLEGAL.test(romFileName)) {
        illegalNames.push(romFileName);
      } else {
        exportable.push(game);
      }
    }

    // §22.10 (task 26.2): which games in this folder are discs of one game, and
    // so land inside the folder muOS does not browse, with the `.m3u` beside it
    // as the single entry the device shows. A game in no group — which is every
    // game unless the option is on — is untouched.
    const discOf = new Map<IndexedGame, DiscGroup<DiscGame>>();
    if (options.multiDiscPlaylists === true) {
      const discPlan = planDiscGroups(
        exportable.map((game) => ({
          basename: game.basename,
          fileName: fileNameOf(game.romPath),
          game,
        })),
      );
      for (const set of discPlan.ungrouped) {
        ungroupedDiscSets.push({
          path: posix(romFolder, set.playlistFileName),
          reason: 'ambiguous-discs',
          sources: set.files.map((disc) => disc.game.romPath),
        });
      }
      const userPlaylists = playlistTitlesIn(index, group.esdeKeys);
      for (const discGroup of discPlan.groups) {
        const path = posix(romFolder, discGroup.playlistFileName);
        // In this order, so a path is only ever claimed for a set that will be
        // written. The user's own `.m3u` names the discs where they are, and
        // moving them would break it: the library's choice wins over the option.
        let reason: MuosUngroupedReason | undefined;
        if (userPlaylists.has(discGroup.title.toLowerCase())) {
          reason = 'existing-playlist';
        } else if (FAT32_ILLEGAL.test(discGroup.basename)) {
          reason = 'illegal-name';
        } else if (claim(path, `${discGroup.discs[0]!.game.romPath}#m3u`) !== 'claimed') {
          reason = 'collision';
        }
        if (reason !== undefined) {
          ungroupedDiscSets.push({
            path,
            reason,
            sources: discGroup.files.map((disc) => disc.game.romPath),
          });
          continue;
        }
        documents.push({ kind: 'static', path, content: discGroup.playlist });
        for (const disc of discGroup.files) {
          discOf.set(disc.game, discGroup);
        }
      }
    }

    // Every ROM first, so the side files below only ever describe a game that
    // is on the card. A ROM that lost its destination (a merge, §18.2) is a
    // reported collision and gets no name, art, text or collection entry: they
    // would be keyed to the winner's file and describe the wrong game.
    const placed = new Set<IndexedGame>();
    for (const game of exportable) {
      const romFileName = fileNameOf(game.romPath);
      const romDestination = discOf.has(game)
        ? posix(romFolder, MUOS_DISC_DIRECTORY, romFileName)
        : posix(romFolder, romFileName);
      if (claim(romDestination, game.romPath) === 'claimed') {
        files.push({
          from: game.romPath,
          path: romDestination,
          role: 'rom',
          system: game.system,
          bytes: game.romSize,
        });
        romBytes += game.romSize;
        placed.add(game);
        placedGames++;
      }
    }

    for (const entry of entriesOf(exportable, placed, discOf)) {
      // Artwork — each set from its own fallback chain, renamed to the entry's
      // exact basename (§18.1), and only when the system has a catalogue. For a
      // multi-disc set that is the playlist's basename, not disc 1's (§22.10).
      if (catalogue !== undefined) {
        let hasBox = false;
        for (const set of artwork) {
          const picked = pickEntryArtwork(entry, set);
          if (picked === undefined) {
            continue;
          }
          const { game, source, type } = picked;
          if (set === 'video' && extensionOf(source) !== '.mp4') {
            skippedVideos++;
            continue;
          }
          const destination = posix(
            MUOS_CATALOGUE_DIRECTORY,
            catalogue,
            set,
            `${entry.basename}${extensionOf(source)}`,
          );
          const outcome = claim(destination, source);
          if (outcome === 'claimed') {
            // §22.9: a ceiling, not a size — the executor decodes the image and
            // leaves anything already smaller exactly as it is.
            const maxEdge =
              options.downscaleArtwork === true && set !== 'video'
                ? artworkTargets[set]
                : undefined;
            files.push({
              from: source,
              path: destination,
              role: 'media',
              system: game.system,
              mediaType: type,
              ...(maxEdge === undefined || maxEdge <= 0 ? {} : { maxEdge }),
            });
          }
          if (set === 'box' && outcome !== 'collision') {
            hasBox = true;
          }
        }
        if (artwork.has('box') && !hasBox) {
          gamesWithoutBox++;
        }

        // Description → catalogue/<Catalogue>/text/<basename>.txt (§18.4).
        const described = entry.members.find((member) => member.metadata.desc);
        const desc = described?.metadata.desc;
        if (withDescriptions && described !== undefined && desc) {
          const destination = posix(
            MUOS_CATALOGUE_DIRECTORY,
            catalogue,
            'text',
            `${entry.basename}.txt`,
          );
          if (claim(destination, `${described.romPath}#desc`, `desc:${desc}`) === 'claimed') {
            documents.push({ kind: 'static', path: destination, content: desc });
          }
        }
      }

      // Display name → name/<folder>.json, keyed by lowercased basename, written
      // only when it differs from the filename so the file stays honest (§18.4).
      const displayName = displayNameOf(entry);
      if (withDisplayNames && displayName !== undefined && displayName !== entry.basename) {
        const map = nameByFolder.get(resolved.folder) ?? {};
        map[entry.basename.toLowerCase()] = displayName;
        nameByFolder.set(resolved.folder, map);
      }

      // Favourites collection (§18.5) — one .cfg per flagged entry, its name
      // hashed from the absolute on-device path so a device-side re-add dedupes.
      // A custom collection (§22.7, task 25.3) is the same document under its
      // own name, which is the whole reason it can export natively here. For a
      // multi-disc set the path is the `.m3u`'s — disc 1 lives in the folder
      // muOS does not browse, so a `.cfg` naming it could not be launched — and
      // the set is one favourite if any of its discs is.
      const custom =
        options.customCollections === true
          ? normaliseCollections(
              entry.members.flatMap((member) => member.metadata.collections ?? []),
            )
          : [];
      const isFavourite =
        withFavourites && entry.members.some((member) => member.metadata.favorite === true);
      if (isFavourite || custom.length > 0) {
        const onDevicePath = `${mount}/${MUOS_ROMS_DIRECTORY}/${resolved.folder}/${entry.fileName}`;
        const hash = fnv1a32Hex(onDevicePath);
        const content = `${onDevicePath}\n${resolved.folder}\n${displayName ?? entry.basename}`;
        // A collection name becomes a folder on the card, so it is sanitised the
        // way §18.7 sanitises every muOS path.
        const names = [
          ...(isFavourite ? [FAVOURITES_COLLECTION] : []),
          ...custom.map((name) => sanitiseMuosName(name)).filter((name) => name !== ''),
        ];
        for (const collection of names) {
          const entryPath = posix(
            MUOS_COLLECTION_DIRECTORY,
            collection,
            `${entry.basename}-${hash}.cfg`,
          );
          // Two names that sanitise alike are one folder, so one entry — whatever
          // their case, since the card's filesystem does not tell them apart.
          if (!collectionEntries.some((existing) => samePath(existing.path, entryPath))) {
            collectionEntries.push({ path: entryPath, content });
          }
        }
        if (isFavourite) {
          favouriteCount++;
        }
        collectionSample ??= onDevicePath;
      }
    }
  }

  // --- Generated JSON and folder-label documents (§18.4) --------------------

  // name/<folder>.json — merged into whatever the card holds, so on-device edits
  // survive; the pure merge lives in `mergeNameJson`, the executor only reads.
  for (const [folder, entries] of [...nameByFolder.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (Object.keys(entries).length > 0) {
      documents.push({
        kind: 'json-merge',
        path: posix(MUOS_NAME_DIRECTORY, `${folder}.json`),
        entries,
      });
    }
  }

  if (withDisplayNames) {
    // folder.json — the readable label for each short folder name, plus the same
    // label as a folder-catalogue description (§18.4).
    const folderLabels: Record<string, string> = {};
    for (const folderKey of [...groups.keys()]) {
      const group = groups.get(folderKey)!;
      const folder = group.resolved.folder;
      const label = folderLabelFor(group);
      folderLabels[folder.toLowerCase()] = label;
      documents.push({
        kind: 'static',
        path: posix(MUOS_CATALOGUE_DIRECTORY, MUOS_FOLDER_CATALOGUE, 'text', `${folder}.txt`),
        content: label,
      });
    }
    if (Object.keys(folderLabels).length > 0) {
      documents.push({
        kind: 'json-merge',
        path: posix(MUOS_NAME_DIRECTORY, 'folder.json'),
        entries: folderLabels,
      });
    }
  }

  // Collection .cfg files, sorted for a deterministic plan.
  for (const entry of collectionEntries.sort((a, b) => a.path.localeCompare(b.path))) {
    documents.push({ kind: 'static', path: entry.path, content: entry.content });
  }

  // --- BIOS (§18.6) — the app's own §10.7 identification, into MUOS/bios/ ----
  const exportedSystems = new Set(orderedEsdeKeys.map((key) => key.toLowerCase()));
  const biosFiles = options.includeBios
    ? planBiosFiles(index, exportedSystems, scope.kind === 'library', options, MUOS_BIOS_DIRECTORY)
    : [];
  files.push(...biosFiles);

  const preflight = buildPreflight(index, groups, {
    collisions,
    gamesWithoutBox,
    skippedVideos,
    illegalNames,
    ungroupedDiscSets,
    withDisplayNames,
    collection: withFavourites
      ? { name: FAVOURITES_COLLECTION, mount, games: favouriteCount, samplePath: collectionSample }
      : undefined,
  });

  return {
    format: 'muos',
    // The games actually placed: an illegal name is skipped (§18.7) and a ROM
    // that lost its destination to another is a collision, not an export.
    games: placedGames,
    systems: orderedEsdeKeys,
    files,
    documents,
    biosFiles: biosFiles.length,
    romBytes,
    muos: preflight,
  };
}

// --- Helpers -----------------------------------------------------------------

/**
 * The entries a folder's placed games make, in the games' order: each game on
 * its own, except a multi-disc set's files, which are one entry — the `.m3u` —
 * where its first file stood.
 */
function entriesOf(
  games: readonly IndexedGame[],
  placed: ReadonlySet<IndexedGame>,
  discOf: ReadonlyMap<IndexedGame, DiscGroup<DiscGame>>,
): MuosEntry[] {
  const entries: MuosEntry[] = [];
  const seen = new Set<DiscGroup<DiscGame>>();
  for (const game of games) {
    if (!placed.has(game)) {
      continue;
    }
    const discGroup = discOf.get(game);
    if (discGroup === undefined) {
      entries.push({
        basename: game.basename,
        fileName: fileNameOf(game.romPath),
        members: [game],
      });
    } else if (!seen.has(discGroup)) {
      seen.add(discGroup);
      const discs = discGroup.discs.map((disc) => disc.game);
      const tracks = discGroup.files
        .map((file) => file.game)
        .filter((member) => !discs.includes(member));
      entries.push({
        basename: discGroup.basename,
        fileName: discGroup.playlistFileName,
        members: [...discs, ...tracks].filter((member) => placed.has(member)),
        discGroup,
      });
    }
  }
  return entries;
}

/**
 * The first present source in an artwork set's fallback chain (§18.3). For a
 * multi-disc set the chain is walked across every disc before falling back, so
 * disc 2's cover beats disc 1's title screen.
 */
function pickEntryArtwork(
  entry: MuosEntry,
  set: MuosArtwork,
): { game: IndexedGame; source: string; type: MediaType } | undefined {
  for (const type of ARTWORK_CHAINS[set]) {
    for (const game of entry.members) {
      const source = game.media[type];
      if (source !== undefined) {
        return { game, source, type };
      }
    }
  }
  return undefined;
}

/**
 * The name the device shows for an entry (§18.4), or `undefined` when the
 * gamelist has none. A multi-disc set takes its first named disc's, with the
 * disc marker taken out — the entry is the whole game, not disc 1.
 */
function displayNameOf(entry: MuosEntry): string | undefined {
  for (const game of entry.members) {
    const name = game.metadata.name?.trim();
    if (name) {
      const shown = entry.discGroup === undefined ? name : withoutDiscMarkers(name);
      return shown === '' ? undefined : shown;
    }
  }
  return undefined;
}

/**
 * The titles the library's own `.m3u` files already gather in a folder's
 * systems (§22.10). The whole library's, not just the scope's: a playlist left
 * out of this export may be on the card from the last one, naming discs a
 * regrouping would move.
 */
function playlistTitlesIn(index: LibraryIndex, systems: readonly string[]): Set<string> {
  const titles = new Set<string>();
  for (const system of systems) {
    for (const game of index.games[system] ?? []) {
      if (extensionOf(game.romPath) === '.m3u') {
        titles.add(titleOf(game.basename).toLowerCase());
      }
    }
  }
  return titles;
}

/** The readable folder label: the system's full name, else the muOS name, else the folder. */
function folderLabelFor(group: FolderGroup): string {
  return (
    group.systemEntry?.displayName?.trim() || group.resolved.system?.system || group.resolved.folder
  );
}

interface PreflightInputs {
  readonly collisions: ReadonlyMap<string, { path: string; sources: ReadonlySet<string> }>;
  readonly gamesWithoutBox: number;
  readonly skippedVideos: number;
  readonly illegalNames: readonly string[];
  readonly ungroupedDiscSets: readonly MuosUngroupedDiscSet[];
  readonly withDisplayNames: boolean;
  readonly collection?: MuosCollectionInfo;
}

function buildPreflight(
  index: LibraryIndex,
  groups: ReadonlyMap<string, FolderGroup>,
  inputs: PreflightInputs,
): MuosPreflight {
  const inventoryMd5 = new Set(
    (index.bios?.files ?? [])
      .map((file) => file.md5?.toLowerCase())
      .filter((md5): md5 is string => md5 !== undefined && md5 !== ''),
  );

  const systems: MuosSystemReport[] = [];
  for (const group of groups.values()) {
    const { resolved } = group;
    const bios = resolved.system?.bios.map((entry) => ({
      ...entry,
      present: inventoryMd5.has(entry.md5.toLowerCase()),
    }));
    systems.push({
      esdeKey: resolved.esdeKey,
      folder: resolved.folder,
      catalogue: resolved.system?.catalogue || undefined,
      core: resolved.system ? resolved.system.defaultCore.replace(/^mu-/, '') : undefined,
      games: group.games.length,
      supported: resolved.system !== undefined,
      renamedFrom: resolved.renamedFrom,
      mergedFrom: group.esdeKeys.length > 1 ? [...group.esdeKeys] : undefined,
      bios: bios !== undefined && bios.length > 0 ? bios : undefined,
    });
  }

  const collisions: MuosCollision[] = [...inputs.collisions.values()]
    .map((entry) => ({ path: entry.path, sources: [...entry.sources] }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    systems,
    collisions,
    gamesWithoutBox: inputs.gamesWithoutBox,
    skippedVideos: inputs.skippedVideos,
    illegalNames: [...inputs.illegalNames],
    ungroupedDiscSets: [...inputs.ungroupedDiscSets],
    collection: inputs.collection,
    friendlyFolderNames: inputs.withDisplayNames,
  };
}

/**
 * Merges a flat `{key: name}` object into whatever the target file already holds,
 * so names typed on the device — or written by a previous export — survive
 * (§18.4). A key present on both sides is taken from the export only when
 * `overwrite` is on. A corrupt or non-object target is replaced by the export's
 * own entries rather than failing. Pure, so it is tested here; only the *read* of
 * the target file belongs to the executor.
 */
export function mergeNameJson(
  existingText: string | undefined,
  entries: Readonly<Record<string, string>>,
  overwrite: boolean,
): string {
  const merged: Record<string, string> = {};
  if (existingText !== undefined && existingText.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existingText);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string') {
            merged[key] = value;
          }
        }
      }
    } catch {
      // A hand-mangled target is not worth failing an export over; the new
      // entries below stand in for it.
    }
  }
  for (const [key, value] of Object.entries(entries)) {
    if (overwrite || !(key in merged)) {
      merged[key] = value;
    }
  }
  const ordered: Record<string, string> = {};
  for (const key of Object.keys(merged).sort()) {
    ordered[key] = merged[key];
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * FNV-1a 32-bit over the UTF-8 bytes of a string, as `%08X` — muOS's own
 * `fnv_hash_str` (`common/content.c`), used to name a collection entry from the
 * absolute on-device path (§18.5). Hashing the bytes (not the code units) matches
 * the device for accented filenames too.
 */
export function fnv1a32Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0');
}
