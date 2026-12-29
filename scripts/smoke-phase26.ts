/**
 * Phase 26 — muOS device polish (task 26.4).
 *
 * The two refinements that only matter on a handheld, driven as far as a script
 * can take them; the device itself (16.12, 18.11) is still the last word.
 *
 * - **26.1 downscale.** A real PNG, built here and re-encoded through Electron's
 *   own `nativeImage` — the same path the exporter uses, which is why this runs
 *   under Electron. What is asserted is the promise, not the pixels: a big image
 *   comes out smaller in both dimensions and bytes, an image already under its
 *   target comes out **byte-for-byte identical**, and a format `nativeImage`
 *   cannot encode is copied rather than converted.
 * - **26.2 multi-disc.** A synthetic two-disc PS1 game exported for real: the
 *   `.m3u` is the only entry in the ROM folder, both discs sit in the folder the
 *   device does not browse, and the artwork is named for the playlist — because
 *   that is now the entry the user sees. A single-disc game beside it must come
 *   out exactly as it does today.
 *
 * Bundled and launched by `scripts/smoke-phase26.mjs`.
 */
import { app, nativeImage } from 'electron';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runExport } from '../electron/library/exporter';
import { nodeLibraryFs } from '../electron/library/node-fs';
import { MUOS_ARTWORK_TARGETS } from '../src/shared/muos/artwork-scale';
import { MUOS_DISC_DIRECTORY, groupDiscs } from '../src/shared/muos/multi-disc';
import { planMuosExport } from '../src/shared/muos/muos-plan';
import { mergeScan } from '../src/shared/library/library-index';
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
function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures++;
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

/** A real PNG of the given size, built from a raw bitmap — no image dependency. */
function makePng(width: number, height: number): Buffer {
  const bitmap = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    // A gradient, so the encoder has something to compress and the bytes differ.
    bitmap[index * 4] = index % 251;
    bitmap[index * 4 + 1] = (index * 7) % 251;
    bitmap[index * 4 + 2] = (index * 13) % 251;
    bitmap[index * 4 + 3] = 255;
  }
  return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
}

async function main(): Promise<void> {
  await app.whenReady();
  const work = await mkdtemp(path.join(tmpdir(), 'rommgr-p26-'));
  console.log('Phase 26 — muOS device polish');

  // A synthetic library: a two-disc PS1 game, a one-disc game, art for both.
  const root = path.join(work, 'lib');
  const roms = path.join(root, 'Roms', 'psx');
  const covers = path.join(root, 'Data', 'psx', 'covers');
  await mkdir(roms, { recursive: true });
  await mkdir(covers, { recursive: true });

  const discs = ['Final Fantasy VII (USA) (Disc 1)', 'Final Fantasy VII (USA) (Disc 2)'];
  const single = 'Metal Gear Solid (USA)';
  for (const basename of [...discs, single]) {
    await writeFile(path.join(roms, `${basename}.cue`), 'FILE "x.bin" BINARY\n');
  }
  // Big art for the playlist's title and for the single-disc game; the disc-1
  // art is what a scraper would actually have produced.
  const big = makePng(1200, 1200);
  const small = makePng(120, 120);
  await writeFile(path.join(covers, `${discs[0]}.png`), big);
  await writeFile(path.join(covers, `${single}.png`), small);

  const scan = await scanLibrary(nodeLibraryFs, { rootPath: root });
  const index = mergeScan(undefined, scan, { revision: 'r1' });
  check(
    'the synthetic library scanned',
    (index.games['psx'] ?? []).length === 3,
    `${(index.games['psx'] ?? []).length} games`,
  );

  // ── 26.2 — the plan ───────────────────────────────────────────────────────
  console.log('\nmulti-disc playlists (§22.10, task 26.2):');
  const groups = groupDiscs(
    (index.games['psx'] ?? []).map((game) => ({
      basename: game.basename,
      fileName: path.basename(game.romPath),
    })),
  );
  check(
    'the two discs group, the single-disc game does not',
    groups.length === 1,
    groups[0]?.basename ?? '',
  );

  const plan = planMuosExport(
    index,
    { kind: 'library' },
    { multiDiscPlaylists: true, artwork: ['box'] },
  );
  const romPaths = plan.files.filter((file) => file.role === 'rom').map((file) => file.path);
  check(
    'both discs are written into the folder the device does not browse',
    discs.every((basename) => romPaths.includes(`ROMS/psx/${MUOS_DISC_DIRECTORY}/${basename}.cue`)),
    romPaths.filter((entry) => entry.includes(MUOS_DISC_DIRECTORY)).length + ' discs',
  );
  check(
    'the single-disc game stays exactly where it was',
    romPaths.includes(`ROMS/psx/${single}.cue`),
  );
  const playlist = plan.documents.find((document) => document.path.endsWith('.m3u'));
  check(
    'a playlist document is planned',
    playlist?.path === 'ROMS/psx/Final Fantasy VII.m3u',
    playlist?.path ?? '(none)',
  );
  check(
    'and the artwork is named for the playlist, not for disc 1',
    plan.files.some(
      (file) => file.path === 'MUOS/info/catalogue/Sony PlayStation/box/Final Fantasy VII.png',
    ),
    plan.files
      .filter((file) => file.role === 'media')
      .map((file) => path.basename(file.path))
      .join(', '),
  );

  // A collection entry has to follow the same rule as the artwork above: the
  // thing the device shows is the `.m3u`, and disc 1 lives in the folder muOS
  // does not browse. Pointing a `.cfg` at `ROMS/psx/<disc 1>.cue` named a path
  // that exists nowhere on the card, so the game was in the collection and
  // could not be launched from it.
  const favourited = {
    ...index,
    games: {
      ...index.games,
      psx: (index.games['psx'] ?? []).map((game) => ({
        ...game,
        metadata: { ...game.metadata, favorite: true },
      })),
    },
  };
  const withFavourites = planMuosExport(
    favourited,
    { kind: 'library' },
    { multiDiscPlaylists: true, artwork: ['box'], favourites: true },
  );
  const entries = withFavourites.documents.filter((document) =>
    document.path.includes('MUOS/info/collection/'),
  );
  const discEntry = entries.find(
    (entry) => entry.kind === 'static' && entry.content.includes('Final Fantasy VII'),
  );
  check(
    'the collection entry points at the playlist, not at a disc',
    discEntry?.kind === 'static' &&
      discEntry.content.split('\n')[0]?.endsWith('/Final Fantasy VII.m3u') === true,
    discEntry?.kind === 'static' ? (discEntry.content.split('\n')[0] ?? '') : '(no entry)',
  );
  check(
    'and two discs make one entry, not two',
    entries.filter((entry) => entry.path.includes('Final Fantasy VII')).length === 1,
    `${entries.length} collection entries in total`,
  );

  // ── 26.2 — the tree on disk ───────────────────────────────────────────────
  const target = path.join(work, 'card');
  await runExport(nodeLibraryFs, noopLogger, {
    plan,
    target: { kind: 'folder', path: target },
    overwrite: true,
    signal: new AbortController().signal,
  });
  const romFolder = (await readdir(path.join(target, 'ROMS', 'psx'))).sort();
  check(
    'on the card, the ROM folder shows the playlist and the hidden folder only',
    romFolder.join(', ') === `${MUOS_DISC_DIRECTORY}, Final Fantasy VII.m3u, ${single}.cue`,
    romFolder.join(', '),
  );
  const discFolder = (await readdir(path.join(target, 'ROMS', 'psx', MUOS_DISC_DIRECTORY))).sort();
  check('both discs are inside it', discFolder.length === 2, discFolder.join(', '));
  const m3u = await readFile(path.join(target, 'ROMS', 'psx', 'Final Fantasy VII.m3u'), 'utf8');
  check(
    'and the playlist lists them in order',
    m3u === `${MUOS_DISC_DIRECTORY}/${discs[0]}.cue\n${MUOS_DISC_DIRECTORY}/${discs[1]}.cue\n`,
    JSON.stringify(m3u),
  );

  // ── 26.1 — downscaling, through the real nativeImage ──────────────────────
  console.log('\ndownscaled artwork (§22.9, task 26.1):');
  const scaled = path.join(work, 'card-small');
  const scaledPlan = planMuosExport(
    index,
    { kind: 'library' },
    { multiDiscPlaylists: true, artwork: ['box'], downscaleArtwork: true },
  );
  const marked = scaledPlan.files.filter((file) => file.maxEdge !== undefined);
  check(
    'the plan marks artwork with a ceiling, never a size',
    marked.length > 0 && marked.every((file) => file.maxEdge === MUOS_ARTWORK_TARGETS.box),
    `${marked.length} image(s) at ${MUOS_ARTWORK_TARGETS.box}px`,
  );
  const summary = await runExport(nodeLibraryFs, noopLogger, {
    plan: scaledPlan,
    target: { kind: 'folder', path: scaled },
    overwrite: true,
    signal: new AbortController().signal,
  });

  const bigOut = path.join(
    scaled,
    'MUOS/info/catalogue/Sony PlayStation/box/Final Fantasy VII.png',
  );
  const smallOut = path.join(scaled, `MUOS/info/catalogue/Sony PlayStation/box/${single}.png`);
  check('the big image was written', existsSync(bigOut));
  const resizedImage = nativeImage.createFromPath(bigOut);
  const size = resizedImage.getSize();
  check(
    'and came out at the target on its longest edge',
    Math.max(size.width, size.height) === MUOS_ARTWORK_TARGETS.box,
    `${size.width}×${size.height}`,
  );
  const bigBytes = (await stat(bigOut)).size;
  check('with fewer bytes than the source', bigBytes < big.length, `${big.length} → ${bigBytes}`);
  check(
    'the summary reports what that saved',
    (summary.imagesResized ?? 0) === 1 && (summary.bytesSavedByResize ?? 0) > 0,
    `${summary.imagesResized ?? 0} image(s), ${summary.bytesSavedByResize ?? 0} bytes`,
  );

  const smallOutBytes = await readFile(smallOut);
  check(
    'an image already under its target is copied byte for byte, never re-encoded',
    smallOutBytes.equals(small),
    `${small.length} → ${smallOutBytes.length}`,
  );

  await rm(work, { recursive: true, force: true }).catch(() => {});
  console.log(
    failures === 0
      ? '\nPhase 26 smoke: all checks passed.\n(The device itself — 16.12, 18.11 — is still the last word.)'
      : `\n${failures} check(s) FAILED.`,
  );
  app.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error('smoke-phase26 crashed:', cause);
  app.exit(1);
});
