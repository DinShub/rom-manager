import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { provideIcons } from '@ng-icons/core';

import type { OrphanCleanupResult } from '../../../../shared/ipc/contract';
import { mergeScan } from '../../../../shared/library/library-index';
import { scanLibrary } from '../../../../shared/library/scanner';
import {
  FIXTURE_ROOT,
  createFixtureLibrary,
} from '../../../../shared/library/testing/fixture-library';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { appIcons } from '../../../core/ui/icons';
import { NotificationService } from '../../../core/ui/notification.service';
import { OrphanCleanup } from './orphan-cleanup';

/**
 * Closing the orphan-cleanup dialog mid-removal (review 2026-12, M34),
 * rendered for real: the bug lived in the template's wiring, not in a method.
 *
 * Escape during a removal used to close the dialog while `open` stayed true —
 * `hide()` refused because the removal was busy — so the dialog was gone and
 * the header button, setting a signal that was already true, could not bring
 * it back for the rest of the session.
 */
describe('OrphanCleanup — closing while a removal runs (M34)', () => {
  let fixture: ComponentFixture<OrphanCleanup>;
  let view: OrphanCleanup;
  let finish: (result: OrphanCleanupResult | undefined) => void;

  const settle = async (): Promise<void> => {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const escape = (): void => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  };
  const dialogShown = (): boolean =>
    document.body.textContent?.includes('Clean up orphans') === true;

  beforeEach(async () => {
    const library = {
      cleanupOrphans: () =>
        new Promise<OrphanCleanupResult | undefined>((resolve) => (finish = resolve)),
    };
    TestBed.configureTestingModule({
      imports: [OrphanCleanup],
      providers: [
        provideIcons(appIcons),
        { provide: LibraryService, useValue: library },
        { provide: MediaService, useValue: { available: signal(true) } },
        { provide: NotificationService, useValue: { success: () => undefined } },
      ],
    });
    const scan = await scanLibrary(createFixtureLibrary(), {
      rootPath: FIXTURE_ROOT,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    });
    TestBed.inject(LibraryStore).setIndex(mergeScan(undefined, scan, { revision: 'r1' }));

    fixture = TestBed.createComponent(OrphanCleanup);
    view = fixture.componentInstance;
    await settle();
    expect(view.total()).toBeGreaterThan(0);
    view.show();
    await settle();
    expect(dialogShown()).toBe(true);
  });

  afterEach(async () => {
    finish(undefined);
    await settle();
    view.onClosed();
    await settle();
  });

  it('stays open on Escape while the removal runs', async () => {
    void view.remove();
    await settle();

    escape();
    await settle();

    expect(dialogShown()).toBe(true);
    expect(view.open()).toBe(true);
  });

  it('follows a close once nothing is running, so the button can reopen it', async () => {
    void view.remove();
    await settle();
    finish(undefined); // failed: the dialog stays up for another go
    await settle();

    escape();
    await settle();
    expect(dialogShown()).toBe(false);
    expect(view.open()).toBe(false);

    view.show();
    await settle();
    expect(dialogShown()).toBe(true);
  });
});
