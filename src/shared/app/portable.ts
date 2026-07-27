/**
 * Portable-mode data-location resolver (§17, task 15.1).
 *
 * Decides where the app keeps everything it owns — the library index,
 * `settings.json`, the encrypted ScreenScraper account, thumbnails, logs, and the
 * managed RetroArch install (§17.3). One decision, made once at startup, that the
 * whole app inherits: `main.ts` runs this before any store, then
 * `app.setPath('userData', …)` to the result, so redirecting this single path
 * moves every store at once (§17, §5.1) — no store learns about portability.
 *
 * Pure and Node-free (the testing boundary — logic in `src/**`, `electron/**`
 * stays thin): the writability probe is injected, so all three branches are
 * unit-tested without touching a disk. The real probe (mkdir + write + unlink)
 * lives in the electron layer.
 */

/** `‹exe dir›/ROM Manager Data/` — the single self-describing location constant (§17.1). */
export const PORTABLE_DATA_DIRNAME = 'ROM Manager Data';

/**
 * How the app resolved its data location.
 * - `portable` — data lives beside the exe (a writable portable build, §17.1).
 * - `portable-fallback` — a portable build whose exe folder was not writable, so
 *   it fell back to `%APPDATA%` rather than refusing to start (§17.2).
 * - `installed` — the setup/unpacked/dev build, using `%APPDATA%` unchanged.
 */
export type PortableMode = 'portable' | 'portable-fallback' | 'installed';

export interface ResolveUserDataInput {
  /**
   * The exe's real directory when launched as a portable build
   * (`PORTABLE_EXECUTABLE_DIR`), or a folder a `portable.dat` marker opts in
   * (§17.1, task 15.6). Absent for setup/unpacked/dev builds.
   */
  readonly portableDir?: string;
  /** The default OS `userData` path, captured before any override (§17.2). */
  readonly defaultUserData: string;
  /** The folder to create beside the exe — `PORTABLE_DATA_DIRNAME`. */
  readonly dataDirName: string;
  /**
   * Probes whether the portable data directory can be created and written to
   * (§17.2). Injected so the branch is testable without a real filesystem; the
   * electron layer supplies the real mkdir + write + unlink probe.
   */
  readonly probeWritable: (dir: string) => boolean;
}

export interface ResolvedUserData {
  /** The directory every store should resolve from. */
  readonly dir: string;
  readonly mode: PortableMode;
}

/**
 * Resolves the `userData` directory and the mode that produced it (§17.1–§17.2):
 * - no `portableDir` → the default location, `installed`;
 * - `portableDir` present and writable → beside the exe, `portable`;
 * - `portableDir` present but not writable → the default location,
 *   `portable-fallback` (surfaced, never silent — §17.6).
 */
export function resolveUserDataDir(input: ResolveUserDataInput): ResolvedUserData {
  const portableDir = input.portableDir?.trim();
  if (portableDir === undefined || portableDir === '') {
    return { dir: input.defaultUserData, mode: 'installed' };
  }

  const dir = joinBeside(portableDir, input.dataDirName);
  return input.probeWritable(dir)
    ? { dir, mode: 'portable' }
    : { dir: input.defaultUserData, mode: 'portable-fallback' };
}

/**
 * Joins a data-folder name onto the exe directory. Portable mode is a Windows
 * feature (`PORTABLE_EXECUTABLE_DIR` is set only by electron-builder's Windows
 * portable target), so a backslash is the correct separator; a POSIX-style
 * `portableDir` (only in tests) is honoured by detecting its separator. Trailing
 * separators are collapsed so the join never doubles them.
 */
function joinBeside(dir: string, name: string): string {
  const trimmed = dir.replace(/[\\/]+$/, '');
  const separator = trimmed.includes('/') && !trimmed.includes('\\') ? '/' : '\\';
  return `${trimmed}${separator}${name}`;
}
