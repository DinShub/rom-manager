/**
 * Sprint S3 — "survive a real library", against the real runtime.
 *
 * Every card in this sprint is a performance claim, and a performance claim
 * that is only reasoned about is a guess. These run the real code:
 *
 * 1. **Thumbnail generation** is measured against the event loop rather than
 *    argued about. The card projected a freeze on every cache miss; what the
 *    measurement says is about 2 ms a tile once the codecs are warm, so this
 *    check exists to keep that honest — and to fail if a change ever makes a
 *    screenful of misses expensive enough to see.
 * 2. **Cache eviction** fills a cache past a deliberately tiny cap and checks
 *    that it comes back under it, having previously had no eviction at all.
 * 3. **The index batch seam** issues a run of patches and checks that the file
 *    on disk does *not* keep up — and that `flush()` makes it.
 * 4. **`commitScan`** is handed a base while a patch is outstanding, and must
 *    receive the patched index rather than the stale snapshot: the revision
 *    mismatch that reloaded the whole index on every launch.
 * 5. **The logger** batches, and does not batch errors.
 * 6. **The watcher** stays quiet for the app's own writes and fires for
 *    somebody else's.
 * 7. **`UV_THREADPOOL_SIZE`** is the first statement of the built main bundle,
 *    which is the only position that has any effect.
 *
 * Runs under **Electron**: `utilityProcess` and `nativeImage` are Electron APIs
 * and neither exists in plain node. Bundled and launched by `scripts/smoke-s3.mjs`.
 */
import { app, nativeImage } from 'electron';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { IndexStore } from '../electron/library/index-store';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { watchLibrary } from '../electron/library/watcher';
import { createLogger, flushLogs } from '../electron/logger';
import { ThumbnailCache } from '../electron/media/thumbnails';
import { libraryLayout } from '../src/shared/library/layout';
import { mergeScan } from '../src/shared/library/library-index';
import type { LibraryIndex } from '../src/shared/library/library-index';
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

let failures = 0;
let skipped = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function skip(label: string, why: string): void {
  skipped++;
  console.log(`  – ${label} — skipped: ${why}`);
}

/** A real PNG of the given size, built from a raw bitmap — no image dependency. */
function makePng(width: number, height: number): Buffer {
  const bitmap = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    bitmap[index * 4] = index % 251;
    bitmap[index * 4 + 1] = (index * 7) % 251;
    bitmap[index * 4 + 2] = (index * 13) % 251;
    bitmap[index * 4 + 3] = 255;
  }
  return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The longest single stretch the event loop was unable to run while `work` ran.
 *
 * This is the number the freeze is made of: the main process is
 * single-threaded, so a stretch it cannot reach the loop for is a stretch in
 * which no IPC reply goes out and nothing in the UI updates. Measured by a
 * timer that wants to fire every millisecond and recording how late it is.
 */
async function worstStall(work: () => Promise<unknown>): Promise<number> {
  let worst = 0;
  let last = Date.now();
  const ticker = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 1);
  try {
    await sleep(20); // let the ticker settle before anything is measured
    last = Date.now();
    await work();
  } finally {
    clearInterval(ticker);
  }
  return worst;
}

async function main(): Promise<void> {
  await app.whenReady();
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-s3-'));

  // ── 1. Thumbnail generation stops monopolising the loop ───────────────────
  console.log('\n1. Thumbnail generation and the event loop (S3-1)');
  {
    const art = path.join(work, 'art');
    await mkdir(art, { recursive: true });
    // 2400² is a scanned box front, which is the size that actually hurts —
    // a 1400² cover costs so little once the codecs are warm that the effect
    // cannot be told from the measurement's own noise.
    const sources: string[] = [];
    for (let index = 0; index < 8; index++) {
      const file = path.join(art, `cover-${index}.png`);
      await writeFile(file, makePng(2400, 2400));
      sources.push(file);
    }
    // Warm the decoders, so the first tile's one-off cost is not the whole
    // measurement — that warm-up is what made an early reading of this look
    // like 14 ms a tile when the steady state is a small fraction of it.
    nativeImage.createFromPath(sources[0]!).resize({ width: 320, quality: 'good' }).toPNG();

    // The card's claim, measured rather than assumed: the whole run in one
    // synchronous burst, which is exactly what a screenful of misses does.
    const burst = await worstStall(async () => {
      for (const file of sources) {
        const image = nativeImage.createFromPath(file);
        const resized = image.resize({ width: 320, quality: 'good' });
        resized.toPNG();
      }
    });
    const perTile = burst / sources.length;
    console.log(
      `    · ${sources.length} tiles from 2400×2400 sources: ${burst} ms in one unbroken burst, ` +
        `~${perTile.toFixed(1)} ms each`,
    );
    check(
      'a screenful of cache misses does not add up to a visible freeze',
      perTile * 30 < 250,
      `30 misses project to ~${(perTile * 30).toFixed(0)} ms`,
    );

    // And the real path, through the cache, still produces every tile. The
    // stall here is *reported, not asserted*: it moves between 70 and 85 ms
    // regardless of concurrency cap or yielding, which says it is dominated by
    // collecting the ~200 MB of bitmaps this setup allocates rather than by
    // anything the cache does. Asserting on a number that does not respond to
    // the code under test would only produce a flaky check.
    const base = path.join(work, 'cache-loop');
    await mkdir(base, { recursive: true });
    const cache = new ThumbnailCache(base, noopLogger);
    let produced = 0;
    const throughCache = await worstStall(async () => {
      const results = await Promise.all(sources.map((file) => cache.get(file, 320)));
      produced = results.filter((result) => result !== undefined).length;
    });
    check(
      'every tile is still produced, asked for all at once',
      produced === sources.length,
      `${produced}/${sources.length}, worst stall through the cache ${throughCache} ms`,
    );
  }

  // ── 2. The cache stops growing forever ────────────────────────────────────
  console.log('\n2. Thumbnail cache eviction (S3-8)');
  {
    const base = path.join(work, 'cache-base');
    await mkdir(base, { recursive: true });
    const art = path.join(work, 'art2');
    await mkdir(art, { recursive: true });

    // A cap a handful of tiles crosses, but comfortably larger than any single
    // one — a cap smaller than one entry can only ever evict everything, which
    // would prove nothing about the ordering.
    const cap = 1024 * 1024;
    const cache = new ThumbnailCache(base, noopLogger, cap);
    for (let index = 0; index < 24; index++) {
      const file = path.join(art, `art-${index}.png`);
      await writeFile(file, makePng(700, 700));
      await cache.get(file, 320);
    }
    // Eviction is fired and awaited internally; give it a beat to finish.
    await sleep(400);

    const dir = path.join(base, 'thumbnails');
    const files = await readdir(dir).catch(() => [] as string[]);
    let total = 0;
    for (const name of files) {
      total += (await stat(path.join(dir, name))).size;
    }
    check(
      'the cache keeps what still fits rather than emptying itself',
      files.length > 0,
      `${files.length} of 24 tiles kept`,
    );
    check(
      'and trimmed itself back under the cap instead of growing forever',
      total <= cap,
      `${(total / 1024) | 0} KB of a ${(cap / 1024) | 0} KB cap`,
    );
  }

  // ── 3. The index stops being rewritten per patch ──────────────────────────
  console.log('\n3. The index batch seam (S3-2)');
  {
    const userData = path.join(work, 'userData-index');
    await mkdir(userData, { recursive: true });
    const root = path.join(work, 'lib');
    await mkdir(path.join(root, 'Roms', 'gba'), { recursive: true });
    await writeFile(path.join(root, 'Roms', 'gba', 'A (USA).gba'), Buffer.alloc(2048, 7));

    const indexes = new IndexStore(userData, noopLogger);
    const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
    const base = mergeScan(undefined, scan, { revision: 'r1' });
    await indexes.save(base, { durationMs: 0 });

    const onDiskRevision = async (): Promise<string> =>
      JSON.parse(await readFile(indexes.indexPath(root), 'utf8')).revision;
    check('a scan writes through immediately', (await onDiskRevision()) === 'r1');

    const game = base.games['gba']![0]!;
    for (let index = 0; index < 6; index++) {
      await indexes.patch(root, {
        upsertGames: [{ ...game, metadata: { name: `Take ${index}` } }],
      });
    }
    const cachedRevision = indexes.current(root)?.revision;
    check(
      'a run of patches does not rewrite the file each time',
      (await onDiskRevision()) === 'r1' && cachedRevision !== 'r1',
      `disk still r1, memory at ${cachedRevision}`,
    );

    await indexes.flush();
    check(
      'and flush() reconciles the two',
      (await onDiskRevision()) === cachedRevision,
      `${await onDiskRevision()}`,
    );
    check(
      'the metadata really did land, not just the revision',
      JSON.parse(await readFile(indexes.indexPath(root), 'utf8')).games.gba[0].metadata.name ===
        'Take 5',
    );
  }

  // ── 4. A scan merges onto the index as it stands now ──────────────────────
  console.log('\n4. commitScan sees patches made while the scan ran (S3-4)');
  {
    const userData = path.join(work, 'userData-scan');
    await mkdir(userData, { recursive: true });
    const root = path.join(work, 'lib2');
    await mkdir(path.join(root, 'Roms', 'gba'), { recursive: true });
    await writeFile(path.join(root, 'Roms', 'gba', 'B (USA).gba'), Buffer.alloc(2048, 9));

    const indexes = new IndexStore(userData, noopLogger);
    const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
    const start = mergeScan(undefined, scan, { revision: 'r1' });
    await indexes.save(start, { durationMs: 0 });

    // Stands in for the BIOS scan that runs alongside the first scan of every
    // launch: it patches the index while the scan is still walking the tree.
    await indexes.patch(root, { upsertGames: [{ ...start.games['gba']![0]!, romSize: 4096 }] });
    const patched = indexes.current(root)!;

    let seen: LibraryIndex | undefined;
    const committed = await indexes.commitScan(
      root,
      (current) => {
        seen = current;
        return { ...current!, revision: 'r-scan' };
      },
      { durationMs: 0 },
    );

    check(
      'the merge is handed the patched index, not the snapshot the scan began with',
      seen?.revision === patched.revision && seen?.revision !== 'r1',
      `saw ${seen?.revision}, patch made ${patched.revision}`,
    );
    check(
      'so the diff is based on the revision the renderer is actually holding',
      committed.diff?.baseRevision === patched.revision,
      `${committed.diff?.baseRevision}`,
    );
    check(
      'and the patch survives the scan rather than being written back out',
      committed.index.games['gba']![0]!.romSize === 4096,
    );
  }

  // ── 5. The logger stops doing three syscalls a line ───────────────────────
  console.log('\n5. Batched logging (S3-9)');
  {
    const userData = path.join(work, 'userData-log');
    await mkdir(userData, { recursive: true });
    const logger = createLogger(userData, false);
    const linesIn = async (): Promise<number> => {
      const text = await readFile(logger.filePath, 'utf8').catch(() => '');
      return text.split('\n').filter((line) => line.trim() !== '').length;
    };

    for (let index = 0; index < 200; index++) {
      logger.info(`line ${index}`);
    }
    check('200 info lines are still in memory, not 200 writes', (await linesIn()) === 0);

    logger.error('something went wrong');
    check(
      'an error goes through at once, with everything queued behind it',
      (await linesIn()) === 201,
      `${await linesIn()} lines`,
    );

    logger.info('after the error');
    check('and ordinary lines go back to waiting', (await linesIn()) === 201);
    flushLogs();
    check('until a flush, which is what quit does', (await linesIn()) === 202);
  }

  // ── 6. The watcher ignores the app's own writes ───────────────────────────
  console.log('\n6. Self-inflicted watcher events (S3-10)');
  {
    const root = path.join(work, 'lib3');
    for (const dir of ['Roms', 'Data', 'gamelists']) {
      await mkdir(path.join(root, dir, 'gba'), { recursive: true });
    }

    const changes: string[][] = [];
    const watcher = watchLibrary(libraryLayout(nodeLibraryFs, root), {
      logger: noopLogger,
      onChange: (systems) => changes.push([...systems]),
      debounceMs: 120,
    });

    if (!watcher.active) {
      skip('watch the library', 'this platform refused to watch recursively');
    } else {
      // Through the app's own port, which is what registers the write.
      await nodeLibraryFs.writeTextFile(
        path.join(root, 'gamelists', 'gba', 'gamelist.xml'),
        '<gameList/>',
      );
      await sleep(500);
      check('a write the app made suggests no rescan', changes.length === 0, `${changes.length}`);

      // Someone else's write — a user dropping a ROM in with Explorer.
      await writeFile(path.join(root, 'Roms', 'gba', 'Dropped In.gba'), Buffer.alloc(64, 3));
      await sleep(500);
      check('a write somebody else made still does', changes.length === 1, `${changes.length}`);
      check(
        'and names the system it happened in',
        changes[0]?.includes('gba') === true,
        JSON.stringify(changes[0] ?? []),
      );
    }
    watcher.close();
  }

  // ── 7. The thread pool is sized before anything uses it ───────────────────
  console.log('\n7. UV_THREADPOOL_SIZE (S3-5)');
  {
    const bundle = path.resolve('dist/electron/main.js');
    let head = '';
    try {
      head = readFileSync(bundle, 'utf8').slice(0, 200);
    } catch {
      // built below
    }
    if (head === '') {
      skip('check the built bundle', 'dist/electron/main.js has not been built');
    } else {
      check(
        'it is the first statement of the bundle, ahead of every module body',
        head.startsWith('process.env.UV_THREADPOOL_SIZE'),
        head.split('\n')[0] ?? '',
      );
    }
  }

  await rm(work, { recursive: true, force: true }).catch(() => undefined);
  console.log(
    `\n${failures === 0 ? 'PASS' : 'FAIL'} — sprint S3 smoke${skipped > 0 ? ` (${skipped} skipped)` : ''}`,
  );
  app.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error('smoke-s3 crashed:', cause);
  app.exit(1);
});
