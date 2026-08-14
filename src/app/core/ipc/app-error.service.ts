import { Injectable, inject } from '@angular/core';
import { toast } from '@spartan-ng/brain/sonner';

import type { AppErrorNotice } from '../../../shared/ipc/contract';
import { humaniseErrorMessage } from '../../../shared/ipc/error-message';
import type { IpcError } from '../../../shared/ipc/errors';
import { IpcService } from './ipc.service';

/**
 * Error boundary (§1.8): a main-process failure becomes a visible toast. The
 * app must never sit there dead and silent because something died out of view.
 * Surfaces through the shared `<hlm-toaster>` (Sonner) in the app shell.
 */
@Injectable({ providedIn: 'root' })
export class AppErrorService {
  readonly #ipc = inject(IpcService);
  #started = false;

  /** Called once from the app shell. */
  start(): void {
    if (this.#started || !this.#ipc.available()) {
      return;
    }
    this.#started = true;
    this.#ipc.listen('app:error', (notice) => this.show(notice));
  }

  show(notice: AppErrorNotice): void {
    // A fatal error lingers until dismissed (sticky → duration: Infinity); a
    // recoverable one clears after 8s, as before.
    const opts = { description: describe(notice.error), duration: notice.fatal ? Infinity : 8_000 };
    if (notice.fatal) {
      toast.error('Something went wrong', opts);
    } else {
      toast.warning('Action failed', opts);
    }
  }

  /** Reports a renderer-side failure through the same surface. */
  report(summary: string, error: IpcError): void {
    toast.error(summary, { description: describe(error), duration: 8_000 });
    this.#ipc.log('error', summary, error);
  }
}

/**
 * The description under a toast's title.
 *
 * `error.message` used to go through verbatim, which meant a user hitting a
 * missing file read `File system error — ENOENT: no such file or directory,
 * open 'D:\Emulators Stuff\Roms\gba\Golden Sun.gba'`. The intent not to do that
 * was already written down — on `IpcError.details`, the field that is never
 * displayed — so this applies it to the one that is.
 *
 * The `code` prefixes are gone with it. `humaniseErrorMessage` already says
 * *what* happened in words; "File system error — That file is open in another
 * program" is a label in front of a sentence that did not need one.
 */
function describe(error: IpcError): string {
  if (error.code === 'unavailable') {
    return 'This action requires the desktop app.';
  }
  return humaniseErrorMessage(error.message);
}
