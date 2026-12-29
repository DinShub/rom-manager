import { fileNameOf, isAbsolutePath } from '../library/paths';
import { RETROARCH_EXE_NAME } from './retroarch';

/**
 * Launch settings (§11.1, task 13.1).
 *
 * How a game is played: a global default emulator kind, the managed-RetroArch
 * install location and pinned version, and per-system overrides. It lives inside
 * `AppSettings` (settings.json) and is normalised through the same seam as every
 * other setting — this module owns the type's invariants (a `custom` emulator
 * with no executable is not an emulator; a non-absolute path is dropped), and
 * `settings.ts` wires it in exactly as it does the gamelist location and the
 * region chain.
 *
 * Pure and Node-free, so the reducers are unit-tested and the same normalisation
 * guards the on-disk file and any IPC input that reaches it.
 */

export type EmulatorKind = 'retroarch' | 'custom';

/** The token a custom emulator's args template replaces with the ROM path (§11.1). */
export const ROM_PLACEHOLDER = '%ROM%';

export const EMULATOR_KINDS = ['retroarch', 'custom'] as const satisfies readonly EmulatorKind[];

/**
 * How one system is launched (§11.1). `retroarch` uses the managed install and a
 * core (the table default unless `core` overrides it); `custom` points at an
 * emulator already on the machine, run with an argument template where `%ROM%`
 * becomes the ROM's full path (the ES-DE/LaunchBox convention).
 */
export interface EmulatorConfig {
  readonly system: string;
  readonly kind: EmulatorKind;
  /** `retroarch` — a libretro core basename overriding the table's recommendation. */
  readonly core?: string;
  /** `custom` — the absolute path of the emulator executable. */
  readonly executablePath?: string;
  /** `custom` — the argument template, e.g. `-g %ROM% --fullscreen`. */
  readonly argsTemplate?: string;
  /** Appended verbatim after the built arguments, either kind. */
  readonly extraArgs?: readonly string[];
}

/**
 * Whether `retroarchDir` is an install the app downloaded and owns, or one the
 * user pointed it at (§21.2). The two were indistinguishable before: `retroarchDir`
 * with no exe in it meant "download RetroArch here", which is the wrong answer for
 * somebody's own install — there a missing exe is the §17.4 broken-path recovery,
 * not an invitation to install a frontend on top of their directory.
 */
export type RetroArchSource = 'managed' | 'external';

export interface LaunchSettings {
  /** The kind a system with no override uses, and the first-launch default (§11.1). */
  readonly defaultKind: EmulatorKind;
  /** The managed RetroArch install, or a folder the user pointed the app at (§11.2). */
  readonly retroarchDir?: string;
  /** Where `retroarchDir` came from (§21.2). Absent means the managed default. */
  readonly retroarchSource?: RetroArchSource;
  /**
   * The executable's file name inside an **external** `retroarchDir`, kept only
   * when it is not `retroarch.exe` — the renamed or forked build §21.2 accepts
   * with a note (M27). Without it the confirmed install was saved as a folder
   * alone, every lookup asked that folder for `retroarch.exe`, and every launch
   * was `emulator-path-invalid`. A managed install is always `retroarch.exe`.
   */
  readonly retroarchExe?: string;
  /** The pinned buildbot version the app fetches (§11.2); absent means the app default. */
  readonly retroarchVersion?: string;
  /** Per-system overrides, keyed by system key. */
  readonly emulators: Readonly<Record<string, EmulatorConfig>>;
}

/**
 * A targeted change to the launch settings (task 13.1). One seam for the settings
 * dialog (the default kind, the RetroArch folder) and the first-launch prompt
 * (a per-system override), so the same validation guards both. An empty string in
 * `retroarchDir`/`retroarchVersion` clears the override.
 */
export interface LaunchSettingsPatch {
  readonly defaultKind?: EmulatorKind;
  readonly retroarchDir?: string;
  /** Set alongside `retroarchDir` when the user picked their own install (§21.2). */
  readonly retroarchSource?: RetroArchSource;
  /**
   * The picked executable (a full path or a bare name; only its file name is
   * kept), alongside `retroarchDir` + `external` (M27). A folder change that
   * does not name one returns to `retroarch.exe`.
   */
  readonly retroarchExe?: string;
  readonly retroarchVersion?: string;
  /** Upsert a per-system override; also nudges the default kind to match (§11.5). */
  readonly setEmulator?: EmulatorConfig;
  /** Remove a per-system override, returning that system to the default. */
  readonly forgetEmulator?: string;
}

export function defaultLaunchSettings(): LaunchSettings {
  return { defaultKind: 'retroarch', emulators: {} };
}

/** Coerces anything at all into valid launch settings. */
export function normaliseLaunchSettings(value: unknown): LaunchSettings {
  if (typeof value !== 'object' || value === null) {
    return defaultLaunchSettings();
  }
  const raw = value as Record<string, unknown>;
  const retroarchDir = absoluteDirectory(raw['retroarchDir']);
  const retroarchVersion = nonEmptyString(raw['retroarchVersion']);
  // `external` only means anything alongside a folder: without one there is
  // nothing for it to describe, and the managed default applies.
  const retroarchSource =
    retroarchDir !== undefined && raw['retroarchSource'] === 'external'
      ? ('external' as const)
      : undefined;
  // Only an external install can be called anything else (M27).
  const retroarchExe =
    retroarchSource === 'external' ? customExeName(raw['retroarchExe']) : undefined;
  return {
    defaultKind: emulatorKind(raw['defaultKind']),
    ...(retroarchDir === undefined ? {} : { retroarchDir }),
    ...(retroarchSource === undefined ? {} : { retroarchSource }),
    ...(retroarchExe === undefined ? {} : { retroarchExe }),
    ...(retroarchVersion === undefined ? {} : { retroarchVersion }),
    emulators: normaliseEmulators(raw['emulators']),
  };
}

/** Applies a targeted change and re-normalises (task 13.1). */
export function applyLaunchPatch(
  settings: LaunchSettings,
  patch: LaunchSettingsPatch,
): LaunchSettings {
  let emulators = settings.emulators;
  if (patch.forgetEmulator !== undefined) {
    emulators = withoutSystem(emulators, patch.forgetEmulator);
  }
  if (patch.setEmulator !== undefined) {
    const config = normaliseEmulatorConfig(patch.setEmulator.system, patch.setEmulator);
    // An invalid config (a custom kind with no executable) upserts nothing rather
    // than storing a launch that could never run.
    if (config !== undefined) {
      emulators = { ...withoutSystem(emulators, config.system), [config.system]: config };
    }
  }

  return normaliseLaunchSettings({
    ...settings,
    ...(patch.defaultKind === undefined ? {} : { defaultKind: patch.defaultKind }),
    // A per-system choice is offered as the new global default (§11.5); an explicit
    // `defaultKind` in the same patch still wins, since it is applied above.
    ...(patch.defaultKind === undefined && patch.setEmulator !== undefined
      ? { defaultKind: patch.setEmulator.kind }
      : {}),
    ...(patch.retroarchDir === undefined ? {} : { retroarchDir: patch.retroarchDir }),
    // A folder change with no source named is a plain folder move, which returns
    // the install to managed — only an explicit pick claims "this is mine" (§21.2).
    ...(patch.retroarchSource === undefined
      ? patch.retroarchDir === undefined
        ? {}
        : { retroarchSource: undefined }
      : { retroarchSource: patch.retroarchSource }),
    // Same rule for the exe name: it describes one particular folder, so a new
    // folder that does not name its exe is back to `retroarch.exe`.
    ...(patch.retroarchExe === undefined
      ? patch.retroarchDir === undefined
        ? {}
        : { retroarchExe: undefined }
      : { retroarchExe: patch.retroarchExe }),
    ...(patch.retroarchVersion === undefined ? {} : { retroarchVersion: patch.retroarchVersion }),
    emulators,
  });
}

/**
 * The file name to look for in the RetroArch folder (M27): the external
 * install's own name when the user picked a renamed one, else `retroarch.exe`.
 */
export function retroarchExeName(settings: LaunchSettings): string {
  return (
    (settings.retroarchSource === 'external' ? settings.retroarchExe : undefined) ??
    RETROARCH_EXE_NAME
  );
}

/** The per-system override for a system, or `undefined` when there is none. */
export function emulatorConfigFor(
  settings: LaunchSettings,
  system: string,
): EmulatorConfig | undefined {
  return settings.emulators[system] ?? settings.emulators[system.trim()];
}

function normaliseEmulators(value: unknown): Record<string, EmulatorConfig> {
  if (typeof value !== 'object' || value === null) {
    return {};
  }
  const result: Record<string, EmulatorConfig> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const system = key.trim();
    if (system === '') {
      continue;
    }
    const config = normaliseEmulatorConfig(system, raw);
    if (config !== undefined) {
      result[config.system] = config;
    }
  }
  return result;
}

/**
 * One per-system config, or `undefined` when it could never launch. A `retroarch`
 * config always survives (the core falls back to the table default); a `custom`
 * one needs an absolute executable path, or it is dropped rather than trusted.
 */
export function normaliseEmulatorConfig(
  system: string,
  value: unknown,
): EmulatorConfig | undefined {
  const key = system.trim();
  if (key === '' || typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const kind = emulatorKind(raw['kind']);
  const extraArgs = toStringArray(raw['extraArgs']);
  const base = {
    system: key,
    ...(extraArgs.length === 0 ? {} : { extraArgs }),
  };

  if (kind === 'custom') {
    const executablePath = nonEmptyString(raw['executablePath']);
    if (executablePath === undefined || !isAbsolutePath(executablePath)) {
      return undefined;
    }
    const argsTemplate = nonEmptyString(raw['argsTemplate']) ?? ROM_PLACEHOLDER;
    return { ...base, kind: 'custom', executablePath, argsTemplate };
  }

  const core = nonEmptyString(raw['core']);
  return { ...base, kind: 'retroarch', ...(core === undefined ? {} : { core }) };
}

function withoutSystem(
  emulators: Readonly<Record<string, EmulatorConfig>>,
  system: string,
): Record<string, EmulatorConfig> {
  const key = system.trim();
  const { [key]: _removed, ...rest } = emulators;
  return rest;
}

function emulatorKind(value: unknown): EmulatorKind {
  return value === 'custom' ? 'custom' : 'retroarch';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * A renamed RetroArch's file name: the last segment of whatever was given, kept
 * only when it is a plain name that is not `retroarch.exe` itself (that is the
 * default and is never written out).
 */
function customExeName(value: unknown): string | undefined {
  const trimmed = nonEmptyString(value);
  if (trimmed === undefined) {
    return undefined;
  }
  const name = fileNameOf(trimmed).trim();
  if (name === '' || name === '.' || name === '..' || name.toLowerCase() === RETROARCH_EXE_NAME) {
    return undefined;
  }
  return name;
}

function absoluteDirectory(value: unknown): string | undefined {
  const trimmed = nonEmptyString(value);
  return trimmed !== undefined && isAbsolutePath(trimmed) ? trimmed : undefined;
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
}
