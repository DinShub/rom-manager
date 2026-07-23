/**
 * Real-filesystem smoke test for Phase 8 (§8.4).
 *
 * The unit tests drive the ROM operations against an in-memory tree; this drives
 * `RomFileStore` against a temp library on the real disk, so the one path vitest
 * cannot reach is exercised too: node's `rename`/`rm`, the atomic gamelist write
 * with its `.bak`, and the whole transaction committing across several files.
 *
 * Bundled and run by `scripts/smoke-phase8.mjs`.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { RomFileStore } from '../electron/library/rom-file-store';
import { mergeScan } from '../src/shared/library/library-index';
import { findGame } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';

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

const GAMELIST = [
  '<?xml version="1.0"?>',
  '<gameList>',
  '\t<game>',
  '\t\t<path>./Golden Sun (USA, Europe).gba</path>',
  '\t\t<name>Golden Sun</name>',
  '\t\t<rating>0.85</rating>',
  '\t\t<scrap-source>skraper</scrap-source>',
  '\t</game>',
  '\t<game>',
  '\t\t<path>./Advance Wars (USA).gba</path>',
  '\t\t<name>Advance Wars</name>',
  '\t</game>',
  '\t<game>',
  '\t\t<path>./Ghost Game (USA).gba</path>',
  '\t\t<name>Ghost Game</name>',
  '\t</game>',
  '</gameList>',
  '',
].join('\r\n');

function systeminfo(key: string, full: string, exts: string): string {
  return `System name:\n${key}\n\nFull system name:\n${full}\n\nSupported file extensions:\n${exts}\n\nPlatform (for scraping):\n${key}\n`;
}

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'rommgr-p8-'));
  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p8-ud-'));
  console.log(`temp library: ${root}`);

  // ── Build a small real library ────────────────────────────────────────────
  const write = async (rel: string, contents: string | Uint8Array): Promise<void> => {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, contents);
  };
  await write(
    'Roms/gba/systeminfo.txt',
    systeminfo('gba', 'Nintendo Game Boy Advance', '.gba .zip'),
  );
  await write('Roms/gba/Golden Sun (USA, Europe).gba', 'ROMDATA-GS');
  await write('Roms/gba/Advance Wars (USA).gba', 'ROMDATA-AW');
  await write('Roms/gbc/systeminfo.txt', systeminfo('gbc', 'Nintendo Game Boy Color', '.gbc'));
  await write('Roms/gbc/Pokemon - Crystal (USA).gbc', 'ROMDATA-PC');
  await write('gamelists/gba/gamelist.xml', GAMELIST);
  await write('Data/gba/covers/Golden Sun (USA, Europe).png', 'COVER-GS');
  await write('Data/gba/videos/Golden Sun (USA, Europe).mp4', 'VIDEO-GS');
  await write('Data/gba/covers/Advance Wars (USA).png', 'COVER-AW');
  // An orphan: media + gamelist entry with no ROM behind it.
  await write('Data/gba/covers/Ghost Game (USA).png', 'COVER-GHOST');

  // ── Build and persist the index ───────────────────────────────────────────
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  const index = mergeScan(undefined, scan, { revision: 'r1' });
  const indexes = new IndexStore(userData, noopLogger);
  await indexes.save(index, { durationMs: 0 });

  const patches: unknown[] = [];
  const store = new RomFileStore(nodeLibraryFs, indexes, settingsStub, noopLogger, (_root, diff) =>
    patches.push(diff),
  );

  const goldenSun = findGame(
    index,
    'gba',
    path.join(root, 'Roms/gba/Golden Sun (USA, Europe).gba'),
  )!;

  // ── Rename (task 8.2) ─────────────────────────────────────────────────────
  console.log('rename:');
  await store.rename({
    rootPath: root,
    system: 'gba',
    romPath: goldenSun.romPath,
    newName: 'Golden Sun Remastered',
  });
  check('ROM renamed on disk', await exists(path.join(root, 'Roms/gba/Golden Sun Remastered.gba')));
  check('old ROM gone', !(await exists(path.join(root, 'Roms/gba/Golden Sun (USA, Europe).gba'))));
  check(
    'cover renamed',
    await exists(path.join(root, 'Data/gba/covers/Golden Sun Remastered.png')),
  );
  check(
    'video renamed',
    await exists(path.join(root, 'Data/gba/videos/Golden Sun Remastered.mp4')),
  );
  const afterRename = await readFile(path.join(root, 'gamelists/gba/gamelist.xml'), 'utf8');
  check('gamelist <path> updated', afterRename.includes('./Golden Sun Remastered.gba'));
  check(
    'gamelist keeps foreign element',
    afterRename.includes('<scrap-source>skraper</scrap-source>'),
  );
  check('gamelist .bak kept', await exists(path.join(root, 'gamelists/gba/gamelist.xml.bak')));
  check(
    'index patched to new entry',
    findGame(
      indexes.current(root)!,
      'gba',
      path.join(root, 'Roms/gba/Golden Sun Remastered.gba'),
    ) !== undefined,
  );
  check('a patch diff was broadcast', patches.length === 1);

  // ── Collision is rejected, nothing changes (task 8.5 safety) ──────────────
  console.log('collision:');
  let rejected = false;
  await store
    .rename({
      rootPath: root,
      system: 'gba',
      romPath: path.join(root, 'Roms/gba/Golden Sun Remastered.gba'),
      newName: 'Advance Wars (USA)',
    })
    .catch(() => {
      rejected = true;
    });
  check('rename onto an existing name is rejected', rejected);
  check(
    'the target ROM is untouched',
    await exists(path.join(root, 'Roms/gba/Advance Wars (USA).gba')),
  );
  check('no patch was emitted for the rejected op', patches.length === 1);

  // ── Rollback on a partial failure (task 8.1) ──────────────────────────────
  // Block the target media directory with a *file*, so the ROM moves but the
  // cover move fails — and the whole transaction must roll back.
  console.log('rollback (partial failure):');
  await mkdir(path.join(root, 'Data/gbc'), { recursive: true });
  await writeFile(path.join(root, 'Data/gbc/covers'), 'not a directory');
  let rolledBack = false;
  await store
    .move({
      rootPath: root,
      system: 'gba',
      romPath: path.join(root, 'Roms/gba/Advance Wars (USA).gba'),
      targetSystem: 'gbc',
    })
    .catch(() => {
      rolledBack = true;
    });
  check('the failed move is rejected', rolledBack);
  check(
    'ROM rolled back to source',
    await exists(path.join(root, 'Roms/gba/Advance Wars (USA).gba')),
  );
  check(
    'ROM not left in target',
    !(await exists(path.join(root, 'Roms/gbc/Advance Wars (USA).gba'))),
  );
  const gbaRollback = await readFile(path.join(root, 'gamelists/gba/gamelist.xml'), 'utf8');
  check(
    'source gamelist unchanged by the failed move',
    gbaRollback.includes('./Advance Wars (USA).gba'),
  );
  check('no patch emitted for the rolled-back op', patches.length === 1);
  await rm(path.join(root, 'Data/gbc/covers'), { force: true });

  // ── Move to another system (task 8.3) ─────────────────────────────────────
  console.log('move:');
  await store.move({
    rootPath: root,
    system: 'gba',
    romPath: path.join(root, 'Roms/gba/Golden Sun Remastered.gba'),
    targetSystem: 'gbc',
  });
  check(
    'ROM moved to target system',
    await exists(path.join(root, 'Roms/gbc/Golden Sun Remastered.gba')),
  );
  check(
    'media moved to target system',
    await exists(path.join(root, 'Data/gbc/covers/Golden Sun Remastered.png')),
  );
  check(
    'ROM gone from source',
    !(await exists(path.join(root, 'Roms/gba/Golden Sun Remastered.gba'))),
  );
  const sourceList = await readFile(path.join(root, 'gamelists/gba/gamelist.xml'), 'utf8');
  check('source gamelist lost the entry', !sourceList.includes('Golden Sun Remastered'));
  const targetList = await readFile(path.join(root, 'gamelists/gbc/gamelist.xml'), 'utf8');
  check('target gamelist gained the entry', targetList.includes('./Golden Sun Remastered.gba'));
  check(
    'index moved the game to gbc',
    findGame(
      indexes.current(root)!,
      'gbc',
      path.join(root, 'Roms/gbc/Golden Sun Remastered.gba'),
    ) !== undefined,
  );

  // ── Delete with media + gamelist entry (task 8.4) ─────────────────────────
  console.log('delete:');
  await store.delete({
    rootPath: root,
    system: 'gbc',
    romPath: path.join(root, 'Roms/gbc/Golden Sun Remastered.gba'),
    deleteMedia: true,
    deleteGamelistEntry: true,
  });
  check('ROM deleted', !(await exists(path.join(root, 'Roms/gbc/Golden Sun Remastered.gba'))));
  check(
    'media deleted',
    !(await exists(path.join(root, 'Data/gbc/covers/Golden Sun Remastered.png'))),
  );
  const afterDelete = await readFile(path.join(root, 'gamelists/gbc/gamelist.xml'), 'utf8');
  check('gamelist entry removed', !afterDelete.includes('Golden Sun Remastered'));
  const gbcRoms = await readdir(path.join(root, 'Roms/gbc'));
  check('no staging debris left behind', !gbcRoms.some((name) => name.includes('romop')));
  check(
    'index dropped the game',
    findGame(
      indexes.current(root)!,
      'gbc',
      path.join(root, 'Roms/gbc/Golden Sun Remastered.gba'),
    ) === undefined,
  );

  // ── Orphan cleanup (task 8.6) ─────────────────────────────────────────────
  console.log('orphan cleanup:');
  const beforeCleanup = indexes.current(root)!;
  check('orphan media detected by the scan', beforeCleanup.orphans.media.length >= 1);
  check('orphan gamelist entry detected', beforeCleanup.orphans.gamelistEntries.length >= 1);
  await store.cleanupOrphans({
    rootPath: root,
    media: beforeCleanup.orphans.media.map((entry) => entry.path),
    gamelistEntries: beforeCleanup.orphans.gamelistEntries.map((entry) => ({
      system: entry.system,
      basename: entry.basename,
    })),
  });
  check(
    'orphan cover deleted',
    !(await exists(path.join(root, 'Data/gba/covers/Ghost Game (USA).png'))),
  );
  const afterCleanup = await readFile(path.join(root, 'gamelists/gba/gamelist.xml'), 'utf8');
  check('orphan gamelist entry removed', !afterCleanup.includes('Ghost Game'));
  check('index orphans cleared', indexes.current(root)!.orphans.media.length === 0);

  // ── Cleanup ───────────────────────────────────────────────────────────────
  await rm(root, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true });

  console.log('');
  if (failures === 0) {
    console.log('Phase 8 smoke test: all checks passed.');
  } else {
    console.error(`Phase 8 smoke test: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
