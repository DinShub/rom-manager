import { Injectable, inject } from '@angular/core';
import { MessageService } from 'primeng/api';

/**
 * Success and information toasts (task 10.4).
 *
 * The error boundary (`AppErrorService`) already turns a *failure* into a toast;
 * this is its counterpart for the things that went *right* — a save, a scrape, a
 * cleanup — so an action that changes the library on disk can say so, rather than
 * appearing to do nothing. Both share the one `<p-toast>` in the app shell.
 *
 * Kept deliberately thin: components decide *when* something is worth announcing;
 * this only decides how it looks and how long it lingers.
 */
@Injectable({ providedIn: 'root' })
export class NotificationService {
  readonly #messages = inject(MessageService);

  /** A completed action that changed something — the common case. */
  success(summary: string, detail?: string): void {
    this.#messages.add({ severity: 'success', summary, ...(detail ? { detail } : {}), life: 4000 });
  }

  /** A neutral fact worth surfacing — nothing failed, nothing changed. */
  info(summary: string, detail?: string): void {
    this.#messages.add({ severity: 'info', summary, ...(detail ? { detail } : {}), life: 4000 });
  }
}
