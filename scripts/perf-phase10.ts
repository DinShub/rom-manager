/**
 * Phase 10.7 — a performance pass against a synthetic library of several
 * thousand ROMs per system, with recorded numbers.
 *
 * It drives the *real* scan/index pipeline — `scanLibrary` on `nodeLibraryFs`,
 * `mergeScan`, `diffIndexes`, and the on-disk `IndexStore` — exactly as the
 * `library:scan` task does (electron/library/scan-task.ts), so the numbers are
 * the actual code's, not a re-implementation's. It measures:
 *
 *   • first scan (build index from scratch): wall-clock ms
 *   • serialized index size on disk: bytes / MB
 *   • index load (read + JSON.parse + validate): ms
 *   • unchanged incremental rescan: ms + diff size in bytes
 *   • a small change (add 2 ROMs, modify 1) then rescan: ms + diff size
 *
 * Bundled and run by `scripts/perf-phase10.mjs`. Scale is configurable via env
 * (P10_SYSTEMS, P10_ROMS, P10_MEDIA_FRACTION, P10_GAMELIST_FRACTION) or argv
 * (--systems, --roms, --media-fraction, --gamelist-fraction); the default is
 * 3 systems × 3000 ROMs = 9000 games.
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { diffIndexes, describeChanges, summariseDiff } from '../src/shared/library/diff';
import type { LibraryDiff } from '../src/shared/library/diff';
import { GamelistLocation } from '../src/shared/library/layout';
import { allGames, mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
// eslint-disable-next-line import/extensions
import { makeSyntheticLibrary } from './make-synthetic-library.mjs';

const noopLogger: any = {
  child: () => noopLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  log: () => {},
  filePath: '',
};

const LOCATION: GamelistLocation = { mode: 'gamelists' };

// ── Config, from argv or env, with the spec's default scale ──────────────────
function argValue(key: string): string | undefined {
  const prefix = `--${key}=`;
  const hit = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}
function num(envKey: string, argKey: string, fallback: number): number {
  const raw = argValue(argKey) ?? process.env[envKey];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const CONFIG = {
  systems: num('P10_SYSTEMS', 'systems', 3),
  romsPerSystem: num('P10_ROMS', 'roms', 3000),
  mediaFraction: num('P10_MEDIA_FRACTION', 'media-fraction', 0.3),
  gamelistFraction: num('P10_GAMELIST_FRACTION', 'gamelist-fraction', 0.5),
};

// ── Formatting helpers ───────────────────────────────────────────────────────
const ms = (value: number): string => `${value.toFixed(1)} ms`;
const mb = (bytes: number): string => `${(bytes / 1048576).toFixed(2)} MB`;
const int = (value: number): string => value.toLocaleString('en-US');

function scan(root: string) {
  return scanLibrary(nodeLibraryFs, { rootPath: root, gamelistLocation: LOCATION });
}

function diffBytes(diff: LibraryDiff): number {
  return Buffer.byteLength(JSON.stringify(diff));
}

async function main(): Promise<void> {
  const base = process.env.CLAUDE_JOB_DIR ? path.join(process.env.CLAUDE_JOB_DIR, 'tmp') : tmpdir();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'rommgr-p10-lib-'));
  const userData = await mkdtemp(path.join(base, 'rommgr-p10-ud-'));

  try {
    console.log('ROM Manager — Phase 10.7 performance pass');
    console.log('='.repeat(64));
    console.log(
      `scale: ${CONFIG.systems} systems × ${int(CONFIG.romsPerSystem)} ROMs, ` +
        `media ${CONFIG.mediaFraction} of games, gamelist ${CONFIG.gamelistFraction} of ROMs`,
    );
    console.log(`temp library: ${root}`);
    console.log(`temp userData: ${userData}`);
    console.log('');

    // ── Generate the synthetic library ────────────────────────────────────
    const gen = await makeSyntheticLibrary({
      root,
      systems: CONFIG.systems,
      romsPerSystem: CONFIG.romsPerSystem,
      mediaFraction: CONFIG.mediaFraction,
      gamelistFraction: CONFIG.gamelistFraction,
    });
    console.log(
      `generated: ${int(gen.totalGames)} ROMs, ${int(gen.mediaFiles)} media files, ` +
        `${int(gen.gamelistEntries)} gamelist entries, ${mb(gen.bytesWritten)} on disk ` +
        `(${ms(gen.elapsedMs)})`,
    );
    console.log('');

    // ── 1. First scan: build the index from scratch ───────────────────────
    const t0 = performance.now();
    const scan1 = await scan(root);
    const t1 = performance.now();
    const index1 = mergeScan(undefined, scan1, { revision: 'p10-r1' });
    const t2 = performance.now();
    const firstScanMs = t2 - t0;

    // ── 2. Serialize to disk (the real IndexStore write) ──────────────────
    const store = new IndexStore(userData, noopLogger);
    const w0 = performance.now();
    await store.save(index1, { durationMs: scan1.durationMs });
    const w1 = performance.now();
    const indexBytes = (await stat(store.indexPath(root))).size;
    const compactBytes = Buffer.byteLength(JSON.stringify(index1));

    // ── 3. Load the index off disk (fresh store → real read + parse) ──────
    const coldStore = new IndexStore(userData, noopLogger);
    const l0 = performance.now();
    const loaded = await coldStore.load(root);
    const l1 = performance.now();
    if (loaded === undefined) {
      throw new Error('index failed to load back from disk');
    }
    const loadMs = l1 - l0;

    // ── 4. Unchanged incremental rescan ───────────────────────────────────
    const u0 = performance.now();
    const scan2 = await scan(root);
    const u1 = performance.now();
    const index2 = mergeScan(index1, scan2, { revision: 'p10-r2' });
    const diff2 = diffIndexes(index1, index2);
    const u2 = performance.now();
    const unchangedMs = u2 - u0;
    const summary2 = summariseDiff(diff2);
    await store.save(index2, { durationMs: scan2.durationMs });

    // ── 5. Small change: add 2 ROMs, modify 1, then rescan ────────────────
    const target = gen.systems[0];
    const targetDir = path.join(root, 'Roms', target.key);
    await writeFile(
      path.join(targetDir, `Perf Added Alpha (USA)${target.ext}`),
      Buffer.alloc(500, 0x2e),
    );
    await writeFile(
      path.join(targetDir, `Perf Added Beta (USA)${target.ext}`),
      Buffer.alloc(600, 0x2e),
    );
    // Rewrite an existing ROM larger, so size (and mtime) change → an update.
    await writeFile(path.join(targetDir, target.firstRomFileName), Buffer.alloc(8192, 0x23));

    const c0 = performance.now();
    const scan3 = await scan(root);
    const c1 = performance.now();
    const index3 = mergeScan(index2, scan3, { revision: 'p10-r3' });
    const diff3 = diffIndexes(index2, index3);
    const c2 = performance.now();
    const changeMs = c2 - c0;
    const summary3 = summariseDiff(diff3);

    // ── The one known concern: descriptions live in the index (§4) ────────
    const games = allGames(index1);
    let descBytes = 0;
    let withDesc = 0;
    for (const game of games) {
      const desc = game.metadata.desc;
      if (typeof desc === 'string' && desc.length > 0) {
        descBytes += Buffer.byteLength(desc);
        withDesc += 1;
      }
    }

    // ── Report ────────────────────────────────────────────────────────────
    console.log('RESULTS');
    console.log('-'.repeat(64));
    console.log(`systems indexed .............. ${index1.systems.length}`);
    console.log(`games indexed ................ ${int(index1.gameCount)}`);
    console.log('');
    console.log(`first scan (scratch) ......... ${ms(firstScanMs)}`);
    console.log(
      `  ├─ scanLibrary (enumerate) . ${ms(t1 - t0)}  (scanner self-timed ${scan1.durationMs} ms)`,
    );
    console.log(`  └─ mergeScan (build index) . ${ms(t2 - t1)}`);
    console.log('');
    console.log(`index size on disk ........... ${int(indexBytes)} bytes  (${mb(indexBytes)})`);
    console.log(
      `  ├─ per game ................ ${(indexBytes / index1.gameCount).toFixed(0)} bytes`,
    );
    console.log(
      `  └─ compact JSON would be ... ${int(compactBytes)} bytes  (${mb(compactBytes)}) — stored pretty-printed`,
    );
    console.log(`index write (IndexStore.save)  ${ms(w1 - w0)}`);
    console.log(`index load (read + parse) .... ${ms(loadMs)}  → ${int(loaded.gameCount)} games`);
    console.log('');
    console.log(`unchanged rescan ............. ${ms(unchangedMs)}`);
    console.log(
      `  ├─ scanLibrary ............. ${ms(u1 - u0)}  (self-timed ${scan2.durationMs} ms)`,
    );
    console.log(`  ├─ merge + diff ............ ${ms(u2 - u1)}`);
    console.log(`  ├─ diff size ............... ${int(diffBytes(diff2))} bytes`);
    console.log(`  └─ changes ................. ${describeChanges(summary2)}`);
    console.log('');
    console.log(`small-change rescan .......... ${ms(changeMs)}`);
    console.log(
      `  ├─ scanLibrary ............. ${ms(c1 - c0)}  (self-timed ${scan3.durationMs} ms)`,
    );
    console.log(`  ├─ merge + diff ............ ${ms(c2 - c1)}`);
    console.log(`  ├─ diff size ............... ${int(diffBytes(diff3))} bytes`);
    console.log(`  └─ changes ................. ${describeChanges(summary3)}`);
    console.log('');
    console.log('OBSERVATIONS');
    console.log('-'.repeat(64));
    const descPct = indexBytes === 0 ? 0 : (descBytes / indexBytes) * 100;
    console.log(
      `descriptions in index ........ ${int(descBytes)} bytes across ${int(withDesc)} games ` +
        `= ${descPct.toFixed(0)}% of the on-disk index`,
    );
    console.log(
      `pretty-print overhead ........ +${int(indexBytes - compactBytes)} bytes ` +
        `(${(((indexBytes - compactBytes) / compactBytes) * 100).toFixed(0)}% larger than compact)`,
    );
    console.log(
      `unchanged diff vs whole index  ${int(diffBytes(diff2))} bytes vs ${int(indexBytes)} bytes ` +
        `(~${(indexBytes / Math.max(1, diffBytes(diff2))).toFixed(0)}× smaller over IPC)`,
    );

    // ── Sanity checks, so a silent regression can't masquerade as a result ─
    const problems: string[] = [];
    if (index1.gameCount !== CONFIG.systems * CONFIG.romsPerSystem) {
      problems.push(
        `expected ${CONFIG.systems * CONFIG.romsPerSystem} games, indexed ${index1.gameCount}`,
      );
    }
    if (summary2.changed) {
      problems.push(`unchanged rescan reported changes: ${describeChanges(summary2)}`);
    }
    if (summary3.gamesAdded !== 2 || summary3.gamesUpdated !== 1) {
      problems.push(
        `small change expected +2 / 1 updated, got +${summary3.gamesAdded} / ${summary3.gamesUpdated} updated`,
      );
    }
    console.log('');
    if (problems.length === 0) {
      console.log('sanity checks: all passed.');
    } else {
      for (const problem of problems) {
        console.error(`sanity check FAILED: ${problem}`);
      }
      process.exitCode = 1;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(userData, { recursive: true, force: true });
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
