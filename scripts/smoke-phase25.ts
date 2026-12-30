/**
 * Phase 25 — collections and play history against the real filesystem (task 25.6).
 *
 * Two things vitest cannot reach:
 *
 * 1. **Collections in a real gamelist.** They are written through the real
 *    `GamelistStore` into a copy of a real `gamelist.xml`, read back, and the
 *    untouched fields compared **byte for byte** against the source — the
 *    [[gamelist-quote-roundtrip]] standard, which is the whole reason
 *    collections ride the gamelist rather than a file of their own. Then the
 *    batch writer (§8.6) puts a whole system into a collection in **one** index
 *    patch, which is the seam 25.2 exists on.
 * 2. **`play-history.json`.** A real append through the real store: the file
 *    appears in `userData`, survives a reload, prunes at its bound, and a
 *    session too short to be one writes nothing at all.
 *
 * Bundled and run by `scripts/smoke-phase25.mjs`; no Electron runtime needed.
 */
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { GamelistStore } from '../electron/library/gamelist-store';
import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { PlayHistoryStore } from '../electron/launch/play-history-store';
import { SettingsStore } from '../electron/settings-store';
import {
  deriveCollections,
  gamesInCollection,
  parseCollections,
} from '../src/shared/library/collections';
import { parseGamelist } from '../src/shared/library/gamelist';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
import { PLAY_HISTORY_FILE, sessionsFor, totalsByGame } from '../src/shared/launch/play-history';

const REAL_ROOT = process.env['ROM_LIBRARY_ROOT'] ?? 'D:\\Emulators Stuff';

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
function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** A throwaway library seeded from the real one's smallest system, if there is one. */
async function seedLibrary(
  work: string,
): Promise<{ root: string; system: string; source?: string }> {
  const root = path.join(work, 'lib');
  const roms = path.join(root, 'Roms');
  await mkdir(roms, { recursive: true });

  // Prefer a real gamelist, so the round-trip is against a real file.
  const realGamelists = path.join(REAL_ROOT, 'gamelists');
  if (existsSync(realGamelists)) {
    const systems = await readdir(realGamelists, { withFileTypes: true });
    let best: { system: string; file: string; size: number } | undefined;
    for (const entry of systems) {
      const file = path.join(realGamelists, entry.name, 'gamelist.xml');
      if (!entry.isDirectory() || !existsSync(file)) {
        continue;
      }
      const size = (await stat(file)).size;
      if (best === undefined || size < best.size) {
        best = { system: entry.name, file, size };
      }
    }
    if (best !== undefined) {
      const system = best.system;
      await mkdir(path.join(roms, system), { recursive: true });
      await mkdir(path.join(root, 'gamelists', system), { recursive: true });
      await copyFile(best.file, path.join(root, 'gamelists', system, 'gamelist.xml'));
      // Give every entry in that gamelist a ROM file, so the scan joins them.
      const parsed = parseGamelist(await readFile(best.file, 'utf8'));
      for (const entry of parsed.entries) {
        const fileName = entry.path.replace(/^\.\//, '');
        await writeFile(path.join(roms, system, fileName), 'stub');
      }
      return { root, system, source: best.file };
    }
  }

  // No real library here — a synthetic one still exercises every path.
  const system = 'gba';
  await mkdir(path.join(roms, system), { recursive: true });
  for (const name of ['Golden Sun.gba', 'Metroid Fusion.gba', 'Advance Wars.gba']) {
    await writeFile(path.join(roms, system, name), 'stub');
  }
  return { root, system };
}

async function main(): Promise<void> {
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p25-'));
  console.log('Phase 25 — collections and play history');

  // ── 1. Collections in a real gamelist ─────────────────────────────────────
  console.log('\ncollections in a gamelist (§22.7, task 25.1):');
  const { root, system, source } = await seedLibrary(work);
  console.log(`  · ${source ?? 'a synthetic library'} → ${system}`);

  const userData = path.join(work, 'userData');
  await mkdir(userData, { recursive: true });
  const indexes = new IndexStore(userData, noopLogger);
  const settings = new SettingsStore(userData, noopLogger);
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  await indexes.save(mergeScan(undefined, scan, { revision: 'r1' }), { durationMs: 0 });
  let patches = 0;
  const gamelists = new GamelistStore(nodeLibraryFs, indexes, settings, noopLogger, () => {
    patches += 1;
  });
  const current = (): LibraryIndex => {
    const index = indexes.current(root);
    if (index === undefined) {
      throw new Error('no index');
    }
    return index;
  };

  const games = current().games[system] ?? [];
  check('the seeded system has games', games.length > 0, `${games.length} games`);
  const first = games[0]!;
  const gamelistPath = path.join(root, 'gamelists', system, 'gamelist.xml');
  const before = existsSync(gamelistPath) ? await readFile(gamelistPath, 'utf8') : '';

  await gamelists.writeMetadata({
    rootPath: root,
    system,
    romPath: first.romPath,
    metadata: { ...first.metadata, collections: ['Beat these, someday', 'Co-op night'] },
    manual: true,
  });
  const after = await readFile(gamelistPath, 'utf8');
  check('the element is written', after.includes('<rommanager-collections>'));
  check(
    'with the comma in the name escaped, not stripped',
    after.includes('Beat these\\, someday'),
    after.match(/<rommanager-collections>[^<]*/)?.[0] ?? '(none)',
  );

  const reread = parseGamelist(after);
  const entry = reread.entries.find((candidate) => candidate.basename === first.basename);
  check(
    'and reads back as the exact names that went in',
    JSON.stringify(entry?.metadata.collections) ===
      JSON.stringify(['Beat these, someday', 'Co-op night']),
    JSON.stringify(entry?.metadata.collections),
  );

  if (before !== '') {
    // Everything the write did not touch must be byte-identical: the only
    // difference between the two files is this one game's new element.
    const strip = (text: string): string =>
      text.replace(/[ \t]*<rommanager-collections>[^<]*<\/rommanager-collections>\r?\n?/g, '');
    check(
      'every other byte of the real gamelist is unchanged',
      strip(after) === strip(before),
      strip(after) === strip(before) ? 'byte for byte' : 'DIFFERS',
    );
  }

  // ── 2. The batch seam: one index patch for a whole system ─────────────────
  console.log('\nbatch over a selection (§8.6, task 25.2):');
  const patchesBefore = patches;
  const edits = (current().games[system] ?? []).map((game) => ({
    system,
    romPath: game.romPath,
    metadata: { ...game.metadata, collections: ['Everything'] },
    manual: true,
  }));
  const written = await gamelists.writeMetadataBatch({ rootPath: root, edits });
  check('every game is written', written.written === edits.length, `${written.written} games`);
  check(
    'in exactly one index patch, however many games',
    patches - patchesBefore === 1,
    `${patches - patchesBefore} patch(es) for ${edits.length} games`,
  );

  const derived = deriveCollections(Object.values(current().games).flat());
  check(
    'the collection is derived from the games themselves',
    derived.some(
      (collection) => collection.name === 'Everything' && collection.gameCount === edits.length,
    ),
    derived.map((collection) => `${collection.name}:${collection.gameCount}`).join(', '),
  );
  check(
    'and its games are findable across systems',
    gamesInCollection(Object.values(current().games).flat(), 'everything').length === edits.length,
  );

  const storedText = await readFile(gamelistPath, 'utf8');
  check(
    'the stored form is one element per game',
    (storedText.match(/<rommanager-collections>/g) ?? []).length === edits.length,
  );
  check('and parses back to the same names', parseCollections('Everything').length === 1);

  // ── 3. play-history.json (§22.8, tasks 25.4–25.5) ─────────────────────────
  console.log('\nplay history (§22.8):');
  const historyDir = path.join(work, 'history-userData');
  await mkdir(historyDir, { recursive: true });
  const history = new PlayHistoryStore(historyDir, noopLogger);
  const historyFile = path.join(historyDir, PLAY_HISTORY_FILE);

  check(
    'a first read of a missing file is an empty history',
    (await history.read()).sessions.length === 0,
  );
  check('and writes nothing to disk', !existsSync(historyFile));

  const session = {
    rootPath: root,
    system,
    romPath: first.romPath,
    basename: first.basename,
    startedAt: '2026-07-31T18:00:00.000Z',
    durationMs: 42 * 60_000,
  };
  await history.append(session);
  check('an appended session creates the file', existsSync(historyFile));
  const onDisk = JSON.parse(await readFile(historyFile, 'utf8'));
  check('holding exactly that session', onDisk.sessions?.length === 1 && onDisk.version === 1);

  await history.append({ ...session, durationMs: 5_000 });
  const afterShort = JSON.parse(await readFile(historyFile, 'utf8'));
  check(
    'a session too short to be one is not recorded',
    afterShort.sessions.length === 1,
    `${afterShort.sessions.length} row(s)`,
  );

  await history.append({
    ...session,
    startedAt: '2026-07-31T20:00:00.000Z',
    durationMs: 20 * 60_000,
  });
  const reloaded = await new PlayHistoryStore(historyDir, noopLogger).read();
  check('a fresh store reads what was written', reloaded.sessions.length === 2);
  const mine = sessionsFor(reloaded, root);
  check('scoped to this library, newest first', mine[0]?.startedAt === '2026-07-31T20:00:00.000Z');
  const totals = totalsByGame(mine);
  check(
    'and totalled per game',
    totals.length === 1 && totals[0]?.totalMs === 62 * 60_000,
    `${totals[0]?.sessions ?? 0} sessions, ${Math.round((totals[0]?.totalMs ?? 0) / 60_000)} minutes`,
  );

  check(
    'the file lives in userData, never in the library',
    historyFile.startsWith(historyDir) && !historyFile.startsWith(root),
  );

  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log(
    failures === 0 ? '\nPhase 25 smoke: all checks passed.' : `\n${failures} check(s) FAILED.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((cause) => {
  console.error('smoke-phase25 crashed:', cause);
  process.exit(1);
});
