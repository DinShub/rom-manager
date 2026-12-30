import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import { coreFromInfoFileName, parseCoreInfo } from '../../src/shared/launch/core-info';
import type { CoreInfo, CoreInfoIndex } from '../../src/shared/launch/core-info';
import type { InstalledCore } from '../../src/shared/launch/core-inventory';
import type { StagedCore } from '../../src/shared/launch/elevated-install';
import {
  RETROARCH_CONFIG_NAME,
  coreInfoDirFor,
  coresDirFor,
  parseRetroArchConfig,
  saveDirFor,
  sortsSavesByCore as configSortsSavesByCore,
  stateDirFor,
  systemDirFor,
} from '../../src/shared/launch/retroarch-config';
import type { RetroArchConfig } from '../../src/shared/launch/retroarch-config';
import { isBatchScript } from '../../src/shared/launch/launch-plan';
import { retroarchExeName } from '../../src/shared/launch/launch-settings';
import { parseRetroArchVersion, verifyRetroArch } from '../../src/shared/launch/retroarch-probe';
import type { RetroArchFacts, RetroArchVerdict } from '../../src/shared/launch/retroarch-probe';
import {
  RETROARCH_EXE_NAME,
  coreArchiveName,
  coreDllName,
  coreDownloadUrl,
  isCoreName,
  retroarchArchiveUrl,
  retroarchPlacementName,
} from '../../src/shared/launch/retroarch';
import { moveFileAcrossVolumes } from '../fs-atomic';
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
  /** One-entry `retroarch.cfg` memo, invalidated by the file's own size+mtime. */
  #configCache: { path: string; stamp: string; config: RetroArchConfig } | undefined;
  /** The tail of each `#exclusive` queue, by key (M23). */
  readonly #locks = new Map<string, Promise<void>>();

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
    const exe = await this.exePath();
    return exe === undefined ? undefined : path.dirname(exe);
  }

  /**
   * Absolute `retroarch.exe` path, or `undefined` when it is not installed. For
   * an external install picked under another name, that name (M27).
   */
  async exePath(): Promise<string | undefined> {
    const launch = (await this.#settings.read()).launch;
    return this.#findExe(await this.managedDir(), retroarchExeName(launch));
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
    const launch = (await this.#settings.read()).launch;
    const dir = launch.retroarchDir;
    if (dir === undefined || dir.trim() === '') {
      return false;
    }
    return this.#findExe(dir, retroarchExeName(launch)) === undefined;
  }

  /**
   * Where this install keeps its cores (§22.4, task 23.1) — `<root>/cores`
   * unless its own `retroarch.cfg` says otherwise. Read on every call and
   * memoised against the file's mtime, so a user who moves the folder and
   * restarts RetroArch is not left with an app pointing at the old one.
   */
  coresDir(root: string): string {
    return coresDirFor(root, this.#config(root));
  }

  /** Absolute path a core's `.dll` has (or would have) under the install root. */
  async coreDllPath(core: string): Promise<string | undefined> {
    const root = await this.installRoot();
    return root === undefined ? undefined : path.join(this.coresDir(root), coreDllName(core));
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
    return root === undefined ? true : probeWritable(this.coresDir(root));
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
    return listCoresIn(this.coresDir(root));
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
    /** Where its cores really live — `<dir>/cores` unless the config moved them. */
    readonly coresDir: string;
    /** RetroArch's own BIOS folder, when it has one — offered, never adopted (§22.4). */
    readonly systemDir?: string;
  }> {
    const trimmed = exePath.trim();
    const dir = path.dirname(trimmed);
    // §22.4: read the config *before* deciding what is there. An install whose
    // `libretro_directory` was moved used to look like one with no cores folder
    // at all — refused outright by §21.2, or re-downloaded into a folder
    // RetroArch never reads. With no config, this resolves to `<dir>/cores` and
    // every §21.2 verdict is exactly what it was.
    const config = this.#config(dir, { refresh: true });
    const coresDir = coresDirFor(dir, config);
    const exists = existsSync(trimmed);
    const hasCoresFolder = existsSync(coresDir);
    // Only run something that already looks like a RetroArch: the picker takes any
    // exe, and `--version` to an uninstaller is still running the uninstaller.
    const runnable = exists && hasCoresFolder && !isBatchScript(path.basename(trimmed));
    const version = runnable ? await readRetroArchVersion(trimmed) : undefined;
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
    const systemDir = systemDirFor(dir, config);
    return {
      facts,
      verdict,
      cores: verdict.accepted && hasCoresFolder ? listCoresIn(coresDir) : [],
      coresDir,
      // Only offered when it is a folder that actually exists: pointing the
      // library at a path RetroArch merely aspires to would be worse than silence.
      ...(systemDir !== undefined && existsSync(systemDir) ? { systemDir } : {}),
    };
  }

  /**
   * RetroArch's own BIOS folder for the current install (§22.4, task 23.2), when
   * it has one that exists. Reported and **offered** — never adopted: §10.2 makes
   * the library's BIOS folder the user's decision, and §11.4's `--appendconfig`
   * overrides it per launch either way.
   */
  async configuredSystemDir(): Promise<string | undefined> {
    const root = await this.installRoot();
    if (root === undefined) {
      return undefined;
    }
    const dir = systemDirFor(root, this.#config(root));
    return dir !== undefined && existsSync(dir) ? dir : undefined;
  }

  /**
   * Where this install writes saves and savestates today (§23.3, task 27.12) —
   * `savefile_directory` / `savestate_directory` with the `:` install-root token
   * resolved, or `undefined` when the config says nothing usable.
   *
   * Read-only, like everything else here (§21.7). It is what save syncing needs
   * before it can offer to adopt a setup the user already has, and what stops
   * the app re-pointing saves that are already going somewhere sensible.
   */
  async configuredSaveDirs(): Promise<{ saveDir: string; stateDir: string } | undefined> {
    const root = await this.installRoot();
    if (root === undefined) {
      return undefined;
    }
    const config = this.#config(root);
    const saveDir = saveDirFor(root, config);
    const stateDir = stateDirFor(root, config);
    return saveDir === undefined || stateDir === undefined ? undefined : { saveDir, stateDir };
  }

  /**
   * Whether this install sorts saves into per-core subfolders (§23.3) —
   * `undefined` when there is no install to ask.
   *
   * Reported separately from {@link configuredSaveDirs} because it is needed in
   * a case that one cannot answer: a config with no `savefile_directory` still
   * has a sorting setting, and the saves in the folder the app adopted were
   * laid out according to it.
   */
  async sortsSavesByCore(): Promise<boolean | undefined> {
    const root = await this.installRoot();
    return root === undefined ? undefined : configSortsSavesByCore(this.#config(root));
  }

  /**
   * The `info/*.info` labels for the cores this install has (§22.2, task 23.3) —
   * best-effort and **labels only**. A missing `info/`, an unreadable file or a
   * malformed line each degrade to today's behaviour: the picker shows the dll
   * basename, which is the identity every other surface uses anyway (§21.5).
   */
  async readCoreInfo(root?: string): Promise<CoreInfoIndex> {
    const dir = root ?? (await this.installRoot());
    if (dir === undefined) {
      return {};
    }
    const infoDir = coreInfoDirFor(dir, this.#config(dir));
    let entries: string[];
    try {
      entries = readdirSync(infoDir);
    } catch {
      return {}; // no info/ folder — exactly the Phase 21 behaviour
    }
    const index: Record<string, CoreInfo> = {};
    for (const fileName of entries) {
      const core = coreFromInfoFileName(fileName);
      if (core === undefined) {
        continue;
      }
      try {
        index[core] = parseCoreInfo(core, readFileSync(path.join(infoDir, fileName), 'utf8'));
      } catch {
        // One unreadable file is one missing label, never a failed read.
      }
    }
    return index;
  }

  /**
   * This install's `retroarch.cfg`, parsed, or `undefined` when there is none.
   * Memoised against the file's size and mtime so repeated core lookups do not
   * re-read a 100 KB file, while a config the user edited between two actions is
   * still picked up.
   */
  #config(root: string, options: { refresh?: boolean } = {}): RetroArchConfig | undefined {
    const configPath = path.join(root, RETROARCH_CONFIG_NAME);
    let stamp: string;
    try {
      const stats = statSync(configPath);
      stamp = `${stats.size}:${stats.mtimeMs}`;
    } catch {
      this.#configCache = undefined;
      return undefined; // no config at all — §21's assumed layout stands
    }
    const cached = this.#configCache;
    if (
      options.refresh !== true &&
      cached !== undefined &&
      cached.path === configPath &&
      cached.stamp === stamp
    ) {
      return cached.config;
    }
    try {
      const config = parseRetroArchConfig(readFileSync(configPath, 'utf8'));
      this.#configCache = { path: configPath, stamp, config };
      return config;
    } catch (cause) {
      // Unreadable or half-written: no verdict changes, no path changes (§22.4).
      this.#logger.debug('Could not read retroarch.cfg', { configPath, cause: String(cause) });
      this.#configCache = undefined;
      return undefined;
    }
  }

  /**
   * Ensures RetroArch is installed, downloading and extracting it if absent
   * (§11.2). One install at a time (M23): two prepare-launch tasks used to share
   * one download `.partial` and extract over each other into the same folder;
   * now the second waits, then finds the first one's install.
   */
  ensureRetroArch(options: EnsureOptions = {}): Promise<{ root: string; installed: boolean }> {
    return this.#exclusive('retroarch', () => this.#ensureRetroArch(options));
  }

  async #ensureRetroArch(options: EnsureOptions): Promise<{ root: string; installed: boolean }> {
    const existing = await this.installRoot();
    if (existing !== undefined) {
      return { root: existing, installed: false };
    }
    options.signal?.throwIfAborted();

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
        options.onProgress?.({
          message: 'Downloading RetroArch…',
          received,
          ...(total === undefined ? {} : { total }),
        }),
      logger: this.#logger,
    });

    options.onProgress?.({ message: 'Extracting RetroArch…' });
    try {
      await this.#extractRetroArch(archivePath, dir, options.signal);
    } finally {
      // Never reused — every install downloads afresh — so it is ~100 MB of
      // nothing once it has been unpacked (or has failed to be).
      await rm(archivePath, { force: true }).catch(() => undefined);
    }

    const root = await this.installRoot();
    if (root === undefined) {
      throw new Error('RetroArch was downloaded and extracted, but retroarch.exe was not found.');
    }
    this.#logger.info('Installed RetroArch', { root });
    return { root, installed: true };
  }

  /**
   * Unpacks RetroArch into a **sibling staging folder** and moves it into `dir`
   * only once `retroarch.exe` is there (M23). Extracting straight into `dir`
   * meant a cancel or a full disk *after* `retroarch.exe` landed left an install
   * that counted as present forever, missing whatever had not been written yet.
   * Now `dir` gains a complete install or nothing; the staging folder is removed
   * either way. Moved in under the archive's own wrapper name (`RetroArch-Win64`)
   * — or a free variation of it — so nothing already in `dir` is touched.
   */
  async #extractRetroArch(
    archivePath: string,
    dir: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    // A sibling, so the final move is a same-volume rename, never a copy.
    const staging = `${path.resolve(dir)}.extracting`;
    await rm(staging, { recursive: true, force: true });
    try {
      await extractArchive(archivePath, staging, {
        logger: this.#logger,
        ...(signal === undefined ? {} : { signal }),
      });
      signal?.throwIfAborted();
      const exe = this.#findExe(staging);
      if (exe === undefined) {
        throw new Error('RetroArch was downloaded and extracted, but retroarch.exe was not found.');
      }
      const extracted = path.dirname(exe);
      const wrapper =
        path.resolve(extracted) === path.resolve(staging) ? undefined : path.basename(extracted);
      await mkdir(dir, { recursive: true });
      const name = retroarchPlacementName(wrapper, await readdir(dir));
      await rename(extracted, path.join(dir, name));
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Runs `operation` after every earlier one under the same key has settled —
   * the in-process lock M23 needs. Keys are the install (`retroarch`) and each
   * core, so two tasks preparing the same core cannot share its download's
   * `.partial` or its destination, while different cores still overlap freely.
   */
  #exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const slot = key.toLowerCase();
    const previous = this.#locks.get(slot) ?? Promise.resolve();
    const run = previous.then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(slot, tail);
    void tail.then(() => {
      if (this.#locks.get(slot) === tail) {
        this.#locks.delete(slot);
      }
    });
    return run;
  }

  /**
   * Ensures one core is present, downloading and inflating its `.zip` if absent
   * (§11.3). An existing `.dll` is **never** overwritten unless the caller
   * explicitly asked to replace it (§21.4): writing into someone else's install
   * is a different kind of act from writing into one the app owns, and a working
   * core is not the app's to swap out.
   */
  ensureCore(
    core: string,
    options: EnsureCoreOptions = {},
  ): Promise<{ path: string; installed: boolean }> {
    // Per core (M23): the download `.partial` and the `.dll` are per core.
    return this.#exclusive(`core:${core}`, () => this.#ensureCore(core, options));
  }

  async #ensureCore(
    core: string,
    options: EnsureCoreOptions,
  ): Promise<{ path: string; installed: boolean }> {
    assertCoreName(core);
    const { root } = await this.ensureRetroArch(options);
    // §22.4: the install's own `libretro_directory`, not an assumed `<root>/cores`
    // — downloading into a folder RetroArch does not read is worse than not
    // downloading at all, because it looks like it worked.
    const coresDir = this.coresDir(root);
    const dll = path.join(coresDir, coreDllName(core));
    if (existsSync(dll) && options.replace !== true) {
      return { path: dll, installed: false };
    }

    const archivePath = path.join(this.#cacheDir(), coreArchiveName(core));
    const unpacked = path.join(this.#cacheDir(), `${core}.extracting`);

    options.onProgress?.({ message: `Downloading ${core}…` });
    await downloadToFile({
      // Cores come from the nightly tree, not the pinned stable frontend (§11.3).
      url: coreDownloadUrl(core),
      destPath: archivePath,
      fetch: this.#fetch,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (received, total) =>
        options.onProgress?.({
          message: `Downloading ${core}…`,
          received,
          ...(total === undefined ? {} : { total }),
        }),
      logger: this.#logger,
    });

    options.onProgress?.({ message: `Installing ${core}…` });
    try {
      // Unpacked aside, and only the core itself moved in: the archive's other
      // entries, or half of a failed one, have no business in a live install.
      await rm(unpacked, { recursive: true, force: true });
      await extractZip(
        archivePath,
        unpacked,
        options.signal === undefined ? {} : { signal: options.signal },
      );
      const fresh = path.join(unpacked, coreDllName(core));
      if (!existsSync(fresh)) {
        throw new Error(`Downloaded ${core}, but ${coreDllName(core)} was not in the archive.`);
      }
      await moveFileAcrossVolumes(fresh, dll);
    } finally {
      await rm(archivePath, { force: true }).catch(() => undefined);
      await rm(unpacked, { recursive: true, force: true }).catch(() => undefined);
    }
    this.#logger.info('Installed core', { core, path: dll });
    return { path: dll, installed: true };
  }

  /**
   * Downloads and unpacks one core **without touching the install** (§22.3, task
   * 23.4) — the unelevated half of an elevated install. The `.dll` lands in the
   * app's own staging folder and stays there until (and unless) the elevated
   * batch move succeeds, so a declined UAC prompt costs no bandwidth.
   */
  stageCore(core: string, options: EnsureOptions = {}): Promise<StagedCore | undefined> {
    // Same key as `ensureCore`: both download through the same cached `.zip`.
    return this.#exclusive(`core:${core}`, () => this.#stageCore(core, options));
  }

  async #stageCore(core: string, options: EnsureOptions): Promise<StagedCore | undefined> {
    assertCoreName(core);
    const stagingDir = path.join(this.#stagingDir(), core);
    const dll = path.join(stagingDir, coreDllName(core));
    if (!existsSync(dll)) {
      const archivePath = path.join(this.#cacheDir(), coreArchiveName(core));
      options.onProgress?.({ message: `Downloading ${core}…` });
      await downloadToFile({
        url: coreDownloadUrl(core),
        destPath: archivePath,
        fetch: this.#fetch,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        onProgress: (received, total) =>
          options.onProgress?.({
            message: `Downloading ${core}…`,
            received,
            ...(total === undefined ? {} : { total }),
          }),
        logger: this.#logger,
      });
      try {
        await extractZip(
          archivePath,
          stagingDir,
          options.signal === undefined ? {} : { signal: options.signal },
        );
      } finally {
        await rm(archivePath, { force: true }).catch(() => undefined);
      }
      if (!existsSync(dll)) {
        throw new Error(`Downloaded ${core}, but ${coreDllName(core)} was not in the archive.`);
      }
    }
    const root = await this.installRoot();
    const present =
      root !== undefined && existsSync(path.join(this.coresDir(root), coreDllName(core)));
    const sha256 = createHash('sha256')
      .update(await readFile(dll))
      .digest('hex');
    return { core, stagedPath: dll, sha256, fileName: coreDllName(core), present };
  }

  /** Where a staged core waits for the elevated move (§22.3) — never the install. */
  #stagingDir(): string {
    return path.join(this.#userDataPath, 'retroarch-staging');
  }

  /** Forgets a staged core once it has been moved into place. */
  discardStaged(core: string): void {
    if (!isCoreName(core)) {
      return; // it names a folder to delete recursively
    }
    try {
      rmSync(path.join(this.#stagingDir(), core), { recursive: true, force: true });
    } catch {
      // A staged file left behind costs disk, never correctness — the next run
      // reuses it rather than downloading again.
    }
  }

  /**
   * Where downloads wait to be extracted. Each archive is deleted once it has
   * been (review 2026-12): nothing reads one twice, and they used to pile up.
   */
  #cacheDir(): string {
    return path.join(this.#userDataPath, 'retroarch-cache');
  }

  /**
   * Finds `retroarch.exe` (or the external install's own name, M27) at the base
   * folder or one level below it — the buildbot `.7z` unpacks into a wrapper
   * folder (`RetroArch-Win64/`), whose exact name is discovered by a shallow
   * scan rather than assumed, so a rename on the buildbot would not silently
   * break the install.
   */
  #findExe(baseDir: string, exeName: string = RETROARCH_EXE_NAME): string | undefined {
    const direct = path.join(baseDir, exeName);
    if (existsSync(direct)) {
      return direct;
    }
    try {
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const nested = path.join(baseDir, entry.name, exeName);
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

function assertCoreName(core: string): void {
  if (!isCoreName(core)) {
    throw new Error(`Not a core name: ${core}`);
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
