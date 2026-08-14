import { Injectable } from '@angular/core';
import { toast } from '@spartan-ng/brain/sonner';

/**
 * Success and information toasts (task 10.4).
 *
 * The error boundary (`AppErrorService`) already turns a *failure* into a toast;
 * this is its counterpart for the things that went *right* — a save, a scrape, a
 * cleanup — so an action that changes the library on disk can say so, rather than
 * appearing to do nothing. Both surface through the one `<hlm-toaster>` (Sonner)
 * in the app shell.
 *
 * Kept deliberately thin: components decide *when* something is worth announcing;
 * this only decides how it looks and how long it lingers.
 */
@Injectable({ providedIn: 'root' })
export class NotificationService {
  /** A completed action that changed something — the common case. */
  success(summary: string, detail?: string): void {
    toast.success(summary, { ...(detail ? { description: detail } : {}), duration: 4000 });
  }

  /** A neutral fact worth surfacing — nothing failed, nothing changed. */
  info(summary: string, detail?: string): void {
    toast.info(summary, { ...(detail ? { description: detail } : {}), duration: 4000 });
  }

  /**
   * An action that did not do what was asked, without being an *error*.
   *
   * The distinction this exists for: an operation can come back
   * `{ ok: false, message }` — pairing declined, a folder that could not be
   * adopted — which is a refusal the app understood and can explain, not an
   * exception. Those were being announced with {@link info}, and Sonner renders
   * info and success identically, so "paired with the handheld" and "pairing
   * did not complete" arrived looking like the same kind of news.
   *
   * Warning rather than error because nothing is broken and there is no stack
   * to report; it lingers longer than a success, because a failure is read more
   * carefully than a confirmation.
   */
  failure(summary: string, detail?: string): void {
    toast.warning(summary, { ...(detail ? { description: detail } : {}), duration: 8000 });
  }
}
