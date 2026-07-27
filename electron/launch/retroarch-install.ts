import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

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

  /** Ensures RetroArch is installed, downloading and extracting it if absent (§11.2). */
  async ensureRetroArch(options: EnsureOptions = {}): Promise<{ root: string; installed: boolean }> {
    const existing = await this.installRoot();
    if (existing !== undefined) {
      return { root: existing, installed: false };
    }

    const settings = await this.#settings.read();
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

  /** Ensures one core is present, downloading and inflating its `.zip` if absent (§11.3). */
  async ensureCore(core: string, options: EnsureOptions = {}): Promise<{ path: string; installed: boolean }> {
    const { root } = await this.ensureRetroArch(options);
    const coresDir = path.join(root, RETROARCH_CORES_DIRNAME);
    const dll = path.join(coresDir, coreDllName(core));
    if (existsSync(dll)) {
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
