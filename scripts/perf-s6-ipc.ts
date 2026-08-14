/**
 * S6 — what the index actually costs to cross IPC, and what a split would save.
 *
 * The card ("the whole index crosses IPC in one message") rests on a claim about
 * a 50 000-entry array, and the only measurement anyone had taken was of this
 * machine's 68-game library. This measures the thing the card is about, at the
 * scale the card is about, before a contract gets changed for it.
 *
 * `ipcRenderer.invoke`'s return value is serialized with V8's structured-clone
 * serializer, so `v8.serialize`/`v8.deserialize` here is the same work Electron
 * does — one `serialize` in the main process, one `deserialize` in the renderer.
 * Measuring the halves separately matters: they are charged to different
 * processes, and it is the renderer's half that blocks the frame the user is
 * waiting on.
 *
 * Three payload shapes are compared at each scale:
 *
 *   full      what `library:read-index` returns today
 *   no-desc   the surgical version — `desc` dropped, everything else kept
 *   tile      the card's version — only the fields the grid draws a tile from
 *
 * Bundled and run by `scripts/perf-s6-ipc.mjs`. Scale via `--roms=` / `--systems=`
 * (default 3 × 3000 = 9 000, matching perf-phase10 so the numbers line up).
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import v8 from 'node:v8';

import { nodeLibraryFs } from '../electron/library/node-fs';
import { GamelistLocation } from '../src/shared/library/layout';
import { mergeScan } from '../src/shared/library/library-index';
import type { IndexedGame, LibraryIndex } from '../src/shared/library/library-index';
import { scanLibrary } from '../src/shared/library/scanner';
// eslint-disable-next-line import/extensions
import { makeSyntheticLibrary } from './make-synthetic-library.mjs';

const LOCATION: GamelistLocation = { mode: 'gamelists' };

function argValue(key: string): string | undefined {
  const prefix = `--${key}=`;
  const hit = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}
function num(argKey: string, fallback: number): number {
  const raw = argValue(argKey);
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const CONFIG = {
  systems: num('systems', 3),
  romsPerSystem: num('roms', 3000),
  mediaFraction: num('media-fraction', 0.3),
  gamelistFraction: num('gamelist-fraction', 0.5),
  /** Timed rounds per shape; the median is reported, not the mean. */
  rounds: num('rounds', 7),
};

const ms = (value: number): string => `${value.toFixed(1)} ms`;
const mb = (bytes: number): string => `${(bytes / 1048576).toFixed(2)} MB`;
const int = (value: number): string => value.toLocaleString('en-US');

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : (sorted[middle] as number);
}

/** `desc` dropped, everything else byte-for-byte as it is today. */
function withoutDesc(index: LibraryIndex): LibraryIndex {
  const games: Record<string, IndexedGame[]> = {};
  for (const [system, list] of Object.entries(index.games)) {
    games[system] = list.map((game) => {
      if (game.metadata.desc === undefined) {
        return game;
      }
      const { desc: _desc, ...metadata } = game.metadata;
      return { ...game, metadata };
    });
  }
  return { ...index, games };
}

/**
 * Only what the grid reads to draw one tile: the identity, the display name,
 * the artwork paths and their cache-busting mtimes, the scrape verdict and the
 * three flags the tile badges. Everything else is details-pane or planner data.
 */
function tileOnly(index: LibraryIndex): unknown {
  const games: Record<string, unknown[]> = {};
  for (const [system, list] of Object.entries(index.games)) {
    games[system] = list.map((game) => ({
      system: game.system,
      basename: game.basename,
      romPath: game.romPath,
      media: game.media,
      mediaMtimeMs: game.mediaMtimeMs,
      scrapeState: game.scrapeState,
      name: game.metadata.name,
      sortname: game.metadata.sortname,
      favorite: game.metadata.favorite,
      hidden: game.metadata.hidden,
      kidgame: game.metadata.kidgame,
    }));
  }
  return {
    schemaVersion: index.schemaVersion,
    rootPath: index.rootPath,
    revision: index.revision,
    scannedAt: index.scannedAt,
    systems: index.systems,
    games,
    gameCount: index.gameCount,
    emptySystems: index.emptySystems,
    mediaOnlySystems: index.mediaOnlySystems,
    orphans: index.orphans,
    warnings: index.warnings,
    ...(index.bios === undefined ? {} : { bios: index.bios }),
  };
}

interface Measurement {
  readonly label: string;
  readonly bytes: number;
  readonly serializeMs: number;
  readonly deserializeMs: number;
}

function measure(label: string, payload: unknown, rounds: number): Measurement {
  // One untimed round first: V8 shapes and the serializer's own buffers are
  // cold, and averaging that in is how a measurement ends up several times the
  // real cost. (The same mistake the S3 thumbnail card was corrected for.)
  const warm = v8.serialize(payload);
  v8.deserialize(warm);

  const serializeTimes: number[] = [];
  const deserializeTimes: number[] = [];
  let buffer = warm;
  for (let round = 0; round < rounds; round++) {
    const s0 = performance.now();
    buffer = v8.serialize(payload);
    serializeTimes.push(performance.now() - s0);

    const d0 = performance.now();
    v8.deserialize(buffer);
    deserializeTimes.push(performance.now() - d0);
  }
  return {
    label,
    bytes: buffer.byteLength,
    serializeMs: median(serializeTimes),
    deserializeMs: median(deserializeTimes),
  };
}

async function main(): Promise<void> {
  const base = process.env.CLAUDE_JOB_DIR ? path.join(process.env.CLAUDE_JOB_DIR, 'tmp') : tmpdir();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'rommgr-s6-lib-'));

  try {
    const total = CONFIG.systems * CONFIG.romsPerSystem;
    console.log('ROM Manager — S6: index-over-IPC cost');
    console.log('='.repeat(72));
    console.log(
      `scale: ${CONFIG.systems} systems × ${int(CONFIG.romsPerSystem)} ROMs = ${int(total)} games, ` +
        `media ${CONFIG.mediaFraction}, gamelist ${CONFIG.gamelistFraction}, ` +
        `${CONFIG.rounds} timed rounds (median)`,
    );
    console.log('');

    await makeSyntheticLibrary({
      root,
      systems: CONFIG.systems,
      romsPerSystem: CONFIG.romsPerSystem,
      mediaFraction: CONFIG.mediaFraction,
      gamelistFraction: CONFIG.gamelistFraction,
    });
    const scan = await scanLibrary(nodeLibraryFs, { rootPath: root, gamelistLocation: LOCATION });
    const index = mergeScan(undefined, scan, { revision: 's6-r1' });
    console.log(`indexed ${int(index.gameCount)} games across ${index.systems.length} systems.`);
    console.log('');

    const results = [
      measure('full (today)', index, CONFIG.rounds),
      measure('no-desc', withoutDesc(index), CONFIG.rounds),
      measure('tile-only', tileOnly(index), CONFIG.rounds),
    ];

    const full = results[0] as Measurement;
    console.log('STRUCTURED CLONE (what ipcRenderer.invoke does to the return value)');
    console.log('-'.repeat(72));
    console.log(
      'shape'.padEnd(14) +
        'bytes'.padStart(12) +
        'serialize'.padStart(12) +
        'deserialize'.padStart(13) +
        'total'.padStart(11) +
        'vs full'.padStart(10),
    );
    for (const result of results) {
      const totalMs = result.serializeMs + result.deserializeMs;
      const fullTotal = full.serializeMs + full.deserializeMs;
      const share = fullTotal === 0 ? 0 : (totalMs / fullTotal) * 100;
      console.log(
        result.label.padEnd(14) +
          mb(result.bytes).padStart(12) +
          ms(result.serializeMs).padStart(12) +
          ms(result.deserializeMs).padStart(13) +
          ms(totalMs).padStart(11) +
          `${share.toFixed(0)}%`.padStart(10),
      );
    }
    console.log('');

    console.log('OBSERVATIONS');
    console.log('-'.repeat(72));
    const perGame = full.bytes / index.gameCount;
    console.log(`per game (serialized) ........ ${perGame.toFixed(0)} bytes`);
    const fullTotal = full.serializeMs + full.deserializeMs;
    console.log(
      `whole-index clone, one open .. ${ms(fullTotal)} ` +
        `(${ms(full.serializeMs)} main + ${ms(full.deserializeMs)} renderer)`,
    );
    for (const scale of [25_000, 50_000]) {
      const factor = scale / index.gameCount;
      console.log(
        `extrapolated to ${int(scale).padStart(6)} games  ${mb(full.bytes * factor).padStart(9)}, ` +
          `~${ms(fullTotal * factor)} clone ` +
          `(renderer half ~${ms(full.deserializeMs * factor)})`,
      );
    }
    console.log('');
    const noDesc = results[1] as Measurement;
    const tile = results[2] as Measurement;
    console.log(
      `dropping desc saves .......... ${(100 - (noDesc.bytes / full.bytes) * 100).toFixed(0)}% of the bytes, ` +
        `${(100 - ((noDesc.serializeMs + noDesc.deserializeMs) / fullTotal) * 100).toFixed(0)}% of the time`,
    );
    console.log(
      `tile-only saves .............. ${(100 - (tile.bytes / full.bytes) * 100).toFixed(0)}% of the bytes, ` +
        `${(100 - ((tile.serializeMs + tile.deserializeMs) / fullTotal) * 100).toFixed(0)}% of the time`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((cause) => {
  console.error(cause);
  process.exitCode = 1;
});
