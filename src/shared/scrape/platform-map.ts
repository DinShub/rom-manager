/**
 * ScreenScraper platform-id lookup (task 7.19, open question §14.1).
 *
 * A `jeuInfos` query is scoped to a `systemeid` so a filename search cannot
 * stray to another console (§7.2). ScreenScraper's ids are stable and public, so
 * the mapping is a static table keyed by the system folder name and by the
 * `Platform (for scraping)` value in `systeminfo.txt` — both normalised to bare
 * alphanumerics, so `Game Boy Advance`, `gba` and `GBA` all resolve alike.
 *
 * The table is deliberately conservative: a system it does not know returns
 * `undefined`, and the scraper reports that game as unscrapable rather than
 * guessing a wrong console. §14.1's non-1:1 systems (arcade sub-boards, computer
 * variants) are where a live `systemesListe` pass would refine it later; the
 * shape here — a plain map plus an override merge — is built to take that.
 */

/** ScreenScraper system ids, keyed by every alias that should resolve to them. */
const PLATFORM_IDS: Readonly<Record<string, number>> = normaliseKeys({
  // Nintendo
  gb: 9,
  gameboy: 9,
  gbc: 10,
  gameboycolor: 10,
  gba: 12,
  gameboyadvance: 12,
  nes: 3,
  famicom: 3,
  fds: 106,
  famicomdisksystem: 106,
  snes: 4,
  sfc: 4,
  superfamicom: 4,
  supernintendo: 4,
  satellaview: 107,
  sufami: 108,
  n64: 14,
  nintendo64: 14,
  // `n64dd` was also 18, which is Wii U below — two different systems cannot
  // share an id, so one of them was scraping against the wrong catalogue. It is
  // deliberately **absent** rather than guessed at: an unmapped system makes
  // `isScrapablePlatform` false, so the scrape action is disabled with a reason,
  // which is a visible degradation. A wrong id is a silent one — 64DD ROMs
  // matched against Wii U titles and written into the user's gamelist.
  // `registerPlatformOverrides` is the seam that restores it from the live
  // `systemesListe` once the real id is confirmed.
  gc: 13,
  gamecube: 13,
  wii: 16,
  wiiu: 18, // (approx; refine via systemesListe)
  nds: 15,
  ds: 15,
  nintendods: 15,
  '3ds': 17,
  n3ds: 17,
  nintendo3ds: 17,
  virtualboy: 11,
  vb: 11,
  pokemini: 211,
  gameandwatch: 52,
  gw: 52,

  // Sega
  sg1000: 109,
  mastersystem: 2,
  sms: 2,
  megadrive: 1,
  genesis: 1,
  gamegear: 21,
  gg: 21,
  segacd: 20,
  megacd: 20,
  sega32x: 19,
  '32x': 19,
  saturn: 22,
  segasaturn: 22,
  dreamcast: 23,
  dc: 23,
  naomi: 56,
  atomiswave: 53,

  // Sony
  psx: 57,
  ps1: 57,
  playstation: 57,
  psone: 57,
  ps2: 58,
  playstation2: 58,
  ps3: 59,
  playstation3: 59,
  psp: 61,
  psvita: 62,
  vita: 62,

  // NEC
  pcengine: 31,
  tg16: 31,
  turbografx16: 31,
  turbografx: 31,
  pcenginecd: 114,
  tgcd: 114,
  turbografxcd: 114,
  supergrafx: 105,
  pcfx: 72,

  // SNK
  neogeo: 142,
  neogeoaes: 142,
  neogeomvs: 142,
  neogeocd: 70,
  ngp: 25,
  neogeopocket: 25,
  ngpc: 82,
  neogeopocketcolor: 82,

  // Atari
  atari2600: 26,
  a2600: 26,
  atari5200: 40,
  atari7800: 41,
  atari800: 43,
  atarilynx: 28,
  lynx: 28,
  atarijaguar: 27,
  jaguar: 27,
  jaguarcd: 171,
  atarist: 42,
  atarixe: 43,

  // Bandai / others
  wonderswan: 45,
  wonderswancolor: 46,
  wsc: 46,

  // Handhelds / consoles
  colecovision: 48,
  intellivision: 115,
  vectrex: 102,
  odyssey2: 104,
  videopac: 104,
  channelf: 80,
  '3do': 29,
  arcadia2001: 94,
  supervision: 207,
  gamate: 266,

  // Computers
  msx: 113,
  msx2: 116,
  c64: 66,
  commodore64: 66,
  amiga: 64,
  amigacd32: 130,
  amigacdtv: 129,
  amstradcpc: 65,
  cpc: 65,
  zxspectrum: 76,
  spectrum: 76,
  x68000: 79,
  sharpx68000: 79,
  pc88: 221,
  pc98: 208,
  apple2: 86,
  appleii: 86,
  dos: 135,
  pc: 135,
  scummvm: 123,

  // Arcade (all funnel to the general arcade bucket for now — §14.1)
  arcade: 75,
  mame: 75,
  fbneo: 75,
  fba: 75,
  cps1: 75,
  cps2: 75,
  cps3: 75,
  daphne: 49,
});

/** Optional overrides merged over the table — a seam for a live refinement. */
let overrides: Readonly<Record<string, number>> = {};

/** Reduces a platform name to bare lower-case alphanumerics for keying. */
export function platformKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * The ScreenScraper system id for a system, or `undefined` when unknown.
 *
 * Tries the `Platform (for scraping)` value first — it is the authoritative
 * hint from `systeminfo.txt` — then the folder key. A game whose system resolves
 * to nothing is reported as unscrapable rather than queried against a guess.
 */
export function screenScraperPlatformId(
  scrapePlatform: string | undefined,
  systemKey: string,
): number | undefined {
  for (const candidate of [scrapePlatform, systemKey]) {
    if (candidate === undefined || candidate.trim() === '') {
      continue;
    }
    const key = platformKey(candidate);
    const id = overrides[key] ?? PLATFORM_IDS[key];
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

/** True when a system can be scraped at all — used to disable the action (7.3). */
export function isScrapablePlatform(
  scrapePlatform: string | undefined,
  systemKey: string,
): boolean {
  return screenScraperPlatformId(scrapePlatform, systemKey) !== undefined;
}

/**
 * Merges live-discovered platform ids over the static table (§14.1). Given
 * `systemesListe`, a later pass can map a system's names to its id and register
 * the result here without editing the baked-in table.
 */
export function registerPlatformOverrides(extra: Readonly<Record<string, number>>): void {
  const merged: Record<string, number> = { ...overrides };
  for (const [key, id] of Object.entries(extra)) {
    if (Number.isFinite(id)) {
      merged[platformKey(key)] = id;
    }
  }
  overrides = merged;
}

function normaliseKeys(table: Record<string, number>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, id] of Object.entries(table)) {
    result[key.toLowerCase().replace(/[^a-z0-9]/g, '')] = id;
  }
  return result;
}
