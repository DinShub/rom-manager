import type { IpcError } from '../ipc/errors';
import type { PortableMode } from './portable';

/**
 * The auto-update policy (§20, task 20.1).
 *
 * Every decision the updater makes lives here — who may update at all, when a
 * check is due, whether an install may interrupt what the app is doing, what the
 * one-line status reads, and which of two version strings is newer. Pure and
 * Node-free (the testing boundary, exactly as `portable.ts` and `export-plan.ts`
 * are): `electron/update/updater.ts` owns the `electron-updater` object and the
 * network, and decides nothing.
 *
 * The shape of the policy is §20.3's: **check on its own, move bytes only when
 * asked**. Nothing else in this app spends the user's bandwidth or replaces a file
 * unprompted, and an updater is not the place to start.
 */

/** Where a release and its notes live — the link the notify-only path offers (§20.1). */
export const RELEASES_URL = 'https://github.com/DinShub/rom-manager/releases';

/** §20.3: once ~8 s after the window is shown, so it never races the startup scan. */
export const UPDATE_STARTUP_DELAY_MS = 8_000;

/** §20.3: every 6 h while running — long enough not to interrupt a scraping session. */
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Which of §20.1's four rows this build is. */
export type UpdateBuild = 'installed' | 'portable' | 'portable-fallback' | 'unpackaged';

/**
 * What this build may do about an update:
 * - `full` — check, download on request, install on request (the NSIS setup).
 * - `notify-only` — say that one exists and link to Releases; never fetch, never
 *   install. The portable exe, because the feed describes the *setup* and running
 *   it would split the user's data across two locations (§20.1, §17.3).
 * - `inert` — an unpackaged build: no feed, nothing scheduled, the UI hides itself.
 */
export type UpdateCapability = 'full' | 'notify-only' | 'inert';

export interface UpdateAvailability {
  readonly capability: UpdateCapability;
  readonly build: UpdateBuild;
  /** Why, in one sentence — so a missing button explains itself rather than hiding. */
  readonly reason: string;
}

/** The union the three UI surfaces render (§20.5). */
export type UpdateState =
  | { readonly status: 'unavailable'; readonly availability: UpdateAvailability }
  | {
      readonly status: 'idle';
      readonly lastCheckedAt?: string;
      /**
       * §22.1: an automatic check stood down rather than spending metered bytes.
       * Only this reason is carried — "automatic is off" is a switch the UI
       * already shows, and "not due yet" is the ordinary case, not an event.
       */
      readonly skipped?: 'metered';
    }
  | { readonly status: 'checking' }
  | { readonly status: 'up-to-date'; readonly version: string; readonly lastCheckedAt: string }
  | {
      readonly status: 'available';
      readonly version: string;
      readonly releasedAt?: string;
      readonly url: string;
      readonly bytes?: number;
    }
  | {
      readonly status: 'downloading';
      readonly version: string;
      readonly received: number;
      readonly total?: number;
    }
  | { readonly status: 'ready'; readonly version: string; readonly url: string }
  | { readonly status: 'failed'; readonly error: IpcError; readonly lastCheckedAt?: string };

export type UpdateStatus = UpdateState['status'];

/** The persisted block (§20.5) — two fields and two switches, riding `settings.json`. */
export interface UpdateSettings {
  /** §20.3's single switch. Off means only *Check now* works. */
  readonly automatic: boolean;
  /**
   * §22.1: hold automatic checks while the machine is on a metered connection.
   * Default **on** — someone tethered to a phone did not ask to spend that data
   * on a version check. *Check now* ignores it: the user asking is consent.
   */
  readonly skipOnMetered: boolean;
  /** ISO timestamp of the last completed check; drives `shouldCheck`. */
  readonly lastCheckedAt?: string;
  /** A dismissed banner does not come back for this version — a newer one does. */
  readonly skippedVersion?: string;
}

/** A targeted change to the update block, from the settings page or the updater. */
export interface UpdateSettingsPatch {
  readonly automatic?: boolean;
  readonly skipOnMetered?: boolean;
  readonly lastCheckedAt?: string;
  /** An empty string clears the skip, so a dismissed version is offered again. */
  readonly skippedVersion?: string;
}

export function defaultUpdateSettings(): UpdateSettings {
  return { automatic: true, skipOnMetered: true };
}

/**
 * Coerces anything at all into a valid update block. A hand-mangled
 * `settings.json` degrades to defaults rather than crashing the app, like every
 * other block (§20.5).
 */
export function normaliseUpdateSettings(value: unknown): UpdateSettings {
  if (typeof value !== 'object' || value === null) {
    return defaultUpdateSettings();
  }
  const raw = value as Record<string, unknown>;
  const lastCheckedAt = isoTimestamp(raw['lastCheckedAt']);
  const skippedVersion = versionString(raw['skippedVersion']);
  return {
    // Default-on: only an explicit `false` turns automatic checking off.
    automatic: raw['automatic'] !== false,
    // Likewise default-on (§22.1): an older `settings.json` written before this
    // field existed opts in, which is the conservative direction for bandwidth.
    skipOnMetered: raw['skipOnMetered'] !== false,
    ...(lastCheckedAt === undefined ? {} : { lastCheckedAt }),
    ...(skippedVersion === undefined ? {} : { skippedVersion }),
  };
}

/** Applies a targeted change and re-normalises (§20.3). */
export function applyUpdatePatch(
  settings: UpdateSettings,
  patch: UpdateSettingsPatch,
): UpdateSettings {
  return normaliseUpdateSettings({
    ...settings,
    ...(patch.automatic === undefined ? {} : { automatic: patch.automatic }),
    ...(patch.skipOnMetered === undefined ? {} : { skipOnMetered: patch.skipOnMetered }),
    ...(patch.lastCheckedAt === undefined ? {} : { lastCheckedAt: patch.lastCheckedAt }),
    // An explicit empty string is how the UI un-skips a version; `normalise` drops
    // it, which is exactly the clear.
    ...(patch.skippedVersion === undefined ? {} : { skippedVersion: patch.skippedVersion }),
  });
}

/** §20.1's table, as a decision the UI and the main process share. */
export function resolveAvailability(input: {
  readonly packaged: boolean;
  readonly portable: PortableMode;
}): UpdateAvailability {
  if (!input.packaged) {
    return {
      capability: 'inert',
      build: 'unpackaged',
      reason: 'Updates are off in a development build.',
    };
  }
  if (input.portable === 'installed') {
    return {
      capability: 'full',
      build: 'installed',
      reason: 'This build checks for new releases and installs them when you ask.',
    };
  }
  return {
    capability: 'notify-only',
    build: input.portable,
    // Not an omission (§20.1): the feed describes the setup, and running it from a
    // portable copy would install a second one and split the data folder off.
    reason:
      'The portable build updates by replacing the exe — download the new one and put it where this one is. Your data folder beside it is untouched.',
  };
}

/** The starting state for a build: inert/notify-only say so, a full build idles. */
export function initialUpdateState(
  availability: UpdateAvailability,
  lastCheckedAt?: string,
): UpdateState {
  if (availability.capability !== 'full') {
    return { status: 'unavailable', availability };
  }
  return lastCheckedAt === undefined ? { status: 'idle' } : { status: 'idle', lastCheckedAt };
}

export interface CheckSchedule {
  /** §20.3's single switch; off means nothing is scheduled. */
  readonly automatic: boolean;
  /** §22.1's second gate; absent means on, matching `normaliseUpdateSettings`. */
  readonly skipOnMetered?: boolean;
  /** How long between checks; defaults to `UPDATE_CHECK_INTERVAL_MS`. */
  readonly intervalMs?: number;
}

/** Why an automatic check did not run — the three ways `shouldCheck` says no. */
export type CheckSkipReason = 'automatic-off' | 'not-due' | 'metered';

/** `shouldCheck` with its reasoning kept, so the UI can say what happened. */
export type CheckDecision =
  | { readonly check: true }
  | { readonly check: false; readonly reason: CheckSkipReason };

/**
 * Whether an automatic check is due (§20.3), and if not, why (§22.1).
 *
 * A first run always checks; a stamp from the future is not trusted (a clock
 * moved backwards would otherwise wedge checking off forever), and an
 * unparseable one reads as "never checked".
 *
 * `metered` is what the machine's connection costs right now, or `undefined`
 * when nobody asked — an unknown connection never suppresses a check, the same
 * direction every failure mode in `network-cost.ts` fails. Being due is settled
 * *before* the connection is considered, so a caller never has to pay for a
 * probe to learn that no check was going to happen anyway.
 */
export function resolveCheckDecision(
  lastCheckedAt: string | undefined,
  now: Date,
  schedule: CheckSchedule,
  metered?: boolean,
): CheckDecision {
  if (!schedule.automatic) {
    return { check: false, reason: 'automatic-off' };
  }
  if (!isDue(lastCheckedAt, now, schedule)) {
    return { check: false, reason: 'not-due' };
  }
  if (metered === true && schedule.skipOnMetered !== false) {
    return { check: false, reason: 'metered' };
  }
  return { check: true };
}

/** The boolean form — every caller that does not need the reason (§20.3). */
export function shouldCheck(
  lastCheckedAt: string | undefined,
  now: Date,
  schedule: CheckSchedule,
  metered?: boolean,
): boolean {
  return resolveCheckDecision(lastCheckedAt, now, schedule, metered).check;
}

function isDue(lastCheckedAt: string | undefined, now: Date, schedule: CheckSchedule): boolean {
  const last = parseTime(lastCheckedAt);
  if (last === undefined) {
    return true;
  }
  const elapsed = now.getTime() - last;
  if (elapsed < 0) {
    return true;
  }
  return elapsed >= (schedule.intervalMs ?? UPDATE_CHECK_INTERVAL_MS);
}

/** `ok`, or the §20.4 refusal sentence — a refusal is a normal outcome here. */
export type InstallVerdict = { readonly ok: true } | { readonly ok: false; readonly refusal: string };

export interface InstallGuardInput {
  readonly availability: UpdateAvailability;
  /** Labels of the tasks running right now — `TaskManager.list()`, humanised. */
  readonly tasksRunning: readonly string[];
  /** Names of games running in a spawned emulator — `LaunchStore.listRunning()`. */
  readonly gamesRunning: readonly string[];
}

/**
 * The §20.4 guard: an install never interrupts work. Refused — with the reason,
 * in place, never as a silent no-op — while a task or a game is running, and on a
 * build that does not install at all. The quit-time install inherits this for
 * free (quitting already cancels tasks and closes emulators); this is what stops
 * one misplaced click from throwing away a forty-minute scrape.
 */
export function canInstallNow(state: UpdateState, input: InstallGuardInput): InstallVerdict {
  if (input.availability.capability !== 'full') {
    return { ok: false, refusal: input.availability.reason };
  }
  if (state.status !== 'ready') {
    return {
      ok: false,
      refusal: 'There is no downloaded update to install yet.',
    };
  }
  const tasks = input.tasksRunning.filter((label) => label.trim() !== '');
  if (tasks.length > 0) {
    const [first, ...rest] = tasks;
    const subject =
      rest.length === 0
        ? `${first} is still running`
        : `${first} and ${rest.length} other ${rest.length === 1 ? 'task' : 'tasks'} are still running`;
    return {
      ok: false,
      refusal: `${subject} — the update installs when it finishes, or restart after cancelling.`,
    };
  }
  const games = input.gamesRunning.filter((name) => name.trim() !== '');
  if (games.length > 0) {
    const [first, ...rest] = games;
    const subject =
      rest.length === 0 ? `${first} is running` : `${games.length} games are running`;
    return {
      ok: false,
      refusal: `${subject} — close ${rest.length === 0 ? 'it' : 'them'} first; the update installs on the next quit either way.`,
    };
  }
  return { ok: true };
}

/**
 * Whether this state should announce itself in the header (§20.6). Only an
 * available or ready update does, and never the version the user dismissed —
 * though a *newer* one still does (§20.3).
 */
export function shouldAnnounce(state: UpdateState, skippedVersion?: string): boolean {
  if (state.status !== 'available' && state.status !== 'ready') {
    return false;
  }
  const skipped = skippedVersion?.trim();
  if (skipped === undefined || skipped === '') {
    return true;
  }
  return isNewerVersion(skipped, state.version);
}

/** The one-line status the header, the About dialog and Settings all share (§20.6). */
export function describeUpdateState(state: UpdateState): string {
  switch (state.status) {
    case 'unavailable':
      return state.availability.reason;
    case 'idle':
      // §22.1: a check that stood down says so. Going quiet here would look
      // exactly like an app that had simply stopped looking.
      return state.skipped === 'metered'
        ? 'Automatic checks are paused on this metered connection — Check now still works.'
        : 'Ready to check for updates.';
    case 'checking':
      return 'Checking for updates…';
    case 'up-to-date':
      return `Version ${state.version} is the latest release.`;
    case 'available':
      return `Version ${state.version} is available to download.`;
    case 'downloading': {
      const percent = updatePercent(state);
      return percent === undefined
        ? `Downloading version ${state.version}…`
        : `Downloading version ${state.version} — ${percent}%`;
    }
    case 'ready':
      return `Version ${state.version} is downloaded — restart to install it.`;
    case 'failed':
      // §20.3: a failed check is not an event the user must dismiss. It is said
      // once, here, and retried on the next interval.
      return `Couldn't check for updates — ${state.error.message}`;
  }
}

/** The download's percentage, when the total is known — the progress bar (§20.6). */
export function updatePercent(state: UpdateState): number | undefined {
  if (state.status !== 'downloading' || state.total === undefined || state.total <= 0) {
    return undefined;
  }
  const percent = Math.round((state.received / state.total) * 100);
  return Math.min(100, Math.max(0, percent));
}

/** The version an update state is about, when it is about one. */
export function updateVersion(state: UpdateState): string | undefined {
  switch (state.status) {
    case 'up-to-date':
    case 'available':
    case 'downloading':
    case 'ready':
      return state.version;
    default:
      return undefined;
  }
}

/** True while the updater is busy — the three surfaces disable their buttons. */
export function isUpdateBusy(state: UpdateState): boolean {
  return state.status === 'checking' || state.status === 'downloading';
}

/**
 * Whether a check may run from this state — the guard *Check now*, the 6-hourly
 * timer and the main process all share.
 *
 * `ready` refuses, like `downloading`. A downloaded update is armed to install on
 * quit (`autoInstallOnAppQuit`), and a re-check replaced the `ready` state with
 * whatever the feed said next: an `up-to-date` there told the user they were on
 * the latest release while the downloaded one still installed on the next quit,
 * and the *Restart now* action was gone. Nothing a check could learn is worth
 * that — the update that is ready installs either way, and the next check after
 * the restart sees anything newer.
 *
 * Deliberately not folded into {@link isUpdateBusy}: `ready` is not busy. The
 * About dialog's one button is *Restart now* in that state, and the busy flag
 * disables it and spins the Settings icon.
 */
export function canCheckForUpdates(state: UpdateState): boolean {
  return (
    state.status !== 'checking' &&
    state.status !== 'downloading' &&
    state.status !== 'ready' &&
    state.status !== 'unavailable'
  );
}

/** The release page for a version — the *Open release notes* link (§20.6). */
export function releaseUrl(version: string): string {
  const trimmed = version.trim();
  if (trimmed === '') {
    return RELEASES_URL;
  }
  return `${RELEASES_URL}/tag/${trimmed.startsWith('v') ? trimmed : `v${trimmed}`}`;
}

/**
 * True when `candidate` is a newer release than `current` (§20.5). Used by the
 * **portable** path, which compares versions itself because it never runs an
 * updater — and by `shouldAnnounce`, so a skipped version does not suppress a
 * later one.
 */
export function isNewerVersion(current: string, candidate: string): boolean {
  return compareVersions(candidate, current) > 0;
}

/**
 * Semantic-version ordering: numeric parts compared as numbers (so `1.10.0` beats
 * `1.2.0`), and a release beating its own prereleases (`1.2.0` > `1.2.0-beta.1`),
 * which is what makes the implicit prerelease behaviour of §20.2 line up.
 * Anything unparseable sorts as `0.0.0`, so a real version always wins over junk.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.numbers[index] ?? 0) - (right.numbers[index] ?? 0);
    if (difference !== 0) {
      return difference < 0 ? -1 : 1;
    }
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

interface ParsedVersion {
  readonly numbers: readonly number[];
  /** The dot-separated identifiers after `-`; empty for a plain release. */
  readonly prerelease: readonly string[];
}

function parseVersion(value: string): ParsedVersion {
  const trimmed = typeof value === 'string' ? value.trim().replace(/^v/i, '') : '';
  // Build metadata (`+sha`) never affects precedence.
  const [core = '', ...rest] = trimmed.split('+')[0]?.split('-') ?? [''];
  const numbers = core
    .split('.')
    .slice(0, 3)
    .map((part) => {
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    });
  const prerelease = rest.join('-');
  return {
    numbers: [numbers[0] ?? 0, numbers[1] ?? 0, numbers[2] ?? 0],
    prerelease: prerelease === '' ? [] : prerelease.split('.'),
  };
}

/** Semver rule: no prerelease outranks any prerelease; otherwise identifier-wise. */
function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) {
    return 0;
  }
  if (a.length === 0) {
    return 1;
  }
  if (b.length === 0) {
    return -1;
  }
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined) {
      return -1;
    }
    if (right === undefined) {
      return 1;
    }
    const leftNumber = numericIdentifier(left);
    const rightNumber = numericIdentifier(right);
    if (leftNumber !== undefined && rightNumber !== undefined) {
      if (leftNumber !== rightNumber) {
        return leftNumber < rightNumber ? -1 : 1;
      }
      continue;
    }
    // A numeric identifier always has lower precedence than an alphanumeric one.
    if (leftNumber !== undefined) {
      return -1;
    }
    if (rightNumber !== undefined) {
      return 1;
    }
    if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

function numericIdentifier(value: string): number | undefined {
  return /^\d+$/.test(value) ? Number.parseInt(value, 10) : undefined;
}

function parseTime(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

function isoTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && parseTime(value) !== undefined ? value.trim() : undefined;
}

function versionString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
