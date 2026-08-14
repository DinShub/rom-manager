import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { ScraperCredentialsStatus } from '../../../shared/scrape/screenscraper-credentials';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { TaskService } from '../ipc/task.service';
import type { TaskRun } from '../ipc/task.service';
import { LibraryService } from '../library/library.service';
import { ScraperService } from './scraper.service';

/**
 * The renderer face of ScreenScraper (§7).
 *
 * Two things here are load-bearing and neither is visible in a type.
 *
 * **The connection state is derived, not reported.** `configured` gates every
 * scraper action in the app (§7.3), and `connection` is computed from it on
 * every credential change. A configured-but-untested account that read as
 * `unconfigured` would disable the whole feature for someone whose credentials
 * are fine; the reverse would offer actions that can only fail. Nothing raises
 * an error either way.
 *
 * **No password is ever held on this side (§7.2).** Saving sends one to be
 * encrypted and what comes back only says whether one is *present*. A service
 * that quietly kept the submitted `sspassword` in a signal would put a secret
 * in the renderer's heap — and in any state dump taken from it — while every
 * type still checked.
 *
 * The rest — `testing` clearing in a `finally`, the no-root guards, the omitted
 * optional task fields — is the same class of silent failure the other feature
 * services have: a flag left raised disables a button for the session, and a
 * `mode` sent as `undefined` overrides a default that should have applied.
 */

class FakeRun implements TaskRun {
  readonly handle = signal(undefined) as TaskRun['handle'];
  readonly status = signal('running') as TaskRun['status'];
  readonly progress = signal(undefined) as TaskRun['progress'];
  readonly percent = signal(undefined) as TaskRun['percent'];
  readonly error = signal(undefined) as TaskRun['error'];
  readonly result = signal(undefined) as TaskRun['result'];
  readonly finished = signal(false);
  readonly completion = Promise.resolve<unknown>(undefined);

  cancel(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

class FakeTasks {
  readonly started: { kind: string; payload: any }[] = [];

  start(kind: string, payload?: unknown): TaskRun {
    this.started.push({ kind, payload });
    return new FakeRun();
  }
}

class FakeIpc {
  available = (): boolean => true;
  readonly calls: { channel: string; payload: any }[] = [];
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

  listen(): void {}
  log(): void {}

  channels(): string[] {
    return this.calls.map((call) => call.channel);
  }

  payloadFor(channel: string): any {
    return this.calls.find((call) => call.channel === channel)?.payload;
  }
}

class FakeErrors {
  readonly reported: { summary: string; code: string; message: string }[] = [];
  report(summary: string, error: { code: string; message: string }): void {
    this.reported.push({ summary, code: error.code, message: error.message });
  }
}

const ROOT = 'D:\\Emulators Stuff';
const GAME = {
  system: 'gba',
  basename: 'Golden Sun',
  romPath: 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba',
};
const PASSWORD = 'hunter2-not-in-the-renderer';

describe('ScraperService', () => {
  let ipc: FakeIpc;
  let tasks: FakeTasks;
  let errors: FakeErrors;
  let currentRoot: string | undefined;
  let scraper: ScraperService;

  const status = (over: Partial<ScraperCredentialsStatus> = {}): ScraperCredentialsStatus => ({
    hasDevKey: true,
    ssid: 'someone',
    hasSsPassword: true,
    configured: true,
    ...over,
  });

  beforeEach(() => {
    ipc = new FakeIpc();
    tasks = new FakeTasks();
    errors = new FakeErrors();
    currentRoot = ROOT;

    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: TaskService, useValue: tasks },
        { provide: AppErrorService, useValue: errors },
        {
          provide: LibraryService,
          useValue: { currentRoot: () => currentRoot },
        },
      ],
    });
    scraper = TestBed.inject(ScraperService);
  });

  // ── The gate every scraper action reads ────────────────────────────────────

  describe('the configured gate', () => {
    it('starts closed, before anything has been read', () => {
      expect(scraper.configured()).toBe(false);
      expect(scraper.connection()).toEqual({ state: 'unconfigured' });
    });

    it('opens on a build that carries a developer key, and marks it untested', async () => {
      ipc.handlers['scrape:credentials-status'] = () => status();

      await scraper.loadStatus();

      expect(scraper.configured()).toBe(true);
      // Untested, not unconfigured: the credentials are there, nobody has tried
      // them yet. Reading this as unconfigured disables the feature outright.
      expect(scraper.connection()).toEqual({ state: 'untested' });
    });

    it('stays closed on a build with no developer key', async () => {
      ipc.handlers['scrape:credentials-status'] = () =>
        status({ hasDevKey: false, configured: false });

      await scraper.loadStatus();

      expect(scraper.configured()).toBe(false);
      expect(scraper.connection()).toEqual({ state: 'unconfigured' });
    });

    it('re-derives the connection when credentials are saved', async () => {
      ipc.handlers['scrape:save-credentials'] = () => status();
      scraper.connection.set({ state: 'error', message: 'stale' });

      expect(await scraper.saveCredentials({ ssid: 'someone', sspassword: PASSWORD })).toBe(true);

      // A save supersedes the previous verdict — the old error described
      // credentials that no longer exist.
      expect(scraper.connection()).toEqual({ state: 'untested' });
    });

    it('closes on a clear, whatever the connection had been', async () => {
      ipc.handlers['scrape:clear-credentials'] = () => status({ ssid: '', hasSsPassword: false });
      scraper.connection.set({ state: 'connected', account: {} as any });

      await scraper.clearCredentials();

      expect(scraper.connection()).toEqual({ state: 'unconfigured' });
    });

    it('makes no call at all without the desktop bridge', async () => {
      ipc.available = () => false;
      await scraper.loadStatus();
      expect(ipc.calls).toHaveLength(0);
    });
  });

  // ── The password never lands here ──────────────────────────────────────────

  describe('what the renderer keeps', () => {
    it('sends the password and keeps none of it (§7.2)', async () => {
      ipc.handlers['scrape:save-credentials'] = () => status();

      await scraper.saveCredentials({ ssid: 'someone', sspassword: PASSWORD });

      // It has to cross to be encrypted…
      expect(ipc.payloadFor('scrape:save-credentials')).toEqual({
        ssid: 'someone',
        sspassword: PASSWORD,
      });
      // …and what is held afterwards is only the fact that one exists.
      expect(JSON.stringify(scraper.status())).not.toContain(PASSWORD);
      expect(JSON.stringify(scraper.connection())).not.toContain(PASSWORD);
      expect(scraper.status().hasSsPassword).toBe(true);
      expect(scraper.status()).not.toHaveProperty('sspassword');
    });

    it('does not adopt a status the save never returned', async () => {
      ipc.handlers['scrape:save-credentials'] = () => {
        throw new IpcCallError('scrape:save-credentials', {
          code: 'io',
          message: 'keyring is locked',
        });
      };

      expect(await scraper.saveCredentials({ ssid: 'someone', sspassword: PASSWORD })).toBe(false);
      // Reporting a failed save as configured is how a user ends up with actions
      // that cannot work.
      expect(scraper.configured()).toBe(false);
      expect(errors.reported[0]?.summary).toBe('Could not save your ScreenScraper credentials');
    });
  });

  // ── Test connection ────────────────────────────────────────────────────────

  describe('testing the connection', () => {
    it('lowers the testing flag and names the failure, rather than staying “testing”', async () => {
      ipc.handlers['scrape:test-connection'] = () => {
        throw new IpcCallError('scrape:test-connection', { code: 'io', message: 'DNS said no' });
      };

      await scraper.testConnection();

      // Left raised, the button is disabled for the rest of the session with
      // nothing on screen to explain it.
      expect(scraper.testing()).toBe(false);
      expect(scraper.connection()).toEqual({
        state: 'error',
        message: 'Could not reach ScreenScraper.',
      });
      expect(errors.reported[0]?.summary).toBe('The connection test failed');
    });

    it('lowers the flag on success and adopts the account it was told about', async () => {
      ipc.handlers['scrape:test-connection'] = () => ({
        state: 'connected',
        account: { id: 'someone', maxThreads: 1, requestsToday: 12 },
      });

      await scraper.testConnection();

      expect(scraper.testing()).toBe(false);
      expect(scraper.connection()).toMatchObject({ state: 'connected' });
    });
  });

  // ── Nothing is scraped without a library ───────────────────────────────────

  describe('with no library open', () => {
    beforeEach(() => {
      currentRoot = undefined;
    });

    it('makes no lookup, apply or search call', async () => {
      expect(await scraper.match(GAME)).toBeUndefined();
      expect(await scraper.apply(GAME, {} as any)).toBeUndefined();
      expect(await scraper.search(GAME, 'golden sun')).toBeUndefined();

      expect(ipc.calls).toHaveLength(0);
      expect(errors.reported).toHaveLength(0);
    });

    it('starts no scrape or hash task', () => {
      expect(scraper.startScrape([GAME], ['covers'])).toBeUndefined();
      expect(scraper.startHash()).toBeUndefined();
      expect(tasks.started).toHaveLength(0);
    });
  });

  // ── The batch tasks ────────────────────────────────────────────────────────

  describe('starting a batch', () => {
    it('omits the mode entirely when none was chosen, so the default applies', () => {
      scraper.startScrape([GAME], ['covers']);

      const payload = tasks.started[0]?.payload;
      expect(payload).toMatchObject({ rootPath: ROOT, games: [GAME], mediaTypes: ['covers'] });
      // `mode: undefined` is not the same as no mode — it would override the
      // main process's own default with nothing.
      expect('mode' in payload).toBe(false);
    });

    it('passes the mode through when one was chosen', () => {
      scraper.startScrape([GAME], ['covers'], 'overwrite');
      expect(tasks.started[0]?.payload.mode).toBe('overwrite');
    });

    it('hashes the whole library when no systems are named', () => {
      scraper.startHash();

      const payload = tasks.started[0]?.payload;
      expect(payload).toEqual({ rootPath: ROOT });
      expect('systems' in payload).toBe(false);
    });

    it('hashes only the systems it was given', () => {
      scraper.startHash(['gba']);
      expect(tasks.started[0]?.payload).toEqual({ rootPath: ROOT, systems: ['gba'] });
    });
  });

  // ── Per-game calls ─────────────────────────────────────────────────────────

  describe('looking a game up', () => {
    it('sends the open library’s root with the game', async () => {
      ipc.handlers['scrape:match'] = () => ({ candidates: [] });

      await scraper.match(GAME);

      expect(ipc.payloadFor('scrape:match')).toEqual({
        rootPath: ROOT,
        system: GAME.system,
        romPath: GAME.romPath,
      });
    });

    it('reports a failed lookup and answers undefined', async () => {
      ipc.handlers['scrape:match'] = () => {
        throw new IpcCallError('scrape:match', { code: 'io', message: 'rate limited' });
      };

      expect(await scraper.match(GAME)).toBeUndefined();
      expect(errors.reported[0]?.summary).toBe('Could not look that game up');
    });

    it('does not let a renderer-side throw reach the user verbatim', async () => {
      ipc.handlers['scrape:apply'] = () => {
        throw new TypeError('Cannot read properties of undefined (reading “media”)');
      };

      await scraper.apply(GAME, {} as any);

      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not save the scraped details',
        code: 'unknown',
        message: 'Unexpected failure.',
      });
    });
  });

  // ── Which systems can be scraped at all ────────────────────────────────────

  describe('canScrape', () => {
    it('accepts a system the platform map knows by its key alone', () => {
      // `scrapePlatform` is blank for most systems — `systeminfo.txt` rarely
      // carries one — so the key has to be enough on its own.
      expect(scraper.canScrape({ key: 'gba', scrapePlatform: '' })).toBe(true);
    });

    it('refuses one it does not, so the action can be disabled rather than fail', () => {
      expect(scraper.canScrape({ key: 'not-a-real-system', scrapePlatform: '' })).toBe(false);
    });
  });
});
