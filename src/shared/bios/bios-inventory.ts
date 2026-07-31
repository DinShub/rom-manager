import { fileNameOf } from '../library/paths';
import {
  biosNameMatches,
  biosRequirementByHash,
  biosRequirementsForName,
  isKnownBiosSize,
} from './bios-table';
import type { BiosRequirement } from './bios-table';

/**
 * The BIOS inventory (§10.5, tasks 12.3–12.4) and the identity logic over it.
 *
 * The inventory is what a scan of the BIOS folder records, and it lives in the
 * library index (§5.2) so the coverage view renders without touching the disk.
 * It stores only **raw facts** — a file's path, size, mtime and MD5 — and never
 * a table entry: the known-BIOS table is bundled into both processes, so the
 * *identity* of each file (present / misnamed / bad / unknown) and the coverage
 * that follows are derived here, purely, from those facts. That keeps the index
 * lean, and means adding an entry to the table re-identifies files with no
 * rescan.
 *
 * The MD5 is the one expensive fact, so it is cached in the record and carried
 * across a rescan by size + mtime, exactly as ROM hashes are (§5.5, task 12.3).
 */

/** One file found in the BIOS folder — the raw facts, stored in the index. */
export interface BiosFile {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** MD5 as 32 lower-case hex characters. Absent when the file was not hashed
   * (its size and name matched nothing, so it cannot be a known BIOS) or when
   * hashing failed. */
  readonly md5?: string;
}

/** The BIOS folder inventory, a top-level section of the index (§10.5). */
export interface BiosInventory {
  /** The resolved folder that was scanned; may be outside the library root. */
  readonly biosPath: string;
  readonly scannedAt: string;
  /** Every file found there, in name order. */
  readonly files: readonly BiosFile[];
}

/**
 * Four states an emulator's name-keyed world and a hash-keyed correctness meet
 * in (§10.4):
 *
 * - `present`  — right hash under a name the emulator accepts.
 * - `misnamed` — right hash under a name it does not: recognised, but the
 *   emulator will not find it until it is renamed.
 * - `bad`      — a name a requirement expects, but the content is wrong: corrupt,
 *   hacked, or the wrong region. Never silently trusted.
 * - `unknown`  — matches nothing: a BIOS the table does not cover, or something
 *   unrelated. Surfaced, never deleted (§10.5).
 */
export type BiosFileState = 'present' | 'misnamed' | 'bad' | 'unknown';

/** A file plus what it resolves to — everything the view needs about one file. */
export interface IdentifiedBiosFile {
  readonly file: BiosFile;
  /** The on-disk file name, e.g. `scph5501.bin`. */
  readonly name: string;
  readonly state: BiosFileState;
  /** The requirement this resolves to: by hash (present/misnamed), or the one
   * whose name it wears (bad). Absent for `unknown`. */
  readonly requirement?: BiosRequirement;
}

/** True when the scan should MD5 this file — the cheap size/name pre-filter. */
export function biosFileNeedsHash(name: string, size: number): boolean {
  return isKnownBiosSize(size) || biosRequirementsForName(name).length > 0;
}

/**
 * Resolves one file to a state (§10.4). Content is the authority: a matching
 * hash makes the file *that* BIOS whatever it is called, and only then does the
 * name decide present vs misnamed. With no hash match, a name a requirement
 * expects means the content is wrong for that name — `bad` — and anything else
 * is `unknown`.
 */
export function identifyBiosFile(file: BiosFile): IdentifiedBiosFile {
  const name = fileNameOf(file.path);
  const byHash = file.md5 === undefined ? undefined : biosRequirementByHash(file.md5, file.size);

  if (byHash !== undefined) {
    return {
      file,
      name,
      state: biosNameMatches(name, byHash) ? 'present' : 'misnamed',
      requirement: byHash,
    };
  }

  // The content matched nothing. A file wearing a requirement's name, whose
  // hash we actually computed, is that BIOS gone wrong — `bad`. Without a hash
  // (size and name matched nothing, so it was never worth hashing) it is just
  // an unknown file in the folder.
  const named = file.md5 === undefined ? [] : biosRequirementsForName(name);
  const impersonated = pickImpersonated(named, file.size);
  if (impersonated !== undefined) {
    // §22.5 (task 24.1): calling a file `bad` needs a hash the app has actually
    // seen. Against a `listed` row — a published hash nobody here held in hand —
    // a mismatch says the *table* is unproven, not that the user's file is
    // wrong, so it degrades to `unknown`. Only a `verified` row licenses `bad`.
    return { file, name, state: stateForNameMismatch(named), requirement: impersonated };
  }
  return { file, name, state: 'unknown' };
}

/** Identifies every file in an inventory, in the order it was stored. */
export function identifyInventory(inventory: BiosInventory | undefined): IdentifiedBiosFile[] {
  return (inventory?.files ?? []).map(identifyBiosFile);
}

/**
 * One BIOS held in more than one place (§22.6, task 24.3).
 *
 * Accepting `BIOS/<system>/` beside the flat layout means the same image can
 * legitimately sit in both. Identity is the content hash, so the app knows they
 * are one BIOS — and says so. It does **not** delete either: warn, never filter
 * (§18.2), and which copy an emulator wants is the user's business.
 */
export interface DuplicateBios {
  /** The MD5 they share — the identity (§10.3). */
  readonly md5: string;
  /** Every path holding it, in inventory order. */
  readonly paths: readonly string[];
  /** The requirement it resolves to, when the table knows it. */
  readonly requirement?: BiosRequirement;
}

/**
 * The same content found at more than one path. Files with no hash cannot be
 * compared by content and are never reported — a name collision across two
 * folders is not evidence of anything (§10.3).
 */
export function duplicateBiosFiles(
  identified: readonly IdentifiedBiosFile[],
): DuplicateBios[] {
  const byHash = new Map<string, IdentifiedBiosFile[]>();
  for (const entry of identified) {
    const md5 = entry.file.md5;
    if (md5 === undefined) {
      continue;
    }
    const key = md5.toLowerCase();
    const list = byHash.get(key);
    if (list === undefined) {
      byHash.set(key, [entry]);
    } else {
      list.push(entry);
    }
  }
  const duplicates: DuplicateBios[] = [];
  for (const [md5, entries] of byHash) {
    if (entries.length < 2) {
      continue;
    }
    duplicates.push({
      md5,
      paths: entries.map((entry) => entry.file.path),
      ...(entries.find((entry) => entry.requirement !== undefined)?.requirement === undefined
        ? {}
        : { requirement: entries.find((entry) => entry.requirement !== undefined)!.requirement }),
    });
  }
  return duplicates;
}

/**
 * What a file wearing a known name, whose content matches nothing, actually is
 * (§22.5, task 24.1).
 *
 * `bad` needs a hash the app has actually seen: if any row expecting this name
 * is `verified`, the content really is wrong for that name. If every such row is
 * `listed` — a published hash nobody here held in hand — then what is unproven
 * is the **table**, and the honest answer is `unknown`. This one rule is what
 * makes broadening the table safe, which is why it is stated on its own.
 */
export function stateForNameMismatch(named: readonly BiosRequirement[]): BiosFileState {
  return named.some((requirement) => requirement.provenance === 'verified') ? 'bad' : 'unknown';
}

/**
 * Of the requirements that expect this name, the one a wrong file is best read
 * as impersonating — preferring one whose size also matches, so a corrupt image
 * is attributed to the BIOS it was standing in for rather than an unrelated
 * same-named entry.
 */
export function pickImpersonated(
  named: readonly BiosRequirement[],
  size: number,
): BiosRequirement | undefined {
  if (named.length === 0) {
    return undefined;
  }
  const sameSize = named.filter((requirement) => requirement.size === size);
  const pool = sameSize.length > 0 ? sameSize : named;
  // A verified row is the better explanation of what a wrong file was standing
  // in for, since it is the one whose contents the app actually knows.
  return pool.find((requirement) => requirement.provenance === 'verified') ?? pool[0];
}

/** `undefined` for anything that is not a valid inventory (for the index parser). */
export function parseBiosInventory(value: unknown): BiosInventory | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw['biosPath'] !== 'string' || typeof raw['scannedAt'] !== 'string') {
    return undefined;
  }
  if (!Array.isArray(raw['files'])) {
    return undefined;
  }
  const files: BiosFile[] = [];
  for (const item of raw['files']) {
    const file = parseBiosFile(item);
    if (file === undefined) {
      return undefined;
    }
    files.push(file);
  }
  return { biosPath: raw['biosPath'], scannedAt: raw['scannedAt'], files };
}

function parseBiosFile(value: unknown): BiosFile | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw['path'] !== 'string') {
    return undefined;
  }
  const md5 = raw['md5'];
  return {
    path: raw['path'],
    size: typeof raw['size'] === 'number' && Number.isFinite(raw['size']) ? raw['size'] : 0,
    mtimeMs:
      typeof raw['mtimeMs'] === 'number' && Number.isFinite(raw['mtimeMs']) ? raw['mtimeMs'] : 0,
    ...(typeof md5 === 'string' && md5 !== '' ? { md5 } : {}),
  };
}
