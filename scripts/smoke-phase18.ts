/**
 * Real-filesystem smoke test for Phase 18 (§19 — incremental export / sync).
 *
 * The unit tests drive the pure joins and the gamelist merge; this drives the
 * whole sync against a temp "card" on the real disk, so the paths vitest cannot
 * reach are exercised: the real `readdir` scan of the card, the case-resolution
 * that writes into the card's **existing** folder instead of forking a second
 * one (§19.6), the incremental copy that skips what is already there, and the
 * ES-DE gamelist **merge** that keeps the games the card already holds (§19.4).
 *
 * Bundled and run by `scripts/smoke-phase18.mjs`.
 */
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildExportPlan } from '../electron/library/export-task';
import { runExport } from '../electron/library/exporter';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { scanExportTargetListing } from '../electron/library/target-scanner';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
import { applyTargetProfile, resolveTargetProfile } from '../src/shared/library/target-scan';

const noopLogger: any = {
  child: () => noopLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  log: () => {},
  filePath: '',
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

const GAMELIST_1 = [
  '<?xml version="1.0"?>',
  '<gameList>',
  '\t<game>',
  '\t\t<path>./Golden Sun (USA, Europe).gba</path>',
  '\t\t<name>Golden Sun</name>',
  '\t\t<scrap-source>device</scrap-source>',
  '\t</game>',
  '\t<game>',
  '\t\t<path>./Advance Wars (USA).gba</path>',
  '\t\t<name>Advance Wars</name>',
  '\t</game>',
  '</gameList>',
  '',
].join('\r\n');

const GAMELIST_2 = GAMELIST_1.replace(
  '</gameList>',
  '\t<game>\r\n\t\t<path>./Metroid Fusion (USA).gba</path>\r\n\t\t<name>Metroid Fusion</name>\r\n\t</game>\r\n</gameList>',
);

async function indexFor(
  root: string,
  userData: string,
  revision: string,
): Promise<{ index: LibraryIndex; store: IndexStore }> {
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  const store = new IndexStore(userData, noopLogger);
  const previous = await store.load(root);
  const index = mergeScan(previous, scan, { revision });
  await store.save(index, { durationMs: 0 });
  return { index, store };
}

async function syncTo(
  index: LibraryIndex,
  root: string,
  card: string,
): Promise<{ filesWritten: number; documentsWritten: number; gamesNew: number }> {
  const plan = buildExportPlan(index, 'es-de', { kind: 'library' }, {});
  const listing = await scanExportTargetListing(card, 'es-de');
  const profile = resolveTargetProfile('es-de', plan, listing);
  const { plan: syncPlan, diff } = applyTargetProfile(plan, profile, { overwrite: false });
  const summary = await runExport(nodeLibraryFs, noopLogger, {
    rootPath: root,
    plan: syncPlan,
    target: { kind: 'sync', path: card },
    overwrite: false,
    gamelistLocation: { mode: 'gamelists' },
    signal: new AbortController().signal,
  });
  return {
    filesWritten: summary.filesWritten,
    documentsWritten: summary.documentsWritten,
    gamesNew: diff.gamesNew,
  };
}

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rommgr-p18-'));
  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p18-ud-'));
  const card = await mkdtemp(path.join(tmpdir(), 'rommgr-p18-card-'));
  console.log(`library: ${root}\ncard: ${card}`);

  const write = async (rel: string, contents: string): Promise<void> => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  };

  await write('Roms/gba/systeminfo.txt', systeminfo('gba', 'Nintendo Game Boy Advance', '.gba'));
  await write('Roms/gba/Golden Sun (USA, Europe).gba', 'ROM-GS');
  await write('Roms/gba/Advance Wars (USA).gba', 'ROM-AW');
  await write('gamelists/gba/gamelist.xml', GAMELIST_1);

  // ── First sync into an empty card → a plain first export (§19.7) ────────────
  console.log('first sync (empty card):');
  const first = await indexFor(root, userData, 'r1');
  const s1 = await syncTo(first.index, root, card);
  check('empty card → all games are new', s1.gamesNew === 2);
  check('both ROMs written', s1.filesWritten === 2);
  check(
    'ROM laid under Roms/gba',
    await exists(path.join(card, 'Roms/gba/Golden Sun (USA, Europe).gba')),
  );
  const cardList1 = await readFile(path.join(card, 'ES-DE/gamelists/gba/gamelist.xml'), 'utf8');
  check(
    'card gamelist has both games',
    cardList1.includes('<name>Golden Sun</name>') &&
      cardList1.includes('<name>Advance Wars</name>'),
  );

  // ── The card's folders are differently cased than ours; add a game to source ─
  await rename(path.join(card, 'Roms/gba'), path.join(card, 'Roms/GBA'));
  await rename(path.join(card, 'ES-DE/gamelists/gba'), path.join(card, 'ES-DE/gamelists/GBA'));
  await write('Roms/gba/Metroid Fusion (USA).gba', 'ROM-MF');
  await write('gamelists/gba/gamelist.xml', GAMELIST_2);

  // ── Second sync → only the new game, into the card's own GBA folder ─────────
  console.log('second sync (case-folded card + a new game):');
  const second = await indexFor(root, userData, 'r2');
  const s2 = await syncTo(second.index, root, card);
  check('only the new game is new', s2.gamesNew === 1);
  check('exactly one ROM copied (present ones skipped)', s2.filesWritten === 1);
  check(
    'new ROM landed in the card’s existing GBA folder',
    await exists(path.join(card, 'Roms/GBA/Metroid Fusion (USA).gba')),
  );
  const romFolders = (await readdir(path.join(card, 'Roms'))).filter(
    (name) => name.toLowerCase() === 'gba',
  );
  check(
    'no second gba folder was forked (§19.6)',
    romFolders.length === 1 && romFolders[0] === 'GBA',
  );

  const merged = await readFile(path.join(card, 'ES-DE/gamelists/GBA/gamelist.xml'), 'utf8');
  check(
    'merged gamelist kept the card’s earlier games',
    merged.includes('<name>Golden Sun</name>') && merged.includes('<name>Advance Wars</name>'),
  );
  check('merged gamelist added the new game', merged.includes('<name>Metroid Fusion</name>'));
  check(
    'merge preserved the card’s foreign <scrap-source>',
    merged.includes('<scrap-source>device</scrap-source>'),
  );

  // The present ROM was not rewritten — its bytes are the card's, untouched.
  check(
    'a present ROM was left in place, not re-copied',
    (await readFile(path.join(card, 'Roms/GBA/Golden Sun (USA, Europe).gba'), 'utf8')) === 'ROM-GS',
  );

  // ── A third sync with nothing new is a no-op copy (merge only) ──────────────
  console.log('third sync (nothing new):');
  const s3 = await syncTo(second.index, root, card);
  check('nothing new → no ROMs copied', s3.filesWritten === 0);
  check('no games reported new', s3.gamesNew === 0);

  // ── A card with ES-DE 3.x's REAL layout (media under ES-DE/downloaded_media,
  //    gamelists under ES-DE/gamelists) — the escaped bug from F: (§19.3) ───────
  console.log('real ES-DE layout (ES-DE/downloaded_media + ES-DE/gamelists):');
  const root2 = await mkdtemp(path.join(tmpdir(), 'rommgr-p18b-'));
  const ud2 = await mkdtemp(path.join(tmpdir(), 'rommgr-p18b-ud-'));
  const card2 = await mkdtemp(path.join(tmpdir(), 'rommgr-p18b-card-'));
  const put = async (base: string, rel: string, contents: string): Promise<void> => {
    const full = path.join(base, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  };
  // Source library (the app's own Data/ layout), two games each with a cover.
  await put(
    root2,
    'Roms/gba/systeminfo.txt',
    systeminfo('gba', 'Nintendo Game Boy Advance', '.gba'),
  );
  await put(root2, 'Roms/gba/Golden Sun (USA, Europe).gba', 'ROM-GS');
  await put(root2, 'Roms/gba/Advance Wars (USA).gba', 'ROM-AW');
  await put(root2, 'Data/gba/covers/Golden Sun (USA, Europe).png', 'COVER-GS');
  await put(root2, 'Data/gba/covers/Advance Wars (USA).png', 'COVER-AW');
  await put(root2, 'gamelists/gba/gamelist.xml', GAMELIST_1);
  // Card already holds Golden Sun in ES-DE's real folders (not Data/ / gamelists/).
  await put(card2, 'ROMs/gba/Golden Sun (USA, Europe).gba', 'ROM-GS');
  await put(card2, 'ES-DE/downloaded_media/gba/covers/Golden Sun (USA, Europe).png', 'COVER-GS');
  await put(
    card2,
    'ES-DE/gamelists/gba/gamelist.xml',
    [
      '<?xml version="1.0"?>',
      '<gameList>',
      '\t<game>',
      '\t\t<path>./Golden Sun (USA, Europe).gba</path>',
      '\t\t<name>Golden Sun</name>',
      '\t\t<scrap-source>on-device</scrap-source>',
      '\t</game>',
      '</gameList>',
      '',
    ].join('\r\n'),
  );

  const third = await indexFor(root2, ud2, 'r1');
  const s4 = await syncTo(third.index, root2, card2);
  check('only Advance Wars is new (Golden Sun present in ES-DE folders)', s4.gamesNew === 1);
  check('exactly the new ROM + its cover copied', s4.filesWritten === 2);
  check(
    'new ROM landed under the card’s ROMs/gba',
    await exists(path.join(card2, 'ROMs/gba/Advance Wars (USA).gba')),
  );
  check(
    'new cover landed in the card’s ES-DE/downloaded_media — not a forked Data/',
    await exists(path.join(card2, 'ES-DE/downloaded_media/gba/covers/Advance Wars (USA).png')),
  );
  check('no top-level Data/ was forked', !(await exists(path.join(card2, 'Data'))));
  check('no top-level gamelists/ was forked', !(await exists(path.join(card2, 'gamelists'))));
  const esdeMerged = await readFile(path.join(card2, 'ES-DE/gamelists/gba/gamelist.xml'), 'utf8');
  check(
    'gamelist merged into ES-DE/gamelists (kept Golden Sun, added Advance Wars)',
    esdeMerged.includes('<name>Golden Sun</name>') &&
      esdeMerged.includes('<name>Advance Wars</name>') &&
      esdeMerged.includes('<scrap-source>on-device</scrap-source>'),
  );
  check(
    'present cover left in place, not re-copied',
    (await readFile(
      path.join(card2, 'ES-DE/downloaded_media/gba/covers/Golden Sun (USA, Europe).png'),
      'utf8',
    )) === 'COVER-GS',
  );

  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  await rm(userData, { recursive: true, force: true }).catch(() => undefined);
  await rm(card, { recursive: true, force: true }).catch(() => undefined);
  await rm(root2, { recursive: true, force: true }).catch(() => undefined);
  await rm(ud2, { recursive: true, force: true }).catch(() => undefined);
  await rm(card2, { recursive: true, force: true }).catch(() => undefined);

  console.log(
    failures === 0 ? '\nPhase 18 smoke: all checks passed' : `\nPhase 18 smoke: ${failures} FAILED`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main();
