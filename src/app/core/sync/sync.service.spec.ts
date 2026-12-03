import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { LibraryService } from '../library/library.service';
import { NotificationService } from '../ui/notification.service';
import { SyncService } from './sync.service';

/**
 * The renderer half of save syncing — the layer S5 found four defects in, all
 * of them in the main process, none of them visible from here.
 *
 * What this side owns is narrower and easy to get wrong in a way no type
 * catches: **which outcomes reach the user, and as what**. Every action here
 * returns an `{ ok, message, problems }` shape rather than throwing, so a
 * refused adoption and a successful one are the same call with a different
 * boolean — and reporting the wrong one is a silent failure. The `problems`
 * list is the same trap: it is populated on *success*, describing an adopted
 * folder the app deliberately did not correct, and dropping it means the user
 * never hears about the thing that will surprise them later.
 *
 * The other half is the busy flag. Every action sets it and clears it in a
 * `finally`; one that did not would leave the panel disabled for the rest of
 * the session, with no error to explain why.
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

class FakeNotify {
  readonly shown: { level: string; summary: string; detail?: string }[] = [];
  success = (summary: string, detail?: string): void => {
    this.shown.push({ level: 'success', summary, ...(detail === undefined ? {} : { detail }) });
  };
  info = (summary: string, detail?: string): void => {
    this.shown.push({ level: 'info', summary, ...(detail === undefined ? {} : { detail }) });
  };
  failure = (summary: string, detail?: string): void => {
    this.shown.push({ level: 'failure', summary, ...(detail === undefined ? {} : { detail }) });
  };
  levels(): string[] {
    return this.shown.map((entry) => entry.level);
  }
}

class FakeErrors {
  readonly reported: { summary: string; code: string; message: string }[] = [];
  report(summary: string, error: { code: string; message: string }): void {
    this.reported.push({ summary, code: error.code, message: error.message });
  }
}

const ROOT = 'D:\\Emulators Stuff';

describe('SyncService', () => {
  let ipc: FakeIpc;
  let notify: FakeNotify;
  let errors: FakeErrors;
  let sync: SyncService;

  /** A `status` answer complete enough for the panel's computeds. */
  const status = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    presence: { status: 'ready', myId: 'ABCDEFG-HIJKLMN', apiPort: 8384 },
    configured: true,
    adopted: false,
    folderProblems: [],
    peers: [],
    ...over,
  });

  beforeEach(() => {
    ipc = new FakeIpc();
    notify = new FakeNotify();
    errors = new FakeErrors();
    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: NotificationService, useValue: notify },
        { provide: AppErrorService, useValue: errors },
        {
          provide: LibraryService,
          useValue: {
            libraryRoot: () => ROOT,
            settings: signal({ sync: { enabled: true } }),
          },
        },
      ],
    });
    ipc.handlers['sync:status'] = () => status();
    ipc.handlers['sync:scan-saves'] = () => ({
      matched: [],
      orphans: [],
      coreMismatches: [],
      conflicts: [],
    });
    sync = TestBed.inject(SyncService);
  });

  // ── Outcomes that are not exceptions ───────────────────────────────────────

  describe('an action that fails without throwing', () => {
    it('reports a refused folder setup as a failure, not a success', async () => {
      ipc.handlers['sync:configure-folder'] = () => ({
        ok: false,
        message: 'Syncthing already shares that path under another folder.',
        problems: [],
      });

      await sync.configureFolder();

      expect(notify.levels()).toEqual(['failure']);
      expect(notify.shown[0]).toMatchObject({
        summary: 'Could not set up the saves folder',
        detail: 'Syncthing already shares that path under another folder.',
      });
    });

    it('reports a refused adoption as a failure', async () => {
      ipc.handlers['sync:adopt'] = () => ({
        ok: false,
        message: 'That folder is paused.',
        problems: [],
      });

      await sync.adopt();

      expect(notify.levels()).toEqual(['failure']);
      expect(notify.shown[0]?.summary).toBe('Could not use the existing folders');
    });

    it('reports a refused pairing as a failure', async () => {
      ipc.handlers['sync:pair'] = () => ({
        ok: false,
        message: 'No config.xml on that card.',
        problems: [],
      });

      await sync.pair({ cardRoot: 'E:\\' });

      expect(notify.levels()).toEqual(['failure']);
      expect(notify.shown[0]?.summary).toBe('Pairing did not complete');
    });

    it('still refreshes after a refusal, so the panel shows the real state', async () => {
      ipc.handlers['sync:write-ignores'] = () => ({
        ok: false,
        message: 'The folder root is not readable.',
        problems: [],
      });

      await sync.writeIgnores();

      expect(ipc.channels()).toContain('sync:status');
    });
  });

  // ── Problems reported alongside a success ──────────────────────────────────

  describe('problems with a folder the app did not create', () => {
    it('surfaces every problem of an adopted folder, and does not correct any', async () => {
      ipc.handlers['sync:configure-folder'] = () => ({
        ok: true,
        message: 'Using the folder Syncthing already has.',
        problems: ['It is set to send-only.', 'Its rescan interval is 3600s.'],
      });

      await sync.configureFolder();

      expect(notify.levels()).toEqual(['success', 'info', 'info']);
      expect(notify.shown.slice(1).map((entry) => entry.detail)).toEqual([
        'It is set to send-only.',
        'Its rescan interval is 3600s.',
      ]);
      // Nothing was sent back to change the folder — an adopted folder belongs
      // to whoever made it (§27.12).
      expect(ipc.channels()).not.toContain('sync:configure');
    });

    it('says which id it actually paired with when the derived one disagreed', async () => {
      ipc.handlers['sync:pair'] = () => ({
        ok: true,
        message: 'Added the handheld.',
        problems: [],
        check: 'mismatch',
      });

      await sync.pair({ cardRoot: 'E:\\' });

      expect(notify.levels()).toEqual(['success', 'info']);
      expect(notify.shown[1]?.summary).toContain('card');
    });

    it('stays quiet about the id when it matched', async () => {
      ipc.handlers['sync:pair'] = () => ({
        ok: true,
        message: 'Added the handheld.',
        problems: [],
        check: 'match',
      });

      await sync.pair({ deviceId: 'ABCDEFG' });

      expect(notify.levels()).toEqual(['success']);
    });

    it('rescans the saves after adopting, since the folders just changed', async () => {
      ipc.handlers['sync:adopt'] = () => ({ ok: true, message: 'Adopted.', problems: [] });

      await sync.adopt();

      expect(ipc.channels()).toEqual(
        expect.arrayContaining(['sync:adopt', 'sync:status', 'sync:scan-saves']),
      );
    });
  });

  // ── The Q31 migration ──────────────────────────────────────────────────────

  describe('migrating the old saves (review M20)', () => {
    // It used to toast "Moved your existing saves" for every answer, including
    // a run that moved nothing and one that left saves unsynced in the old folder.
    it('confirms a migration that moved everything it planned to', async () => {
      ipc.handlers['sync:migrate-saves'] = () => ({
        moved: 3,
        skipped: 1,
        failed: 0,
        message: 'Moved 3.',
      });

      await sync.migrate();

      expect(notify.levels()).toEqual(['success']);
      expect(notify.shown[0]?.summary).toBe('Moved your existing saves');
    });

    it('warns when some saves could not be moved', async () => {
      ipc.handlers['sync:migrate-saves'] = () => ({
        moved: 2,
        skipped: 0,
        failed: 1,
        message: 'Moved 2. 1 could not be moved and are still where they were.',
      });

      await sync.migrate();

      expect(notify.levels()).toEqual(['failure']);
      expect(notify.shown[0]).toMatchObject({
        summary: 'Some saves were not moved',
        detail: 'Moved 2. 1 could not be moved and are still where they were.',
      });
    });

    it('warns when nothing moved at all', async () => {
      ipc.handlers['sync:migrate-saves'] = () => ({
        moved: 0,
        skipped: 0,
        failed: 4,
        message: 'Moved 0 files. 4 could not be moved.',
      });

      await sync.migrate();

      expect(notify.levels()).toEqual(['failure']);
      expect(notify.shown[0]?.summary).toBe('No saves were moved');
    });

    it('does not claim a move when every save was already there', async () => {
      ipc.handlers['sync:migrate-saves'] = () => ({
        moved: 0,
        skipped: 2,
        failed: 0,
        message: 'Moved 0 files. 2 were already there and were left alone.',
      });

      await sync.migrate();

      expect(notify.levels()).toEqual(['failure']);
      expect(notify.shown[0]?.summary).toBe('No saves were moved');
    });
  });

  // ── The busy flag ──────────────────────────────────────────────────────────

  describe('the busy flag', () => {
    it('is lowered after a successful action', async () => {
      ipc.handlers['sync:adopt'] = () => ({ ok: true, message: 'Adopted.', problems: [] });
      await sync.adopt();
      expect(sync.busy()).toBe(false);
    });

    it('is lowered when the action throws, rather than disabling the panel for good', async () => {
      ipc.handlers['sync:adopt'] = () => {
        throw new IpcCallError('sync:adopt', { code: 'io', message: 'the API went away' });
      };

      await sync.adopt();

      expect(sync.busy()).toBe(false);
      expect(errors.reported[0]?.summary).toBe('Could not use the existing folders');
    });

    it('is lowered when a refresh fails', async () => {
      ipc.handlers['sync:status'] = () => {
        throw new IpcCallError('sync:status', { code: 'unavailable', message: 'no daemon' });
      };

      await sync.refresh();

      expect(sync.busy()).toBe(false);
      expect(errors.reported[0]?.summary).toBe('Could not check Syncthing');
    });
  });

  // ── Reading the status ─────────────────────────────────────────────────────

  describe('what the panel reads off a status', () => {
    it('takes a pushed status without being asked (§23.11)', () => {
      // The push carries the whole status, because a gap in Syncthing's event
      // ids resolves to a full re-read rather than a patched number.
      ipc.emit('sync:changed', status({ adopted: true }));
      expect(sync.adopted()).toBe(true);
      expect(sync.ready()).toBe(true);
      expect(sync.myId()).toBe('ABCDEFG-HIJKLMN');
    });

    it('offers no device id unless Syncthing is actually ready', () => {
      ipc.emit(
        'sync:changed',
        status({ presence: { status: 'not-installed', searched: ['C:\\a'] } }),
      );

      expect(sync.myId()).toBeUndefined();
      expect(sync.ready()).toBe(false);
      expect(sync.notInstalled()).toBe(true);
      // "Not installed" has to be a next step, not a dead end.
      expect(sync.searchedPaths()).toEqual(['C:\\a']);
    });

    it('lists no searched paths when Syncthing was found', () => {
      ipc.emit('sync:changed', status());
      expect(sync.searchedPaths()).toEqual([]);
    });

    it('reads empty rather than undefined before anything has been fetched', () => {
      expect(sync.folderProblems()).toEqual([]);
      expect(sync.peers()).toEqual([]);
      expect(sync.orphanSaves()).toEqual([]);
      expect(sync.conflicts()).toEqual([]);
      expect(sync.configured()).toBe(false);
      expect(sync.presenceLine()).toBe('');
    });
  });

  // ── Saves joined to the library ────────────────────────────────────────────

  describe('the details pane’s saves line', () => {
    it('matches a game whatever case or separator its path arrived in', async () => {
      ipc.handlers['sync:scan-saves'] = () => ({
        matched: [
          {
            romPath: 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba',
            saves: [{ fileName: 'Golden Sun.srm', core: 'mgba', bytes: 65_536, modifiedMs: 1 }],
            states: [],
          },
        ],
        orphans: [],
        coreMismatches: [],
        conflicts: [],
      });

      await sync.scanSaves();

      // pathKey folds case and separators — the gamelist and the save scanner
      // do not always spell a path the same way.
      expect(sync.savesLineFor('d:/emulators stuff/roms/gba/Golden Sun.gba')).toBeDefined();
    });

    it('says nothing at all for a game with no saves', async () => {
      await sync.scanSaves();
      expect(sync.savesLineFor('D:\\Emulators Stuff\\Roms\\gba\\Advance Wars.gba')).toBeUndefined();
    });
  });

  // ── Doing nothing, correctly ───────────────────────────────────────────────

  describe('when there is nothing to talk to', () => {
    it('makes no call at all without the desktop bridge', async () => {
      ipc.available = () => false;

      await sync.refresh();
      await sync.scanSaves();
      await sync.adopt();
      await sync.configureFolder();
      await sync.stopWatching();
      expect(await sync.chooseDirectory('saves')).toBeUndefined();

      expect(ipc.calls).toHaveLength(0);
      expect(errors.reported).toHaveLength(0);
    });

    it('does not report a watch that could not start', async () => {
      ipc.handlers['sync:watch'] = () => {
        throw new IpcCallError('sync:watch', { code: 'io', message: 'no poll' });
      };

      await sync.startWatching();

      // Losing liveness costs the panel its live updates and nothing else;
      // Check still works, and that is the whole fallback.
      expect(errors.reported).toHaveLength(0);
      expect(notify.shown).toHaveLength(0);
    });
  });
});
