import { fileNameOf } from '../library/paths';

/**
 * The known-BIOS table (§10.3, task 12.1).
 *
 * The join between a file on disk and a BIOS the app recognises is **content,
 * not name**: each entry carries an MD5 and a size, and a file is identified by
 * hashing it — so a correct image under the wrong filename is still recognised,
 * and a wrong image under the right filename is caught (§10.4). Emulators, by
 * contrast, key on the exact filename, which is why every entry also carries the
 * canonical name they expect (and the other names they accept).
 *
 * This ships **hashes and metadata only, never BIOS bytes** (§10.1) — the app
 * identifies and organises files the user already owns and downloads none of
 * them. It is offline, hand-readable and hand-maintainable, exactly like the
 * system table (`system-table.ts`); Node-free, so the same lookup runs in the
 * scan (main process) and in the coverage view (renderer).
 */

export interface BiosRequirement {
  /** Library system key: `psx`, `ps2`, `segacd`, … — how coverage is grouped. */
  readonly system: string;
  /** The canonical name the emulator expects, e.g. `scph5501.bin`. */
  readonly filename: string;
  /** Other names emulators accept for the same image (§10.4). */
  readonly altNames?: readonly string[];
  /** The identity: MD5 as 32 lower-case hex characters. */
  readonly md5: string;
  /** Bytes — with the MD5 the whole join, and a cheap pre-filter before hashing. */
  readonly size: number;
  /** Informational region tag, e.g. `US`, `EU`, `JP`. */
  readonly region?: string;
  /** True → the emulator runs without it; a missing one is a note, not a gap. */
  readonly optional?: boolean;
  /** Alternatives: any one present member of a group satisfies it (§10.4). */
  readonly group?: string;
  /** Human label, e.g. `Sony PlayStation (SCPH-5501, US)`. */
  readonly description?: string;
  /**
   * How much this row actually knows (§22.5, task 24.1) — and therefore what a
   * hash mismatch against it is allowed to mean:
   *
   * - `verified` — a real file checked on disk. A mismatch says the **file** is
   *   wrong: `bad`, exactly as today.
   * - `listed` — a published hash list, never held in hand. A mismatch says the
   *   **table** is unproven: `unknown`, never `bad`.
   *
   * This is the safeguard that makes breadth safe, and it exists *before* the
   * data that needs it: telling someone their good BIOS is bad, on evidence the
   * app does not have, is the one failure this table must never produce.
   */
  readonly provenance: BiosProvenance;
}

export type BiosProvenance = 'verified' | 'listed';

/**
 * The table.
 *
 * The first eleven entries are the reference library's real files, their sizes
 * and MD5s **verified on disk (2026-07-26, §10.3)**. The rest are a conservative,
 * high-confidence extension within those same systems — the widely-published
 * PlayStation region set (any one satisfies `psx`) and the second half of the
 * Dreamcast pair — so a library that happens to hold a different regional image
 * is still recognised. Broadening it toward the full RetroArch/libretro set is
 * deliberately left open (Q5, §16.5): shipping an unverified MD5 would flag a
 * user's correct file as `bad`, so the table stays narrow and correct rather
 * than broad and guessed.
 */
export const BIOS_TABLE: readonly BiosRequirement[] = [
  // --- Sony PlayStation — any one regional BIOS satisfies the system ----------
  {
    system: 'psx',
    filename: 'scph5501.bin',
    altNames: ['scph7003.bin', 'scph-5501.bin'],
    md5: '490f666e1afb15b7362b406ed1cea246',
    size: 524288,
    region: 'US',
    group: 'psx',
    provenance: 'verified',
    description: 'Sony PlayStation (SCPH-5501, US)',
  },
  {
    system: 'psx',
    filename: 'scph5500.bin',
    altNames: ['scph-5500.bin'],
    md5: '8dd7d5296a650fac7319bce665a6a53c',
    size: 524288,
    region: 'JP',
    group: 'psx',
    provenance: 'verified',
    description: 'Sony PlayStation (SCPH-5500, JP)',
  },
  {
    system: 'psx',
    filename: 'scph5502.bin',
    altNames: ['scph5552.bin', 'scph-5502.bin'],
    md5: '32736f17079d0b2b7024407c39bd3050',
    size: 524288,
    region: 'EU',
    group: 'psx',
    provenance: 'verified',
    description: 'Sony PlayStation (SCPH-5502, EU)',
  },
  {
    system: 'psx',
    filename: 'scph1001.bin',
    altNames: ['scph-1001.bin'],
    md5: '924e392ed05558ffdb115408c263dccf',
    size: 524288,
    region: 'US',
    group: 'psx',
    provenance: 'verified',
    description: 'Sony PlayStation (SCPH-1001, US)',
  },

  // --- Sony PlayStation 2 -----------------------------------------------------
  {
    system: 'ps2',
    filename: 'ps2-0230e-20080220.bin',
    md5: 'dc69f0643a3030aaa4797501b483d6c4',
    size: 4194304,
    region: 'EU',
    provenance: 'verified',
    description: 'Sony PlayStation 2 (EU)',
  },

  // --- Sega Dreamcast — a pair; both required, no shared group (§10.4) ---------
  {
    system: 'dreamcast',
    filename: 'dc_boot.bin',
    md5: 'e10c53c2f8b90bab96ead2d368858623',
    size: 2097152,
    provenance: 'verified',
    description: 'Dreamcast boot ROM (pairs with dc_flash.bin)',
  },
  {
    system: 'dreamcast',
    filename: 'dc_flash.bin',
    md5: '0a93f7940c455905bea6e392dfde92a4',
    size: 131072,
    provenance: 'verified',
    description: 'Dreamcast flash ROM (pairs with dc_boot.bin)',
  },

  // --- Sega CD / Mega-CD — a region set; any one member satisfies it ----------
  {
    system: 'segacd',
    filename: 'bios_CD_U.bin',
    md5: '2efd74e3232ff260e371b99f84024f7f',
    size: 131072,
    region: 'US',
    group: 'segacd',
    provenance: 'verified',
    description: 'Sega CD (US)',
  },
  {
    system: 'segacd',
    filename: 'bios_CD_E.bin',
    md5: 'e66fa1dc5820d254611fdcdba0662372',
    size: 131072,
    region: 'EU',
    group: 'segacd',
    provenance: 'verified',
    description: 'Mega-CD (EU)',
  },
  {
    system: 'segacd',
    filename: 'bios_CD_J.bin',
    md5: '278a9397d192149e84e820ac621a8edd',
    size: 131072,
    region: 'JP',
    group: 'segacd',
    provenance: 'verified',
    description: 'Mega-CD (JP)',
  },
  {
    system: 'segacd',
    filename: 'mpr-17933.bin',
    md5: '3240872c70984b6cbfda1586cab68dbe',
    size: 524288,
    region: 'US',
    group: 'segacd',
    provenance: 'verified',
    description: 'Sega CD model 2 (US, alt)',
  },
  {
    system: 'segacd',
    filename: 'sega_101.bin',
    md5: '85ec9ca47d8f6807718151cbcca8b964',
    size: 524288,
    region: 'JP',
    group: 'segacd',
    provenance: 'verified',
    description: 'Mega-CD model 1 (JP, alt)',
  },

  // --- Nintendo handhelds — optional (only restore the boot animation) --------
  {
    system: 'gba',
    filename: 'gba_bios.bin',
    md5: 'a860e8c0b6d573d191e4ec7db1b1e4f6',
    size: 16384,
    optional: true,
    provenance: 'verified',
    description: 'Game Boy Advance',
  },
  {
    system: 'gbc',
    filename: 'gbc_bios.bin',
    md5: 'dbfce9db9deaa2567f6a84fde55f9680',
    size: 2304,
    optional: true,
    provenance: 'verified',
    description: 'Game Boy Color boot ROM',
  },
  {
    system: 'gb',
    filename: 'gb_bios.bin',
    altNames: ['dmg_boot.bin'],
    md5: '32fbbd84168d3482956eb3c5051637f5',
    size: 256,
    optional: true,
    provenance: 'verified',
    description: 'Game Boy (DMG) boot ROM',
  },
];

const BY_MD5 = new Map<string, BiosRequirement>(
  BIOS_TABLE.map((entry) => [entry.md5.toLowerCase(), entry]),
);

const BY_NAME = ((): Map<string, BiosRequirement[]> => {
  const map = new Map<string, BiosRequirement[]>();
  const add = (name: string, entry: BiosRequirement): void => {
    const key = name.toLowerCase();
    const list = map.get(key);
    if (list === undefined) {
      map.set(key, [entry]);
    } else if (!list.includes(entry)) {
      list.push(entry);
    }
  };
  for (const entry of BIOS_TABLE) {
    add(entry.filename, entry);
    for (const alt of entry.altNames ?? []) {
      add(alt, entry);
    }
  }
  return map;
})();

const KNOWN_SIZES = new Set<number>(BIOS_TABLE.map((entry) => entry.size));

/**
 * The table entry a file's content resolves to, by MD5 (§10.3). The identity is
 * the hash alone; the size is verified too, purely as a defence against a
 * hand-mangled table, since a matching MD5 already implies a matching size.
 */
export function biosRequirementByHash(md5: string, size?: number): BiosRequirement | undefined {
  const entry = BY_MD5.get(md5.toLowerCase());
  if (entry === undefined) {
    return undefined;
  }
  return size === undefined || size === entry.size ? entry : undefined;
}

/**
 * Every table entry that expects this filename — by its canonical name or an
 * `altName`. Usually zero or one; the array covers a name two emulators reuse.
 */
export function biosRequirementsForName(name: string): readonly BiosRequirement[] {
  return BY_NAME.get(fileNameOf(name).toLowerCase()) ?? [];
}

/** True when `name` is a name this requirement is accepted under (§10.4). */
export function biosNameMatches(name: string, requirement: BiosRequirement): boolean {
  const wanted = fileNameOf(name).toLowerCase();
  return (
    wanted === requirement.filename.toLowerCase() ||
    (requirement.altNames ?? []).some((alt) => alt.toLowerCase() === wanted)
  );
}

/**
 * True when some table entry is this size — the cheap pre-filter (§10.3). A file
 * whose size matches nothing, and whose name no requirement expects, cannot be a
 * known BIOS, so the scan need not hash it.
 */
export function isKnownBiosSize(size: number): boolean {
  return KNOWN_SIZES.has(size);
}

/** The systems the table covers at all, for the coverage view (§10.5). */
export function biosSystemsWithRequirements(): string[] {
  const seen = new Set<string>();
  const systems: string[] = [];
  for (const entry of BIOS_TABLE) {
    const key = entry.system.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      systems.push(entry.system);
    }
  }
  return systems;
}

/** Every requirement for one system, in table order. */
export function biosRequirementsForSystem(system: string): readonly BiosRequirement[] {
  const key = system.toLowerCase();
  return BIOS_TABLE.filter((entry) => entry.system.toLowerCase() === key);
}
