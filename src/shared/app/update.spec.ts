import {
  UPDATE_CHECK_INTERVAL_MS,
  applyUpdatePatch,
  canCheckForUpdates,
  canInstallNow,
  compareVersions,
  describeUpdateState,
  initialUpdateState,
  isNewerVersion,
  isUpdateBusy,
  normaliseUpdateSettings,
  releaseUrl,
  resolveAvailability,
  resolveCheckDecision,
  shouldAnnounce,
  shouldCheck,
  updatePercent,
  updateVersion,
} from './update';
import type { UpdateAvailability, UpdateState } from './update';

describe('auto-update policy (§20, task 20.1)', () => {
  const installed = resolveAvailability({ packaged: true, portable: 'installed' });
  const portable = resolveAvailability({ packaged: true, portable: 'portable' });
  const development = resolveAvailability({ packaged: false, portable: 'installed' });
  const idle: InstallGuard = { availability: installed, tasksRunning: [], gamesRunning: [] };

  interface InstallGuard {
    readonly availability: UpdateAvailability;
    readonly tasksRunning: readonly string[];
    readonly gamesRunning: readonly string[];
  }

  describe('who updates, and who is only told (§20.1)', () => {
    it('gives the installed build the full path', () => {
      expect(installed).toMatchObject({ capability: 'full', build: 'installed' });
    });

    it('makes both portable modes notify-only, with the reason', () => {
      for (const mode of ['portable', 'portable-fallback'] as const) {
        const availability = resolveAvailability({ packaged: true, portable: mode });
        expect(availability.capability).toBe('notify-only');
        expect(availability.build).toBe(mode);
        // The reason is the UI's copy — it must actually say something (§20.1).
        expect(availability.reason).toContain('replacing the exe');
      }
    });

    it('is inert in an unpackaged build, whatever the data mode says', () => {
      for (const mode of ['installed', 'portable', 'portable-fallback'] as const) {
        expect(resolveAvailability({ packaged: false, portable: mode })).toMatchObject({
          capability: 'inert',
          build: 'unpackaged',
        });
      }
    });

    it('starts a notify-only or inert build in the unavailable state', () => {
      expect(initialUpdateState(portable)).toEqual({
        status: 'unavailable',
        availability: portable,
      });
      expect(initialUpdateState(development)).toEqual({
        status: 'unavailable',
        availability: development,
      });
    });

    it('starts a full build idle, carrying the last check when there was one', () => {
      expect(initialUpdateState(installed)).toEqual({ status: 'idle' });
      expect(initialUpdateState(installed, '2026-07-31T09:00:00.000Z')).toEqual({
        status: 'idle',
        lastCheckedAt: '2026-07-31T09:00:00.000Z',
      });
    });
  });

  describe('shouldCheck (§20.3)', () => {
    const now = new Date('2026-07-31T12:00:00.000Z');

    it('is false when automatic checking is off, however long it has been', () => {
      expect(shouldCheck(undefined, now, { automatic: false })).toBe(false);
      expect(shouldCheck('2020-01-01T00:00:00.000Z', now, { automatic: false })).toBe(false);
    });

    it('is true on a first run — nothing has ever been checked', () => {
      expect(shouldCheck(undefined, now, { automatic: true })).toBe(true);
    });

    it('is false inside the interval and true past it', () => {
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
      const sevenHoursAgo = new Date(now.getTime() - 7 * 60 * 60 * 1000).toISOString();
      expect(shouldCheck(oneHourAgo, now, { automatic: true })).toBe(false);
      expect(shouldCheck(sevenHoursAgo, now, { automatic: true })).toBe(true);
    });

    it('treats exactly the interval as due', () => {
      const exactly = new Date(now.getTime() - UPDATE_CHECK_INTERVAL_MS).toISOString();
      expect(shouldCheck(exactly, now, { automatic: true })).toBe(true);
    });

    it('honours a custom interval', () => {
      const twoMinutesAgo = new Date(now.getTime() - 2 * 60 * 1000).toISOString();
      expect(shouldCheck(twoMinutesAgo, now, { automatic: true, intervalMs: 60_000 })).toBe(true);
      expect(shouldCheck(twoMinutesAgo, now, { automatic: true, intervalMs: 10 * 60_000 })).toBe(
        false,
      );
    });

    it('checks again when the stamp is unparseable or in the future', () => {
      expect(shouldCheck('not a date', now, { automatic: true })).toBe(true);
      // A clock moved backwards must not wedge checking off forever.
      expect(shouldCheck('2030-01-01T00:00:00.000Z', now, { automatic: true })).toBe(true);
    });
  });

  describe('the metered gate (§22.1, task 22.7)', () => {
    const now = new Date('2026-07-31T12:00:00.000Z');
    const due = { automatic: true } as const;
    const notDue = new Date(now.getTime() - 60 * 60 * 1000).toISOString();

    it('stands a due automatic check down on a metered connection', () => {
      expect(shouldCheck(undefined, now, due, true)).toBe(false);
      expect(resolveCheckDecision(undefined, now, due, true)).toEqual({
        check: false,
        reason: 'metered',
      });
    });

    it('checks on an unmetered connection, and when nobody asked', () => {
      expect(shouldCheck(undefined, now, due, false)).toBe(true);
      // `undefined` is "the connection was never probed" — never a reason to skip.
      expect(shouldCheck(undefined, now, due, undefined)).toBe(true);
      expect(resolveCheckDecision(undefined, now, due)).toEqual({ check: true });
    });

    it('ignores the connection when the gate is off', () => {
      const off = { automatic: true, skipOnMetered: false } as const;
      expect(shouldCheck(undefined, now, off, true)).toBe(true);
      expect(resolveCheckDecision(undefined, now, off, true)).toEqual({ check: true });
    });

    it('defaults the gate on when the schedule does not say', () => {
      // `CheckSchedule.skipOnMetered` absent must match the settings default, or
      // the two halves of the policy would disagree about the same machine.
      expect(shouldCheck(undefined, now, { automatic: true }, true)).toBe(false);
    });

    it('never lets the connection outrank the two older reasons', () => {
      // Ordering matters: it is what stops a caller probing the connection for a
      // check that was never going to run (a spawn per startup, for nothing).
      expect(resolveCheckDecision(undefined, now, { automatic: false }, true)).toEqual({
        check: false,
        reason: 'automatic-off',
      });
      expect(resolveCheckDecision(notDue, now, due, true)).toEqual({
        check: false,
        reason: 'not-due',
      });
    });

    it('says so in the status line rather than going quiet (§22.1)', () => {
      expect(describeUpdateState({ status: 'idle' })).toBe('Ready to check for updates.');
      const skipped = describeUpdateState({ status: 'idle', skipped: 'metered' });
      expect(skipped).toContain('metered');
      // And it must not read as "updates are off" — Check now still works.
      expect(skipped).toContain('Check now');
    });

    it('leaves a manual check to the caller — the gate only guards automatic ones', () => {
      // `resolveCheckDecision` is only ever consulted for an automatic check;
      // this pins the contract the updater relies on: nothing here can refuse a
      // check the user asked for, because the user asking is the consent.
      expect(shouldCheck(undefined, now, { automatic: false }, false)).toBe(false);
      expect(shouldCheck(undefined, now, { automatic: false }, true)).toBe(false);
    });
  });

  describe('canInstallNow — an install never interrupts work (§20.4)', () => {
    const ready: UpdateState = { status: 'ready', version: '1.3.0', url: releaseUrl('1.3.0') };

    it('allows the install when nothing is running', () => {
      expect(canInstallNow(ready, idle)).toEqual({ ok: true });
    });

    it('refuses while a task runs, naming it and how to clear it', () => {
      const verdict = canInstallNow(ready, { ...idle, tasksRunning: ['Exporting'] });
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.refusal).toContain('Exporting');
      expect(verdict.ok === false && verdict.refusal).toContain('cancelling');
    });

    it('counts the other tasks rather than listing all of them', () => {
      const verdict = canInstallNow(ready, {
        ...idle,
        tasksRunning: ['Exporting', 'Scraping', 'Hashing ROMs'],
      });
      expect(verdict.ok === false && verdict.refusal).toContain('Exporting and 2 other tasks');
    });

    it('refuses while a game runs, and says it installs on quit anyway', () => {
      const verdict = canInstallNow(ready, { ...idle, gamesRunning: ['Advance Wars'] });
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.refusal).toContain('Advance Wars');
      expect(verdict.ok === false && verdict.refusal).toContain('next quit');
    });

    it('refuses on a notify-only build, with the portable reason', () => {
      const verdict = canInstallNow(ready, { ...idle, availability: portable });
      expect(verdict).toEqual({ ok: false, refusal: portable.reason });
    });

    it('refuses when nothing has been downloaded yet', () => {
      const available: UpdateState = {
        status: 'available',
        version: '1.3.0',
        url: releaseUrl('1.3.0'),
      };
      expect(canInstallNow(available, idle)).toEqual({
        ok: false,
        refusal: 'There is no downloaded update to install yet.',
      });
    });

    it('ignores blank labels rather than refusing on an empty name', () => {
      expect(canInstallNow(ready, { ...idle, tasksRunning: ['  '], gamesRunning: [''] })).toEqual({
        ok: true,
      });
    });
  });

  describe('skipping a version (§20.3)', () => {
    const available: UpdateState = {
      status: 'available',
      version: '1.3.0',
      url: releaseUrl('1.3.0'),
    };

    it('announces an available or ready update, and nothing else', () => {
      expect(shouldAnnounce(available)).toBe(true);
      expect(shouldAnnounce({ status: 'ready', version: '1.3.0', url: releaseUrl('1.3.0') })).toBe(
        true,
      );
      expect(shouldAnnounce({ status: 'checking' })).toBe(false);
      expect(shouldAnnounce({ status: 'up-to-date', version: '1.3.0', lastCheckedAt: 'now' })).toBe(
        false,
      );
    });

    it('suppresses the version that was dismissed', () => {
      expect(shouldAnnounce(available, '1.3.0')).toBe(false);
    });

    it('still announces a newer version than the dismissed one', () => {
      expect(shouldAnnounce({ ...available, version: '1.4.0' }, '1.3.0')).toBe(true);
      expect(shouldAnnounce({ ...available, version: '1.2.0' }, '1.3.0')).toBe(false);
    });

    it('ignores a blank skip', () => {
      expect(shouldAnnounce(available, '   ')).toBe(true);
    });
  });

  describe('version comparison (§20.5)', () => {
    it('orders numerically, not lexically', () => {
      expect(isNewerVersion('1.2.0', '1.10.0')).toBe(true);
      expect(isNewerVersion('1.10.0', '1.2.0')).toBe(false);
    });

    it('treats a release as newer than its own prerelease', () => {
      expect(isNewerVersion('1.2.0-beta.1', '1.2.0')).toBe(true);
      expect(isNewerVersion('1.2.0', '1.2.0-beta.1')).toBe(false);
      expect(isNewerVersion('1.2.0-beta.1', '1.2.0-beta.2')).toBe(true);
      expect(isNewerVersion('1.2.0-beta.2', '1.2.0-beta.10')).toBe(true);
      expect(isNewerVersion('1.2.0-alpha', '1.2.0-beta')).toBe(true);
    });

    it('makes every release newer than an unversioned local build (§20.9)', () => {
      expect(isNewerVersion('0.0.0', '0.0.1')).toBe(true);
      expect(isNewerVersion('0.0.0', '1.0.0')).toBe(true);
      expect(isNewerVersion('1.0.0', '0.0.0')).toBe(false);
    });

    it('is indifferent to a leading v and to build metadata', () => {
      expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
      expect(compareVersions('1.2.3+abc', '1.2.3+def')).toBe(0);
    });

    it('reads junk as 0.0.0 rather than throwing', () => {
      expect(compareVersions('', '')).toBe(0);
      expect(isNewerVersion('nonsense', '0.0.1')).toBe(true);
    });

    it('is equal for the same version', () => {
      expect(compareVersions('2.0.0', '2.0.0')).toBe(0);
      expect(isNewerVersion('2.0.0', '2.0.0')).toBe(false);
    });
  });

  describe('normalising the settings block (§20.5)', () => {
    it('defaults automatic checking on', () => {
      expect(normaliseUpdateSettings(undefined)).toEqual({ automatic: true, skipOnMetered: true });
      expect(normaliseUpdateSettings({})).toEqual({ automatic: true, skipOnMetered: true });
      expect(normaliseUpdateSettings('nonsense')).toEqual({ automatic: true, skipOnMetered: true });
    });

    it('turns checking off only on an explicit false', () => {
      expect(normaliseUpdateSettings({ automatic: false }).automatic).toBe(false);
      expect(normaliseUpdateSettings({ automatic: 'no' }).automatic).toBe(true);
    });

    it('defaults the metered gate on, and off only on an explicit false (§22.1)', () => {
      // The field lands after 1.0: every settings.json written before it exists
      // has to opt *in*, which is the direction that spends nobody's data.
      expect(normaliseUpdateSettings({ automatic: true }).skipOnMetered).toBe(true);
      expect(normaliseUpdateSettings({ skipOnMetered: false }).skipOnMetered).toBe(false);
      expect(normaliseUpdateSettings({ skipOnMetered: 'no' }).skipOnMetered).toBe(true);
    });

    it('drops a hand-mangled timestamp and a blank skipped version', () => {
      expect(normaliseUpdateSettings({ lastCheckedAt: 'yesterday', skippedVersion: '  ' })).toEqual(
        { automatic: true, skipOnMetered: true },
      );
    });

    it('keeps a usable timestamp and version', () => {
      expect(
        normaliseUpdateSettings({
          automatic: false,
          lastCheckedAt: '2026-07-31T09:00:00.000Z',
          skippedVersion: ' 1.3.0 ',
        }),
      ).toEqual({
        automatic: false,
        skipOnMetered: true,
        lastCheckedAt: '2026-07-31T09:00:00.000Z',
        skippedVersion: '1.3.0',
      });
    });

    it('applies a targeted patch, and clears a skip with an empty string', () => {
      const settings = normaliseUpdateSettings({ skippedVersion: '1.3.0' });
      expect(applyUpdatePatch(settings, { automatic: false }).skippedVersion).toBe('1.3.0');
      expect(applyUpdatePatch(settings, { skipOnMetered: false }).skipOnMetered).toBe(false);
      // One field at a time: turning the gate off leaves the switch alone.
      expect(applyUpdatePatch(settings, { skipOnMetered: false }).automatic).toBe(true);
      expect(applyUpdatePatch(settings, { skippedVersion: '' }).skippedVersion).toBeUndefined();
      expect(
        applyUpdatePatch(settings, { lastCheckedAt: '2026-07-31T12:00:00.000Z' }).lastCheckedAt,
      ).toBe('2026-07-31T12:00:00.000Z');
    });
  });

  describe('describeUpdateState — one sentence per arm (§20.6)', () => {
    const states: readonly UpdateState[] = [
      { status: 'unavailable', availability: portable },
      { status: 'idle' },
      { status: 'checking' },
      { status: 'up-to-date', version: '1.3.0', lastCheckedAt: '2026-07-31T12:00:00.000Z' },
      { status: 'available', version: '1.4.0', url: releaseUrl('1.4.0') },
      { status: 'downloading', version: '1.4.0', received: 50, total: 200 },
      { status: 'ready', version: '1.4.0', url: releaseUrl('1.4.0') },
      { status: 'failed', error: { code: 'io', message: 'getaddrinfo ENOTFOUND github.com' } },
    ];

    it('says something specific for every arm of the union', () => {
      for (const state of states) {
        const sentence = describeUpdateState(state);
        expect(sentence.length).toBeGreaterThan(0);
        expect(sentence).not.toContain('undefined');
      }
    });

    it('names the version where there is one', () => {
      expect(describeUpdateState(states[4] as UpdateState)).toContain('1.4.0');
      expect(describeUpdateState(states[6] as UpdateState)).toContain('restart');
      expect(describeUpdateState(states[7] as UpdateState)).toContain('ENOTFOUND');
    });

    it('shows the portable reason rather than a status when unavailable', () => {
      expect(describeUpdateState(states[0] as UpdateState)).toBe(portable.reason);
    });

    it('folds the percentage into the downloading sentence', () => {
      expect(describeUpdateState(states[5] as UpdateState)).toContain('25%');
    });
  });

  describe('the small readers the UI leans on', () => {
    it('computes a bounded percentage, and none without a total', () => {
      expect(
        updatePercent({ status: 'downloading', version: '1.4.0', received: 5, total: 20 }),
      ).toBe(25);
      expect(
        updatePercent({ status: 'downloading', version: '1.4.0', received: 5 }),
      ).toBeUndefined();
      expect(
        updatePercent({ status: 'downloading', version: '1.4.0', received: 30, total: 20 }),
      ).toBe(100);
      expect(updatePercent({ status: 'checking' })).toBeUndefined();
    });

    it('reports the version a state is about', () => {
      expect(updateVersion({ status: 'available', version: '1.4.0', url: '' })).toBe('1.4.0');
      expect(updateVersion({ status: 'idle' })).toBeUndefined();
    });

    it('is busy only while checking or downloading', () => {
      expect(isUpdateBusy({ status: 'checking' })).toBe(true);
      expect(isUpdateBusy({ status: 'downloading', version: '1.4.0', received: 1 })).toBe(true);
      expect(isUpdateBusy({ status: 'ready', version: '1.4.0', url: '' })).toBe(false);
    });

    it('refuses a check while an update is downloaded and armed to install (M31)', () => {
      // A re-check from `ready` replaced the state with the feed's next answer:
      // "latest release" on screen while the download still installed on quit.
      expect(canCheckForUpdates({ status: 'ready', version: '1.4.0', url: '' })).toBe(false);
      expect(canCheckForUpdates({ status: 'checking' })).toBe(false);
      expect(canCheckForUpdates({ status: 'downloading', version: '1.4.0', received: 1 })).toBe(
        false,
      );
      expect(canCheckForUpdates({ status: 'unavailable', availability: portable })).toBe(false);
    });

    it('allows a check from every resting state that holds no download', () => {
      const resting: UpdateState[] = [
        { status: 'idle' },
        { status: 'idle', skipped: 'metered' },
        { status: 'up-to-date', version: '1.3.0', lastCheckedAt: '2026-01-01T00:00:00Z' },
        { status: 'available', version: '1.4.0', url: '' },
        { status: 'failed', error: { code: 'io', message: 'offline' } },
      ];
      for (const state of resting) {
        expect(canCheckForUpdates(state)).toBe(true);
      }
    });

    it('builds a release-tag URL, falling back to the Releases page', () => {
      expect(releaseUrl('1.4.0')).toBe(
        'https://github.com/DinShub/rom-manager/releases/tag/v1.4.0',
      );
      expect(releaseUrl('v1.4.0')).toBe(
        'https://github.com/DinShub/rom-manager/releases/tag/v1.4.0',
      );
      expect(releaseUrl('  ')).toBe('https://github.com/DinShub/rom-manager/releases');
    });
  });
});
