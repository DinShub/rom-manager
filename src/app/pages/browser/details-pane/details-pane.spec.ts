import { TestBed } from '@angular/core/testing';

import { gameKey, mergeScan } from '../../../../shared/library/library-index';
import type { IndexedGame } from '../../../../shared/library/library-index';
import type { GameMetadata } from '../../../../shared/library/model';
import { scanLibrary } from '../../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../../shared/library/testing/fixture-library';
import { AppErrorService } from '../../../core/ipc/app-error.service';
import { IpcService } from '../../../core/ipc/ipc.service';
import { TaskService } from '../../../core/ipc/task.service';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { SyncService } from '../../../core/sync/sync.service';
import { ConfirmService } from '../../../core/ui/confirm.service';
import { NotificationService } from '../../../core/ui/notification.service';
import { DetailsPane } from './details-pane';

/**
 * The details pane's one-click Undo (6.7; review 2026-12, M2), and the
 * collection suggestions beside it.
 *
 * Undo used to write back the whole metadata *as it was before the edit*.
 * Anything that changed in between — a collection joined from the grid, a
 * play counted, a scrape — went with it. The pane runs on the real store and
 * the real write path here; only the main process is faked, answering each
 * write the way it does (the patch lands in the store before the reply).
 */
describe('DetailsPane — Undo takes back only the last edit (M2)', () => {
  let store: LibraryStore;
  let pane: DetailsPane;
  let writes: { metadata: GameMetadata; manual?: boolean }[];

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const golden = (): IndexedGame =>
    store.gamesFor('gba').find((game) => game.basename.startsWith('Golden Sun'))!;

  /** Something other than the pane changes the game — the grid, a launch, a scrape. */
  function landElsewhere(change: GameMetadata): void {
    const current = golden();
    store.patch(
      { upsertGames: [{ ...current, metadata: { ...current.metadata, ...change } }] },
      'r9',
    );
  }

  beforeEach(async () => {
    writes = [];
    const scan = await scanLibrary(createFixtureLibrary(), {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    });
    const ipc = {
      available: () => true,
      listen: () => undefined,
      log: () => undefined,
      invoke: async (channel: string, payload: any): Promise<unknown> => {
        if (channel !== 'library:write-metadata') {
          throw new Error(`no fake for ${channel}`);
        }
        writes.push(payload);
        // As main does: broadcast the patch, then reply.
        const game = store
          .gamesFor(payload.system)
          .find((entry) => gameKey(entry) === gameKey(payload))!;
        const written = { ...game, metadata: payload.metadata };
        store.patch({ upsertGames: [written] }, `w${writes.length}`);
        return { game: written };
      },
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: TaskService, useValue: {} },
        { provide: AppErrorService, useValue: { report: () => undefined } },
        { provide: MediaService, useValue: { available: () => true } },
        { provide: SyncService, useValue: {} },
        { provide: ConfirmService, useValue: {} },
        {
          provide: NotificationService,
          useValue: { success: () => undefined, info: () => undefined },
        },
      ],
    });
    store = TestBed.inject(LibraryStore);
    store.setIndex(mergeScan(undefined, scan, { revision: 'r1' }));
    store.selectSystem('gba');
    store.selectGame(golden());
    pane = TestBed.runInInjectionContext(() => new DetailsPane());
    // The pane forgets its undo whenever the selected game changes; let that
    // first run happen now rather than in the middle of a test.
    TestBed.tick();
  });

  it('keeps a collection joined after the edit', async () => {
    pane.toggleFlag('hidden');
    await flush();
    expect(pane.canUndo()).toBe(true);

    landElsewhere({ collections: ['Beat these'] });
    await pane.undo();

    const undone = writes.at(-1)!.metadata;
    expect(undone).not.toHaveProperty('hidden');
    expect(undone.collections).toEqual(['Beat these']);
  });

  it('keeps a play counted after the edit', async () => {
    pane.setRating(2);
    await flush();
    landElsewhere({ playcount: 7 });

    await pane.undo();

    expect(writes.at(-1)!.metadata).toMatchObject({ rating: 0.85, playcount: 7 });
  });

  it('is not a hand edit, so the write does not re-mark fields', async () => {
    pane.toggleFlag('kidgame');
    await flush();

    await pane.undo();

    expect(writes.at(-1)!.manual).toBeUndefined();
    expect(writes.at(-1)!.metadata).not.toHaveProperty('kidgame');
    expect(pane.canUndo()).toBe(false);
  });
});

describe('DetailsPane — picking a collection suggestion', () => {
  let pane: DetailsPane;
  let committed: number;

  beforeEach(() => {
    committed = 0;
    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: { available: () => true, listen: () => undefined } },
        { provide: TaskService, useValue: {} },
        { provide: AppErrorService, useValue: { report: () => undefined } },
        { provide: MediaService, useValue: { available: () => true } },
        { provide: SyncService, useValue: {} },
        { provide: ConfirmService, useValue: {} },
        { provide: NotificationService, useValue: {} },
      ],
    });
    pane = TestBed.runInInjectionContext(() => new DetailsPane());
    pane.commitCollection = async () => {
      committed++;
    };
  });

  function blurTo(target: Element | null): Promise<void> {
    return pane.onCollectionBlur(new FocusEvent('blur', { relatedTarget: target }));
  }

  it('does not commit the half-typed draft when focus moves to a suggestion', async () => {
    const suggestion = document.createElement('button');
    suggestion.setAttribute('data-collection-suggestion', '');
    const label = document.createElement('span');
    suggestion.append(label);

    await blurTo(suggestion);
    await blurTo(label);

    expect(committed).toBe(0);
  });

  it('commits when focus goes anywhere else', async () => {
    await blurTo(document.createElement('button'));
    await blurTo(null);

    expect(committed).toBe(2);
  });
});
