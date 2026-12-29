import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideIcons } from '@ng-icons/core';

import { gameKey, mergeScan } from '../../../../shared/library/library-index';
import { scanLibrary } from '../../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../../shared/library/testing/fixture-library';
import { GAME_SORTS } from '../../../core/library/game-view';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { appIcons } from '../../../core/ui/icons';
import { GameGrid } from './game-grid';

/**
 * The grid's keyboard cursor and shift-click anchor follow the *game*, not its
 * position (review 2026-12).
 *
 * Both were indexes into the list as it was when set. Type a search, change the
 * sort, or let a patch land, and the index pointed at whichever game had moved
 * into that slot: Space toggled a game the user never moved to, and a
 * shift-click selected a range measured from the wrong end.
 */
describe('GameGrid — cursor and anchor across a reordered list', () => {
  let fixture: ComponentFixture<GameGrid>;
  let grid: GameGrid;
  let store: LibraryStore;

  const click = (index: number, init: MouseEventInit = {}): void =>
    grid.onCardClick(index, new MouseEvent('click', init));
  const press = (key: string, init: KeyboardEventInit = {}): void =>
    grid.onKeydown(new KeyboardEvent('keydown', { key, ...init }));
  const indexOf = (prefix: string): number =>
    grid.games().findIndex((game) => game.basename.startsWith(prefix));
  const selectedNames = (): string[] =>
    store
      .selectedGames()
      .map((game) => game.basename)
      .sort();

  beforeEach(async () => {
    // jsdom has no layout, so no ResizeObserver; the grid only needs it to exist.
    globalThis.ResizeObserver ??= class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;

    TestBed.configureTestingModule({
      imports: [GameGrid],
      providers: [
        provideIcons(appIcons),
        {
          provide: MediaService,
          useValue: { available: signal(false), thumbnail: () => undefined },
        },
      ],
    });
    store = TestBed.inject(LibraryStore);
    const scan = await scanLibrary(createFixtureLibrary(), {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    });
    store.setIndex(mergeScan(undefined, scan, { revision: 'r1' }));
    store.selectSystem('gba');

    fixture = TestBed.createComponent(GameGrid);
    grid = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    grid.setSort('name');
    expect(grid.games().length).toBeGreaterThan(2);
  });

  afterEach(() => {
    grid.setSort('name');
  });

  it('keeps the cursor on its game when a search reorders the list', () => {
    const golden = indexOf('Golden Sun');
    click(golden);
    store.selectGame(undefined);

    // Narrow the list so Golden Sun moves to another slot.
    grid.search.set('golden');
    expect(indexOf('Golden Sun')).not.toBe(golden);
    press(' ');

    expect(selectedNames()).toEqual([grid.games()[indexOf('Golden Sun')]!.basename]);
    expect(grid.focusedIndex()).toBe(indexOf('Golden Sun'));
  });

  it('has no cursor while its game is filtered out, and Space toggles nothing', () => {
    click(indexOf('Golden Sun'));
    store.selectGame(undefined);

    grid.search.set('advance wars');
    press(' ');

    expect(grid.focusedIndex()).toBe(-1);
    expect(selectedNames()).toEqual([]);
  });

  it('measures a shift-click from the game clicked, wherever it has moved', () => {
    click(indexOf('Golden Sun'));
    // Another sort moves the clicked game to another slot.
    const before = grid.games().map((game) => gameKey(game));
    const other = GAME_SORTS.find((sort) => {
      grid.setSort(sort);
      return indexOf('Golden Sun') !== before.findIndex((key) => key.includes('golden sun'));
    });
    expect(other).toBeDefined();

    const goldenNow = indexOf('Golden Sun');
    const neighbour = goldenNow === 0 ? 1 : goldenNow - 1;
    click(neighbour, { shiftKey: true });

    expect(selectedNames()).toEqual(
      [grid.games()[goldenNow]!.basename, grid.games()[neighbour]!.basename].sort(),
    );
  });
});
