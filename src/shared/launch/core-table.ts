/**
 * The recommended-core table (§11.3, task 13.2).
 *
 * Each library system maps to a **recommended libretro core** plus a few
 * alternates — static, offline and hand-maintainable, exactly like the system
 * table (`system-table.ts`) and the BIOS table (`bios-table.ts`). It carries only
 * names and flags, never any binary: cores are downloaded from the libretro
 * buildbot on demand (§11.2), never bundled (§11.7). Node-free, so the same table
 * drives the launch flow in the main process and the settings UI in the renderer.
 *
 * Two flags shape the launch flow (§11.5):
 *
 * - `needsBios` — the core will not boot without a BIOS, so a launch is gated on
 *   §10 coverage first (task 13.7) rather than spawning an emulator that fails
 *   opaquely.
 * - `standalonePreferred` — RetroArch has no usable core for the system (PS2,
 *   GameCube/Wii, 3DS, Switch…), so it carries **no** `core` and the first-launch
 *   prompt steers the user to a custom standalone emulator instead (§11.3).
 *
 * Core names are the libretro buildbot's own basenames (the file downloaded is
 * `<core>_libretro.dll`, task 13.4). The table stays close to the reference
 * library's systems and their common neighbours; broadening it, and the exact
 * per-core BIOS depth, are deliberately left open (Q10, §16.10).
 */

export interface CoreRecommendation {
  /** Library system key: `gba`, `psx`, `segacd`, … — how a launch resolves a core. */
  readonly system: string;
  /**
   * The libretro core's buildbot basename, e.g. `mgba` → `mgba_libretro.dll`.
   * Absent when the system is `standalonePreferred`: RetroArch has no core to
   * recommend, so there is nothing to download or launch with (§11.3).
   */
  readonly core?: string;
  /** Other cores that also run the system, offered as per-system overrides. */
  readonly alternates?: readonly string[];
  /** True → gate the launch on §10 BIOS coverage before spawning (§11.4, task 13.7). */
  readonly needsBios?: boolean;
  /** True → no managed core; the first-launch prompt steers to a custom emulator. */
  readonly standalonePreferred?: boolean;
  /** A short human note for the settings UI, e.g. "BIOS optional". */
  readonly note?: string;
}

/**
 * The table.
 *
 * Seeded from §11.3's list — the reference library's systems and their nearest
 * neighbours — with the standalone-only consoles (PS2, GC/Wii, 3DS, Switch, Vita,
 * Wii U, PS3) carrying no core so the flow steers them to a custom emulator. Core
 * basenames are the libretro buildbot's; where a system is not in the reference
 * library the choice is a sensible default, changeable per system in settings.
 */
export const CORE_TABLE: readonly CoreRecommendation[] = [
  // --- Nintendo home consoles -------------------------------------------------
  { system: 'nes', core: 'mesen', alternates: ['fceumm', 'nestopia'] },
  { system: 'snes', core: 'snes9x', alternates: ['bsnes', 'mesen-s'] },
  { system: 'n64', core: 'mupen64plus_next', alternates: ['parallel_n64'] },
  { system: 'virtualboy', core: 'mednafen_vb', alternates: ['beetle_vb'] },
  { system: 'gc', standalonePreferred: true, note: 'Standalone Dolphin — no libretro core' },
  { system: 'wii', standalonePreferred: true, note: 'Standalone Dolphin — no libretro core' },
  { system: 'wiiu', standalonePreferred: true, note: 'Standalone Cemu' },
  { system: 'switch', standalonePreferred: true, note: 'Standalone only — no libretro core' },

  // --- Nintendo handhelds -----------------------------------------------------
  { system: 'gb', core: 'gambatte', alternates: ['sameboy'], note: 'BIOS optional' },
  { system: 'gbc', core: 'gambatte', alternates: ['sameboy'], note: 'BIOS optional' },
  { system: 'gba', core: 'mgba', alternates: ['vba_next', 'gpsp'], note: 'BIOS optional' },
  { system: 'nds', core: 'melonds', alternates: ['desmume'] },
  {
    system: 'n3ds',
    standalonePreferred: true,
    note: 'Standalone Citra/Lime3DS — no libretro core',
  },

  // --- Sega -------------------------------------------------------------------
  { system: 'mastersystem', core: 'genesis_plus_gx', alternates: ['picodrive'] },
  { system: 'gamegear', core: 'genesis_plus_gx' },
  { system: 'sg-1000', core: 'genesis_plus_gx' },
  { system: 'genesis', core: 'genesis_plus_gx', alternates: ['picodrive', 'blastem'] },
  { system: 'megadrive', core: 'genesis_plus_gx', alternates: ['picodrive', 'blastem'] },
  { system: 'sega32x', core: 'picodrive' },
  { system: 'segacd', core: 'genesis_plus_gx', alternates: ['picodrive'], needsBios: true },
  { system: 'megacd', core: 'genesis_plus_gx', alternates: ['picodrive'], needsBios: true },
  {
    system: 'saturn',
    core: 'mednafen_saturn',
    alternates: ['kronos', 'yabasanshiro'],
    needsBios: true,
  },
  { system: 'dreamcast', core: 'flycast', needsBios: true },

  // --- Sony -------------------------------------------------------------------
  {
    system: 'psx',
    core: 'swanstation',
    alternates: ['mednafen_psx_hw', 'pcsx_rearmed'],
    needsBios: true,
  },
  { system: 'psp', core: 'ppsspp' },
  {
    system: 'ps2',
    standalonePreferred: true,
    needsBios: true,
    note: 'Standalone PCSX2 — no mature libretro core',
  },
  { system: 'ps3', standalonePreferred: true, note: 'Standalone RPCS3' },
  { system: 'psvita', standalonePreferred: true, note: 'Standalone Vita3K' },

  // --- NEC --------------------------------------------------------------------
  { system: 'pcengine', core: 'mednafen_pce', alternates: ['mednafen_pce_fast'] },
  { system: 'tg16', core: 'mednafen_pce', alternates: ['mednafen_pce_fast'] },

  // --- SNK --------------------------------------------------------------------
  { system: 'ngp', core: 'mednafen_ngp' },
  { system: 'ngpc', core: 'mednafen_ngp' },
  { system: 'neogeocd', core: 'neocd', needsBios: true },

  // --- Atari ------------------------------------------------------------------
  { system: 'atari2600', core: 'stella', alternates: ['stella2014'] },
  { system: 'atari5200', core: 'a5200', alternates: ['atari800'] },
  { system: 'atari7800', core: 'prosystem' },
  { system: 'atarilynx', core: 'handy', alternates: ['mednafen_lynx'] },
  { system: 'atarijaguar', core: 'virtualjaguar' },

  // --- Bandai / others --------------------------------------------------------
  { system: 'wonderswan', core: 'mednafen_wswan' },
  { system: 'wonderswancolor', core: 'mednafen_wswan' },
  { system: '3do', core: 'opera', needsBios: true },
  { system: 'colecovision', core: 'bluemsx', alternates: ['gearcoleco'] },
  { system: 'intellivision', core: 'freeintv' },
  { system: 'msx', core: 'bluemsx', alternates: ['fmsx'] },
  { system: 'vectrex', core: 'vecx' },
];

const BY_SYSTEM = new Map<string, CoreRecommendation>(
  CORE_TABLE.map((entry) => [entry.system.toLowerCase(), entry]),
);

/** The recommendation for a system, or `undefined` when the table knows none. */
export function coreRecommendationFor(system: string): CoreRecommendation | undefined {
  return BY_SYSTEM.get(system.trim().toLowerCase());
}

/**
 * True when managed RetroArch can run this system — the table has a recommended
 * core and it is not standalone-preferred. Drives whether the first-launch prompt
 * offers RetroArch or steers straight to a custom emulator (§11.3).
 */
export function systemHasManagedCore(system: string): boolean {
  const recommendation = coreRecommendationFor(system);
  return recommendation?.core !== undefined && recommendation.standalonePreferred !== true;
}

/**
 * The core a RetroArch launch of this system should use: **the caller's explicit
 * override when there is one**, otherwise the table's recommendation.
 * `undefined` when neither exists — a standalone-preferred system with nothing
 * configured (§11.3).
 *
 * The override used to be accepted only when it was the recommendation or a
 * listed alternate, and silently replaced by the recommendation otherwise
 * (§21.5). That was harmless while the only source of an override was a dropdown
 * built from this table — and wrong the moment the user can pick a core their own
 * install actually has: they would choose `quicknes`, the setting would store
 * `quicknes`, and every launch would quietly run `mesen`, or fail because `mesen`
 * is not installed. The table is a *recommendation*, not an allow-list; the guard
 * that matters — do not launch with a core that is not there — stays where it
 * already lives, in the launch path's `isCorePresent` check.
 */
export function resolveCore(system: string, override?: string): string | undefined {
  const wanted = override?.trim();
  if (wanted !== undefined && wanted !== '') {
    return wanted;
  }
  return coreRecommendationFor(system)?.core;
}

/** Every core name a system might download — the default and its alternates. */
export function coresForSystem(system: string): readonly string[] {
  const recommendation = coreRecommendationFor(system);
  if (recommendation?.core === undefined) {
    return [];
  }
  return [recommendation.core, ...(recommendation.alternates ?? [])];
}

/** True → the core for this system needs a BIOS, so a launch is gated (§11.4). */
export function systemNeedsBios(system: string): boolean {
  return coreRecommendationFor(system)?.needsBios === true;
}
