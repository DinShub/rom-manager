import { Injectable, inject } from '@angular/core';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { IndexedGame } from '../../../shared/library/library-index';
import type { MediaType } from '../../../shared/library/media';
import { mediaFileUrl, mediaThumbnailUrl } from '../../../shared/media/media-url';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';

/**
 * Turns an indexed media path into something an `<img>` can load (tasks 5.5,
 * 5.6, 5.12, 5.13).
 *
 * Every URL is built here so the rest of the UI never has to know that the
 * renderer cannot open a file. Outside Electron there is no protocol handler,
 * so this returns nothing and the components fall back to their placeholders —
 * the layout is identical either way, which is what makes the grid testable in
 * a plain browser.
 */
@Injectable({ providedIn: 'root' })
export class MediaService {
  readonly #ipc = inject(IpcService);
  readonly #errors = inject(AppErrorService);

  readonly available = this.#ipc.available;

  /** A downscaled copy for a grid tile, served from the on-disk cache (5.6). */
  thumbnail(game: IndexedGame, type: MediaType, size: number): string | undefined {
    const path = game.media[type];
    // The media's mtime versions the URL, so replacing artwork (6.5) refreshes
    // the tile instead of leaving the browser showing the previous file.
    return path === undefined || !this.available()
      ? undefined
      : mediaThumbnailUrl(path, size, game.mediaMtimeMs[type]);
  }

  /** The file itself — the details pane's large artwork, video and manuals. */
  file(path: string | undefined, version?: number): string | undefined {
    return path === undefined || !this.available() ? undefined : mediaFileUrl(path, version);
  }

  /** Hands a PDF manual to the system's viewer (§4.3, task 5.13). */
  async openExternally(path: string): Promise<boolean> {
    try {
      const { opened, error } = await this.#ipc.invoke('media:open-external', { path });
      if (!opened) {
        this.#errors.report('Could not open that file', {
          code: 'unknown',
          message: error ?? 'The system had no application for it.',
        });
      }
      return opened;
    } catch (cause) {
      this.#errors.report(
        'Could not open that file',
        cause instanceof IpcCallError
          ? cause.toIpcError()
          : { code: 'unknown', message: 'Unexpected failure.' },
      );
      return false;
    }
  }
}
