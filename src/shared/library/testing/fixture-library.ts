import { MemoryFs } from './memory-fs';

/**
 * The fixture library (task 2.10): a small synthetic tree that reproduces every
 * irregularity §2.3 says the real library has, so the scanner is tested against
 * the messy case rather than an idealised one.
 *
 * | System        | Quirk it exercises                                         |
 * | ------------- | ---------------------------------------------------------- |
 * | `gba`         | the happy path — full `systeminfo.txt`, mixed media         |
 * | `snes`        | no `systeminfo.txt` at all → built-in table                |
 * | `nes`         | `systeminfo.txt` with no extension list → partial fallback |
 * | `gbc`         | `System name:` disagrees with the folder name              |
 * | `psx`         | unreadable `systeminfo.txt`                                |
 * | `n64`         | ROM folder holding only `systeminfo.txt` (86 of 90 are)    |
 * | `atari2600`   | files present, none matching the extension list            |
 * | `weirdsystem` | unknown folder, no descriptor → default extensions         |
 * | `Data/nds`    | media for a system with no ROM folder at all               |
 *
 * Phase 4 gives `gamelist.xml` the same treatment (§6):
 *
 * | System | Gamelist quirk it exercises                                      |
 * | ------ | ---------------------------------------------------------------- |
 * | `gba`  | the real thing — unknown elements, a `<folder>`, an orphan entry  |
 * | `snes` | truncated mid-element: recovered as far as it parsed, never fatal |
 * | `nes`  | only a legacy copy in `Roms/`, imported without being moved (4.2) |
 * | `gbc`  | only a legacy copy in `Data/`, with no declaration and no `./`    |
 * | `psx`  | a gamelist that cannot be read at all                            |
 */

export const FIXTURE_ROOT = 'L:/library';

const GBA_SYSTEM_INFO = `System name:
gba

Full system name:
Nintendo Game Boy Advance

Supported file extensions:
.agb .AGB .bin .BIN .gba .GBA .7z .7Z .zip .ZIP

Launch command:
%EMULATOR_RETROARCH% %EXTRA_LIBRETRO%=mgba_libretro_android.so %EXTRA_ROM%=%ROM%

Alternative launch commands:
%EMULATOR_RETROARCH% %EXTRA_LIBRETRO%=vbam_libretro_android.so %EXTRA_ROM%=%ROM%
%EMULATOR_SKYEMU% %ACTION%=android.intent.action.VIEW %DATA%=%ROMPROVIDER%

Platform (for scraping):
gba

Theme folder:
gba
`;

const NES_SYSTEM_INFO_WITHOUT_EXTENSIONS = `System name:
nes

Full system name:
Nintendo Entertainment System (Famicom)

Platform (for scraping):
nes
`;

const GBC_SYSTEM_INFO_WITH_WRONG_NAME = `System name:
gameboycolor

Full system name:
Nintendo Game Boy Color

Supported file extensions:
.gbc .GBC .gb .GB

Platform (for scraping):
gbc
`;

/**
 * A gamelist as ES-DE and a scraper between them actually leave one: fields
 * this app manages, fields it has never heard of, a comment, a `<folder>`, and
 * an entry whose ROM is long gone. Nothing here may be lost by a rewrite (4.4).
 */
export const GBA_GAMELIST = `<?xml version="1.0"?>
<gameList>
  <!-- Written by ES-DE 3.1.0 -->
  <alternativeEmulator>
    <label>RetroArch mGBA</label>
  </alternativeEmulator>
  <game>
    <path>./Golden Sun (USA, Europe).gba</path>
    <name>Golden Sun</name>
    <desc>Isaac &amp; his friends set out to save Weyard.</desc>
    <rating>0.85</rating>
    <releasedate>20010801T000000</releasedate>
    <developer>Camelot Software Planning</developer>
    <publisher>Nintendo</publisher>
    <genre>Role-Playing Game</genre>
    <players>1</players>
    <favorite>true</favorite>
    <scrap-source>skraper</scrap-source>
  </game>
  <game>
    <path>./Advance Wars (USA).gba</path>
    <name>Advance Wars</name>
    <hidden>false</hidden>
  </game>
  <game>
    <path>./Deleted Game (USA).gba</path>
    <name>Deleted Game</name>
  </game>
  <folder>
    <path>./Multi Disc</path>
    <name>Multi Disc</name>
  </folder>
</gameList>
`;

/** Truncated mid-element — the file a copy that ran out of disk leaves behind. */
const SNES_GAMELIST_TRUNCATED = `<?xml version="1.0"?>
<gameList>
  <game>
    <path>./Super Mario World (USA).sfc</path>
    <name>Super Mario World</name>
    <genre>Platform</genre>
  </game>
  <game>
    <path>./Chrono Trigger (USA).smc</path>
    <name>Chrono Trig`;

/** Builds a fresh copy — tests mutate it (adding, removing, corrupting files). */
export function createFixtureLibrary(): MemoryFs {
  const fs = new MemoryFs();
  const roms = `${FIXTURE_ROOT}/Roms`;
  const data = `${FIXTURE_ROOT}/Data`;
  const gamelists = `${FIXTURE_ROOT}/gamelists`;

  fs.addDirectory(gamelists);
  fs.addFile(`${data}/.nomedia`, { content: '' });

  // ── gba: the happy path ───────────────────────────────────────────────────
  fs.addFile(`${roms}/gba/systeminfo.txt`, { content: GBA_SYSTEM_INFO });
  fs.addFile(`${roms}/gba/Advance Wars (USA).gba`, { size: 8_388_608, mtimeMs: 1_700_000_001_000 });
  fs.addFile(`${roms}/gba/Golden Sun (USA, Europe).gba`, {
    size: 8_388_608,
    mtimeMs: 1_700_000_002_000,
  });
  fs.addFile(`${roms}/gba/Pokemon - Emerald Version (USA, Europe).gba`, {
    size: 16_777_216,
    mtimeMs: 1_700_000_003_000,
  });
  fs.addFile(`${roms}/gba/Homebrew Demo.zip`, { size: 1024, mtimeMs: 1_700_000_004_000 });
  // Not a ROM however permissive the extension list is — and a stale legacy
  // copy the canonical gamelist below must win over (§6).
  fs.addFile(`${roms}/gba/gamelist.xml`, { content: '<gameList/>' });
  fs.addFile(`${gamelists}/gba/gamelist.xml`, {
    content: GBA_GAMELIST,
    mtimeMs: 1_700_000_100_000,
  });

  // Two files for one basename: the preference order picks `.png`, and the
  // runner-up must not be reported as an orphan.
  fs.addFile(`${data}/gba/covers/Advance Wars (USA).png`, { size: 120_000 });
  fs.addFile(`${data}/gba/covers/Advance Wars (USA).jpg`, { size: 90_000 });
  fs.addFile(`${data}/gba/covers/Golden Sun (USA, Europe).png`, { size: 130_000 });
  fs.addFile(`${data}/gba/covers/Pokemon - Emerald Version (USA, Europe).webp`, { size: 80_000 });
  // Differently-cased basename — Windows resolves it, so the scanner must too.
  fs.addFile(`${data}/gba/titlescreens/golden sun (usa, europe).png`, { size: 70_000 });
  fs.addFile(`${data}/gba/videos/Golden Sun (USA, Europe).mp4`, { size: 4_000_000 });
  fs.addFile(`${data}/gba/manuals/Golden Sun (USA, Europe).pdf`, { size: 2_000_000 });
  // Orphans: the ROMs behind these are gone.
  fs.addFile(`${data}/gba/covers/Deleted Game (USA).png`, { size: 110_000 });
  fs.addFile(`${data}/gba/videos/Deleted Game (USA).mp4`, { size: 3_000_000 });
  // Wrong extension for the folder — not media, so neither resolved nor orphaned.
  fs.addFile(`${data}/gba/covers/notes.txt`, { content: 'scratch' });

  // ── snes: no systeminfo.txt → built-in table ──────────────────────────────
  fs.addFile(`${roms}/snes/Super Mario World (USA).sfc`, { size: 524_288 });
  fs.addFile(`${roms}/snes/Chrono Trigger (USA).smc`, { size: 4_194_304 });
  // …and a gamelist that stops in the middle of a word.
  fs.addFile(`${gamelists}/snes/gamelist.xml`, { content: SNES_GAMELIST_TRUNCATED });

  // ── nes: systeminfo.txt without an extension list ─────────────────────────
  fs.addFile(`${roms}/nes/systeminfo.txt`, { content: NES_SYSTEM_INFO_WITHOUT_EXTENSIONS });
  fs.addFile(`${roms}/nes/Super Mario Bros. (World).nes`, { size: 40_960 });
  // No canonical gamelist: this legacy copy is imported instead (task 4.2).
  fs.addFile(`${roms}/nes/gamelist.xml`, {
    content: `<?xml version="1.0"?>
<gameList>
  <game>
    <path>./Super Mario Bros. (World).nes</path>
    <name>Super Mario Bros.</name>
    <genre>Platform</genre>
    <md5>8e3630a5c58e7a17f0bcbe0a1d0b1a4a</md5>
  </game>
</gameList>
`,
  });

  // ── gbc: the file disagrees with its own folder name ──────────────────────
  fs.addFile(`${roms}/gbc/systeminfo.txt`, { content: GBC_SYSTEM_INFO_WITH_WRONG_NAME });
  fs.addFile(`${roms}/gbc/Pokemon - Crystal Version (USA, Europe).gbc`, { size: 2_097_152 });
  // A legacy copy in the media folder, with no declaration, no `./` prefix,
  // and a field this app wrote the last time it was edited by hand (4.6).
  fs.addFile(`${data}/gbc/gamelist.xml`, {
    content: `<gameList>
  <game>
    <path>Pokemon - Crystal Version (USA, Europe).gbc</path>
    <name>Pokémon Crystal</name>
    <rommanager-manual>name</rommanager-manual>
  </game>
</gameList>
`,
  });

  // ── psx: unreadable systeminfo.txt ────────────────────────────────────────
  fs.addFile(`${roms}/psx/systeminfo.txt`, { unreadable: true });
  fs.addFile(`${roms}/psx/Final Fantasy VII (USA) (Disc 1).chd`, { size: 500_000_000 });
  fs.addFile(`${gamelists}/psx/gamelist.xml`, { unreadable: true });

  // ── n64: placeholder folder, no ROMs — hidden from the system list ────────
  fs.addFile(`${roms}/n64/systeminfo.txt`, { content: 'System name:\nn64\n' });
  // …but it does have media, so it shows up in the media-only sweep.
  fs.addFile(`${data}/n64/covers/Super Mario 64 (USA).png`, { size: 100_000 });

  // ── atari2600: files present, none of them ROMs ───────────────────────────
  fs.addFile(`${roms}/atari2600/systeminfo.txt`, {
    content: 'System name:\natari2600\n\nSupported file extensions:\n.a26 .A26\n',
  });
  fs.addFile(`${roms}/atari2600/readme.md`, { content: 'put roms here' });

  // ── weirdsystem: unknown folder with no descriptor ────────────────────────
  fs.addFile(`${roms}/weirdsystem/Mystery Game.bin`, { size: 65_536 });

  // ── Data/nds: media for a system with no ROM folder (§2.3) ────────────────
  fs.addFile(`${data}/nds/covers/Mario Kart DS (USA).png`, { size: 100_000 });
  fs.addFile(`${data}/nds/covers/New Super Mario Bros. (USA).png`, { size: 105_000 });
  fs.addFile(`${data}/nds/videos/Mario Kart DS (USA).mp4`, { size: 5_000_000 });

  return fs;
}
