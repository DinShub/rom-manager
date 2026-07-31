import type { ScanResult } from './model';
import { scanLibrary } from './scanner';
import { MemoryFs } from './testing/memory-fs';

/**
 * §23.13 (task 27.2) end to end: a library that lives inside a Syncthing folder.
 *
 * The unit tests beside `sync-artefacts.ts` pin the patterns; these pin what the
 * *scan* does with them, which is the part that was wrong — every assertion here
 * fails against the previous version.
 */

const ROOT = 'S:/synced-library';

function library(): MemoryFs {
  const fs = new MemoryFs();
  fs.addFile(`${ROOT}/Roms/gba/Sonic Advance (USA).gba`, { size: 4_194_304 });
  // The defect: a conflict copy keeps the real extension.
  fs.addFile(`${ROOT}/Roms/gba/Sonic Advance (USA).sync-conflict-20260731-101112-ABCD123.gba`, {
    size: 4_194_304,
  });
  // In flight, both spellings.
  fs.addFile(`${ROOT}/Roms/gba/~syncthing~Golden Sun (USA).gba.tmp`, { size: 512 });
  fs.addFile(`${ROOT}/Roms/gba/.syncthing.Golden Sun (USA).gba.tmp`, { size: 512 });
  // Syncthing's markers at the folder root.
  fs.addFile(`${ROOT}/Roms/gba/.stignore`, { content: '(?d).stversions\n' });
  fs.addDirectory(`${ROOT}/Roms/gba/.stfolder`);
  // A game that only sounds like an artefact.
  fs.addFile(`${ROOT}/Roms/gba/Conflict Zone (Europe).gba`, { size: 4_194_304 });
  // The versions archive, holding a ROM the user deleted last month.
  fs.addFile(`${ROOT}/Roms/.stversions/gba/Deleted Game (USA).gba`, { size: 4_194_304 });
  fs.addFile(`${ROOT}/Data/.stversions/gba/Deleted Game (USA).png`, { size: 1_024 });
  return fs;
}

async function scan(fs: MemoryFs): Promise<ScanResult> {
  return scanLibrary(fs, { rootPath: ROOT, now: () => new Date('2026-07-31T12:00:00.000Z') });
}

describe('scanning a library inside a Syncthing folder (§23.13, task 27.2)', () => {
  let result: ScanResult;

  beforeAll(async () => {
    result = await scan(library());
  });

  it('indexes the real ROMs and neither of the near-duplicates', () => {
    expect(result.games['gba']?.map((game) => game.basename)).toEqual([
      'Conflict Zone (Europe)',
      'Sonic Advance (USA)',
    ]);
    expect(result.gameCount).toBe(2);
  });

  it('does not walk .stversions as a system', () => {
    expect(result.systems.map((system) => system.key)).toEqual(['gba']);
    expect(result.emptySystems).not.toContain('.stversions');
    expect(result.games['.stversions']).toBeUndefined();
  });

  it('does not report Data/.stversions as media without ROMs', () => {
    expect(result.mediaOnlySystems).toEqual([]);
  });

  it('says out loud that it left conflict copies out (warn, never filter)', () => {
    const warning = result.warnings.find((entry) => entry.code === 'sync-conflicts');
    expect(warning?.system).toBe('gba');
    expect(warning?.message).toContain('1 Syncthing conflict copy');
    expect(warning?.message).toContain('Sonic Advance (USA).sync-conflict-');
  });

  it('says nothing about conflicts in a library that has none', async () => {
    const fs = new MemoryFs();
    fs.addFile(`${ROOT}/Roms/gba/Sonic Advance (USA).gba`, { size: 4_194_304 });
    const clean = await scan(fs);
    expect(clean.warnings.filter((entry) => entry.code === 'sync-conflicts')).toEqual([]);
  });

  it('does not let markers masquerade as files with the wrong extension', async () => {
    // `.stignore` and a `.tmp` are not evidence that a system's extension list
    // is wrong, so a folder holding only those and no ROM stays quiet about it.
    const fs = new MemoryFs();
    fs.addFile(`${ROOT}/Roms/gba/.stignore`, { content: '' });
    fs.addFile(`${ROOT}/Roms/gba/~syncthing~Golden Sun (USA).gba.tmp`, { size: 512 });
    const quiet = await scan(fs);
    expect(quiet.warnings.filter((entry) => entry.code === 'no-matching-extensions')).toEqual([]);
  });
});
