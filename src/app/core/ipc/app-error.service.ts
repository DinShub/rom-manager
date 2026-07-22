import { Injectable, inject } from '@angular/core';
import { MessageService } from 'primeng/api';

import type { AppErrorNotice } from '../../../shared/ipc/contract';
import type { IpcError } from '../../../shared/ipc/errors';
import { IpcService } from './ipc.service';

/**
 * Error boundary (§1.8): a main-process failure becomes a visible toast. The
 * app must never sit there dead and silent because something died out of view.
 */
@Injectable({ providedIn: 'root' })
export class AppErrorService {
  readonly #ipc = inject(IpcService);
  readonly #messages = inject(MessageService);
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
    this.#messages.add({
      severity: notice.fatal ? 'error' : 'warn',
      summary: notice.fatal ? 'Something went wrong' : 'Action failed',
      detail: describe(notice.error),
      life: notice.fatal ? 15_000 : 8_000,
      sticky: notice.fatal,
    });
  }

  /** Reports a renderer-side failure through the same surface. */
  report(summary: string, error: IpcError): void {
    this.#messages.add({
      severity: 'error',
      summary,
      detail: describe(error),
      life: 8_000,
    });
    this.#ipc.log('error', summary, error);
  }
}

function describe(error: IpcError): string {
  switch (error.code) {
    case 'unavailable':
      return 'This action requires the desktop app.';
    case 'not-found':
      return `Not found — ${error.message}`;
    case 'io':
      return `File system error — ${error.message}`;
    default:
      return error.message;
  }
}
