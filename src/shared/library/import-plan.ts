import type { ArchiveListing } from '../archive/archive-listing';
import type { LibraryIndex } from './library-index';
import type { SystemEntry } from './model';
import { compareNames, directoryOf, extensionOf, fileNameOf, pathKey, stemOf } from './paths';
import { describeSystem, FALLBACK_SYSTEMS } from './system-table';

/**
 * Planning a ROM import (§8.5, tasks 14.3–14.4).
 *
 * The constructive twin of `file-ops.ts`: everything that decides *what* an
 * import does — which `Roms/<system>/` each file lands in, how an archive's
 * entries split into games (or stay together as a disc set), which names
 * collide and which bytes are already present — is here, pure and Node-free, so
 * it is unit-tested and so the renderer previews the very plan the main process
 * runs (§8.5.6).
 *
 * The plan does not touch the filesystem, list an archive, or hash a file. The
 * main process peeks each archive first (`electron/archive`), hands the listings
 * in, and later extracts/copies/moves the bytes (`import-store.ts`); this file
 * only turns the peeked inputs into a plan. No scraping happens at import — a new
 * game is `unscraped` and its metadata/art come later (§7, §8.1).
 */

export type CollisionMode = 'skip' | 'rename' | 'overwrite';

/** Why an archive could not be turned into games — reported, never half-imported (§8.5.2). */
export type ImportSourceError =
  'encrypted' | 'unreadable' | 'nested' | 'split' | 'empty' | 'unsafe';

/**
 * One thing the user pointed at, normalised by the main process: a bare ROM
 * file, or an archive whose contents have already been listed (peeked).
 */
export interface ImportSource {
  /** Absolute path of the file/archive on disk. */
  readonly path: string;
  /** Lower-cased extension of `path`, including the dot. */
  readonly extension: string;
  /** Size of a bare file, when known (for the preview estimate). */
  readonly size?: number;
  /** The listed contents of an archive; absent for a bare file. */
  readonly archive?: ArchiveListing;
  /** Set when the archive could not be read or is out of scope (§8.5.2). */
  readonly error?: ImportSourceError;
}

/** A per-source decision the user made in the preview — a target system, a collision rule. */
export interface ImportOverride {
  readonly path: string;
  /** The system key to import into, overriding auto-resolution. */
  readonly system?: string;
  readonly collision?: CollisionMode;
}

export interface PlanImportInput {
  readonly index: LibraryIndex;
  readonly sources: readonly ImportSource[];
  readonly overrides?: readonly ImportOverride[];
  /** Applied to every item without its own override; default `skip` (§8.5.4). */
  readonly defaultCollision?: CollisionMode;
}

export type ImportStatus =
  'ready' | 'skip-duplicate' | 'skip-collision' | 'needs-system' | 'unsupported' | 'failed';

/** How a resulting game's bytes are produced. */
export type ImportKind = 'file' | 'extract' | 'verbatim';

/** One file to place under `Roms/<system>/` for a game. */
export interface ImportPlanFile {
  readonly role: 'rom' | 'sidecar';
  /** Absolute source path — a bare file or a verbatim-copied archive. */
  readonly sourcePath?: string;
  /** Entry name within the archive to extract — for an `extract` game. */
  readonly entryName?: string;
  /** The file name it lands under in the system folder. */
  readonly destFileName: string;
  readonly size?: number;
  readonly crc32?: string;
}

/** One resulting game (or one skipped/failed thing) in the plan. */
export interface ImportItem {
  /** Stable identity for the UI: source path plus the game's index within it. */
  readonly id: string;
  readonly sourcePath: string;
  readonly sourceIndex: number;
  readonly kind: ImportKind;
  readonly status: ImportStatus;
  /** Target system key; absent while a system is still needed, or on failure. */
  readonly system?: string;
  readonly systemDisplayName?: string;
  /** True when the target system has no `Roms/` folder yet — import creates it. */
  readonly isNewSystem: boolean;
  /** The game's basename — the join key and the ROM's stem (§2.2). */
  readonly basename: string;
  /** The ROM file name it lands under, after any collision rename. */
  readonly destFileName: string;
  readonly files: readonly ImportPlanFile[];
  readonly collision: CollisionMode;
  /** Systems to offer first for a `needs-system` item — likeliest match first. */
  readonly candidates: readonly string[];
  /** A human explanation of any non-ready status. */
  readonly detail?: string;
  /** Total bytes of this game's files, when known. */
  readonly bytes?: number;
  /** The primary ROM's CRC-32, when the archive listing recorded it (§7.9). */
  readonly crc32?: string;
}

export interface ImportPlanSystem {
  readonly system: string;
  readonly displayName: string;
  readonly isNew: boolean;
  /** How many ready games land here. */
  readonly games: number;
}

export interface ImportPlanSummary {
  readonly ready: number;
  readonly duplicates: number;
  readonly collisions: number;
  readonly needSystem: number;
  readonly unsupported: number;
  readonly failed: number;
  /** Sum of the ready games' known bytes — a preview estimate. */
  readonly bytes: number;
}

export interface ImportPlan {
  readonly items: readonly ImportItem[];
  readonly systems: readonly ImportPlanSystem[];
  readonly summary: ImportPlanSummary;
}

/** A system the user can pick as an import target — every library and known system. */
export interface ImportSystemOption {
  readonly key: string;
  readonly displayName: string;
  readonly inLibrary: boolean;
  /** True for `mame`/`neogeo`/… where the archive is the ROM (§8.5.2). */
  readonly archiveNative: boolean;
}

const ARCHIVE_EXTENSIONS: ReadonlySet<string> = new Set(['.zip', '.7z', '.rar']);

/** Disc-set sheets / playlists — the primary of a set that keeps its tracks together (§8.5.3). */
const SHEET_EXTENSIONS: ReadonlySet<string> = new Set(['.cue', '.gdi', '.ccd', '.m3u']);

/**
 * Extensions shared by so many systems that import must ask rather than guess
 * (§8.5.1) — disc images, raw dumps, and the sheets above. The library context
 * still narrows them (one matching system auto-resolves); only a genuine tie asks.
 */
const MULTI_SYSTEM_EXTENSIONS: ReadonlySet<string> = new Set([
  '.bin',
  '.iso',
  '.img',
  '.chd',
  '.cue',
  '.gdi',
  '.ccd',
  '.mdf',
  '.mds',
  '.m3u',
  '.cso',
  '.pbp',
  '.ecm',
  '.rom',
  '.cdi',
  '.sub',
  '.raw',
]);

/** What a sheet's tracks come as. Several are ROM extensions of cartridge systems too. */
const DISC_DATA_EXTENSIONS: ReadonlySet<string> = new Set([
  '.bin',
  '.img',
  '.iso',
  '.raw',
  '.sub',
  '.mdf',
  '.ecm',
  '.wav',
  '.mp3',
  '.ogg',
  '.flac',
  '.ape',
]);

/** Artwork, manuals and cheats packed beside a disc: nobody's track, whatever they are called. */
const COMPANION_EXTENSIONS: ReadonlySet<string> = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.bmp',
  '.pdf',
  '.htm',
  '.html',
  '.md',
  '.rtf',
  '.doc',
  '.docx',
  '.cht',
]);

/** Files that ride inside a ROM archive but are never games (§8.5.2). */
const JUNK_EXTENSIONS: ReadonlySet<string> = new Set([
  '.nfo',
  '.txt',
  '.sfv',
  '.diz',
  '.md5',
  '.sha1',
  '.sha256',
  '.dat',
  '.xml',
  '.url',
  '.ini',
  '.log',
]);

/** Every extension the system table treats as a ROM, minus the archive wrappers. */
const KNOWN_ROM_EXTENSIONS: ReadonlySet<string> = buildKnownRomExtensions();

/** The archive-native system keys from the table — where the `.zip` is the ROM. */
const ARCHIVE_NATIVE_KEYS: ReadonlySet<string> = new Set(
  Object.keys(FALLBACK_SYSTEMS).filter((key) =>
    isArchiveNativeExtensions(FALLBACK_SYSTEMS[key]!.extensions),
  ),
);

/** True for a system whose only "ROM" extensions are archives (§8.5.2). */
export function isArchiveNativeExtensions(extensions: readonly string[]): boolean {
  const roms = extensions.filter((extension) => !ARCHIVE_EXTENSIONS.has(extension.toLowerCase()));
  return roms.length === 0 && extensions.length > 0;
}

/** Every system the user may import into — library systems and every known table system. */
export function importSystemOptions(index: LibraryIndex): ImportSystemOption[] {
  const options = new Map<string, ImportSystemOption>();
  for (const key of Object.keys(FALLBACK_SYSTEMS)) {
    options.set(key.toLowerCase(), {
      key,
      displayName: describeSystem(key).displayName,
      inLibrary: false,
      archiveNative: ARCHIVE_NATIVE_KEYS.has(key.toLowerCase()),
    });
  }
  for (const system of index.systems) {
    options.set(system.key.toLowerCase(), {
      key: system.key,
      displayName: system.displayName,
      inLibrary: true,
      archiveNative: isArchiveNativeExtensions(system.extensions),
    });
  }
  return [...options.values()].sort((a, b) => compareNames(a.displayName, b.displayName));
}

/** Builds the full import plan for a set of peeked sources (tasks 14.3–14.4). */
export function planImport(input: PlanImportInput): ImportPlan {
  const { index } = input;
  const overrides = new Map(
    (input.overrides ?? []).map((override) => [pathLower(override.path), override]),
  );
  const defaultCollision = input.defaultCollision ?? 'skip';

  // What the library already holds, so a re-import is a no-op rather than a heap
  // of `(2)` copies: the ROM names already in each system (collisions) and every
  // known CRC (content duplicates, §8.5.4). Names claimed by earlier items in
  // this same batch join `taken`, so two imports never land on one file.
  const taken = new Map<string, Set<string>>();
  for (const system of index.systems) {
    const names = new Set<string>();
    for (const game of index.games[system.key] ?? []) {
      names.add(fileNameOf(game.romPath).toLowerCase());
    }
    taken.set(system.key.toLowerCase(), names);
  }
  const indexedCrcs = new Set<string>();
  for (const list of Object.values(index.games)) {
    for (const game of list) {
      if (game.hashes?.crc32 !== undefined) {
        indexedCrcs.add(game.hashes.crc32.toLowerCase());
      }
    }
  }

  const items: ImportItem[] = [];
  const bareSources: ImportSource[] = [];
  for (const source of input.sources) {
    // Bare files are held back and grouped across sources below, so a loose
    // `.cue` and its `.bin` in one folder stay a single game (§8.5.3).
    if (source.error === undefined && source.archive === undefined) {
      bareSources.push(source);
      continue;
    }
    const override = overrides.get(pathLower(source.path));
    const collision = override?.collision ?? defaultCollision;
    gamesForSource(source, override).forEach((game, sourceIndex) => {
      items.push(
        finaliseItem(source, game, sourceIndex, index, override, collision, taken, indexedCrcs),
      );
    });
  }

  const bareCounter = new Map<string, number>();
  for (const { source, group } of groupBareSources(bareSources)) {
    const override = overrides.get(pathLower(source.path));
    const collision = override?.collision ?? defaultCollision;
    const sourceIndex = bareCounter.get(pathLower(source.path)) ?? 0;
    bareCounter.set(pathLower(source.path), sourceIndex + 1);
    items.push(
      finaliseItem(source, group, sourceIndex, index, override, collision, taken, indexedCrcs),
    );
  }

  return { items, systems: systemsOf(items, index), summary: summarise(items) };
}

/**
 * Groups bare files across the sources the user chose, by directory, so a loose
 * disc set stays one game (§8.5.3) — the same sheet/track logic archives use.
 * Each resulting game is paired with the source that owns its primary file, so
 * the item still carries an override and a stable id.
 */
function groupBareSources(
  sources: readonly ImportSource[],
): { source: ImportSource; group: GameGroup }[] {
  if (sources.length === 0) {
    return [];
  }
  const byPath = new Map(sources.map((source) => [pathLower(source.path), source]));
  const members: Member[] = sources.map((source) => ({
    name: fileNameOf(source.path),
    stem: stemOf(fileNameOf(source.path)),
    ext: source.extension,
    dir: directoryOf(source.path),
    size: source.size ?? 0,
    path: source.path,
  }));

  return groupMembers(members, (member) => ({ sourcePath: member.path }), 'file').map((group) => {
    const primary = group.files.find((file) => file.role === 'rom') ?? group.files[0];
    const source =
      (primary?.sourcePath !== undefined ? byPath.get(pathLower(primary.sourcePath)) : undefined) ??
      sources[0]!;
    return { source, group };
  });
}

/** A game before collision/duplicate resolution — the classifier's output. */
interface GameGroup {
  readonly kind: ImportKind;
  readonly basename: string;
  /** The extension resolution keys on: the sheet's for a set, the ROM's for a single. */
  readonly romExtension: string;
  readonly files: readonly ImportPlanFile[];
  readonly crc32?: string;
  readonly bytes?: number;
  /** A source-level problem that makes this a non-game item straight away. */
  readonly failure?: { status: ImportStatus; detail: string };
}

/** Splits one source into the games it yields (§8.5.3), or a single failure item. */
function gamesForSource(source: ImportSource, override: ImportOverride | undefined): GameGroup[] {
  if (source.error !== undefined) {
    return [failureGroup(source, source.error)];
  }

  if (source.archive === undefined) {
    return [singleFileGroup(source)];
  }

  if (source.archive.encrypted) {
    return [failureGroup(source, 'encrypted')];
  }

  // Zip-slip guard (§8.5.2 phase 4): an archive with any member that would
  // escape `Roms/<system>/` is refused whole, before a byte is extracted.
  if (source.archive.entries.some((entry) => isUnsafeEntryName(entry.name))) {
    return [failureGroup(source, 'unsafe')];
  }

  // Verbatim when the target is archive-native, or when the archive holds no
  // recognisable ROM to extract (an arcade set of oddly-named members): the
  // `.zip` *is* the ROM (§8.5.2).
  const overrideNative =
    override?.system !== undefined && ARCHIVE_NATIVE_KEYS.has(override.system.toLowerCase());
  const members = classifyMembers(source.archive);
  if (overrideNative || members.roms.length === 0) {
    if (members.nestedArchive && !overrideNative) {
      return [failureGroup(source, 'nested')];
    }
    return [verbatimGroup(source)];
  }
  // The unrecognised members go in too (M10): a disc set can claim them (a
  // `.sub`, a TOSEC `track02.raw`), and whatever no set claims is surfaced as
  // its own item rather than left out of a set reported "ready" without it.
  return groupMembers(members.all, (member) => ({ entryName: member.name }), 'extract');
}

function singleFileGroup(source: ImportSource): GameGroup {
  const name = fileNameOf(source.path);
  return {
    kind: 'file',
    basename: stemOf(name),
    romExtension: source.extension,
    files: [{ role: 'rom', sourcePath: source.path, destFileName: name, size: source.size }],
    ...(source.size === undefined ? {} : { bytes: source.size }),
  };
}

function verbatimGroup(source: ImportSource): GameGroup {
  const name = fileNameOf(source.path);
  return {
    kind: 'verbatim',
    basename: stemOf(name),
    romExtension: source.extension,
    files: [{ role: 'rom', sourcePath: source.path, destFileName: name, size: source.size }],
    ...(source.size === undefined ? {} : { bytes: source.size }),
  };
}

function failureGroup(source: ImportSource, error: ImportSourceError): GameGroup {
  return {
    kind: source.archive === undefined ? 'file' : 'extract',
    basename: stemOf(fileNameOf(source.path)),
    romExtension: source.extension,
    files: [],
    failure: { status: 'failed', detail: importErrorDetail(error) },
  };
}

interface Member {
  readonly name: string;
  readonly stem: string;
  readonly ext: string;
  readonly dir: string;
  readonly size: number;
  readonly crc32?: string;
  /** Absolute source path — set for a bare file, absent for an archive entry. */
  readonly path?: string;
}

/**
 * Picks out an archive's ROM-ish members, keeps every non-junk member in
 * listing order (`all` — what nothing recognises included, never dropped: M10),
 * and notes a nested archive.
 */
function classifyMembers(archive: ArchiveListing): {
  roms: Member[];
  all: Member[];
  nestedArchive: boolean;
} {
  const roms: Member[] = [];
  const all: Member[] = [];
  let nestedArchive = false;
  for (const entry of archive.entries) {
    if (
      entry.isDirectory ||
      entry.name.startsWith('__MACOSX/') ||
      fileNameOf(entry.name).startsWith('.')
    ) {
      continue;
    }
    const ext = extensionOf(entry.name);
    if (ARCHIVE_EXTENSIONS.has(ext)) {
      nestedArchive = true;
      continue;
    }
    if (JUNK_EXTENSIONS.has(ext)) {
      continue;
    }
    const member: Member = {
      name: entry.name,
      stem: stemOf(entry.name),
      ext,
      dir: directoryOf(entry.name),
      size: entry.size,
      ...(entry.crc32 === undefined ? {} : { crc32: entry.crc32 }),
    };
    all.push(member);
    if (isRecognised(member)) {
      roms.push(member);
    }
  }
  return { roms, all, nestedArchive };
}

/** A sheet, or a file some system lists as a ROM. */
function isRecognised(member: Member): boolean {
  return SHEET_EXTENSIONS.has(member.ext) || KNOWN_ROM_EXTENSIONS.has(member.ext);
}

/**
 * Groups members within a directory into games (§8.5.3): a sheet claims its
 * same-named tracks and becomes one disc-set game; every unclaimed ROM member
 * becomes its own single game. Members from different directories (or different
 * archives) never join, so two discs in one archive stay two games.
 */
function groupMembers(
  members: readonly Member[],
  toFile: (member: Member) => Pick<ImportPlanFile, 'entryName' | 'sourcePath'>,
  kind: ImportKind,
): GameGroup[] {
  const byDir = new Map<string, Member[]>();
  for (const member of members) {
    const key = pathKey(member.dir);
    const list = byDir.get(key) ?? [];
    list.push(member);
    byDir.set(key, list);
  }

  const games: GameGroup[] = [];
  for (const list of byDir.values()) {
    const claimed = new Set<Member>();
    const sheets = list.filter((member) => SHEET_EXTENSIONS.has(member.ext));
    // Inside an archive, a directory holding one sheet *is* that disc set: a
    // member there that no system uses (a `.sbi`, a `.sub`) belongs to it,
    // whatever it is called (M10). A ROM some system *does* use is still its
    // own game — a pack can hold a `.cue` set and a `.gba` side by side. Loose
    // files get no such rule: a folder the user picked can hold one `.cue` and
    // a hundred unrelated games.
    const wholeDirectory = kind === 'extract' && sheets.length === 1;
    for (const sheet of sheets) {
      if (claimed.has(sheet)) {
        continue;
      }
      claimed.add(sheet);
      const tracks = list.filter(
        (member) =>
          member !== sheet &&
          !claimed.has(member) &&
          canBelongToDisc(member) &&
          (isTrackOf(member, sheet) ||
            (!JUNK_EXTENSIONS.has(member.ext) &&
              ((wholeDirectory && !isRecognised(member)) ||
                (sheets.length === 1 && isNumberedTrackOf(member, sheet))))),
      );
      tracks.forEach((track) => claimed.add(track));
      games.push(discSetGroup(sheet, tracks, toFile, kind));
    }
    // Every unclaimed, non-junk member is its own game. A bare file the user
    // picked is honoured whatever its extension, so an unknown one still
    // surfaces (as `unsupported`) rather than vanishing silently. An archive
    // member nothing recognises and no set claimed is surfaced the same way —
    // as an item that says so — rather than dropped (M10).
    for (const member of list) {
      if (claimed.has(member) || JUNK_EXTENSIONS.has(member.ext)) {
        continue;
      }
      games.push(
        kind === 'extract' && !isRecognised(member)
          ? unclaimedMemberGroup(member, toFile, kind)
          : singleMemberGroup(member, toFile, kind),
      );
    }
  }
  return games;
}

/**
 * Whether a file could be part of a disc set at all: another sheet, disc data, or
 * something no system uses (a `.sbi`). A cartridge ROM or a scan of the box never
 * is, however close its name — `Game 2.gba` beside `Game.cue` is another game.
 */
function canBelongToDisc(member: Member): boolean {
  return (
    !COMPANION_EXTENSIONS.has(member.ext) &&
    (SHEET_EXTENSIONS.has(member.ext) ||
      DISC_DATA_EXTENSIONS.has(member.ext) ||
      !isRecognised(member))
  );
}

/**
 * A disc sheet's numbered tracks, named for their number alone — TOSEC's
 * `Game.gdi` beside `track01.bin`, `track02.raw`, `track03.bin` (M10). The
 * listing carries no bytes, so the sheet's own file list cannot be read; a
 * `trackNN` data file beside the directory's only `.gdi`/`.cue` is what it points at.
 */
function isNumberedTrackOf(member: Member, sheet: Member): boolean {
  return (
    (sheet.ext === '.gdi' || sheet.ext === '.cue') &&
    DISC_DATA_EXTENSIONS.has(member.ext) &&
    /^track\s*\d+$/i.test(member.stem)
  );
}

/** An archive member no system uses and no disc set claimed — shown, not imported. */
function unclaimedMemberGroup(
  member: Member,
  toFile: (member: Member) => Pick<ImportPlanFile, 'entryName' | 'sourcePath'>,
  kind: ImportKind,
): GameGroup {
  return {
    ...singleMemberGroup(member, toFile, kind),
    failure: {
      status: 'unsupported',
      detail:
        `“${fileNameOf(member.name)}” is not a file any system uses, and no disc set in the ` +
        'archive claims it, so it is not imported.',
    },
  };
}

/** A track belongs to a sheet when they share a stem, or the sheet's stem prefixes it. */
function isTrackOf(member: Member, sheet: Member): boolean {
  if (member.stem.toLowerCase() === sheet.stem.toLowerCase()) {
    return true;
  }
  const lower = member.stem.toLowerCase();
  const prefix = sheet.stem.toLowerCase();
  // e.g. sheet `Game`, track `Game (Track 01)` — a prefix at a name boundary.
  return lower.startsWith(prefix) && /^[\s(_.-]/.test(lower.slice(prefix.length));
}

function discSetGroup(
  sheet: Member,
  tracks: readonly Member[],
  toFile: (member: Member) => Pick<ImportPlanFile, 'entryName' | 'sourcePath'>,
  kind: ImportKind,
): GameGroup {
  const files: ImportPlanFile[] = [
    { role: 'rom', ...toFile(sheet), destFileName: fileNameOf(sheet.name), size: sheet.size },
    ...tracks.map((track): ImportPlanFile => ({
      role: 'sidecar',
      ...toFile(track),
      destFileName: fileNameOf(track.name),
      size: track.size,
      ...(track.crc32 === undefined ? {} : { crc32: track.crc32 }),
    })),
  ];
  const bytes = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
  return {
    kind,
    basename: sheet.stem,
    romExtension: sheet.ext,
    files,
    ...(bytes > 0 ? { bytes } : {}),
    // A sheet's own CRC is not a ROM's; the set is matched by name, not content.
  };
}

function singleMemberGroup(
  member: Member,
  toFile: (member: Member) => Pick<ImportPlanFile, 'entryName' | 'sourcePath'>,
  kind: ImportKind,
): GameGroup {
  return {
    kind,
    basename: member.stem,
    romExtension: member.ext,
    files: [
      {
        role: 'rom',
        ...toFile(member),
        destFileName: fileNameOf(member.name),
        size: member.size,
        ...(member.crc32 === undefined ? {} : { crc32: member.crc32 }),
      },
    ],
    ...(member.size > 0 ? { bytes: member.size } : {}),
    ...(member.crc32 === undefined ? {} : { crc32: member.crc32 }),
  };
}

/** Resolves a game's system, then its collision/duplicate status, into a plan item. */
function finaliseItem(
  source: ImportSource,
  group: GameGroup,
  sourceIndex: number,
  index: LibraryIndex,
  override: ImportOverride | undefined,
  collision: CollisionMode,
  taken: Map<string, Set<string>>,
  indexedCrcs: Set<string>,
): ImportItem {
  const base = {
    id: `${source.path}#${sourceIndex}`,
    sourcePath: source.path,
    sourceIndex,
    kind: group.kind,
    basename: group.basename,
    files: group.files,
    collision,
    isNewSystem: false,
    ...(group.crc32 === undefined ? {} : { crc32: group.crc32 }),
    ...(group.bytes === undefined ? {} : { bytes: group.bytes }),
  } satisfies Partial<ImportItem> & { id: string };

  if (group.failure !== undefined) {
    return {
      ...base,
      status: group.failure.status,
      isNewSystem: false,
      destFileName: primaryName(group),
      candidates: [],
      detail: group.failure.detail,
    };
  }

  const resolution = resolveSystem(group, index, override);
  if (resolution.status !== 'resolved') {
    return {
      ...base,
      status: resolution.status,
      destFileName: primaryName(group),
      candidates: resolution.candidates,
      isNewSystem: false,
      ...(resolution.detail === undefined ? {} : { detail: resolution.detail }),
    };
  }

  const { system, displayName, isNew } = resolution;
  const claimed = taken.get(system.toLowerCase()) ?? new Set<string>();
  taken.set(system.toLowerCase(), claimed);

  // Content duplicate first: a CRC the library already holds means these bytes
  // are present under some name, so skip regardless of the file name (§8.5.4).
  if (group.crc32 !== undefined && indexedCrcs.has(group.crc32.toLowerCase())) {
    return {
      ...base,
      status: 'skip-duplicate',
      system,
      systemDisplayName: displayName,
      isNewSystem: isNew,
      destFileName: primaryName(group),
      candidates: [],
      detail: 'A game with these exact bytes is already in the library.',
    };
  }

  // Every file the group would write, not just the primary. A `.cue`/`.bin`
  // disc set whose `.cue` is new but whose `.bin` is already there is still a
  // collision — and for a PS1 rip the `.bin` is the entire game, so reading
  // "the primary is free" as "nothing is in the way" overwrote it silently.
  const colliding = group.files
    .map((file) => file.destFileName)
    .filter((name) => claimed.has(name.toLowerCase()));
  const collided = colliding.length > 0;
  if (collided && collision === 'skip') {
    return {
      ...base,
      status: 'skip-collision',
      system,
      systemDisplayName: displayName,
      isNewSystem: isNew,
      destFileName: primaryName(group),
      candidates: [],
      detail: `${displayName} already has ${namesSentence(colliding)}.`,
    };
  }

  // Rename only a single-file game — renaming a disc set would break the sheet's
  // internal track references, so a colliding set falls back to skip (§8.5.3).
  let destFileName = primaryName(group);
  let files = group.files;
  let detail: string | undefined;
  if (collided && collision === 'rename') {
    if (group.files.length > 1) {
      return {
        ...base,
        status: 'skip-collision',
        system,
        systemDisplayName: displayName,
        isNewSystem: isNew,
        destFileName,
        candidates: [],
        detail: 'A disc set cannot be auto-renamed; skipped to avoid overwriting.',
      };
    }
    destFileName = freeName(group.basename, group.romExtension, claimed);
    files = [{ ...group.files[0]!, destFileName }];
    detail = `Renamed to “${destFileName}” to avoid a name collision.`;
  } else if (collided && collision === 'overwrite') {
    detail = `Overwrites the existing ${namesSentence(colliding)}.`;
  }

  for (const file of files) {
    claimed.add(file.destFileName.toLowerCase());
  }
  // Claim the CRC too, so a second copy of the same bytes later in this batch is
  // caught as a duplicate rather than imported twice.
  if (group.crc32 !== undefined) {
    indexedCrcs.add(group.crc32.toLowerCase());
  }

  return {
    ...base,
    status: 'ready',
    system,
    systemDisplayName: displayName,
    isNewSystem: isNew,
    destFileName,
    files,
    candidates: [],
    ...(detail === undefined ? {} : { detail }),
  };
}

type SystemResolution =
  | {
      readonly status: 'resolved';
      readonly system: string;
      readonly displayName: string;
      readonly isNew: boolean;
    }
  | {
      readonly status: 'needs-system';
      readonly candidates: readonly string[];
      readonly detail?: string;
    }
  | {
      readonly status: 'unsupported';
      readonly candidates: readonly string[];
      readonly detail: string;
    };

/**
 * Decides which system a game imports into (§8.5.1).
 *
 * An explicit override wins. Otherwise the ROM's extension is matched against
 * the library's own systems first (a single match auto-resolves — the strongest
 * signal is a system the user already has) and then the built-in table. A
 * shared extension with more than one candidate, or one of the always-ambiguous
 * disc/raw extensions, asks rather than guesses.
 */
function resolveSystem(
  group: GameGroup,
  index: LibraryIndex,
  override: ImportOverride | undefined,
): SystemResolution {
  if (override?.system !== undefined && override.system.trim() !== '') {
    const known = findSystem(index, override.system);
    return {
      status: 'resolved',
      system: known?.key ?? override.system,
      displayName: known?.displayName ?? describeSystem(override.system).displayName,
      isNew: known === undefined,
    };
  }

  const ext = group.romExtension;
  const libraryCandidates = index.systems
    .filter((system) => system.extensions.map((e) => e.toLowerCase()).includes(ext))
    .map((system) => system.key);
  const tableCandidates = Object.keys(FALLBACK_SYSTEMS).filter((key) =>
    FALLBACK_SYSTEMS[key]!.extensions.includes(ext),
  );

  const ambiguous = MULTI_SYSTEM_EXTENSIONS.has(ext);
  const candidates = orderedCandidates(libraryCandidates, tableCandidates);

  // One system in the actual library wins outright — unless the extension is one
  // the spec insists on asking about (disc images, raw dumps).
  if (libraryCandidates.length === 1 && !ambiguous) {
    return resolvedFor(libraryCandidates[0]!, index);
  }
  if (libraryCandidates.length === 0 && tableCandidates.length === 1 && !ambiguous) {
    return resolvedFor(tableCandidates[0]!, index);
  }
  if (candidates.length === 0) {
    return {
      status: 'unsupported',
      candidates: [],
      detail: `No known system uses “${ext}” files — choose a target system.`,
    };
  }
  return {
    status: 'needs-system',
    candidates,
    detail: ambiguous
      ? `“${ext}” is used by several systems — choose which one.`
      : 'Choose a target system for this game.',
  };
}

function resolvedFor(key: string, index: LibraryIndex): SystemResolution {
  const known = findSystem(index, key);
  return {
    status: 'resolved',
    system: known?.key ?? key,
    displayName: known?.displayName ?? describeSystem(key).displayName,
    isNew: known === undefined,
  };
}

/** Library candidates first (deduped), then table-only ones, for the dropdown. */
function orderedCandidates(library: readonly string[], table: readonly string[]): string[] {
  const seen = new Set(library.map((key) => key.toLowerCase()));
  return [...library, ...table.filter((key) => !seen.has(key.toLowerCase()))];
}

function findSystem(index: LibraryIndex, key: string): SystemEntry | undefined {
  return index.systems.find((system) => system.key.toLowerCase() === key.toLowerCase());
}

/** The colliding/identifying file name for a game — the sheet, single ROM, or archive. */
function primaryName(group: GameGroup): string {
  const rom = group.files.find((file) => file.role === 'rom') ?? group.files[0];
  return rom?.destFileName ?? `${group.basename}${group.romExtension}`;
}

/**
 * The colliding file names, read out. A disc set can collide on more than one
 * file and the user's decision turns on *which* — “already has a file named
 * Game.cue” when the file actually at risk is Game.bin is worse than no detail.
 */
function namesSentence(names: readonly string[]): string {
  const quoted = names.map((name) => `“${name}”`);
  if (quoted.length <= 1) {
    return `a file named ${quoted[0] ?? ''}`.trimEnd();
  }
  return `files named ${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

/** `Game (2).ext`, `Game (3).ext`, … — the first name not already claimed (§8.5.4). */
function freeName(basename: string, extension: string, claimed: ReadonlySet<string>): string {
  for (let n = 2; ; n++) {
    const candidate = `${basename} (${n})${extension}`;
    if (!claimed.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
}

function systemsOf(items: readonly ImportItem[], index: LibraryIndex): ImportPlanSystem[] {
  const bySystem = new Map<string, ImportPlanSystem>();
  for (const item of items) {
    if (item.status !== 'ready' || item.system === undefined) {
      continue;
    }
    const key = item.system.toLowerCase();
    const existing = bySystem.get(key);
    if (existing === undefined) {
      bySystem.set(key, {
        system: item.system,
        displayName: item.systemDisplayName ?? item.system,
        isNew: item.isNewSystem,
        games: 1,
      });
    } else {
      bySystem.set(key, { ...existing, games: existing.games + 1 });
    }
  }
  return [...bySystem.values()].sort((a, b) => compareNames(a.displayName, b.displayName));
}

function summarise(items: readonly ImportItem[]): ImportPlanSummary {
  let ready = 0,
    duplicates = 0,
    collisions = 0,
    needSystem = 0,
    unsupported = 0,
    failed = 0,
    bytes = 0;
  for (const item of items) {
    switch (item.status) {
      case 'ready':
        ready++;
        bytes += item.bytes ?? 0;
        break;
      case 'skip-duplicate':
        duplicates++;
        break;
      case 'skip-collision':
        collisions++;
        break;
      case 'needs-system':
        needSystem++;
        break;
      case 'unsupported':
        unsupported++;
        break;
      case 'failed':
        failed++;
        break;
    }
  }
  return { ready, duplicates, collisions, needSystem, unsupported, failed, bytes };
}

function importErrorDetail(error: ImportSourceError): string {
  switch (error) {
    case 'encrypted':
      return 'This archive is password-protected and cannot be imported.';
    case 'nested':
      return 'This archive contains another archive; extract it first.';
    case 'split':
      return 'This is one volume of a split archive; join the parts first.';
    case 'unreadable':
      return 'This archive could not be read.';
    case 'empty':
      return 'This archive contains no importable ROMs.';
    case 'unsafe':
      return 'This archive tries to write outside the system folder and was refused.';
  }
}

/** True when an archive entry name would escape its extraction folder (zip-slip). */
function isUnsafeEntryName(name: string): boolean {
  const normalised = name.replace(/\\/g, '/');
  if (/^([a-zA-Z]:|\/)/.test(normalised)) {
    return true;
  }
  return normalised.split('/').some((segment) => segment === '..');
}

function buildKnownRomExtensions(): Set<string> {
  const extensions = new Set<string>();
  for (const system of Object.values(FALLBACK_SYSTEMS)) {
    for (const extension of system.extensions) {
      if (!ARCHIVE_EXTENSIONS.has(extension.toLowerCase())) {
        extensions.add(extension.toLowerCase());
      }
    }
  }
  return extensions;
}

function pathLower(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}

/** Detects a split-archive volume by name (`.7z.001`, `.z01`, `.part1.rar`, `.r00`) (§8.5.2). */
export function splitArchivePart(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    /\.(7z|zip)\.\d{3,}$/.test(lower) ||
    /\.z\d{2}$/.test(lower) ||
    /\.part\d+\.rar$/.test(lower) ||
    /\.r\d{2}$/.test(lower)
  );
}

/** True for a `.zip`/`.7z`/`.rar` source that must be peeked before planning. */
export function isArchiveExtension(extension: string): boolean {
  return ARCHIVE_EXTENSIONS.has(extension.toLowerCase());
}

/**
 * The extensions the import file picker filters to — archives and every known
 * ROM extension — **without** the leading dot, the form Electron's dialog wants.
 */
export function importableExtensions(): string[] {
  return [...ARCHIVE_EXTENSIONS, ...KNOWN_ROM_EXTENSIONS]
    .map((extension) => extension.slice(1))
    .sort();
}
