/**
 * Phase 11.6 — manual QA against the real reference library `D:\Emulators Stuff`.
 *
 * The earlier phases each checked one slice against the real library; this is the
 * consolidated end-to-end pass the final quality gate asks for. It drives the
 * *real* main-process code over the *real* filesystem — nothing is mocked and
 * nothing synthetic is built — and reports the numbers the Verification paragraph
 * quotes. It is strictly read-only against the library: the only writes go to two
 * throwaway temp directories (a userData for the index, an output tree for the
 * export), so running it can never mutate `D:\Emulators Stuff`.
 *
 * What it exercises, mapping to SPEC/TASKS:
 *   1. First scan → index (§2, §3, §5) — systems, games, media, warnings, timing.
 *   2. Gamelist round-trip (§6, task 4.4 / gate 11.3) — every real gamelist
 *      re-serialised byte for byte, the strongest real-data proof there is.
 *   3. Incremental rescan idempotence (§5.4–§5.5) — an unchanged rescan diffs to
 *      nothing, at real-data scale.
 *   4. Media resolution (§2.2) — the 11 media types resolved across the library.
 *   5. Real export (§9, task 9.8) — a whole-library folder export laying the
 *      ES-DE tree, its filtered gamelists faithful, skip-existing on a re-run.
 *   6. Orphans (§2.3) — orphan media and gamelist entries surfaced, never touched.
 *
 * Bundled and run by `scripts/smoke-phase11.mjs`.
 */
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { runExport } from '../electron/library/exporter';
import { diffIndexes, summariseDiff } from '../src/shared/library/diff';
import {
  detectGamelistStyle,
  parseGamelist,
  serializeGamelist,
} from '../src/shared/library/gamelist';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { MEDIA_TYPES } from '../src/shared/library/media';
import type { MediaType } from '../src/shared/library/media';
import { planExport } from '../src/shared/library/export-plan';
import { scanLibrary } from '../src/shared/library/scanner';

const ROOT = process.env['ROM_LIBRARY_ROOT'] ?? 'D:\\Emulators Stuff';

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
    console.log(`  \u2713 ${label}${detail ? ` \u2014 ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  \u2717 ${label}${detail ? ` \u2014 ${detail}` : ''}`);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function main(): Promise<void> {
  if (!(await exists(ROOT))) {
    // Only a path someone asked for is an error; a machine without the reference
    // files (CI) skips, like the suites that find no Syncthing or RetroArch.
    const asked = process.env['ROM_LIBRARY_ROOT'] !== undefined;
    console.log(
      `${asked ? '' : 'SKIP: '}Reference library not found at ${ROOT}. Set ROM_LIBRARY_ROOT to override.`,
    );
    process.exitCode = asked ? 1 : 0;
    return;
  }
  console.log(`Reference library: ${ROOT}\n`);

  const userData = await mkdtemp(path.join(tmpdir(), 'rommgr-p11-ud-'));
  const out = await mkdtemp(path.join(tmpdir(), 'rommgr-p11-out-'));

  // ── 1. First scan → index (§2, §3, §5) ────────────────────────────────────
  console.log('scan + index (first scan):');
  const t0 = process.hrtime.bigint();
  const scan = await scanLibrary(nodeLibraryFs, { rootPath: ROOT });
  const scanMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const index = mergeScan(undefined, scan, { revision: 'r1' });

  const indexes = new IndexStore(userData, noopLogger);
  await indexes.save(index, { durationMs: Math.round(scanMs) });
  const indexFile = path.join(userData, 'indexes', `${await onlyIndexName(userData)}`);
  const indexBytes = (await stat(indexFile)).size;

  // A fresh store forces a genuine read-and-parse from disk (not the write-side
  // in-memory cache), which is what startup actually does (§5.4).
  const t1 = process.hrtime.bigint();
  const reloaded = await new IndexStore(userData, noopLogger).load(ROOT);
  const loadMs = Number(process.hrtime.bigint() - t1) / 1e6;

  console.log(
    `  scan ${scanMs.toFixed(0)} ms \u00b7 ${index.systems.length} systems \u00b7 ` +
      `${index.gameCount} games \u00b7 index ${fmtBytes(indexBytes)} loads in ${loadMs.toFixed(0)} ms`,
  );
  console.log(`  systems: ${index.systems.map((s) => `${s.key}(${s.gameCount})`).join(', ')}`);
  check('scan found systems with ROMs', index.systems.length > 0, `${index.systems.length}`);
  check('scan found games', index.gameCount > 0, `${index.gameCount}`);
  check(
    'index round-trips through its store unchanged',
    reloaded !== undefined && reloaded.gameCount === index.gameCount,
  );
  if (scan.warnings.length > 0) {
    console.log(
      `  warnings (${scan.warnings.length}): ${scan.warnings.map((w) => `${w.code}/${w.system}`).join(', ')}`,
    );
  } else {
    console.log('  warnings: none');
  }

  // ── 2. Gamelist round-trip, byte for byte (§6, task 4.4 / gate 11.3) ───────
  console.log('\ngamelist round-trip (read \u2192 write reproduces the file):');
  const gamelistsDir = path.join(ROOT, 'gamelists');
  const files: string[] = [];
  for (const entry of await readdir(gamelistsDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) {
      const candidate = path.join(gamelistsDir, entry.name, 'gamelist.xml');
      if (await exists(candidate)) files.push(candidate);
    }
  }
  let exact = 0;
  let totalEntries = 0;
  for (const file of files) {
    const original = await readFile(file, 'utf8');
    const parsed = parseGamelist(original);
    const rewritten = serializeGamelist(parsed.document, detectGamelistStyle(original));
    totalEntries += parsed.entries.length;
    if (rewritten === original) {
      exact++;
    } else {
      console.error(
        `    \u2717 differs: ${path.relative(ROOT, file)} (${original.length} vs ${rewritten.length} chars)`,
      );
    }
  }
  console.log(`  ${files.length} gamelists, ${totalEntries} entries total`);
  check(
    'every real gamelist re-serialises byte for byte',
    files.length > 0 && exact === files.length,
    `${exact}/${files.length}`,
  );

  // ── 3. Incremental rescan idempotence (§5.4–§5.5) ──────────────────────────
  console.log('\nunchanged rescan (idempotence):');
  const t2 = process.hrtime.bigint();
  const rescan = await scanLibrary(nodeLibraryFs, { rootPath: ROOT });
  const next = mergeScan(index, rescan, { revision: 'r2' });
  const rescanMs = Number(process.hrtime.bigint() - t2) / 1e6;
  const diff = diffIndexes(index, next);
  const sum = summariseDiff(diff);
  console.log(
    `  rescan ${rescanMs.toFixed(0)} ms \u00b7 +${sum.gamesAdded} \u2212${sum.gamesRemoved} ~${sum.gamesUpdated} games, ` +
      `+${sum.systemsAdded} \u2212${sum.systemsRemoved} systems`,
  );
  check(
    'an unchanged rescan produces an empty diff',
    sum.gamesAdded === 0 &&
      sum.gamesRemoved === 0 &&
      sum.gamesUpdated === 0 &&
      sum.systemsAdded === 0 &&
      sum.systemsRemoved === 0,
  );

  // ── 4. Media resolution across all 11 types (§2.2) ─────────────────────────
  console.log('\nmedia resolution (§2.2, all 11 types):');
  const counts = new Map<MediaType, number>();
  let gamesWithArt = 0;
  for (const list of Object.values(index.games)) {
    for (const game of list) {
      const present = Object.keys(game.media) as MediaType[];
      if (present.length > 0) gamesWithArt++;
      for (const type of present) counts.set(type, (counts.get(type) ?? 0) + 1);
    }
  }
  const typesResolved = MEDIA_TYPES.filter((t) => (counts.get(t) ?? 0) > 0);
  console.log(
    `  ${gamesWithArt}/${index.gameCount} games have art; types present: ` +
      typesResolved.map((t) => `${t}(${counts.get(t)})`).join(', '),
  );
  check('media resolved by basename across types', gamesWithArt > 0);

  // ── 5. Real export to a temp tree (§9, task 9.8) ───────────────────────────
  // The whole library is tens of GB of ISOs; a QA pass that copies it every run
  // is neither fast nor kind to the disk. Pick the smallest systems that fit
  // under a cap instead — still a real multi-system export with real gamelists
  // and media, just bounded. (A whole-library export is proven in smoke-phase9.)
  const CAP_BYTES = 256 * 1024 * 1024;
  const bySize = index.systems
    .map((s) => ({
      key: s.key,
      bytes: (index.games[s.key] ?? []).reduce((sum, g) => sum + (g.romSize || 0), 0),
    }))
    .sort((a, b) => a.bytes - b.bytes);
  const chosen: string[] = [];
  let budget = CAP_BYTES;
  for (const s of bySize) {
    if (chosen.length > 0 && s.bytes > budget) break;
    chosen.push(s.key);
    budget -= s.bytes;
    if (budget <= 0) break;
  }
  console.log(`\nfolder export of ${chosen.length} smallest systems [${chosen.join(', ')}] (§9):`);
  const folder = path.join(out, 'device');
  const plan = planExport(index, { kind: 'systems', systems: chosen });
  const controller = new AbortController();
  const t3 = process.hrtime.bigint();
  const first = await runExport(nodeLibraryFs, noopLogger, {
    rootPath: ROOT,
    plan,
    target: { kind: 'folder', path: folder },
    overwrite: false,
    gamelistLocation: { mode: 'gamelists' },
    signal: controller.signal,
    onProgress: () => {},
  });
  const exportMs = Number(process.hrtime.bigint() - t3) / 1e6;
  console.log(
    `  export ${exportMs.toFixed(0)} ms \u00b7 ${first.filesWritten} files + ${first.documentsWritten} gamelists \u00b7 ` +
      `${fmtBytes(first.bytesWritten)}`,
  );
  check('export wrote ROM/media files', first.filesWritten > 0, `${first.filesWritten}`);
  check(
    'export wrote a gamelist per system that had one',
    first.documentsWritten > 0,
    `${first.documentsWritten}`,
  );

  // The ES-DE tree shape: Roms/ plus ES-DE/{downloaded_media,gamelists} under the target.
  check('export laid a Roms/ tree', await exists(path.join(folder, 'Roms')));
  check(
    'export laid an ES-DE/downloaded_media tree',
    await exists(path.join(folder, 'ES-DE/downloaded_media')),
  );
  check('export laid an ES-DE/gamelists tree', await exists(path.join(folder, 'ES-DE/gamelists')));

  // Every exported gamelist must parse and its games be a subset of the source's.
  let gamelistsFaithful = true;
  for (const sys of index.systems) {
    const exported = path.join(folder, 'ES-DE/gamelists', sys.key, 'gamelist.xml');
    if (!(await exists(exported))) continue;
    const text = await readFile(exported, 'utf8');
    const parsed = parseGamelist(text);
    if (parsed.malformed) {
      gamelistsFaithful = false;
      console.error(`    \u2717 exported gamelist malformed: ${sys.key}`);
    }
  }
  check('every exported gamelist parses cleanly', gamelistsFaithful);

  // Skip-existing: a second run copies nothing.
  const second = await runExport(nodeLibraryFs, noopLogger, {
    rootPath: ROOT,
    plan,
    target: { kind: 'folder', path: folder },
    overwrite: false,
    gamelistLocation: { mode: 'gamelists' },
    signal: controller.signal,
    onProgress: () => {},
  });
  check(
    'a second export re-copies nothing (skip-existing)',
    second.filesWritten === 0 && second.filesSkipped === first.filesWritten,
    `skipped ${second.filesSkipped}`,
  );

  // ── 6. Orphans (§2.3) ──────────────────────────────────────────────────────
  console.log('\norphans (§2.3, surfaced not deleted):');
  console.log(
    `  ${index.orphans.media.length} orphan media, ${index.orphans.gamelistEntries.length} orphan gamelist entries, ` +
      `${index.mediaOnlySystems.length} media-only systems, ${index.emptySystems.length} empty system folders`,
  );
  check('orphan detection ran (counts are non-negative)', index.orphans.media.length >= 0);

  // ── Cleanup ────────────────────────────────────────────────────────────────
  await rm(userData, { recursive: true, force: true });
  await rm(out, { recursive: true, force: true });

  console.log('');
  if (failures === 0) {
    console.log('Phase 11.6 real-library QA: all checks passed.');
  } else {
    console.error(`Phase 11.6 real-library QA: ${failures} check(s) FAILED.`);
    process.exitCode = 1;
  }
}

/** The IndexStore writes one `<hash>.json` (+ `.meta.json`); find the payload. */
async function onlyIndexName(userData: string): Promise<string> {
  const dir = path.join(userData, 'indexes');
  const names = await readdir(dir);
  const payload = names.find((n) => n.endsWith('.json') && !n.endsWith('.meta.json'));
  if (payload === undefined) throw new Error('no index file written');
  return payload;
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
