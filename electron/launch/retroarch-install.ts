import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { InstalledCore } from '../../src/shared/launch/core-inventory';
import { parseRetroArchVersion, verifyRetroArch } from '../../src/shared/launch/retroarch-probe';
import type { RetroArchFacts, RetroArchVerdict } from '../../src/shared/launch/retroarch-probe';
import {
  RETROARCH_CORES_DIRNAME,
  RETROARCH_EXE_NAME,
  coreArchiveName,
  coreDllName,
  coreDownloadUrl,
  retroarchArchiveUrl,
} from '../../src/shared/launch/retroarch';
import { extractArchive } from '../archive/seven-zip';
import { extractZip } from '../archive/zip-extract';
import { downloadToFile } from './downloader';
import type { DownloadFetch } from './downloader';
import type { Logger } from '../logger';
import type { SettingsStore } from '../settings-store';

/**
 * Acquiring and locating managed RetroArch and its cores (§11.2–§11.3, tasks
 * 13.3–13.4).
 *
 * Downloads the pinned RetroArch `.7z` and inflates it with the archive extractor
 * (a 7-Zip console or Windows `tar.exe`), and downloads each core `.zip` and
 * inflates it in-process. Everything is fetched **once** and reused, so a second
 * launch of a configured system finds the files already there (§11.5). Nothing is
 * bundled or redistributed — the files come from the official libretro buildbot at
 * the user's initiative (§11.7).
 *
 * The buildbot's `RetroArch.7z` unpacks into a `RetroArch-Win64/` subfolder, so
 * the *install root* — the folder that actually holds `retroarch.exe` — is
 * discovered rather than assumed; cores live in `<root>/cores`.
 */

export interface RetroArchInstallerDeps {
  readonly fetch: DownloadFetch;
  readonly settings: SettingsStore;
  readonly userDataPath: string;
  readonly logger: Logger;
}

export interface EnsureOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { message: string; received?: number; total?: number }) => void;
}

export interface EnsureCoreOptions extends EnsureOptions {
  /** Re-download over an existing `.dll` — only ever from an explicit choice (§21.4). */
  readonly replace?: boolean;
}

export class RetroArchInstaller {
  readonly #fetch: DownloadFetch;
  readonly #settings: SettingsStore;
  readonly #userDataPath: string;
  readonly #logger: Logger;

  constructor(deps: RetroArchInstallerDeps) {
    this.#fetch = deps.fetch;
    this.#settings = deps.settings;
    this.#userDataPath = deps.userDataPath;
    this.#logger = deps.logger.child('retroarch');
  }

  /** The managed (or user-chosen) folder RetroArch is kept in (§11.2). */
  async managedDir(): Promise<string> {
    const dir = (await this.#settings.read()).launch.retroarchDir;
    return dir !== undefined && dir.trim() !== ''
      ? dir
      : path.join(this.#userDataPath, 'retroarch');
  }

  /** The folder that actually holds `retroarch.exe`, or `undefined` when not installed. */
  async installRoot(): Promise<string | undefined> {
    const exe = this.#findExe(await this.managedDir());
    return exe === undefined ? undefined : path.dirname(exe);
  }

  /** Absolute `retroarch.exe` path, or `undefined` when it is not installed. */
  async exePath(): Promise<string | undefined> {
    return this.#findExe(await this.managedDir());
  }

  async isRetroArchPresent(): Promise<boolean> {
    return (await this.exePath()) !== undefined;
  }

  /**
   * True when the user pointed `retroarchDir` at a folder that has no
   * `retroarch.exe` (§17.4) — a broken *user-set* path to recover from, kept
   * distinct from the managed default simply not being downloaded yet. When no
   * `retroarchDir` is set (the managed default), this is never a broken user
   * path, so it returns false.
   */
  async hasBrokenUserDir(): Promise<boolean> {
    const dir = (await this.#settings.read()).launch.retroarchDir;
    if (dir === undefined || dir.trim() === '') {
      return false;
    }
    return this.#findExe(dir) === undefined;
  }

  /** Absolute path a core's `.dll` has (or would have) under the install root. */
  async coreDllPath(core: string): Promise<string | undefined> {
    const root = await this.installRoot();
    return root === undefined ? undefined : path.join(root, RETROARCH_CORES_DIRNAME, coreDllName(core));
  }

  async isCorePresent(core: string): Promise<boolean> {
    const dll = await this.coreDllPath(core);
    return dll !== undefined && existsSync(dll);
  }

  /**
   * Whether a core can actually be written into this install (§21.4). A real
   * probe of `<root>/cores`, since that is the only folder ever written to — a
   * read-only install still launches games, it just cannot receive files.
   */
  async canInstallCores(): Promise<boolean> {
    const root = await this.installRoot();
    return root === undefined ? true : probeWritable(path.join(root, RETROARCH_CORES_DIRNAME));
  }

  /**
   * The cores present in the install right now (§21.3, task 21.6) — a plain
   * `readdir` of `<root>/cores` keeping `*_libretro.dll`, with the suffix
   * `coreDllName` defines stripped back off. No decisions: `auditCores` makes
   * those, in `src/shared`.
   */
  async listInstalledCores(): Promise<InstalledCore[]> {
    const root = await this.installRoot();
    if (root === undefined) {
      return [];
    }
    return listCoresIn(path.join(root, RETROARCH_CORES_DIRNAME));
  }

  /**
   * Gathers the §21.2 facts about an install the user picked, and returns the
   * pure verdict over them. The writability answer is the **real** probe — create
   * the folder, write a file, delete it — the same discipline portable mode uses
   * (§17.2), not an ACL guess: a RetroArch under `C:\Program Files` is the common
   * read-only case, and finding out at pick time rather than halfway through a
   * 180 MB download is the whole point.
   */
  async probeInstall(exePath: string): Promise<{
    readonly facts: RetroArchFacts;
    readonly verdict: RetroArchVerdict;
    readonly cores: readonly InstalledCore[];
  }> {
    const trimmed = exePath.trim();
    const dir = path.dirname(trimmed);
    const coresDir = path.join(dir, RETROARCH_CORES_DIRNAME);
    const exists = existsSync(trimmed);
    const hasCoresFolder = existsSync(coresDir);
    const version = exists ? await readRetroArchVersion(trimmed) : undefined;
    const facts: RetroArchFacts = {
      exePath: trimmed,
      exists,
      fileName: path.basename(trimmed),
      hasCoresFolder,
      // Probe the cores folder itself: that is the only place anything is written.
      writable: hasCoresFolder && probeWritable(coresDir),
      ...(version === undefined ? {} : { version }),
    };
    const verdict = verifyRetroArch(facts);
    return {
      facts,
      verdict,
      cores: verdict.accepted && hasCoresFolder ? listCoresIn(coresDir) : [],
    };
  }

  /** Ensures RetroArch is installed, downloading and extracting it if absent (§11.2). */
  async ensureRetroArch(options: EnsureOptions = {}): Promise<{ root: string; installed: boolean }> {
    const existing = await this.installRoot();
    if (existing !== undefined) {
      return { root: existing, installed: false };
    }

    const settings = await this.#settings.read();
    // §21.2: never install a frontend into a folder the user chose as their own
    // install. A missing exe there is the §17.4 broken-path recovery — re-point it
    // or switch to managed — not an invitation to unpack RetroArch on top.
    if (settings.launch.retroarchSource === 'external') {
      throw new Error(
        'That RetroArch folder no longer holds retroarch.exe. Choose the executable again, or switch back to the app-managed install.',
      );
    }
    const version = settings.launch.retroarchVersion;
    const dir = await this.managedDir();
    const archivePath = path.join(this.#cacheDir(), 'RetroArch.7z');

    options.onProgress?.({ message: 'Downloading RetroArch…' });
    await downloadToFile({
      url: version === undefined ? retroarchArchiveUrl() : retroarchArchiveUrl(version),
      destPath: archivePath,
      fetch: this.#fetch,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (received, total) =>
        options.onProgress?.({ message: 'Downloading RetroArch…', received, ...(total === undefined ? {} : { total }) }),
      logger: this.#logger,
    });

    options.onProgress?.({ message: 'Extracting RetroArch…' });
    await extractArchive(archivePath, dir, {
      logger: this.#logger,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    const root = await this.installRoot();
    if (root === undefined) {
      throw new Error('RetroArch was downloaded and extracted, but retroarch.exe was not found.');
    }
    this.#logger.info('Installed RetroArch', { root });
    return { root, installed: true };
  }

  /**
   * Ensures one core is present, downloading and inflating its `.zip` if absent
   * (§11.3). An existing `.dll` is **never** overwritten unless the caller
   * explicitly asked to replace it (§21.4): writing into someone else's install
   * is a different kind of act from writing into one the app owns, and a working
   * core is not the app's to swap out.
   */
  async ensureCore(
    core: string,
    options: EnsureCoreOptions = {},
  ): Promise<{ path: string; installed: boolean }> {
    const { root } = await this.ensureRetroArch(options);
    const coresDir = path.join(root, RETROARCH_CORES_DIRNAME);
    const dll = path.join(coresDir, coreDllName(core));
    if (existsSync(dll) && options.replace !== true) {
      return { path: dll, installed: false };
    }

    const archivePath = path.join(this.#cacheDir(), coreArchiveName(core));

    options.onProgress?.({ message: `Downloading ${core}…` });
    await downloadToFile({
      // Cores come from the nightly tree, not the pinned stable frontend (§11.3).
      url: coreDownloadUrl(core),
      destPath: archivePath,
      fetch: this.#fetch,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (received, total) =>
        options.onProgress?.({ message: `Downloading ${core}…`, received, ...(total === undefined ? {} : { total }) }),
      logger: this.#logger,
    });

    options.onProgress?.({ message: `Installing ${core}…` });
    await extractZip(archivePath, coresDir);
    if (!existsSync(dll)) {
      throw new Error(`Downloaded ${core}, but ${coreDllName(core)} was not in the archive.`);
    }
    this.#logger.info('Installed core', { core, path: dll });
    return { path: dll, installed: true };
  }

  /** Where downloads are cached before extraction. */
  #cacheDir(): string {
    return path.join(this.#userDataPath, 'retroarch-cache');
  }

  /**
   * Finds `retroarch.exe` at the base folder or one level below it — the buildbot
   * `.7z` unpacks into a wrapper folder (`RetroArch-Win64/`), whose exact name is
   * discovered by a shallow scan rather than assumed, so a rename on the buildbot
   * would not silently break the install.
   */
  #findExe(baseDir: string): string | undefined {
    const direct = path.join(baseDir, RETROARCH_EXE_NAME);
    if (existsSync(direct)) {
      return direct;
    }
    try {
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const nested = path.join(baseDir, entry.name, RETROARCH_EXE_NAME);
          if (existsSync(nested)) {
            return nested;
          }
        }
      }
    } catch {
      // The base folder does not exist yet — nothing installed.
    }
    return undefined;
  }
}

/** `<dir>/*_libretro.dll` → the buildbot basenames, with size and mtime (§21.3). */
function listCoresIn(coresDir: string): InstalledCore[] {
  const suffix = coreDllName('');
  const cores: InstalledCore[] = [];
  let entries: string[];
  try {
    entries = readdirSync(coresDir);
  } catch {
    return cores; // no cores folder, or unreadable — an empty inventory, not a failure
  }
  for (const fileName of entries) {
    if (!fileName.toLowerCase().endsWith(suffix.toLowerCase())) {
      continue;
    }
    const core = fileName.slice(0, fileName.length - suffix.length);
    if (core === '') {
      continue;
    }
    let sizeBytes: number | undefined;
    let modifiedAtMs: number | undefined;
    try {
      const stats = statSync(path.join(coresDir, fileName));
      sizeBytes = stats.size;
      modifiedAtMs = stats.mtimeMs;
    } catch {
      // A file that vanished between the readdir and the stat is simply listed
      // without its details, like the library scanner does (§2.3).
    }
    cores.push({
      core,
      fileName,
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(modifiedAtMs === undefined ? {} : { modifiedAtMs }),
    });
  }
  return cores;
}

/** The real write probe (§17.2/§21.2): create, write, delete — never an ACL guess. */
function probeWritable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.rom-manager-write-probe');
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort `retroarch.exe --version`, for the §21.6 note. Short timeout and
 * every failure swallowed: a build that does not answer is not an error, and the
 * app must never sit waiting on somebody's frontend to say hello.
 */
async function readRetroArchVersion(exePath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        exePath,
        ['--version'],
        { timeout: 4000, windowsHide: true },
        (error, stdout, stderr) => {
          // RetroArch prints its banner on stderr on some builds, stdout on others.
          const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
          resolve(error !== null && output === '' ? undefined : parseRetroArchVersion(output));
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}
