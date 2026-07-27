/**
 * Real-filesystem smoke test for Phase 17 (§8.6 — normalize display names).
 *
 * The unit tests drive the pure `normalizeGameName` / `planNameNormalization`;
 * this drives them over a scanned temp library *and* exercises the one path
 * vitest cannot reach — the real `GamelistStore.writeMetadataBatch` (task 17.7):
 * the atomic gamelist writes with their `.bak`, a single index patch for the
 * whole batch, and `name` marked hand-edited so a later overwrite-scrape leaves
 * it alone (§8.1). It proves a whole unscraped library is cleaned in one pass,
 * disc markers survive, and an already-tidy name is untouched.
 *
 * Bundled and run by `scripts/smoke-phase17.mjs`.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { GamelistStore } from '../electron/library/gamelist-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { findGame, mergeScan } from '../src/shared/library/library-index';
import type { IndexedGame } from '../src/shared/library/library-index';
import type { GameMetadata } from '../src/shared/library/model';
import { planNameNormalization } from '../src/shared/library/normalize-name';
import { scanLibrary } from '../src/shared/library/scanner';

/** The game's complete new metadata with only `<name>` changed (§6 write scope). */
function applyName(metadata: GameMetadata, name: string): GameMetadata {
  return { ...metadata, name };
}

const noopLogger: any = {
  child: () => noopLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  log: () => {},
  filePath: '',
};

const settingsStub: any = {
  read: async () => ({ gamelistLocation: { mode: 'gamelists' } }),
};

let failures = 0;
function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}`);
  }
}

async function exists(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined)) !== undefined;
}

function systeminfo(key: string, full: string, exts: string): string {
  return `System name:\n${key}\n\nFull system name:\n${full}\n\nSupported file extensions:\n${exts}\n\nPlatform (for scraping):\n${key}\n`;
}

// gba's gamelist holds only Advance Wars, already scraped to a clean name — the
// other gba ROMs are unscraped and show their raw basenames.
const GBA_GAMELIST = [
  '<?xml version="1.0"?>',
  '<gameList>',
  '\t<game>',
  '\t\t<path>./Advance Wars (USA).gba</path>',
  '\t\t<name>Advance Wars</name>',
  '\t\t<scrap-source>skraper</scrap-source>',
  '\t</game>',
  '</gameList>',
  '',
].join('\r\n');

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rommgr-p17-'));
  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p17-ud-'));
  console.log(`temp library: ${root}`);

  const write = async (rel: string, contents: string): Promise<void> => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  };

  // ── A small unscraped library with tag-laden filenames ──────────────────────
  await write('Roms/gba/systeminfo.txt', systeminfo('gba', 'Nintendo Game Boy Advance', '.gba'));
  await write('Roms/gba/Golden Sun (USA, Europe).gba', 'ROM-GS');
  await write('Roms/gba/Advance Wars (USA).gba', 'ROM-AW');
  await write('Roms/gba/Sonic Advance (USA).gba', 'ROM-S1');
  await write('Roms/gba/Sonic Advance (Europe).gba', 'ROM-S2');
  await write('gamelists/gba/gamelist.xml', GBA_GAMELIST);

  await write('Roms/psx/systeminfo.txt', systeminfo('psx', 'Sony PlayStation', '.chd'));
  await write('Roms/psx/Final Fantasy VII (USA) (Disc 1).chd', 'ROM-FF1');
  await write('Roms/psx/Final Fantasy VII (USA) (Disc 2).chd', 'ROM-FF2');

  // ── Scan and persist the index ──────────────────────────────────────────────
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  const index = mergeScan(undefined, scan, { revision: 'r1' });
  const indexes = new IndexStore(userData, noopLogger);
  await indexes.save(index, { durationMs: 0 });

  const allGames: IndexedGame[] = Object.values(index.games).flat();
  check('scan found all six games', allGames.length === 6);

  // ── The pure plan (tasks 17.1–17.3) ─────────────────────────────────────────
  console.log('plan:');
  const rows = planNameNormalization(allGames);
  const byBase = new Map(rows.map((r) => [r.game.basename, r]));

  check(
    'Golden Sun (USA, Europe) → Golden Sun',
    byBase.get('Golden Sun (USA, Europe)')?.proposed === 'Golden Sun',
  );
  check(
    'scraped "Advance Wars" is already tidy (unchanged)',
    byBase.get('Advance Wars (USA)')?.changed === false &&
      byBase.get('Advance Wars (USA)')?.proposed === 'Advance Wars',
  );
  check(
    'the two Sonic dumps flag a duplicate',
    byBase.get('Sonic Advance (USA)')?.duplicate === true &&
      byBase.get('Sonic Advance (Europe)')?.duplicate === true,
  );
  check(
    'disc markers are kept and stay distinct',
    byBase.get('Final Fantasy VII (USA) (Disc 1)')?.proposed === 'Final Fantasy VII (Disc 1)' &&
      byBase.get('Final Fantasy VII (USA) (Disc 2)')?.proposed === 'Final Fantasy VII (Disc 2)' &&
      byBase.get('Final Fantasy VII (USA) (Disc 1)')?.duplicate === false,
  );
  const changed = rows.filter((r) => r.changed);
  check('five of six names would change', changed.length === 5);

  // ── The real batch write (task 17.7) ────────────────────────────────────────
  console.log('apply:');
  const patches: unknown[] = [];
  const gamelists = new GamelistStore(
    nodeLibraryFs,
    indexes,
    settingsStub,
    noopLogger,
    (_r, diff) => patches.push(diff),
  );
  const result = await gamelists.writeMetadataBatch({
    rootPath: root,
    edits: [
      ...changed.map((row) => ({
        system: row.game.system,
        romPath: row.game.romPath,
        metadata: applyName(row.game.metadata, row.proposed),
        manual: true,
      })),
      // Best-effort: an edit for a ROM the index never knew is skipped, not fatal.
      { system: 'gba', romPath: path.join(root, 'Roms/gba/Ghost.gba'), metadata: { name: 'x' } },
    ],
  });

  check('wrote exactly the five real edits (bogus skipped)', result.written === 5);
  check('the whole batch emitted a single index patch', patches.length === 1);

  const gbaXml = await readFile(path.join(root, 'gamelists/gba/gamelist.xml'), 'utf8');
  const psxXml = await readFile(path.join(root, 'gamelists/psx/gamelist.xml'), 'utf8');
  check('gba gamelist gained <name>Golden Sun</name>', gbaXml.includes('<name>Golden Sun</name>'));
  check(
    'both Sonic dumps written as <name>Sonic Advance</name>',
    gbaXml.split('<name>Sonic Advance</name>').length === 3,
  );
  check(
    'gba keeps the foreign <scrap-source>',
    gbaXml.includes('<scrap-source>skraper</scrap-source>'),
  );
  check('Advance Wars left untouched', gbaXml.includes('<name>Advance Wars</name>'));
  check(
    'psx gamelist created with disc-marked names',
    psxXml.includes('<name>Final Fantasy VII (Disc 1)</name>') &&
      psxXml.includes('<name>Final Fantasy VII (Disc 2)</name>'),
  );
  check(
    'a normalized name is marked hand-edited (protected from overwrite-scrape)',
    gbaXml.includes('<rommanager-manual>name</rommanager-manual>'),
  );
  check(
    'a .bak was kept for the gba gamelist',
    await exists(path.join(root, 'gamelists/gba/gamelist.xml.bak')),
  );

  // ── The index was patched in place, no rescan needed ────────────────────────
  const patched = indexes.current(root)!;
  const goldenSun = findGame(
    patched,
    'gba',
    path.join(root, 'Roms/gba/Golden Sun (USA, Europe).gba'),
  );
  check('index entry now carries the cleaned name', goldenSun?.metadata.name === 'Golden Sun');
  check(
    'index entry marks name as a manual field',
    goldenSun?.metadata.manualFields?.includes('name') === true,
  );

  // ── Re-plan is a no-op — everything is tidy now ─────────────────────────────
  const after = planNameNormalization(Object.values(patched.games).flat());
  check(
    'a second normalize pass finds nothing to change',
    after.every((r) => !r.changed),
  );

  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  await rm(userData, { recursive: true, force: true }).catch(() => undefined);

  console.log(
    failures === 0 ? '\nPhase 17 smoke: all checks passed' : `\nPhase 17 smoke: ${failures} FAILED`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main();
