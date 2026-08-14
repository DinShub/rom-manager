import { TestBed } from '@angular/core/testing';

import { ConfirmService } from './confirm.service';

/**
 * The imperative confirmation seam (§6.2).
 *
 * Sixty-nine lines that every destructive action in the app is built on:
 * call sites read `if (await confirm.confirm(...))`, so this service's return
 * value is the only thing standing between "the user pressed Escape" and a
 * delete. Two failures here are unrecoverable and neither raises anything.
 *
 * **A cancel that resolved `true`** would run the delete the user just
 * declined. There is no error, no toast, and no way back — the files are gone.
 *
 * **A promise that never settles** hangs its caller forever. That is what a
 * second `confirm()` arriving while one is open would do if it simply replaced
 * `#resolve`: the first caller's `await` never returns, so its action neither
 * runs nor reports — it just stops existing, mid-flow, with the UI still
 * enabled. The service settles the superseded one as rejected instead, which is
 * the only safe direction.
 *
 * Deliberately **not** asserted: that `#settle` clears `#resolve` afterwards.
 * Deleting that line survives every test that can be written for it, because a
 * promise resolves once no matter how often its resolver is called — so the
 * clearing is defensive hygiene with no observable behaviour, and an assertion
 * that cannot fail is not worth the line it takes up.
 */
describe('ConfirmService', () => {
  let confirm: ConfirmService;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [ConfirmService] });
    confirm = TestBed.inject(ConfirmService);
  });

  // ── The answer the caller acts on ──────────────────────────────────────────

  describe('what the promise resolves to', () => {
    it('is true only when the user actually accepted', async () => {
      const answer = confirm.confirm({ header: 'Delete', message: 'Delete 3 files?' });
      confirm.accept();
      expect(await answer).toBe(true);
    });

    it('is false when the user cancelled', async () => {
      const answer = confirm.confirm({ header: 'Delete', message: 'Delete 3 files?' });
      confirm.cancel();
      // The whole point of the dialog. A `true` here deletes the files the user
      // just declined to delete.
      expect(await answer).toBe(false);
    });

    it('is false for Esc and an outside click, which arrive as the same cancel', async () => {
      const answer = confirm.confirm({ header: 'Delete', message: 'Delete 3 files?' });
      // `hlm-alert-dialog`'s own close handler calls `cancel()`; dismissing a
      // dialog is never consent.
      confirm.cancel();
      expect(await answer).toBe(false);
    });
  });

  // ── Nothing is left waiting ────────────────────────────────────────────────

  describe('a second confirm arriving while one is open', () => {
    it('settles the first as rejected rather than leaving it to hang', async () => {
      const first = confirm.confirm({ header: 'Delete', message: 'The first one' });

      confirm.confirm({ header: 'Move', message: 'The second one' });

      // Unsettled, the first caller's `await` never returns: its action neither
      // runs nor reports, and the UI never learns it stopped.
      expect(await first).toBe(false);
    });

    it('leaves the second one answerable', async () => {
      confirm.confirm({ header: 'Delete', message: 'The first one' });
      const second = confirm.confirm({ header: 'Move', message: 'The second one' });

      confirm.accept();

      expect(await second).toBe(true);
    });

    it('shows the newest request, not the superseded one', () => {
      confirm.confirm({ header: 'Delete', message: 'The first one' });
      confirm.confirm({ header: 'Move', message: 'The second one' });

      expect(confirm.options()).toMatchObject({ header: 'Move', message: 'The second one' });
    });
  });

  // ── What the host renders ──────────────────────────────────────────────────

  describe('the dialog’s state', () => {
    it('starts closed with nothing to show', () => {
      expect(confirm.state()).toBe('closed');
      expect(confirm.options()).toBeUndefined();
    });

    it('opens on a confirm and closes on either answer', async () => {
      const answer = confirm.confirm({ header: 'Delete', message: 'Delete 3 files?' });
      expect(confirm.state()).toBe('open');

      confirm.accept();
      await answer;

      expect(confirm.state()).toBe('closed');
    });

    it('closes on a cancel too', async () => {
      const answer = confirm.confirm({ header: 'Delete', message: 'Delete 3 files?' });
      confirm.cancel();
      await answer;

      expect(confirm.state()).toBe('closed');
    });
  });

  describe('the labels and the danger styling', () => {
    it('falls back to OK and Cancel, and to a non-destructive button', () => {
      confirm.confirm({ header: 'Rescan', message: 'Rescan the library?' });

      expect(confirm.options()).toEqual({
        header: 'Rescan',
        message: 'Rescan the library?',
        acceptLabel: 'OK',
        rejectLabel: 'Cancel',
        // Defaulting this to true would paint every ordinary confirmation as a
        // deletion.
        danger: false,
      });
    });

    it('takes the caller’s own labels and marks a delete destructive', () => {
      confirm.confirm({
        header: 'Delete',
        message: 'Delete 3 files?',
        acceptLabel: 'Delete',
        rejectLabel: 'Keep them',
        danger: true,
      });

      expect(confirm.options()).toEqual({
        header: 'Delete',
        message: 'Delete 3 files?',
        acceptLabel: 'Delete',
        rejectLabel: 'Keep them',
        danger: true,
      });
    });
  });

  describe('answering when nothing is open', () => {
    it('is harmless', () => {
      expect(() => confirm.accept()).not.toThrow();
      expect(() => confirm.cancel()).not.toThrow();
      expect(confirm.state()).toBe('closed');
    });
  });
});
