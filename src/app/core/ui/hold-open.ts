import { Directive, booleanAttribute, inject, input, untracked } from '@angular/core';
import { BrnDialog } from '@spartan-ng/brain/dialog';

/**
 * Keeps an `<hlm-dialog>` open while the work it started is still running
 * (review 2026-12, M34/M35): `<hlm-dialog [holdOpenWhile]="busy()">`.
 *
 * Binding `[disableClose]` or `[closeOnOutsidePointerEvents]` to a busy flag
 * looks like it does this and does not. Brain reads both once, when the dialog
 * *opens*, so work that starts after that — which is all of it — can still be
 * dismissed by Escape, a backdrop click or the close button. The dialog then
 * shuts while the component still believes it is open, and the button that
 * opens it stops working for the rest of the session.
 *
 * So this listens for the dialog starting to close and, while held, calls it
 * straight back open. Brain supports exactly that — an `open()` during the
 * closing animation cancels the close (`BrnDialogRef.reopen`) — so the
 * dialog never actually goes away and `(closed)` never fires for it.
 */
@Directive({ selector: 'hlm-dialog[holdOpenWhile]' })
export class HoldOpenWhile {
  readonly holdOpenWhile = input(false, { transform: booleanAttribute });

  constructor() {
    const dialog = inject(BrnDialog);
    dialog.stateChanged.subscribe((state) => {
      if (state === 'closed' && untracked(this.holdOpenWhile)) {
        dialog.open();
      }
    });
  }
}
