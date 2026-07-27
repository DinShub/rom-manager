import { Injectable, signal } from '@angular/core';

export interface ConfirmOptions {
  header: string;
  message: string;
  acceptLabel?: string;
  rejectLabel?: string;
  /** Colours the accept button destructive and swaps the icon (delete flows). */
  danger?: boolean;
}

interface ResolvedConfirm {
  header: string;
  message: string;
  acceptLabel: string;
  rejectLabel: string;
  danger: boolean;
}

/**
 * Imperative confirmation, restored on top of Spartan's declarative-only Alert
 * Dialog (§6.2). Spartan has no `confirmationService.confirm({...})`; rather than
 * rewrite every caller into a template dialog, this service drives a single
 * app-level `<app-confirm-host>` (one `hlm-alert-dialog`) and hands back a
 * Promise — so call sites read `if (await confirm.confirm(...))`.
 */
@Injectable({ providedIn: 'root' })
export class ConfirmService {
  /** Open state for the host's `hlm-alert-dialog [state]`. */
  readonly state = signal<'open' | 'closed'>('closed');
  /** The confirm currently on screen (undefined before the first call). */
  readonly options = signal<ResolvedConfirm | undefined>(undefined);

  #resolve: ((value: boolean) => void) | undefined;

  /** Opens the dialog; resolves true on accept, false on cancel/Esc/outside. */
  confirm(options: ConfirmOptions): Promise<boolean> {
    // A second call while one is open supersedes it — settle the old as rejected.
    this.#settle(false);
    this.options.set({
      header: options.header,
      message: options.message,
      acceptLabel: options.acceptLabel ?? 'OK',
      rejectLabel: options.rejectLabel ?? 'Cancel',
      danger: options.danger ?? false,
    });
    this.state.set('open');
    return new Promise<boolean>((resolve) => {
      this.#resolve = resolve;
    });
  }

  /** The host's accept button. */
  accept(): void {
    this.#settle(true);
    this.state.set('closed');
  }

  /** The host's cancel button, and the dialog's own close (Esc / outside click). */
  cancel(): void {
    this.#settle(false);
    this.state.set('closed');
  }

  #settle(value: boolean): void {
    this.#resolve?.(value);
    this.#resolve = undefined;
  }
}
