// Regenerates `src/shared/muos/muos-systems.ts` from muOS's own system
// definitions (TASKS 16.1, SPEC §18.11) — a generator, not a hand-typed table,
// so refreshing it for a new muOS release is a rerun rather than a re-read.
//
// muOS decides a folder's emulator core and artwork catalogue purely from the
// folder name, by normalising it and looking it up in `assign.json`, which the
// device builds from the `[friendly]` alias lists of ~98 bundled system
// definitions (`MustardOS/internal` `script/system/assign.sh`). This script
// reads those same definitions —
//   MustardOS/extra  system/{base,extra}/<System>/assign/<System>/global.ini
// — parses `[global] name/default/catalogue/lookup`, the `[friendly]` aliases
// and the `[bios] file_N/hash_N` pairs, and emits the bundled index the export
// resolves against, so a folder resolves to exactly the system the device would
// pick (§18.2). The provenance header records the source repo and commit.
//
// Auth comes from the `gh` CLI already on the machine; no token is embedded.
// Run: node scripts/gen-muos-systems.mjs

import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SOURCE_REPO = 'MustardOS/extra';
const OUTPUT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'shared',
  'muos',
  'muos-systems.ts',
);

/** `gh api <endpoint> [--jq <expr>]`, JSON-parsed unless a jq expression is given. */
async function gh(endpoint, jq) {
  const args = ['api', endpoint, ...(jq ? ['--jq', jq] : [])];
  const { stdout } = await execFileAsync('gh', args, { maxBuffer: 64 * 1024 * 1024 });
  return jq ? stdout.trim() : JSON.parse(stdout);
}

/** Runs `tasks` with at most `limit` in flight, preserving input order. */
async function mapPooled(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/** Parses one `global.ini` into `{ name, defaultCore, catalogue, lookup, friendly, bios }`. */
function parseGlobalIni(text) {
  let section = '';
  let name = '';
  let defaultCore = '';
  let catalogue = '';
  let lookup = 0;
  const friendly = [];
  const biosFiles = new Map(); // index -> filename
  const biosHashes = new Map(); // index -> md5

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith(';') || line.startsWith('#')) {
      continue;
    }
    const header = /^\[(.+)]$/.exec(line);
    if (header) {
      section = header[1].toLowerCase();
      continue;
    }
    if (section === 'global') {
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      const value = line.slice(eq + 1).trim();
      if (key === 'name') name = value;
      else if (key === 'default') defaultCore = value;
      else if (key === 'catalogue') catalogue = value;
      else if (key === 'lookup') lookup = Number(value) || 0;
    } else if (section === 'friendly') {
      // A bare alias line — muOS strips whitespace and matches case-insensitively.
      friendly.push(line);
    } else if (section === 'bios') {
      const match = /^(file|hash)_(\d+)\s*=\s*(.*)$/i.exec(line);
      if (!match) continue;
      const [, kind, index, value] = match;
      (kind.toLowerCase() === 'file' ? biosFiles : biosHashes).set(index, value.trim());
    }
  }

  const bios = [...biosFiles.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([index, file]) => ({ file, md5: (biosHashes.get(index) ?? '').toLowerCase() }))
    .filter((entry) => entry.file !== '');

  return { name, defaultCore, catalogue, lookup, friendly, bios };
}

/** muOS's folder→key normalisation: lowercase, then strip " -_+" (common/core/common.c). */
function normaliseFolderKey(value) {
  return value.toLowerCase().replace(/[ \-_+]/g, '');
}

function tsString(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

async function main() {
  process.stderr.write(`Reading ${SOURCE_REPO} …\n`);
  const commit = await gh(`repos/${SOURCE_REPO}/commits/main`, '.sha');
  const shortCommit = commit.slice(0, 12);
  const tree = await gh(`repos/${SOURCE_REPO}/git/trees/${commit}?recursive=1`);

  const iniNodes = tree.tree.filter((node) =>
    /^system\/(base|extra)\/[^/]+\/assign\/[^/]+\/global\.ini$/.test(node.path),
  );
  process.stderr.write(`Found ${iniNodes.length} system definitions; fetching…\n`);

  const parsed = await mapPooled(iniNodes, 8, async (node) => {
    const base64 = await gh(`repos/${SOURCE_REPO}/git/blobs/${node.sha}`, '.content');
    const text = Buffer.from(base64, 'base64').toString('utf8');
    return { path: node.path, ...parseGlobalIni(text) };
  });

  // A system's identity is the folder its `global.ini` lives under (assign.sh's
  // DIR_NAME), which is the value muOS's assign.json maps every alias to.
  const systems = parsed
    .map((entry) => {
      const dirName = entry.path.split('/').slice(-2)[0];
      return { ...entry, system: dirName };
    })
    .sort((a, b) => a.system.localeCompare(b.system));

  // Build the alias → system index the way assign.sh does: every `[friendly]`
  // line, first definition winning a collision. We normalise both sides so a
  // folder lookup matches regardless of case or separators (§18.2).
  const aliasToSystem = new Map();
  const collisions = [];
  for (const system of systems) {
    for (const alias of system.friendly) {
      const key = normaliseFolderKey(alias);
      if (key === '') continue;
      const existing = aliasToSystem.get(key);
      if (existing !== undefined && existing !== system.system) {
        collisions.push(`${key}: ${existing} vs ${system.system}`);
        continue; // first wins, matching assign.sh
      }
      aliasToSystem.set(key, system.system);
    }
  }
  if (collisions.length > 0) {
    process.stderr.write(`Alias collisions (first wins):\n  ${collisions.join('\n  ')}\n`);
  }

  const generatedAt = new Date().toISOString().slice(0, 10);
  const lines = [];
  lines.push('// GENERATED FILE — do not edit by hand.');
  lines.push('//');
  lines.push("// Regenerated by `scripts/gen-muos-systems.mjs` from muOS's own system");
  lines.push(`// definitions, so it resolves a ROM folder to exactly the core and artwork`);
  lines.push('// catalogue the device would pick (SPEC §18.2, §18.11).');
  lines.push('//');
  lines.push(`//   source:    ${SOURCE_REPO} system/{base,extra}/*/assign/*/global.ini`);
  lines.push(`//   commit:    ${commit}`);
  lines.push(`//   systems:   ${systems.length}`);
  lines.push(`//   generated: ${generatedAt}`);
  lines.push('//');
  lines.push('// To refresh for a new muOS release: `node scripts/gen-muos-systems.mjs`.');
  lines.push('');
  lines.push('/** One muOS system definition — its core, artwork catalogue and BIOS needs. */');
  lines.push('export interface MuosSystem {');
  lines.push('  /** The system name muOS stores in `assign.json` (also its definition folder). */');
  lines.push('  readonly system: string;');
  lines.push('  /** The artwork catalogue folder under `MUOS/info/catalogue/`; `` when none. */');
  lines.push('  readonly catalogue: string;');
  lines.push('  /** The core muOS auto-assigns (`[global] default`), e.g. `mu-mgba`. */');
  lines.push('  readonly defaultCore: string;');
  lines.push('  /** BIOS files the system expects, with the MD5 muOS records for each. */');
  lines.push('  readonly bios: readonly MuosBios[];');
  lines.push('}');
  lines.push('');
  lines.push('export interface MuosBios {');
  lines.push('  readonly file: string;');
  lines.push('  readonly md5: string;');
  lines.push('}');
  lines.push('');
  lines.push(`export const MUOS_SOURCE_COMMIT = ${tsString(commit)};`);
  lines.push(`export const MUOS_SOURCE_REPO = ${tsString(SOURCE_REPO)};`);
  lines.push('');
  lines.push('/** Every muOS system, keyed by its `system` name. */');
  lines.push('export const MUOS_SYSTEMS: Readonly<Record<string, MuosSystem>> = {');
  for (const system of systems) {
    const biosItems = system.bios
      .map((entry) => `{ file: ${tsString(entry.file)}, md5: ${tsString(entry.md5)} }`)
      .join(', ');
    lines.push(`  ${tsString(system.system)}: {`);
    lines.push(`    system: ${tsString(system.system)},`);
    lines.push(`    catalogue: ${tsString(system.catalogue)},`);
    lines.push(`    defaultCore: ${tsString(system.defaultCore)},`);
    lines.push(`    bios: [${biosItems}],`);
    lines.push('  },');
  }
  lines.push('};');
  lines.push('');
  lines.push('/**');
  lines.push(" * Normalised alias → system name, built from every definition's `[friendly]`");
  lines.push(" * list exactly as muOS's `assign.json` is (first alias wins a collision).");
  lines.push(' */');
  lines.push('const MUOS_ALIAS_TO_SYSTEM: Readonly<Record<string, string>> = {');
  for (const [alias, system] of [...aliasToSystem.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    lines.push(`  ${tsString(alias)}: ${tsString(system)},`);
  }
  lines.push('};');
  lines.push('');
  lines.push('/**');
  lines.push(" * muOS's folder→key normalisation (common/core/common.c `automatic_assign_core`):");
  lines.push(' * lowercase, then strip spaces, dashes, underscores and plus signs.');
  lines.push(' */');
  lines.push('export function normaliseMuosFolderKey(folderName: string): string {');
  lines.push("  return folderName.toLowerCase().replace(/[ \\-_+]/g, '');");
  lines.push('}');
  lines.push('');
  lines.push('/**');
  lines.push(' * Resolves a ROM folder name to the muOS system the device would auto-assign,');
  lines.push(" * or `undefined` when muOS's bundled index knows no system for it (§18.2).");
  lines.push(' */');
  lines.push('export function resolveMuosSystem(folderName: string): MuosSystem | undefined {');
  lines.push('  const system = MUOS_ALIAS_TO_SYSTEM[normaliseMuosFolderKey(folderName)];');
  lines.push('  return system === undefined ? undefined : MUOS_SYSTEMS[system];');
  lines.push('}');
  lines.push('');

  await mkdir(path.dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, lines.join('\n'), 'utf8');
  process.stderr.write(
    `Wrote ${OUTPUT}\n  ${systems.length} systems, ${aliasToSystem.size} aliases, commit ${shortCommit}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exit(1);
});
