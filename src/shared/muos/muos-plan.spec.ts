import type { ExportFile, ExportPlan, ExportStaticDocument } from '../library/export-plan';
import { mergeScan } from '../library/library-index';
import type { IndexedGame, LibraryIndex } from '../library/library-index';
import type { GameMetadata, SystemEntry } from '../library/model';
import { scanLibrary } from '../library/scanner';
import { FIXTURE_ROOT, createFixtureLibrary } from '../library/testing/fixture-library';
import { MUOS_PANEL_TARGETS } from './artwork-scale';
import {
  DEFAULT_MUOS_ARTWORK,
  fnv1a32Hex,
  mergeNameJson,
  planMuosExport,
  resolveExportSystem,
} from './muos-plan';

const FIXED_CLOCK = (): Date => new Date('2026-07-23T12:00:00.000Z');

async function buildIndex(): Promise<LibraryIndex> {
  const scan = await scanLibrary(createFixtureLibrary(), {
    rootPath: FIXTURE_ROOT,
    now: FIXED_CLOCK,
  });
  return mergeScan(undefined, scan, { revision: 'r1' });
}

/** The fixture index with each game's metadata rewritten — for collections (§22.7). */
async function indexWith(edit: (game: IndexedGame) => GameMetadata): Promise<LibraryIndex> {
  const index = await buildIndex();
  const games: Record<string, IndexedGame[]> = {};
  for (const [system, list] of Object.entries(index.games)) {
    games[system] = list.map((game) => ({ ...game, metadata: edit(game) }));
  }
  return { ...index, games };
}

function fileAt(files: readonly ExportFile[], path: string): ExportFile | undefined {
  return files.find((file) => file.path === path);
}

function staticDoc(
  documents: readonly { kind: string; path: string }[],
  path: string,
): ExportStaticDocument | undefined {
  const doc = documents.find((entry) => entry.path === path);
  return doc?.kind === 'static' ? (doc as ExportStaticDocument) : undefined;
}

// ── System resolution: the three steps + the override map (§18.2) ────────────

describe('resolveExportSystem (§18.2, task 16.3)', () => {
  it('step 1 — a known key keeps its folder and resolves core + catalogue', () => {
    const gba = resolveExportSystem('gba');
    expect(gba.folder).toBe('gba');
    expect(gba.system?.catalogue).toBe('Nintendo Game Boy Advance');
    expect(gba.renamedFrom).toBeUndefined();
  });

  it('step 2 — the override map renames a key muOS spells differently', () => {
    expect(resolveExportSystem('zxspectrum')).toMatchObject({
      folder: 'zxs',
      renamedFrom: 'zxspectrum',
    });
    expect(resolveExportSystem('mame')).toMatchObject({ folder: 'arcade', renamedFrom: 'mame' });
    expect(resolveExportSystem('fbneo')).toMatchObject({ folder: 'arcade', renamedFrom: 'fbneo' });
    expect(resolveExportSystem('amiga600')).toMatchObject({
      folder: 'amiga',
      renamedFrom: 'amiga600',
    });
    // A renamed folder still resolves a real muOS system (so a core is assigned).
    expect(resolveExportSystem('mame').system?.system).toBe('Arcade');
  });

  it('step 3 — an unknown key is kept as a plain folder with no system', () => {
    const unknown = resolveExportSystem('weirdsystem');
    expect(unknown.folder).toBe('weirdsystem');
    expect(unknown.system).toBeUndefined();
  });
});

// ── The muOS layout (§18.1, §18.3, task 16.5) ────────────────────────────────

describe('planMuosExport — layout and exact-case rename (§18.1)', () => {
  it('lays ROMs under ROMS/<folder> and reports the muOS format', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    expect(plan.format).toBe('muos');
    expect(fileAt(plan.files, 'ROMS/gba/Golden Sun (USA, Europe).gba')).toMatchObject({
      role: 'rom',
      system: 'gba',
    });
  });

  it('keys artwork off the catalogue name and renames media to the ROM basename', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });

    // box comes from covers, under the catalogue folder, named for the ROM.
    const box = fileAt(
      plan.files,
      'MUOS/info/catalogue/Nintendo Game Boy Advance/box/Golden Sun (USA, Europe).png',
    );
    expect(box?.from).toContain('/covers/Golden Sun (USA, Europe).png');

    // preview falls through to titlescreens, whose on-disk file is lower-cased —
    // muOS matches case-sensitively, so the destination takes the ROM's exact case.
    const preview = fileAt(
      plan.files,
      'MUOS/info/catalogue/Nintendo Game Boy Advance/preview/Golden Sun (USA, Europe).png',
    );
    expect(preview?.from).toContain('/titlescreens/golden sun (usa, europe).png');
    expect(preview?.path.endsWith('Golden Sun (USA, Europe).png')).toBe(true);
  });

  it('writes only the default artwork sets (box + preview), not splash/grid/video', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    expect(DEFAULT_MUOS_ARTWORK).toEqual(['box', 'preview']);
    expect(plan.files.some((f) => f.path.includes('/video/'))).toBe(false);
    expect(plan.files.some((f) => f.path.includes('/splash/'))).toBe(false);
  });

  it('carries no resize ceiling unless the downscale is asked for (§22.9)', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    expect(plan.files.filter((file) => file.role === 'media').length).toBeGreaterThan(0);
    for (const file of plan.files) {
      expect(file.maxEdge, file.path).toBeUndefined();
    }
  });

  it('puts each artwork kind under the chosen panel’s ceiling (§22.9)', async () => {
    const index = await buildIndex();
    const scope = { kind: 'systems', systems: ['gba'] } as const;
    const artwork = ['box', 'preview', 'splash', 'grid', 'video'] as const;

    const sd = planMuosExport(index, scope, { artwork, downscaleArtwork: true });
    const hd = planMuosExport(index, scope, {
      artwork,
      downscaleArtwork: true,
      artworkPanel: 'hd',
    });

    const box = (plan: { files: readonly ExportFile[] }): number | undefined =>
      plan.files.find((file) => file.path.includes('/box/'))?.maxEdge;
    expect(box(sd)).toBe(MUOS_PANEL_TARGETS.sd.box);
    expect(box(hd)).toBe(MUOS_PANEL_TARGETS.hd.box);

    // Video is copied whole whichever panel is chosen — a zero target is "leave it".
    for (const plan of [sd, hd]) {
      expect(plan.files.find((file) => file.path.includes('/video/'))?.maxEdge).toBeUndefined();
    }
    // The ROM itself is never re-encoded, only the pictures.
    expect(sd.files.find((file) => file.role === 'rom')?.maxEdge).toBeUndefined();
  });

  it('includes .mp4 video only when the video set is chosen (§18.3)', async () => {
    const plan = planMuosExport(
      await buildIndex(),
      { kind: 'systems', systems: ['gba'] },
      { artwork: ['video'] },
    );
    expect(
      fileAt(
        plan.files,
        'MUOS/info/catalogue/Nintendo Game Boy Advance/video/Golden Sun (USA, Europe).mp4',
      ),
    ).toBeDefined();
  });

  it('exports an unknown system as a plain folder, no catalogue, and flags it (§18.2 step 3)', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['weirdsystem'] });
    expect(plan.files.some((f) => f.path.startsWith('ROMS/weirdsystem/') && f.role === 'rom')).toBe(
      true,
    );
    // No catalogue folder is created for it.
    expect(plan.files.some((f) => f.path.startsWith('MUOS/info/catalogue/'))).toBe(false);
    const report = plan.muos?.systems.find((s) => s.esdeKey === 'weirdsystem');
    expect(report?.supported).toBe(false);
    expect(report?.catalogue).toBeUndefined();
  });
});

// ── Generated documents (§18.4, task 16.7) ───────────────────────────────────

describe('planMuosExport — generated text and name documents (§18.4)', () => {
  it('writes the description verbatim to text/<basename>.txt', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    const desc = staticDoc(
      plan.documents,
      'MUOS/info/catalogue/Nintendo Game Boy Advance/text/Golden Sun (USA, Europe).txt',
    );
    // The gamelist's &amp; parses to a literal & in the written description.
    expect(desc?.content).toBe('Isaac & his friends set out to save Weyard.');
  });

  it('writes name/<folder>.json keyed by lowercased basename, only when name differs', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    const nameDoc = plan.documents.find((d) => d.path === 'MUOS/info/name/gba.json');
    expect(nameDoc?.kind).toBe('json-merge');
    if (nameDoc?.kind === 'json-merge') {
      expect(nameDoc.entries['golden sun (usa, europe)']).toBe('Golden Sun');
      // A game whose <name> equals its basename is not written.
      expect(Object.keys(nameDoc.entries).some((k) => k.startsWith('homebrew'))).toBe(false);
    }
  });

  it('writes folder.json and a folder label from the system full name', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    const folderJson = plan.documents.find((d) => d.path === 'MUOS/info/name/folder.json');
    expect(folderJson?.kind).toBe('json-merge');
    if (folderJson?.kind === 'json-merge') {
      expect(folderJson.entries['gba']).toBeTruthy();
    }
    expect(staticDoc(plan.documents, 'MUOS/info/catalogue/Folder/text/gba.txt')).toBeDefined();
  });
});

// ── Favourites collection (§18.5, task 16.8) ─────────────────────────────────

describe('planMuosExport — favourites collection (§18.5)', () => {
  it('is off by default', async () => {
    const plan = planMuosExport(await buildIndex(), { kind: 'systems', systems: ['gba'] });
    expect(plan.documents.some((d) => d.path.includes('/collection/'))).toBe(false);
    expect(plan.muos?.collection).toBeUndefined();
  });

  it('writes one .cfg per favourite, named by FNV-1a of the on-device path, SD1 by default', async () => {
    const plan = planMuosExport(
      await buildIndex(),
      { kind: 'systems', systems: ['gba'] },
      { favourites: true },
    );
    const onDevice = '/mnt/mmc/ROMS/gba/Golden Sun (USA, Europe).gba';
    const hash = fnv1a32Hex(onDevice);
    const cfg = staticDoc(
      plan.documents,
      `MUOS/info/collection/Favourites/Golden Sun (USA, Europe)-${hash}.cfg`,
    );
    expect(cfg).toBeDefined();
    expect(cfg?.content).toBe(`${onDevice}\ngba\nGolden Sun`);
    expect(plan.muos?.collection).toMatchObject({
      name: 'Favourites',
      mount: '/mnt/mmc',
      games: 1,
    });
  });

  it('uses the SD2 mount when chosen', async () => {
    const plan = planMuosExport(
      await buildIndex(),
      { kind: 'systems', systems: ['gba'] },
      { favourites: true, sdSlot: 'sd2' },
    );
    expect(plan.muos?.collection?.mount).toBe('/mnt/sdcard');
    const cfg = plan.documents.find((d) => d.path.includes('/collection/Favourites/'));
    expect(cfg?.kind === 'static' ? cfg.content.startsWith('/mnt/sdcard/ROMS/gba/') : false).toBe(
      true,
    );
  });
});

// ── Merge and collision handling (§18.2, task 16.6) ──────────────────────────

describe('planMuosExport — merge and collisions (§18.2)', () => {
  it('merges two ES-DE systems that share a muOS folder and reports a basename collision', () => {
    const index = makeIndex([
      makeSystem('mame', [makeGame('mame', 'Street Fighter', 'zip')]),
      makeSystem('fbneo', [makeGame('fbneo', 'Street Fighter', 'zip')]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' });

    // Both land in ROMS/arcade; only one file claims the destination.
    const arcadeRoms = plan.files.filter(
      (f) => f.role === 'rom' && f.path.startsWith('ROMS/arcade/'),
    );
    expect(arcadeRoms).toHaveLength(1);

    // The clash is reported, not silently overwritten.
    const collision = plan.muos?.collisions.find(
      (c) => c.path === 'ROMS/arcade/Street Fighter.zip',
    );
    expect(collision?.sources).toHaveLength(2);

    // The two systems appear as one merged folder in the preflight.
    const arcade = plan.muos?.systems.find((s) => s.folder === 'arcade');
    expect(arcade?.mergedFrom).toEqual(expect.arrayContaining(['mame', 'fbneo']));
  });

  it('shares one catalogue across megadrive + genesis without a folder collision', () => {
    const index = makeIndex([
      makeSystem('megadrive', [withCover(makeGame('megadrive', 'Sonic', 'md'))]),
      makeSystem('genesis', [withCover(makeGame('genesis', 'Golden Axe', 'md'))]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' }, { artwork: ['box'] });

    // Separate ROM folders (kept as keyed), one shared artwork catalogue.
    expect(plan.files.some((f) => f.path === 'ROMS/megadrive/Sonic.md')).toBe(true);
    expect(plan.files.some((f) => f.path === 'ROMS/genesis/Golden Axe.md')).toBe(true);
    const catalogues = new Set(
      plan.files.filter((f) => f.role === 'media').map((f) => f.path.split('/')[3]),
    );
    expect([...catalogues]).toEqual(['Sega Mega Drive - Genesis']);
  });
});

describe('planMuosExport — a ROM that loses its destination (§18.2)', () => {
  it('writes nothing for the losing game: no name, no art, no favourite, no count', () => {
    // mame comes first in the index, so its Street Fighter.zip wins the folder.
    const fighter = (system: string): IndexedGame =>
      withMetadata(withCover(makeGame(system, 'Street Fighter', 'zip')), {
        name: `SF (${system})`,
        favorite: true,
      });
    const index = makeIndex([
      makeSystem('mame', [fighter('mame')]),
      makeSystem('fbneo', [fighter('fbneo')]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' }, { artwork: ['box'], favourites: true });

    const names = plan.documents.find((d) => d.path === 'MUOS/info/name/arcade.json');
    expect(names?.kind === 'json-merge' ? names.entries['street fighter'] : undefined).toBe(
      'SF (mame)',
    );
    expect(plan.games).toBe(1);
    expect(plan.muos?.collection?.games).toBe(1);
    // The one real clash is the ROM; the loser's cover is not a second one.
    expect(plan.muos?.collisions.map((c) => c.path)).toEqual(['ROMS/arcade/Street Fighter.zip']);
    expect(plan.files.find((f) => f.path.endsWith('/box/Street Fighter.png'))?.from).toContain(
      '/mame/',
    );
  });

  it('does not call one cover shared by a .cue and its .bin a collision', () => {
    // Media joins on basename (§2.2), so both files carry the same cover and
    // description: one write serves both, and the game does have a box.
    const ridgeRacer = (extension: string): IndexedGame =>
      withMetadata(withCover(makeGame('psx', 'Ridge Racer (USA)', extension)), { desc: 'Race.' });
    const index = makeIndex([makeSystem('psx', [ridgeRacer('bin'), ridgeRacer('cue')])]);
    const plan = planMuosExport(index, { kind: 'library' }, { artwork: ['box'] });
    expect(plan.muos?.collisions).toEqual([]);
    expect(plan.muos?.gamesWithoutBox).toBe(0);
    expect(plan.files.filter((f) => f.role === 'media')).toHaveLength(1);
  });
});

// ── Multi-disc playlists (§22.10, task 26.2) ─────────────────────────────────

describe('planMuosExport — multi-disc playlists (§22.10)', () => {
  const FF7 = 'Final Fantasy VII (USA)';
  const disc = (number: number, extension = 'cue'): IndexedGame =>
    makeGame('psx', `${FF7} (Disc ${number})`, extension);
  const options = { multiDiscPlaylists: true, artwork: ['box'] } as const;

  /** Every destination has one writer — a file or a document, never both or two. */
  function expectOneWriterPerPath(plan: ExportPlan): void {
    const paths = [...plan.files, ...plan.documents].map((entry) => entry.path.toLowerCase());
    expect(paths.filter((path, at) => paths.indexOf(path) !== at)).toEqual([]);
  }

  it('leaves a single-disc redump and its tracks exactly where they were (review H6)', () => {
    const index = makeIndex([
      makeSystem('psx', [
        makeGame('psx', 'Ridge Racer (USA)', 'cue'),
        makeGame('psx', 'Ridge Racer (USA) (Track 01)', 'bin'),
        makeGame('psx', 'Ridge Racer (USA) (Track 02)', 'bin'),
      ]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    expect(plan.files.filter((f) => f.role === 'rom').map((f) => f.path)).toEqual([
      'ROMS/psx/Ridge Racer (USA).cue',
      'ROMS/psx/Ridge Racer (USA) (Track 01).bin',
      'ROMS/psx/Ridge Racer (USA) (Track 02).bin',
    ]);
    expect(plan.documents.some((d) => d.path.endsWith('.m3u'))).toBe(false);
  });

  it('moves each disc’s tracks with its sheet, and lists only the sheets (review H6)', () => {
    const index = makeIndex([
      makeSystem('psx', [disc(1, 'bin'), disc(1), disc(2, 'bin'), disc(2)]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    const roms = plan.files.filter((f) => f.role === 'rom').map((f) => f.path);
    expect(roms.every((path) => path.startsWith('ROMS/psx/.discs/'))).toBe(true);
    expect(roms).toHaveLength(4);
    expect(staticDoc(plan.documents, 'ROMS/psx/Final Fantasy VII.m3u')?.content).toBe(
      `.discs/${FF7} (Disc 1).cue\n.discs/${FF7} (Disc 2).cue\n`,
    );
  });

  it('claims the playlist’s path, and defers to the library’s own .m3u (review M29)', () => {
    // The user's playlist names the discs where they are; moving them would
    // break it, and writing ours beside it would make two writers of one file.
    const index = makeIndex([
      makeSystem('psx', [disc(1), disc(2), makeGame('psx', 'Final Fantasy VII', 'm3u')]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    expectOneWriterPerPath(plan);
    expect(plan.documents.some((d) => d.path.endsWith('.m3u'))).toBe(false);
    expect(fileAt(plan.files, 'ROMS/psx/Final Fantasy VII.m3u')?.role).toBe('rom');
    expect(fileAt(plan.files, `ROMS/psx/${FF7} (Disc 1).cue`)).toBeDefined();
    expect(plan.muos?.ungroupedDiscSets).toEqual([
      {
        path: 'ROMS/psx/Final Fantasy VII.m3u',
        reason: 'existing-playlist',
        sources: [disc(1).romPath, disc(2).romPath],
      },
    ]);
  });

  it('defers to a library .m3u under another name, even one outside the scope', () => {
    const playlist = makeGame('psx', 'Final Fantasy VII (USA)', 'm3u');
    const index = makeIndex([makeSystem('psx', [disc(1), disc(2), playlist])]);
    const plan = planMuosExport(index, { kind: 'games', games: [disc(1), disc(2)] }, options);
    expect(plan.documents.some((d) => d.path.endsWith('.m3u'))).toBe(false);
    expect(plan.files.some((f) => f.path.includes('/.discs/'))).toBe(false);
    expect(plan.muos?.ungroupedDiscSets.map((set) => set.reason)).toEqual(['existing-playlist']);
  });

  it('leaves a set apart whose playlist name the card cannot store (§18.7)', () => {
    // Each disc's name is fine; the title they share ends in a dot.
    const index = makeIndex([
      makeSystem('psx', [
        makeGame('psx', 'Monsters Inc. (Disc 1)', 'cue'),
        makeGame('psx', 'Monsters Inc. (Disc 2)', 'cue'),
      ]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    expect(plan.documents.some((d) => d.path.endsWith('.m3u'))).toBe(false);
    expect(plan.files.some((f) => f.path.includes('/.discs/'))).toBe(false);
    expect(plan.muos?.ungroupedDiscSets.map((set) => set.reason)).toEqual(['illegal-name']);
  });

  it('reports discs it cannot order instead of grouping them (review M28)', () => {
    const index = makeIndex([makeSystem('psx', [disc(1, 'chd'), disc(1, 'pbp'), disc(2, 'chd')])]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    expect(plan.files.some((f) => f.path.includes('/.discs/'))).toBe(false);
    expect(plan.muos?.ungroupedDiscSets).toHaveLength(1);
    expect(plan.muos?.ungroupedDiscSets[0]).toMatchObject({
      path: `ROMS/psx/${FF7}.m3u`,
      reason: 'ambiguous-discs',
    });
  });

  it('keys every side file to the playlist, once per set (review M30)', () => {
    // Disc 1 is not flagged; discs 2 and 3 are, and disc 2 is in a collection.
    const covered = (number: number): IndexedGame =>
      withMetadata(withCover(disc(number)), {
        name: `Final Fantasy 7 (Disc ${number})`,
        desc: `Disc ${number} blurb.`,
        favorite: number > 1,
        ...(number === 2 ? { collections: ['RPGs'] } : {}),
      });
    const index = makeIndex([makeSystem('psx', [covered(1), covered(2), covered(3)])]);
    const everything = { ...options, favourites: true, customCollections: true };
    const plan = planMuosExport(index, { kind: 'library' }, everything);
    const catalogue = 'MUOS/info/catalogue/Sony PlayStation';

    // No false collision: the discs' covers do not fight over the playlist's.
    expect(plan.muos?.collisions).toEqual([]);
    expectOneWriterPerPath(plan);

    // One box, named for the playlist, from disc 1.
    const boxes = plan.files.filter((f) => f.path.includes('/box/'));
    expect(boxes.map((f) => f.path)).toEqual([`${catalogue}/box/Final Fantasy VII.png`]);
    expect(boxes[0]?.from).toContain(`${FF7} (Disc 1).png`);
    expect(plan.muos?.gamesWithoutBox).toBe(0);

    // The description and the display name belong to the `.m3u`, not to a disc.
    const texts = plan.documents.filter((d) => d.path.startsWith(`${catalogue}/text/`));
    expect(texts.map((d) => d.path)).toEqual([`${catalogue}/text/Final Fantasy VII.txt`]);
    expect(staticDoc(plan.documents, texts[0]!.path)?.content).toBe('Disc 1 blurb.');
    const names = plan.documents.find((d) => d.path === 'MUOS/info/name/psx.json');
    expect(names?.kind === 'json-merge' ? names.entries : undefined).toEqual({
      'final fantasy vii': 'Final Fantasy 7',
    });

    // Any flagged disc makes the set a favourite, and two of them are still
    // one; disc 2's collection is the set's.
    expect(plan.muos?.collection?.games).toBe(1);
    const cfgs = plan.documents.filter((d) => d.path.includes('/collection/'));
    expect(cfgs.map((d) => d.path.split('/')[3])).toEqual(['Favourites', 'RPGs']);
  });

  it('counts a set with no art as one game without a box, not one per disc', () => {
    const index = makeIndex([makeSystem('psx', [disc(1), disc(2), disc(3)])]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    expect(plan.muos?.gamesWithoutBox).toBe(1);
  });

  it('takes the best art any disc has: disc 2’s cover over disc 1’s title screen', () => {
    const titleOnly = {
      ...disc(1),
      media: { titlescreens: `${FIXTURE_ROOT}/Data/psx/titlescreens/${FF7} (Disc 1).png` },
    };
    const index = makeIndex([makeSystem('psx', [titleOnly, withCover(disc(2))])]);
    const plan = planMuosExport(index, { kind: 'library' }, options);
    const box = plan.files.find((f) => f.path.includes('/box/'));
    expect(box?.from).toContain(`/covers/${FF7} (Disc 2).png`);
    expect(box?.mediaType).toBe('covers');
  });
});

// ── FAT32-illegal names (§18.7) ──────────────────────────────────────────────

describe('planMuosExport — FAT32-illegal names (§18.7)', () => {
  it('skips a game whose basename holds an illegal character and reports it', () => {
    const index = makeIndex([
      makeSystem('gba', [makeGame('gba', 'Good Game', 'gba'), makeGame('gba', 'Bad: Name', 'gba')]),
    ]);
    const plan = planMuosExport(index, { kind: 'library' });
    expect(plan.files.some((f) => f.path === 'ROMS/gba/Good Game.gba')).toBe(true);
    expect(plan.files.some((f) => f.path.includes('Bad: Name'))).toBe(false);
    expect(plan.muos?.illegalNames).toContain('Bad: Name.gba');
    expect(plan.games).toBe(1);
  });
});

// ── BIOS to MUOS/bios and the muOS cross-check (§18.6, task 16.9) ────────────

describe('planMuosExport — BIOS (§18.6)', () => {
  const inventory = {
    biosPath: `${FIXTURE_ROOT}/BIOS`,
    scannedAt: '2026-07-23T12:00:00.000Z',
    files: [
      {
        path: `${FIXTURE_ROOT}/BIOS/scph5501.bin`,
        size: 524288,
        mtimeMs: 1,
        md5: '490f666e1afb15b7362b406ed1cea246',
      },
    ],
  };

  it('carries identified BIOS to MUOS/bios/, not BIOS/, when asked', async () => {
    const index = { ...(await buildIndex()), bios: inventory };
    const plan = planMuosExport(index, { kind: 'library' }, { includeBios: true });
    expect(plan.files.some((f) => f.role === 'bios' && f.path === 'MUOS/bios/scph5501.bin')).toBe(
      true,
    );
    expect(plan.files.some((f) => f.path.startsWith('BIOS/'))).toBe(false);
    expect(plan.biosFiles).toBeGreaterThan(0);
  });

  it('cross-checks muOS-expected BIOS against the inventory in the preflight', async () => {
    const index = { ...(await buildIndex()), bios: inventory };
    const plan = planMuosExport(index, { kind: 'systems', systems: ['psx'] });
    const psx = plan.muos?.systems.find((s) => s.esdeKey === 'psx');
    // muOS's psx definition lists BIOS; the one whose MD5 the inventory has is flagged present.
    expect(psx?.bios?.some((b) => b.present)).toBe(true);
  });
});

// ── The pure JSON merge (§18.4) ──────────────────────────────────────────────

describe('mergeNameJson (§18.4)', () => {
  it('keeps existing keys, adds new ones, and sorts', () => {
    const existing = '{"b": "On Device", "a": "Old"}';
    const merged = mergeNameJson(existing, { a: 'New', c: 'Fresh' }, false);
    expect(JSON.parse(merged)).toEqual({ a: 'Old', b: 'On Device', c: 'Fresh' });
  });

  it('lets the export win an existing key only under overwrite', () => {
    const existing = '{"a": "Old"}';
    expect(JSON.parse(mergeNameJson(existing, { a: 'New' }, true))).toEqual({ a: 'New' });
  });

  it('falls back to the export entries when the target is corrupt', () => {
    expect(JSON.parse(mergeNameJson('{ not json', { a: 'X' }, false))).toEqual({ a: 'X' });
    expect(JSON.parse(mergeNameJson(undefined, { a: 'X' }, false))).toEqual({ a: 'X' });
  });
});

// ── FNV-1a 32-bit, matching muOS's fnv_hash_str (§18.5) ──────────────────────

describe('fnv1a32Hex (§18.5)', () => {
  it('matches the canonical FNV-1a 32-bit vectors, uppercase 8-hex', () => {
    expect(fnv1a32Hex('')).toBe('811C9DC5');
    expect(fnv1a32Hex('a')).toBe('E40C292C');
    expect(fnv1a32Hex('foobar')).toBe('BF9CF968');
  });
});

// ── Minimal synthetic index for the merge/collision/illegal-name cases ───────

function makeGame(system: string, basename: string, extension: string): IndexedGame {
  const metadata: GameMetadata = {};
  return {
    system,
    basename,
    romPath: `${FIXTURE_ROOT}/Roms/${system}/${basename}.${extension}`,
    romSize: 1024,
    romMtimeMs: 1,
    extension: `.${extension}`,
    metadata,
    media: {},
    mediaMtimeMs: {},
    scrapeState: 'unscraped',
  };
}

/** A synthetic game with gamelist fields set. */
function withMetadata(game: IndexedGame, metadata: GameMetadata): IndexedGame {
  return { ...game, metadata: { ...game.metadata, ...metadata } };
}

/** Gives a synthetic game a cover so the artwork planner has something to place. */
function withCover(game: IndexedGame): IndexedGame {
  return {
    ...game,
    media: { covers: `${FIXTURE_ROOT}/Data/${game.system}/covers/${game.basename}.png` },
  };
}

function makeSystem(
  key: string,
  games: IndexedGame[],
): { entry: SystemEntry; games: IndexedGame[] } {
  const entry: SystemEntry = {
    key,
    displayName: key.toUpperCase(),
    romPath: `${FIXTURE_ROOT}/Roms/${key}`,
    mediaPath: `${FIXTURE_ROOT}/Data/${key}`,
    gamelistPath: `${FIXTURE_ROOT}/gamelists/${key}/gamelist.xml`,
    extensions: [],
    scrapePlatform: '',
    gameCount: games.length,
    source: 'table',
  };
  return { entry, games };
}

function makeIndex(systems: { entry: SystemEntry; games: IndexedGame[] }[]): LibraryIndex {
  const games: Record<string, IndexedGame[]> = {};
  for (const system of systems) {
    games[system.entry.key] = system.games;
  }
  return {
    schemaVersion: 2,
    rootPath: FIXTURE_ROOT,
    revision: 'r1',
    scannedAt: '2026-07-23T12:00:00.000Z',
    systems: systems.map((system) => system.entry),
    games,
    gameCount: systems.reduce((total, system) => total + system.games.length, 0),
    emptySystems: [],
    mediaOnlySystems: [],
    orphans: { media: [], gamelistEntries: [] },
    warnings: [],
  };
}

describe('custom collections on muOS (§22.7, task 25.3)', () => {
  it('writes each collection as its own muOS collection, natively', async () => {
    // A muOS collection *is* the favourites document under another name, which
    // is the whole reason this can export natively rather than being scoped away.
    const index = await indexWith((game) =>
      game.basename === 'Golden Sun (USA, Europe)'
        ? { ...game.metadata, collections: ['Beat these', 'Co-op night'] }
        : game.metadata,
    );
    const plan = planMuosExport(index, { kind: 'library' }, { customCollections: true });
    const paths = plan.documents.map((document) => document.path);
    expect(paths.some((path) => path.includes('MUOS/info/collection/Beat these/'))).toBe(true);
    expect(paths.some((path) => path.includes('MUOS/info/collection/Co-op night/'))).toBe(true);
  });

  it('writes none of them when the option is off', async () => {
    const index = await indexWith((game) => ({ ...game.metadata, collections: ['Beat these'] }));
    const plan = planMuosExport(index, { kind: 'library' }, {});
    expect(plan.documents.every((document) => !document.path.includes('Beat these'))).toBe(true);
  });

  it('sanitises a name FAT32 cannot store, rather than dropping the collection', async () => {
    // Unlike a ROM basename — which is skipped, because renaming somebody's file
    // is not this app's business — the name here is the app's own label.
    const index = await indexWith((game) => ({ ...game.metadata, collections: ['Co-op: night?'] }));
    const plan = planMuosExport(index, { kind: 'library' }, { customCollections: true });
    expect(
      plan.documents.some((document) =>
        document.path.includes('MUOS/info/collection/Co-op- night-/'),
      ),
    ).toBe(true);
  });
});
