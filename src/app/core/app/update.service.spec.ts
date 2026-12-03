import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { RELEASES_URL } from '../../../shared/app/update';
import type { UpdateSettings, UpdateState } from '../../../shared/app/update';
import { IpcCallError } from '../../../shared/ipc/errors';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { LibraryService } from '../library/library.service';
import { UpdateService } from './update.service';

/**
 * The renderer's window onto the updater (§20.6, task 20.9).
 *
 * The decisions are all pure and already specced in `src/shared/app/update.ts`.
 * What this file covers is the wiring around them, which is where the failures
 * that reach a user actually live:
 *
 * **The build decides what the UI offers, before anything is fetched.** The
 * initial state is chosen in a field initializer from `ipc.available()`, so a
 * plain `ng serve` tab starts `unavailable`/`inert` and hides the section
 * instead of showing buttons that can only fail. Get that branch wrong and the
 * only symptom is a dead button in a development build — or, worse, a portable
 * build offering an install it must never perform (§20.1).
 *
 * **A refusal has to expire.** `install()` records the §20.4 refusal sentence —
 * "a scrape is still running" — and *any* subsequent state push clears it,
 * because it named work that has since changed. A refusal that outlived its
 * reason would sit on screen telling the user to cancel a task that finished
 * ten minutes ago.
 *
 * **The guards are the safety.** `check`/`download`/`install` each refuse to
 * act from the wrong state, and each returns quietly rather than throwing, so a
 * missing guard shows up as an unexpected invoke rather than an error.
 */

class FakeIpc {
  available = (): boolean => true;
  readonly calls: { channel: string; payload: any }[] = [];
  readonly listeners = new Map<string, (payload: any) => void>();
  handlers: Record<string, (payload: any) => unknown> = {};

  invoke(channel: string, payload: unknown): Promise<unknown> {
    this.calls.push({ channel, payload });
    const handler = this.handlers[channel];
    if (handler === undefined) {
      return Promise.reject(new Error(`no fake for ${channel}`));
    }
    try {
      return Promise.resolve(handler(payload));
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  listen(channel: string, listener: (payload: any) => void): void {
    this.listeners.set(channel, listener);
  }

  log(): void {}

  emit(channel: string, payload: unknown): void {
    this.listeners.get(channel)?.(payload);
  }

  channels(): string[] {
    return this.calls.map((call) => call.channel);
  }
}

class FakeErrors {
  readonly reported: { summary: string; code: string; message: string }[] = [];
  report(summary: string, error: { code: string; message: string }): void {
    this.reported.push({ summary, code: error.code, message: error.message });
  }
}

const READY: UpdateState = { status: 'ready', version: '1.2.0', url: 'https://example/1.2.0' };
const AVAILABLE: UpdateState = {
  status: 'available',
  version: '1.2.0',
  url: 'https://example/1.2.0',
};

describe('UpdateService', () => {
  let ipc: FakeIpc;
  let errors: FakeErrors;
  let settings: ReturnType<typeof signal<{ updates: UpdateSettings }>>;
  let patches: unknown[];
  let update: UpdateService;

  const updateSettings = (over: Partial<UpdateSettings> = {}): UpdateSettings => ({
    automatic: true,
    skipOnMetered: true,
    ...over,
  });

  /** Built after the per-test setup, because the initial state reads `available()`. */
  const create = (): UpdateService => {
    update = TestBed.inject(UpdateService);
    return update;
  };

  /**
   * Builds the service and lets its constructor's `update:status` read land, so
   * a test asserting on state after an `await` is not racing that microtask.
   */
  const createSettled = async (): Promise<UpdateService> => {
    create();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return update;
  };

  beforeEach(() => {
    ipc = new FakeIpc();
    errors = new FakeErrors();
    settings = signal<{ updates: UpdateSettings }>({ updates: updateSettings() });
    patches = [];

    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: AppErrorService, useValue: errors },
        {
          provide: LibraryService,
          useValue: {
            settings,
            updateSettings: (patch: unknown) => {
              patches.push(patch);
              return Promise.resolve(true);
            },
          },
        },
      ],
    });
    ipc.handlers['update:status'] = () => ({ status: 'idle' });
  });

  // ── What the build is allowed to do ────────────────────────────────────────

  describe('outside the desktop shell', () => {
    beforeEach(() => {
      ipc.available = () => false;
    });

    it('starts inert and hides the section rather than offering dead buttons', () => {
      create();

      expect(update.unavailable()).toBe(true);
      expect(update.hidden()).toBe(true);
      expect(update.availability()).toMatchObject({ capability: 'inert', build: 'unpackaged' });
    });

    it('checks nothing, even when asked directly', async () => {
      create();

      await update.check();

      // The guard is `hidden()`, not `available()` — an inert build has no feed
      // to ask.
      expect(ipc.channels()).not.toContain('update:check');
      expect(errors.reported).toHaveLength(0);
    });
  });

  describe('a portable build', () => {
    it('shows the state and a link out, and never an install action (§20.1)', () => {
      create();
      ipc.emit('update:changed', {
        status: 'unavailable',
        availability: {
          capability: 'notify-only',
          build: 'portable',
          reason: 'The portable build updates by replacing the exe.',
        },
      });

      expect(update.notifyOnly()).toBe(true);
      // Not hidden: it explains itself rather than disappearing.
      expect(update.hidden()).toBe(false);
      expect(update.statusLine()).toBe('The portable build updates by replacing the exe.');
      expect(update.releasePage()).toBe(RELEASES_URL);
    });
  });

  // ── The §20.4 refusal ──────────────────────────────────────────────────────

  describe('an install that was refused', () => {
    it('keeps the reason and reports that nothing is installing', async () => {
      ipc.handlers['update:install'] = () => ({
        installing: false,
        refusal: 'Scraping 40 games is still running — the update installs when it finishes.',
      });
      create();
      ipc.emit('update:changed', READY);

      expect(await update.install()).toBe(false);
      expect(update.refusal()).toContain('still running');
    });

    it('drops the reason as soon as anything else happens', async () => {
      ipc.handlers['update:install'] = () => ({ installing: false, refusal: 'A game is running.' });
      create();
      ipc.emit('update:changed', READY);
      await update.install();
      expect(update.refusal()).toBeDefined();

      // The scrape finished, the state moved — the sentence now describes work
      // that is over, and a stale sentence is worse than none.
      ipc.emit('update:changed', { status: 'ready', version: '1.2.0', url: 'https://example' });

      expect(update.refusal()).toBeUndefined();
    });

    it('says it is installing when the install actually started', async () => {
      ipc.handlers['update:install'] = () => ({ installing: true });
      create();
      ipc.emit('update:changed', READY);

      expect(await update.install()).toBe(true);
      expect(update.refusal()).toBeUndefined();
    });
  });

  // ── The state guards ───────────────────────────────────────────────────────

  describe('acting from the wrong state', () => {
    it('installs nothing when no update has been downloaded', async () => {
      create();
      ipc.emit('update:changed', AVAILABLE);

      expect(await update.install()).toBe(false);
      expect(ipc.channels()).not.toContain('update:install');
    });

    it('downloads nothing unless an update is actually available', async () => {
      create();
      ipc.emit('update:changed', { status: 'up-to-date', version: '1.1.0', lastCheckedAt: 'x' });

      await update.download();

      expect(ipc.channels()).not.toContain('update:download');
    });

    it('does not start a second check while one is in flight', async () => {
      await createSettled();
      ipc.emit('update:changed', { status: 'checking' });

      await update.check();

      expect(update.busy()).toBe(true);
      expect(ipc.channels()).not.toContain('update:check');
    });

    it('does not check while a download is running', async () => {
      await createSettled();
      ipc.emit('update:changed', {
        status: 'downloading',
        version: '1.2.0',
        received: 10,
        total: 100,
      });

      await update.check();

      expect(ipc.channels()).not.toContain('update:check');
      expect(update.percent()).toBe(10);
    });

    it('does not check while a downloaded update waits to install (M31)', async () => {
      await createSettled();
      ipc.emit('update:changed', READY);

      await update.check();

      // A check from here replaced `ready` with the feed's answer — "latest
      // release" on screen while the download still installed on quit.
      expect(update.canCheck()).toBe(false);
      expect(ipc.channels()).not.toContain('update:check');
      expect(update.ready()).toBe(true);
      // And `ready` is not busy: the About dialog's *Restart now* stays enabled.
      expect(update.busy()).toBe(false);
    });
  });

  // ── Dismissal ──────────────────────────────────────────────────────────────

  describe('dismissing a version', () => {
    it('stores the version currently offered', async () => {
      create();
      ipc.emit('update:changed', AVAILABLE);

      await update.dismiss();

      expect(patches).toEqual([{ updates: { skippedVersion: '1.2.0' } }]);
    });

    it('writes nothing when there is no version to dismiss', async () => {
      create();

      await update.dismiss();

      expect(patches).toHaveLength(0);
    });

    it('stops announcing that version, but not a newer one (§20.3)', () => {
      settings.set({ updates: updateSettings({ skippedVersion: '1.2.0' }) });
      create();

      ipc.emit('update:changed', AVAILABLE);
      expect(update.announce()).toBe(false);

      ipc.emit('update:changed', { ...AVAILABLE, version: '1.3.0' });
      // A dismissal is about one release, not about updates in general.
      expect(update.announce()).toBe(true);
    });
  });

  // ── §22.1's metered gate ───────────────────────────────────────────────────

  describe('a check that stood down for the connection', () => {
    it('says so, rather than going quiet like an app that stopped looking', () => {
      create();
      ipc.emit('update:changed', { status: 'idle', skipped: 'metered' });

      expect(update.meteredSkip()).toBe(true);
      expect(update.statusLine()).toContain('metered connection');
    });

    it('is not raised on an ordinary idle', () => {
      create();
      ipc.emit('update:changed', { status: 'idle' });

      expect(update.meteredSkip()).toBe(false);
      expect(update.statusLine()).toBe('Ready to check for updates.');
    });

    it('rides the shared settings signal, so Settings cannot disagree', async () => {
      create();
      expect(update.skipOnMetered()).toBe(true);

      await update.setSkipOnMetered(false);
      settings.set({ updates: updateSettings({ skipOnMetered: false }) });

      expect(patches).toEqual([{ updates: { skipOnMetered: false } }]);
      expect(update.skipOnMetered()).toBe(false);
    });
  });

  // ── Release notes leave the app ────────────────────────────────────────────

  describe('opening the release notes', () => {
    it('hands the URL to the browser rather than rendering it (§20.6)', () => {
      create();
      ipc.emit('update:changed', AVAILABLE);
      const opened: unknown[][] = [];
      const original = window.open;
      (window as any).open = (...args: unknown[]) => {
        opened.push(args);
        return null;
      };

      try {
        update.openReleaseNotes();
      } finally {
        (window as any).open = original;
      }

      // Release-note HTML is never rendered in-app; `setWindowOpenHandler`
      // denies the window and `shell.openExternal` takes the URL.
      expect(opened).toEqual([['https://example/1.2.0', '_blank', 'noopener']]);
    });

    it('falls back to the releases page for a version with no state behind it', () => {
      create();
      const opened: unknown[][] = [];
      const original = window.open;
      (window as any).open = (...args: unknown[]) => {
        opened.push(args);
        return null;
      };

      try {
        update.openReleaseNotes('1.4.0');
      } finally {
        (window as any).open = original;
      }

      expect(opened[0]?.[0]).toBe(`${RELEASES_URL}/tag/v1.4.0`);
    });
  });

  // ── Failures ───────────────────────────────────────────────────────────────

  describe('when a call fails', () => {
    it('reports a failed check under its own summary', async () => {
      ipc.handlers['update:check'] = () => {
        throw new IpcCallError('update:check', { code: 'io', message: 'the feed is down' });
      };
      create();

      await update.check();

      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not check for updates',
        message: 'the feed is down',
      });
    });

    it('leaves the state idle when the initial read fails, without a toast', async () => {
      ipc.handlers['update:status'] = () => {
        throw new IpcCallError('update:status', { code: 'io', message: 'not ready yet' });
      };
      create();
      await Promise.resolve();

      // Startup noise about the updater is not worth a toast; the next check
      // corrects it.
      expect(update.state().status).toBe('idle');
      expect(errors.reported).toHaveLength(0);
    });
  });
});
