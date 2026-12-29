import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import {
  interpretSevenZipList,
  isSevenZipPasswordError,
} from '../../src/shared/archive/archive-listing';
import type { ArchiveListing } from '../../src/shared/archive/archive-listing';
import {
  sevenZipExtractArgs,
  sevenZipListArgs,
  tarExtractArgs,
} from '../../src/shared/archive/seven-zip-args';
import type { Logger } from '../logger';

/**
 * Extracting a `.7z` archive via a subprocess (§8.5.2, §16.8, task 13.3).
 *
 * RetroArch's Windows build is a `.7z` (LZMA), which the in-process zlib path
 * cannot read — so it is unpacked by a real extractor. The app prefers a 7-Zip
 * console when one is available (a bundled copy Phase 14 ships, or one on PATH),
 * and falls back to Windows' built-in `tar.exe` (bsdtar/libarchive), which reads
 * LZMA 7-Zip archives — so extraction works out of the box on Windows 10 1803+
 * with nothing bundled. Nothing is quoted: args are passed to `spawn` as an array.
 *
 * The extractor is resolved fresh each call and the first candidate that runs
 * wins; a caller override (`ROM_MANAGER_7ZIP`) is honoured first, for a smoke
 * test or a user who keeps 7-Zip somewhere unusual.
 */

/** The most listing text kept from 7-Zip: hundreds of thousands of members. */
const MAX_LISTING_BYTES = 64 * 1024 * 1024;

export interface ExtractArchiveOptions {
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
}

interface ExtractPlan {
  readonly args: string[];
  /** Working directory to spawn in; the caller's default when absent. */
  readonly cwd?: string;
}

interface Extractor {
  readonly label: string;
  readonly exe: string;
  /** Turns the archive + destination into the child's args and working directory. */
  readonly plan: (archivePath: string, destDir: string) => ExtractPlan;
  /** An absolute path that must exist to be tried; a bare command is tried via PATH. */
  readonly requireFile?: boolean;
}

/** Extracts `archivePath` into `destDir`, trying each available extractor in turn. */
export async function extractArchive(
  archivePath: string,
  destDir: string,
  options: ExtractArchiveOptions = {},
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const candidates = resolveExtractors();

  let lastError: unknown;
  for (const extractor of candidates) {
    if (extractor.requireFile === true && !existsSync(extractor.exe)) {
      continue;
    }
    try {
      await run(extractor, archivePath, destDir, options);
      options.logger?.info('Extracted archive', { archivePath, destDir, with: extractor.label });
      return;
    } catch (cause) {
      if (isMissingExecutable(cause)) {
        continue; // this extractor is not on this machine — try the next
      }
      if (options.signal?.aborted === true) {
        throw cause; // cancelled, not failed — the next extractor must not start over
      }
      if (cause instanceof ArchivePasswordError) {
        // No other extractor has the password either; trying bsdtar next only
        // buries the real reason under "This does not look like a tar archive".
        throw cause;
      }
      lastError = cause;
      options.logger?.warn('An extractor failed', {
        with: extractor.label,
        cause: describe(cause),
      });
    }
  }
  throw new Error(
    lastError === undefined
      ? 'No archive extractor is available (need a 7-Zip console or Windows tar.exe).'
      : `Could not extract the archive: ${describe(lastError)}`,
  );
}

/** A 7-Zip console plans as `x <archive> -o<dest>` — it handles Windows paths as-is. */
const sevenZipPlan = (archivePath: string, destDir: string): ExtractPlan => ({
  args: sevenZipExtractArgs(archivePath, destDir),
});

/**
 * bsdtar plans to run *from the destination* and read the archive by a colon-free
 * relative path, extracting into the working directory — the portable way past
 * Windows bsdtar's drive-letter-as-host parsing (it mishandles a `C:\…` in both
 * `-f` and `-C`). Cross-drive is the one case this cannot relativise; a 7-Zip
 * console, when present, has no such limitation.
 */
const tarPlan = (archivePath: string, destDir: string): ExtractPlan => ({
  args: tarExtractArgs(path.relative(destDir, archivePath)),
  cwd: destDir,
});

interface SevenZipConsole {
  readonly label: string;
  readonly exe: string;
  /** An absolute path that must exist to be tried; a bare command is tried via PATH. */
  readonly requireFile?: boolean;
}

/**
 * The 7-Zip console candidates, best first — a caller override, the copy the app
 * bundles (task 14.1, `extraResources` → `resources/7-Zip`), a dev copy in the
 * source tree, then `7z`/`7za` on PATH. Shared by extraction and by import's
 * `.7z`/`.rar` listing, so both discover the same binary.
 */
export function sevenZipConsoles(): SevenZipConsole[] {
  const list: SevenZipConsole[] = [];
  const override = process.env['ROM_MANAGER_7ZIP'];
  if (override !== undefined && override.trim() !== '') {
    list.push({ label: 'override 7-Zip', exe: override.trim(), requireFile: true });
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    list.push({
      label: 'bundled 7-Zip',
      exe: path.join(process.resourcesPath, '7-Zip', '7z.exe'),
      requireFile: true,
    });
  }
  list.push({
    label: 'dev 7-Zip',
    exe: path.join(process.cwd(), 'resources', '7-Zip', '7z.exe'),
    requireFile: true,
  });
  list.push({ label: '7z (PATH)', exe: '7z' });
  list.push({ label: '7za (PATH)', exe: '7za' });
  return list;
}

/** The extractors to try, best first: every 7-Zip console, then bsdtar. */
function resolveExtractors(): Extractor[] {
  const list: Extractor[] = sevenZipConsoles().map((console) => ({
    label: console.label,
    exe: console.exe,
    plan: sevenZipPlan,
    ...(console.requireFile === undefined ? {} : { requireFile: console.requireFile }),
  }));
  // Windows' built-in bsdtar reads 7-Zip archives — the always-there fallback.
  list.push({ label: 'tar (bsdtar)', exe: 'tar', plan: tarPlan });
  return list;
}

/**
 * Lists an archive's members with the 7-Zip console (`l -slt -p`), for import's
 * peek phase (task 14.1). Only `.7z`/`.rar` come here (`.zip` is read in-process
 * from its central directory), and it needs a real 7-Zip console: bsdtar cannot
 * produce the `-slt` format. An archive that needs a password comes back as the
 * `encrypted` listing (M24); throws when no console is available, or when the
 * archive cannot be read for any other reason.
 */
export async function listWithSevenZip(
  archivePath: string,
  options: ExtractArchiveOptions = {},
): Promise<ArchiveListing> {
  let lastError: unknown;
  for (const console of sevenZipConsoles()) {
    if (console.requireFile === true && !existsSync(console.exe)) {
      continue;
    }
    try {
      const listing = await runList(console.exe, archivePath, options);
      // A link can point anywhere, and what is moved into the library next would
      // follow it. No ROM archive needs one.
      const link = listing.entries.find((entry) => entry.isLink === true);
      if (link !== undefined) {
        throw new ArchiveLinkError(link.name);
      }
      return listing;
    } catch (cause) {
      if (options.signal?.aborted === true || cause instanceof ArchiveLinkError) {
        throw cause;
      }
      if (isMissingExecutable(cause)) {
        continue;
      }
      lastError = cause;
      options.logger?.warn('A 7-Zip listing failed', {
        with: console.label,
        cause: describe(cause),
      });
    }
  }
  throw new Error(
    lastError === undefined
      ? 'No 7-Zip console is available to read this archive (need a bundled or PATH 7-Zip).'
      : `Could not read the archive: ${describe(lastError)}`,
  );
}

/**
 * Spawns `7z l -slt -p`, resolving with the interpreted listing. stdin is
 * `ignore`, not a pipe: belt and braces with `-p`, so no prompt 7-Zip might
 * still print can wait on input that will never come.
 */
function runList(
  exe: string,
  archivePath: string,
  options: ExtractArchiveOptions,
): Promise<ArchiveListing> {
  return new Promise<ArchiveListing>((resolve, reject) => {
    const child = spawn(exe, sevenZipListArgs(archivePath), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const stdout: Buffer[] = [];
    let listed = 0;
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      listed += chunk.length;
      if (listed > MAX_LISTING_BYTES) {
        child.kill();
        reject(new Error('The archive lists more files than can be read.'));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const listing = interpretSevenZipList(code, Buffer.concat(stdout).toString('utf8'), stderr);
      if (listing !== undefined) {
        resolve(listing);
      } else {
        reject(new Error(`7-Zip list exited with code ${code ?? 'null'}: ${stderr.trim()}`));
      }
    });
  });
}

/** Spawns one extractor and resolves on a clean exit, capturing stderr for the message. */
function run(
  extractor: Extractor,
  archivePath: string,
  destDir: string,
  options: ExtractArchiveOptions,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const { args, cwd } = extractor.plan(archivePath, destDir);
    const child = spawn(extractor.exe, args, {
      windowsHide: true,
      // Never a pipe nobody writes to: a password prompt would wait on it forever (M24).
      stdio: ['ignore', 'ignore', 'pipe'],
      ...(cwd === undefined ? {} : { cwd }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else if (isSevenZipPasswordError(stderr)) {
        reject(new ArchivePasswordError());
      } else {
        reject(
          new Error(`${extractor.label} exited with code ${code ?? 'null'}: ${stderr.trim()}`),
        );
      }
    });
  });
}

/** The archive holds a link, which is refused whichever console listed it. */
class ArchiveLinkError extends Error {
  constructor(name: string) {
    super(`The archive holds a link (${name}) rather than a file, so it was not read.`);
    this.name = 'ArchiveLinkError';
  }
}

/** 7-Zip said the archive needs a password (M24) — final, whichever extractor is next. */
class ArchivePasswordError extends Error {
  constructor() {
    super('The archive is password-protected, so it cannot be extracted.');
    this.name = 'ArchivePasswordError';
  }
}

function isMissingExecutable(cause: unknown): boolean {
  return (cause as { code?: string } | null)?.code === 'ENOENT';
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
