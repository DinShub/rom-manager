// Generates a synthetic ES-DE-style ROM library on the real filesystem, at a
// configurable scale, for the Phase 10.7 performance pass (scripts/perf-phase10).
//
// It writes only dummy data: a real `systeminfo.txt` per system (the format the
// scanner's parser expects), many tiny ROM files with realistic names, a couple
// of media files per a fraction of games under `Data/<system>/<type>/`, and a
// `gamelists/<system>/gamelist.xml` carrying `<game>` entries — descriptions and
// all — for a fraction of the ROMs. Files are deliberately tiny: the point is to
// measure enumeration/index cost, not disk throughput.
//
// Pure Node (no imports from `src/` or `electron/`), so it runs standalone
// (`node scripts/make-synthetic-library.mjs <dir>`) and also bundles cleanly into
// perf-phase10's esbuild build, which imports `makeSyntheticLibrary` from here.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Systems drawn from ES-DE's real folder keys; the first N are used. */
const SYSTEM_POOL = [
  { key: 'snes', fullName: 'Nintendo SNES (Super Nintendo)', ext: '.sfc' },
  { key: 'genesis', fullName: 'Sega Genesis', ext: '.md' },
  { key: 'gba', fullName: 'Nintendo Game Boy Advance', ext: '.gba' },
  { key: 'nes', fullName: 'Nintendo Entertainment System', ext: '.nes' },
  { key: 'n64', fullName: 'Nintendo 64', ext: '.z64' },
  { key: 'psx', fullName: 'Sony PlayStation', ext: '.chd' },
];

const TITLES = [
  'Super Adventure',
  'Mega Quest',
  'Dragon Saga',
  'Cosmic Racer',
  'Pixel Warrior',
  'Shadow Legends',
  'Galaxy Force',
  'Dungeon Crawler',
  'Star Pilot',
  'Ninja Strike',
  'Crystal Chronicle',
  'Turbo Circuit',
  'Phantom Hunter',
  'Iron Brigade',
  'Aqua Odyssey',
  'Thunder Blade',
];
const REGIONS = ['USA', 'Europe', 'Japan', 'USA, Europe', 'World'];
const GENRES = ['Action', 'Platform', 'RPG', 'Racing', 'Shooter', 'Puzzle', 'Fighting'];
const DEVELOPERS = ['Nautilus Soft', 'Bit Foundry', 'Aurora Works', 'Redshift Games'];
const PUBLISHERS = ['Vanguard Interactive', 'Pinnacle', 'Meridian', 'Highwater'];

const LOREM =
  'In a land of pixels and sound the hero embarks on a sprawling quest across ' +
  'ruined castles and neon cities battling foes collecting power ups and ' +
  'uncovering secrets buried deep beneath ancient ruins while a driving ' +
  'soundtrack carries every leap and every fall toward an unforgettable finale ' +
  'that rewards skill patience and a little luck along the way. ';

const DEFAULTS = {
  systems: 3,
  romsPerSystem: 3000,
  mediaFraction: 0.3,
  mediaTypes: ['covers', 'screenshots'],
  gamelistFraction: 0.5,
  romBytes: 384,
  mediaBytes: 4096,
  descChars: 300,
  concurrency: 128,
};

function xmlEscape(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Matches the blank-line-separated block format `parseSystemInfo` reads. */
function systemInfoText(system) {
  const exts = `${system.ext} ${system.ext.toUpperCase()} .zip .7z`;
  return [
    'System name:',
    system.key,
    '',
    'Full system name:',
    system.fullName,
    '',
    'Supported file extensions:',
    exts,
    '',
    'Platform (for scraping):',
    system.key,
    '',
  ].join('\n');
}

function romBasename(index) {
  const title = TITLES[index % TITLES.length];
  const region = REGIONS[index % REGIONS.length];
  return `${title} ${index} (${region})`;
}

function description(basename, descChars) {
  let text = `${basename}. `;
  while (text.length < descChars) {
    text += LOREM;
  }
  return text.slice(0, descChars).trim();
}

function gameXml(index, basename, ext, descChars) {
  const name = `${TITLES[index % TITLES.length]} ${index}`;
  const rating = (0.4 + (index % 6) * 0.1).toFixed(1);
  const year = 1990 + (index % 15);
  return [
    '\t<game>',
    `\t\t<path>./${xmlEscape(basename)}${ext}</path>`,
    `\t\t<name>${xmlEscape(name)}</name>`,
    `\t\t<desc>${xmlEscape(description(basename, descChars))}</desc>`,
    `\t\t<rating>${rating}</rating>`,
    `\t\t<releasedate>${year}0101T000000</releasedate>`,
    `\t\t<developer>${xmlEscape(DEVELOPERS[index % DEVELOPERS.length])}</developer>`,
    `\t\t<publisher>${xmlEscape(PUBLISHERS[index % PUBLISHERS.length])}</publisher>`,
    `\t\t<genre>${xmlEscape(GENRES[index % GENRES.length])}</genre>`,
    `\t\t<players>${index % 2 === 0 ? '1' : '1-2'}</players>`,
    '\t</game>',
  ].join('\n');
}

/** Bounded-concurrency runner, so tens of thousands of writes overlap on I/O. */
async function pooled(count, limit, worker) {
  const size = Math.max(1, Math.min(limit, count));
  let next = 0;
  const run = async () => {
    for (;;) {
      const index = next++;
      if (index >= count) {
        return;
      }
      await worker(index);
    }
  };
  await Promise.all(Array.from({ length: size }, run));
}

/**
 * Builds the library under `options.root`. Returns a manifest the perf harness
 * uses to drive its "small change" step without re-deriving file names.
 */
export async function makeSyntheticLibrary(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const root = config.root;
  if (typeof root !== 'string' || root === '') {
    throw new Error('makeSyntheticLibrary needs a root path');
  }
  const started = Date.now();

  const systems = SYSTEM_POOL.slice(0, config.systems);
  if (systems.length < config.systems) {
    throw new Error(`only ${SYSTEM_POOL.length} systems are defined`);
  }

  const romsDir = path.join(root, 'Roms');
  const dataDir = path.join(root, 'Data');
  const gamelistsDir = path.join(root, 'gamelists');

  // A handful of ROM buffers, reused across files by size; media share one.
  const romBuffers = new Map();
  const romBufferFor = (size) => {
    let buffer = romBuffers.get(size);
    if (buffer === undefined) {
      buffer = Buffer.alloc(size, 0x2e);
      buffer.write('ROM');
      romBuffers.set(size, buffer);
    }
    return buffer;
  };
  const mediaBuffer = Buffer.alloc(config.mediaBytes, 0x7f);

  const mediaStep = Math.max(1, Math.round(1 / config.mediaFraction));
  const gamelistStep = Math.max(1, Math.round(1 / config.gamelistFraction));

  let totalGames = 0;
  let mediaFiles = 0;
  let gamelistEntries = 0;
  let bytesWritten = 0;
  const manifest = [];

  for (const system of systems) {
    const systemRomDir = path.join(romsDir, system.key);
    await mkdir(systemRomDir, { recursive: true });
    const info = systemInfoText(system);
    await writeFile(path.join(systemRomDir, 'systeminfo.txt'), info);
    bytesWritten += Buffer.byteLength(info);

    // ── ROM files ─────────────────────────────────────────────────────────
    await pooled(config.romsPerSystem, config.concurrency, async (index) => {
      const basename = romBasename(index);
      const size = config.romBytes + (index % 97);
      const buffer = romBufferFor(size);
      await writeFile(path.join(systemRomDir, `${basename}${system.ext}`), buffer);
      bytesWritten += size;
    });
    totalGames += config.romsPerSystem;

    // ── Media, for a fraction of games, across a couple of types ───────────
    for (const type of config.mediaTypes) {
      await mkdir(path.join(dataDir, system.key, type), { recursive: true });
    }
    await pooled(config.romsPerSystem, config.concurrency, async (index) => {
      if (index % mediaStep !== 0) {
        return;
      }
      const basename = romBasename(index);
      for (const type of config.mediaTypes) {
        await writeFile(path.join(dataDir, system.key, type, `${basename}.png`), mediaBuffer);
        mediaFiles += 1;
        bytesWritten += config.mediaBytes;
      }
    });

    // ── gamelist.xml, for a fraction of ROMs ───────────────────────────────
    await mkdir(path.join(gamelistsDir, system.key), { recursive: true });
    const games = [];
    for (let index = 0; index < config.romsPerSystem; index += 1) {
      if (index % gamelistStep !== 0) {
        continue;
      }
      games.push(gameXml(index, romBasename(index), system.ext, config.descChars));
    }
    const xml = ['<?xml version="1.0"?>', '<gameList>', ...games, '</gameList>', ''].join('\n');
    await writeFile(path.join(gamelistsDir, system.key, 'gamelist.xml'), xml);
    bytesWritten += Buffer.byteLength(xml);
    gamelistEntries += games.length;

    manifest.push({
      key: system.key,
      ext: system.ext,
      romCount: config.romsPerSystem,
      firstRomFileName: `${romBasename(0)}${system.ext}`,
    });
  }

  return {
    root,
    systems: manifest,
    totalGames,
    mediaFiles,
    gamelistEntries,
    bytesWritten,
    elapsedMs: Date.now() - started,
    config: {
      systems: systems.length,
      romsPerSystem: config.romsPerSystem,
      mediaFraction: config.mediaFraction,
      mediaTypes: config.mediaTypes,
      gamelistFraction: config.gamelistFraction,
      descChars: config.descChars,
    },
  };
}

// ── Standalone CLI: `node scripts/make-synthetic-library.mjs <dir> [--roms=N] …`
function parseCliArgs(argv) {
  const options = {};
  let root;
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const [flag, raw] = arg.slice(2).split('=');
      const value = raw === undefined ? true : raw;
      if (flag === 'systems') options.systems = Number(value);
      else if (flag === 'roms') options.romsPerSystem = Number(value);
      else if (flag === 'media-fraction') options.mediaFraction = Number(value);
      else if (flag === 'gamelist-fraction') options.gamelistFraction = Number(value);
    } else if (root === undefined) {
      root = arg;
    }
  }
  return { root, options };
}

// An async IIFE rather than top-level await, so this file also bundles cleanly
// into perf-phase10's CJS build (where this block simply never runs).
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('make-synthetic-library.mjs')) {
  void (async () => {
    const { root, options } = parseCliArgs(process.argv.slice(2));
    if (root === undefined) {
      console.error(
        'usage: node scripts/make-synthetic-library.mjs <dir> [--systems=N] [--roms=N]',
      );
      process.exitCode = 1;
      return;
    }
    const result = await makeSyntheticLibrary({ root, ...options });
    console.log(
      `Generated ${result.totalGames} games in ${result.systems.length} systems, ` +
        `${result.mediaFiles} media files, ${result.gamelistEntries} gamelist entries ` +
        `(${(result.bytesWritten / 1e6).toFixed(1)} MB) in ${result.elapsedMs} ms at ${root}`,
    );
  })();
}
