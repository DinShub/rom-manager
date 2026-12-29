import type { ExportDocument, ExportFile, ExportFormat, ExportPlan } from './export-plan';
import { mergeGamelists } from './export-plan';
import { applyTargetProfile, resolveTargetProfile } from './target-scan';
import type { TargetDir, TargetListing } from './target-scan';

/**
 * The proof for §19: the case / system joins that decide where a file already
 * lives on the card, the present/absent split that makes sync incremental, and
 * the gamelist merge that keeps what the card already holds.
 */

function planOf(
  files: readonly ExportFile[],
  documents: readonly ExportDocument[] = [],
  format: ExportFormat = 'es-de',
): ExportPlan {
  return {
    format,
    games: files.filter((file) => file.role === 'rom').length,
    systems: [...new Set(files.map((file) => file.system))],
    files: [...files],
    documents: [...documents],
    biosFiles: files.filter((file) => file.role === 'bios').length,
    romBytes: files
      .filter((file) => file.role === 'rom')
      .reduce((sum, file) => sum + (file.bytes ?? 0), 0),
  };
}

function rom(path: string, system: string, bytes = 100): ExportFile {
  return { from: `/src/${path}`, path, role: 'rom', system, bytes };
}

function media(path: string, system: string): ExportFile {
  return { from: `/src/${path}`, path, role: 'media', system, mediaType: 'covers' };
}

/** Builds a listing from `{ 'rel/path': { dirs, files } }`, root under the empty key. */
function listingOf(entries: Record<string, { dirs?: string[]; files?: string[] }>): TargetListing {
  const dirs: Record<string, TargetDir> = {};
  for (const [path, entry] of Object.entries(entries)) {
    dirs[path] = { path, dirs: entry.dirs ?? [], files: entry.files ?? [] };
  }
  return { dirs };
}

describe('resolveTargetProfile — ES-DE joins (task 18.4)', () => {
  it('folds Roms↔roms and gba↔GBA to the card’s own case', () => {
    const plan = planOf([rom('Roms/gba/Golden Sun (USA).gba', 'gba')]);
    const listing = listingOf({
      '': { dirs: ['roms'] },
      roms: { dirs: ['GBA'] },
      'roms/GBA': { files: [] },
    });
    const profile = resolveTargetProfile('es-de', plan, listing);
    const { plan: synced } = applyTargetProfile(plan, profile, { overwrite: false });

    // The ROM is absent (folder empty) → kept, but written under the card's case.
    expect(synced.files).toHaveLength(1);
    expect(synced.files[0]?.path).toBe('roms/GBA/Golden Sun (USA).gba');
    expect(profile.reconciliations).toContainEqual({ from: 'gba', to: 'GBA' });
  });

  it('drops a ROM already on the card, keeps an absent one', () => {
    const plan = planOf([rom('Roms/gba/Present.gba', 'gba'), rom('Roms/gba/Absent.gba', 'gba')]);
    const listing = listingOf({
      '': { dirs: ['Roms'] },
      Roms: { dirs: ['gba'] },
      'Roms/gba': { files: ['present.gba'] }, // case-insensitive filename match
    });
    const profile = resolveTargetProfile('es-de', plan, listing);
    const { plan: synced, diff } = applyTargetProfile(plan, profile, { overwrite: false });

    expect(synced.files.map((file) => file.path)).toEqual(['Roms/gba/Absent.gba']);
    expect(diff).toMatchObject({ gamesInScope: 2, gamesNew: 1, gamesPresent: 1, filesToCopy: 1 });
  });

  it('is per-file: a present ROM is skipped while its absent cover copies', () => {
    const plan = planOf([
      rom('Roms/gba/Zelda.gba', 'gba'),
      media('ES-DE/downloaded_media/gba/covers/Zelda.png', 'gba'),
    ]);
    const listing = listingOf({
      '': { dirs: ['Roms', 'ES-DE'] },
      Roms: { dirs: ['gba'] },
      'Roms/gba': { files: ['Zelda.gba'] },
      'ES-DE': { dirs: ['downloaded_media'] },
      'ES-DE/downloaded_media': { dirs: ['gba'] },
      'ES-DE/downloaded_media/gba': { dirs: ['covers'] },
      'ES-DE/downloaded_media/gba/covers': { files: [] }, // no cover yet
    });
    const profile = resolveTargetProfile('es-de', plan, listing);
    const { plan: synced, diff } = applyTargetProfile(plan, profile, { overwrite: false });

    expect(synced.files.map((file) => file.path)).toEqual([
      'ES-DE/downloaded_media/gba/covers/Zelda.png',
    ]);
    expect(diff.gamesNew).toBe(0); // the ROM is present, so the game is not "new"
    expect(diff.filesToCopy).toBe(1);
  });

  it('Overwrite keeps every file, present or not', () => {
    const plan = planOf([rom('Roms/gba/Present.gba', 'gba')]);
    const listing = listingOf({
      '': { dirs: ['Roms'] },
      Roms: { dirs: ['gba'] },
      'Roms/gba': { files: ['Present.gba'] },
    });
    const profile = resolveTargetProfile('es-de', plan, listing);
    const { plan: synced, diff } = applyTargetProfile(plan, profile, { overwrite: true });

    expect(synced.files).toHaveLength(1);
    expect(diff).toMatchObject({ filesPresent: 1, filesToCopy: 1 });
  });

  it('an empty card is an identity remap — the plan is untouched (§19.7)', () => {
    const plan = planOf(
      [rom('Roms/gba/Zelda.gba', 'gba')],
      [
        {
          kind: 'gamelist',
          path: 'ES-DE/gamelists/gba/gamelist.xml',
          system: 'gba',
          basenames: ['Zelda'],
        },
      ],
    );
    const profile = resolveTargetProfile('es-de', plan, listingOf({ '': {} }));
    const { plan: synced, diff } = applyTargetProfile(plan, profile, { overwrite: false });

    expect(synced.files.map((file) => file.path)).toEqual(['Roms/gba/Zelda.gba']);
    expect(diff.gamesNew).toBe(1);
    expect(profile.reconciliations).toEqual([]);
    expect(profile.categories.find((category) => category.label === 'ROMs')?.created).toBe(true);
    // The gamelist document is marked to merge, but into a card that has none it
    // is a plain write (the executor takes the filtered list verbatim, §19.7).
    expect(synced.documents[0]).toMatchObject({ kind: 'gamelist', mergeTarget: true });
  });
});

describe('resolveTargetProfile — muOS system equivalence (task 18.4)', () => {
  it('resolves gba into the card’s existing nintendogba folder, not a second one', () => {
    const plan = planOf([rom('ROMS/gba/Sonic.gba', 'gba')], [], 'muos');
    const listing = listingOf({
      '': { dirs: ['ROMS'] },
      ROMS: { dirs: ['nintendogba'] },
      'ROMS/nintendogba': { files: [] },
    });
    const profile = resolveTargetProfile('muos', plan, listing);
    const { plan: synced } = applyTargetProfile(plan, profile, { overwrite: false });

    expect(synced.files[0]?.path).toBe('ROMS/nintendogba/Sonic.gba');
    expect(profile.reconciliations).toContainEqual({ from: 'gba', to: 'nintendogba' });
  });

  it('matches GBA to gba by muOS’s own normalisation too', () => {
    const plan = planOf([rom('ROMS/gba/Sonic.gba', 'gba')], [], 'muos');
    const listing = listingOf({
      '': { dirs: ['ROMS'] },
      ROMS: { dirs: ['GBA'] },
      'ROMS/GBA': { files: ['Sonic.gba'] },
    });
    const { diff } = applyTargetProfile(plan, resolveTargetProfile('muos', plan, listing), {
      overwrite: false,
    });
    expect(diff.gamesNew).toBe(0); // found in ROMS/GBA
  });

  it('matches a catalogue folder case-insensitively, keeping the card’s spelling', () => {
    const plan = planOf(
      [
        {
          from: '/src/box.png',
          path: 'MUOS/info/catalogue/Nintendo Game Boy Advance/box/Sonic.png',
          role: 'media',
          system: 'gba',
          mediaType: 'covers',
        },
      ],
      [],
      'muos',
    );
    const listing = listingOf({
      '': { dirs: ['MUOS'] },
      MUOS: { dirs: ['info'] },
      'MUOS/info': { dirs: ['catalogue'] },
      'MUOS/info/catalogue': { dirs: ['nintendo game boy advance'] },
      'MUOS/info/catalogue/nintendo game boy advance': { dirs: ['box'] },
      'MUOS/info/catalogue/nintendo game boy advance/box': { files: [] },
    });
    const profile = resolveTargetProfile('muos', plan, listing);
    const { plan: synced } = applyTargetProfile(plan, profile, { overwrite: false });
    expect(synced.files[0]?.path).toBe(
      'MUOS/info/catalogue/nintendo game boy advance/box/Sonic.png',
    );
  });
});

describe('mergeGamelists (task 18.5, §19.4)', () => {
  const cardXml = [
    '<?xml version="1.0"?>',
    '<gameList>',
    '\t<game>',
    '\t\t<path>./OnCard.gba</path>',
    '\t\t<name>On Card</name>',
    '\t\t<scrap-source>device</scrap-source>',
    '\t</game>',
    '</gameList>',
    '',
  ].join('\r\n');

  const runXml = [
    '<?xml version="1.0"?>',
    '<gameList>',
    '\t<game>',
    '\t\t<path>./OnCard.gba</path>',
    '\t\t<name>Renamed On Card</name>',
    '\t</game>',
    '\t<game>',
    '\t\t<path>./New Game.gba</path>',
    '\t\t<name>New Game</name>',
    '\t</game>',
    '</gameList>',
    '',
  ].join('\r\n');

  it('keeps the card’s entries and unions in the run’s new ones', () => {
    const merged = mergeGamelists(cardXml, runXml, false);
    expect(merged).toContain('<name>On Card</name>'); // card wins its own game
    expect(merged).toContain('<scrap-source>device</scrap-source>'); // and keeps foreign fields
    expect(merged).not.toContain('Renamed On Card'); // the run does not overwrite it
    expect(merged).toContain('<name>New Game</name>'); // the genuinely new game is added
  });

  it('lets the run win a conflict under overwrite, keeping the card’s foreign fields', () => {
    const merged = mergeGamelists(cardXml, runXml, true);
    expect(merged).toContain('<name>Renamed On Card</name>');
    expect(merged).toContain('<scrap-source>device</scrap-source>');
    expect(merged).toContain('<name>New Game</name>');
  });

  it('takes the filtered source list verbatim when the card has no gamelist (§19.7)', () => {
    expect(mergeGamelists(undefined, runXml, false)).toBe(runXml);
  });

  it('adds a new game to the card with every field it had, not only managed ones (M6)', () => {
    const run = [
      '<?xml version="1.0"?>',
      '<gameList>',
      '\t<game id="42" source="ScreenScraper.fr">',
      '\t\t<path>./New Game.gba</path>',
      '\t\t<name>New Game</name>',
      '\t\t<altemulator>mGBA</altemulator>',
      '\t\t<completed>true</completed>',
      '\t</game>',
      '</gameList>',
      '',
    ].join('\r\n');

    const merged = mergeGamelists(cardXml, run, false);

    expect(merged).toContain('<game id="42" source="ScreenScraper.fr">');
    expect(merged).toContain('<altemulator>mGBA</altemulator>');
    expect(merged).toContain('<completed>true</completed>');
    expect(merged).toContain('<scrap-source>device</scrap-source>');
  });

  it('refuses to merge into a card gamelist it cannot read as one (M12)', () => {
    expect(() => mergeGamelists('<games><g/></games>', runXml, false)).toThrow(
      expect.objectContaining({ code: 'io' }),
    );
  });
});

describe('resolveTargetProfile — ES-DE real on-disk layout (§19.3)', () => {
  // A real ES-DE 3.x card: media under ES-DE/downloaded_media, gamelists under
  // ES-DE/gamelists, BIOS under Games/BIOS (with a near-empty BIOS/ beside it).
  const esdeCard = () =>
    listingOf({
      '': { dirs: ['ROMs', 'ES-DE', 'Games', 'BIOS'] },
      ROMs: { dirs: ['gba'] },
      'ROMs/gba': { files: ['Golden Sun (USA, Europe).gba'] },
      'ES-DE': { dirs: ['downloaded_media', 'gamelists', 'themes'] },
      'ES-DE/downloaded_media': { dirs: ['gba'] },
      'ES-DE/downloaded_media/gba': { dirs: ['covers'] },
      'ES-DE/downloaded_media/gba/covers': { files: ['Golden Sun (USA, Europe).png'] },
      'ES-DE/gamelists': { dirs: ['gba'] },
      'ES-DE/gamelists/gba': { files: ['gamelist.xml'] },
      Games: { dirs: ['BIOS', 'PSP'] },
      'Games/BIOS': { files: ['scph5501.bin', 'gba_bios.bin', 'dc_boot.bin'] },
      BIOS: { files: ['SCPH1001.BIN'] },
    });

  const bios = (name: string, system: string): ExportFile => ({
    from: `/src/${name}`,
    path: `BIOS/${name}`,
    role: 'bios',
    system,
  });

  it('resolves media, gamelists and BIOS to the card’s real ES-DE folders', () => {
    const plan = planOf(
      [
        rom('Roms/gba/Golden Sun (USA, Europe).gba', 'gba'),
        media('ES-DE/downloaded_media/gba/covers/Golden Sun (USA, Europe).png', 'gba'),
        bios('scph5501.bin', 'psx'),
      ],
      [
        {
          kind: 'gamelist',
          path: 'ES-DE/gamelists/gba/gamelist.xml',
          system: 'gba',
          basenames: ['Golden Sun (USA, Europe)'],
        },
      ],
    );
    const profile = resolveTargetProfile('es-de', plan, esdeCard());
    const byLabel = new Map(profile.categories.map((category) => [category.label, category]));

    expect(byLabel.get('Media')).toMatchObject({ path: 'ES-DE/downloaded_media', created: false });
    expect(byLabel.get('Gamelists')).toMatchObject({ path: 'ES-DE/gamelists', created: false });
    // The populated Games/BIOS wins over the near-empty BIOS/.
    expect(byLabel.get('BIOS')).toMatchObject({ path: 'Games/BIOS', created: false });

    const { plan: synced, diff } = applyTargetProfile(plan, profile, { overwrite: false });
    // Everything is already on the card in its real place → nothing to copy, no fork.
    expect(diff).toMatchObject({ gamesNew: 0, filesToCopy: 0 });
    // The gamelist merges into the card's own ES-DE/gamelists, not a fresh top-level one.
    expect(synced.documents[0]).toMatchObject({
      kind: 'gamelist',
      path: 'ES-DE/gamelists/gba/gamelist.xml',
      mergeTarget: true,
    });
  });

  it('writes a genuinely new game into the card’s ES-DE folders, never a second tree', () => {
    const plan = planOf([
      rom('Roms/gba/Metroid Fusion (USA).gba', 'gba'),
      media('ES-DE/downloaded_media/gba/covers/Metroid Fusion (USA).png', 'gba'),
    ]);
    const profile = resolveTargetProfile('es-de', plan, esdeCard());
    const { plan: synced, diff } = applyTargetProfile(plan, profile, { overwrite: false });

    expect(diff.gamesNew).toBe(1);
    expect(synced.files.map((file) => file.path)).toEqual([
      'ROMs/gba/Metroid Fusion (USA).gba',
      'ES-DE/downloaded_media/gba/covers/Metroid Fusion (USA).png',
    ]);
  });

  const syncOne = (listing: TargetListing) => {
    const plan = planOf(
      [
        rom('Roms/gba/Zelda.gba', 'gba'),
        media('ES-DE/downloaded_media/gba/covers/Zelda.png', 'gba'),
      ],
      [
        {
          kind: 'gamelist',
          path: 'ES-DE/gamelists/gba/gamelist.xml',
          system: 'gba',
          basenames: ['Zelda'],
        },
      ],
    );
    const profile = resolveTargetProfile('es-de', plan, listing);
    return applyTargetProfile(plan, profile, { overwrite: false }).plan;
  };

  it('repairs a card from an older export: Data/ + gamelists/ do not count as ES-DE folders', () => {
    const synced = syncOne(
      listingOf({
        '': { dirs: ['Roms', 'Data', 'gamelists'] },
        Roms: { dirs: ['gba'] },
        'Roms/gba': { files: ['Zelda.gba'] },
        Data: { dirs: ['gba'] },
        'Data/gba': { dirs: ['covers'] },
        'Data/gba/covers': { files: ['Zelda.png'] },
        gamelists: { dirs: ['gba'] },
        'gamelists/gba': { files: ['gamelist.xml'] },
      }),
    );
    expect(synced.files.map((file) => file.path)).toEqual([
      'ES-DE/downloaded_media/gba/covers/Zelda.png', // the ROM is already there
    ]);
    expect(synced.documents[0]?.path).toBe('ES-DE/gamelists/gba/gamelist.xml');
  });

  it('writes straight into a target that is itself the ES-DE folder', () => {
    const synced = syncOne(
      listingOf({
        '': { dirs: ['downloaded_media', 'gamelists'] },
        downloaded_media: { dirs: [] },
        gamelists: { dirs: [] },
      }),
    );
    expect(synced.files.map((file) => file.path)).toContain(
      'downloaded_media/gba/covers/Zelda.png',
    );
    expect(synced.documents[0]?.path).toBe('gamelists/gba/gamelist.xml');
  });
});
