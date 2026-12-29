import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { IndexedGame } from '../../../../../shared/library/library-index';
import { mergeScan } from '../../../../../shared/library/library-index';
import { scanLibrary } from '../../../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../../../shared/library/testing/fixture-library';
import { LibraryService } from '../../../../core/library/library.service';
import { LibraryStore } from '../../../../core/library/library-store';
import { MediaService } from '../../../../core/media/media.service';
import { NotificationService } from '../../../../core/ui/notification.service';
import { RomManage } from './rom-manage';

/**
 * Rename / move / delete dialogs (review 2026-12, M34, and the rename guard).
 *
 * Three dialogs share one `mode`. Each one's close must clear only its own
 * mode — the last dialog's close can land after the next has opened — and a
 * confirm reached twice (Enter in the name field is not stopped by the
 * disabled button) must not run the operation twice.
 */
describe('RomManage', () => {
  let manage: RomManage;
  let renames: { game: IndexedGame; newName: string; finish: (done: unknown) => void }[];

  beforeEach(async () => {
    renames = [];
    const library = {
      planOperation: () => ({ plan: { changes: [] } }),
      renameRom: (game: IndexedGame, newName: string) =>
        new Promise((finish) => renames.push({ game, newName, finish })),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: LibraryService, useValue: library },
        { provide: MediaService, useValue: { available: signal(true) } },
        { provide: NotificationService, useValue: { success: () => undefined } },
      ],
    });
    const store = TestBed.inject(LibraryStore);
    const scan = await scanLibrary(createFixtureLibrary(), {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    });
    store.setIndex(mergeScan(undefined, scan, { revision: 'r1' }));
    store.selectSystem('gba');
    store.selectGame(store.gamesFor('gba').find((game) => game.basename.startsWith('Golden Sun')));
    manage = TestBed.runInInjectionContext(() => new RomManage());
  });

  it('renames once when Enter is pressed again while the first rename runs', async () => {
    manage.openRename();
    manage.newName.set('Golden Sun.gba');

    void manage.confirmRename();
    void manage.confirmRename();

    expect(renames).toHaveLength(1);
    renames[0]?.finish({});
  });

  it('closes the dialog when the rename succeeds', async () => {
    manage.openRename();
    manage.newName.set('Golden Sun.gba');
    const renamed = manage.confirmRename();
    renames[0]?.finish({});
    await renamed;

    expect(manage.mode()).toBeUndefined();
    expect(manage.busy()).toBe(false);
  });

  it('forgets a dialog that closed, so the menu can open it again', () => {
    manage.openDelete();
    manage.onClosed('delete');

    expect(manage.mode()).toBeUndefined();
  });

  it('does not let the last dialog’s close shut the one that replaced it', () => {
    manage.openRename();
    manage.openMove();
    // The rename dialog's close finishes after Move has opened.
    manage.onClosed('rename');

    expect(manage.mode()).toBe('move');
  });
});
