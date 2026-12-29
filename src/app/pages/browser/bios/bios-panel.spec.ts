import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { BiosService } from '../../../core/bios/bios.service';
import { NotificationService } from '../../../core/ui/notification.service';
import { BiosPanel } from './bios-panel';

/**
 * The BIOS dialog's state when it closes (review 2026-12, M34).
 *
 * Its close used to go through `hide()`, which refuses while an action is
 * busy — so a dialog closed mid-action left `open` true, and the header
 * button could never bring it back. It is now held open while busy (the
 * hold is specced with the real dialog in `hold-open.spec.ts`); when it does
 * close, everything about it is forgotten.
 */
describe('BiosPanel — closing (M34)', () => {
  let panel: BiosPanel;

  beforeEach(() => {
    const bios = {
      available: signal(true),
      scanning: signal(false),
      unsatisfiedCount: signal(0),
      inventory: signal(undefined),
      coverage: signal([]),
      files: signal([]),
      unknownFiles: signal([]),
      duplicates: signal([]),
      rescan: () => undefined,
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: BiosService, useValue: bios },
        { provide: NotificationService, useValue: { success: () => undefined } },
      ],
    });
    panel = TestBed.runInInjectionContext(() => new BiosPanel());
  });

  it('follows the dialog closed, even if an action had been busy', () => {
    panel.show();
    panel.busy.set(true);

    panel.onClosed();

    expect(panel.open()).toBe(false);
  });

  it('forgets a delete that was awaiting confirmation', () => {
    panel.show();
    panel.askDelete('D:\\Emulators Stuff\\BIOS\\scph5501.bin');

    panel.onClosed();

    expect(panel.confirming()).toBeUndefined();
  });
});
