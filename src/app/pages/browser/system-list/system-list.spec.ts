import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideIcons } from '@ng-icons/core';

import { mergeScan } from '../../../../shared/library/library-index';
import { scanLibrary } from '../../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../../shared/library/testing/fixture-library';
import { CollectionsService } from '../../../core/library/collections.service';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { appIcons } from '../../../core/ui/icons';
import { SystemList } from './system-list';

/**
 * The system list's keyboard (review 2026-12), rendered: what matters is which
 * element a key lands on.
 *
 * Enter on a row's own **Add** or **Rescan** button bubbled to the row, which
 * cancelled it and moved focus to the grid — so neither button could be
 * pressed from the keyboard. And a row reached with Tab could not be chosen:
 * Enter went to the grid showing the *previous* system, Space did nothing.
 */
describe('SystemList — keys on a row and on its buttons', () => {
  let fixture: ComponentFixture<SystemList>;
  let store: LibraryStore;
  let exits: number;

  const rows = (): HTMLElement[] =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.systems__row'));
  const keydown = (target: Element, key: string): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [SystemList],
      providers: [
        provideIcons(appIcons),
        { provide: LibraryService, useValue: { rescanSystem: () => undefined } },
        {
          provide: CollectionsService,
          useValue: { all: signal([]), active: signal(undefined), select: () => undefined },
        },
      ],
    });
    store = TestBed.inject(LibraryStore);
    const scan = await scanLibrary(createFixtureLibrary(), {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    });
    store.setIndex(mergeScan(undefined, scan, { revision: 'r1' }));

    fixture = TestBed.createComponent(SystemList);
    exits = 0;
    fixture.componentInstance.exitRight.subscribe(() => exits++);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(rows().length).toBeGreaterThan(1);
    store.selectSystem(store.systems()[0]!.key);
  });

  it('leaves Enter on a row’s own button to that button', () => {
    const add = rows()[1]!.querySelector('button')!;

    const event = keydown(add, 'Enter');

    expect(event.defaultPrevented).toBe(false);
    expect(exits).toBe(0);
    expect(store.selectedSystemKey()).toBe(store.systems()[0]!.key);
  });

  it('does not move the selection for arrows pressed on a row’s button', () => {
    keydown(rows()[0]!.querySelector('button')!, 'ArrowDown');

    expect(store.selectedSystemKey()).toBe(store.systems()[0]!.key);
  });

  it('opens the focused row’s system on Enter, not the last one chosen', () => {
    const event = keydown(rows()[1]!, 'Enter');

    expect(event.defaultPrevented).toBe(true);
    expect(store.selectedSystemKey()).toBe(store.systems()[1]!.key);
    expect(exits).toBe(1);
  });

  it('chooses the focused row on Space, without leaving the list', () => {
    const event = keydown(rows()[1]!, ' ');

    expect(event.defaultPrevented).toBe(true);
    expect(store.selectedSystemKey()).toBe(store.systems()[1]!.key);
    expect(exits).toBe(0);
  });
});
