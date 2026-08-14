import { TestBed } from '@angular/core/testing';

import { IpcCallError } from '../../../shared/ipc/errors';
import type { IndexedGame } from '../../../shared/library/library-index';
import { parseMediaUrl } from '../../../shared/media/media-url';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { MediaService } from './media.service';

/**
 * Turning an indexed media path into something an `<img>` can load (tasks 5.5,
 * 5.6, 5.12, 5.13).
 *
 * Sixty lines, and every one of them is a boundary the rest of the UI is built
 * on not knowing about:
 *
 * **Outside Electron there is no protocol handler**, so this must return
 * `undefined` and let the components fall back to their placeholders. Returning
 * a `rom-media://` URL in a plain browser tab produces a broken image in every
 * tile — and it is exactly what makes the grid untestable outside the shell.
 *
 * **The mtime versions the URL.** Replacing artwork (6.5) leaves the path — and
 * therefore the URL — unchanged, so without the version the browser keeps
 * serving the bytes it already cached and the user sees their old cover after a
 * successful replace. Nothing errors; the tile is simply wrong.
 *
 * **`media:open-external` fails two different ways.** It can throw, and it can
 * answer `{opened: false}` — a PDF with no viewer registered. Both have to reach
 * the user, and the second is the one an `await` makes easy to drop.
 */

class FakeIpc {
  /**
   * Mutable behind a stable function, because `MediaService` captures
   * `available` once — `readonly available = this.#ipc.available` — exactly as
   * it captures the real service's signal.
   */
  isAvailable = true;
  readonly available = (): boolean => this.isAvailable;
  readonly calls: { channel: string; payload: any }[] = [];
  handlers: Record<string, (payload: any) => unknown> = {};

  invoke(channel: string, payload: unknown): Promise<unknown> {
    this.calls.push({ channel, payload });
    const handler = this.handlers[channel];
    if (handler === undefined) {
      return Promise.reject(new Error(`no fake for ${channel}`));
    }
    try {
      return Promise.resolve(handler(payload));
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  listen(): void {}
  log(): void {}
}

class FakeErrors {
  readonly reported: { summary: string; code: string; message: string }[] = [];
  report(summary: string, error: { code: string; message: string }): void {
    this.reported.push({ summary, code: error.code, message: error.message });
  }
}

const COVER = 'D:\\Emulators Stuff\\ES-DE\\downloaded_media\\gba\\covers\\Golden Sun.png';

const game = (over: Partial<IndexedGame> = {}): IndexedGame =>
  ({
    system: 'gba',
    basename: 'Golden Sun',
    romPath: 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba',
    romSize: 1024,
    extension: '.gba',
    romMtimeMs: 1,
    metadata: {},
    media: { covers: COVER },
    mediaMtimeMs: { covers: 1_700_000_000_000 },
    scrapeState: 'none',
    ...over,
  }) as unknown as IndexedGame;

describe('MediaService', () => {
  let ipc: FakeIpc;
  let errors: FakeErrors;
  let media: MediaService;

  beforeEach(() => {
    ipc = new FakeIpc();
    errors = new FakeErrors();

    TestBed.configureTestingModule({
      providers: [
        { provide: IpcService, useValue: ipc },
        { provide: AppErrorService, useValue: errors },
      ],
    });
    media = TestBed.inject(MediaService);
  });

  // ── The sandbox boundary ───────────────────────────────────────────────────

  describe('outside the desktop shell', () => {
    beforeEach(() => {
      ipc.isAvailable = false;
    });

    it('offers no URL at all, so the components use their placeholders', () => {
      expect(media.thumbnail(game(), 'covers', 256)).toBeUndefined();
      expect(media.file(COVER)).toBeUndefined();
      expect(media.available()).toBe(false);
    });

    it('is the same answer as a game with no artwork, so the layout cannot differ', () => {
      const nothing = media.thumbnail(game({ media: {} }), 'covers', 256);
      expect(media.thumbnail(game(), 'covers', 256)).toBe(nothing);
    });
  });

  describe('a game with no media of that type', () => {
    it('offers no URL rather than one pointing at nothing', () => {
      expect(media.thumbnail(game({ media: {} }), 'covers', 256)).toBeUndefined();
      expect(media.thumbnail(game(), 'marquees', 256)).toBeUndefined();
      expect(media.file(undefined)).toBeUndefined();
    });
  });

  // ── The URL itself ─────────────────────────────────────────────────────────

  describe('a thumbnail URL', () => {
    it('round-trips the path the index recorded, backslashes and all', () => {
      const url = media.thumbnail(game(), 'covers', 256);

      // The path is base64url-encoded precisely so a Windows path survives; the
      // main process parses it with this same module.
      expect(parseMediaUrl(url!)).toMatchObject({ kind: 'thumb', path: COVER, size: 256 });
    });

    it('carries the media’s mtime, so replacing artwork refreshes the tile (6.5)', () => {
      const before = media.thumbnail(game(), 'covers', 256);
      const after = media.thumbnail(
        game({ mediaMtimeMs: { covers: 1_800_000_000_000 } }),
        'covers',
        256,
      );

      // Same path, same size — only the version differs, and that is the whole
      // mechanism that stops the browser serving the previous file.
      expect(after).not.toBe(before);
      expect(parseMediaUrl(after!)?.version).toBe(1_800_000_000_000);
    });

    it('is stable for the same file at the same size', () => {
      expect(media.thumbnail(game(), 'covers', 256)).toBe(media.thumbnail(game(), 'covers', 256));
    });

    it('still builds a URL for media the index never stamped an mtime on', () => {
      const url = media.thumbnail(game({ mediaMtimeMs: {} }), 'covers', 256);

      expect(parseMediaUrl(url!)).toMatchObject({ kind: 'thumb', path: COVER });
      expect(parseMediaUrl(url!)?.version).toBeUndefined();
    });

    it('bounds a size nothing sensible could use', () => {
      // Below the floor is useless and above the ceiling is the original file;
      // an unbounded size is a cache entry per pixel.
      expect(parseMediaUrl(media.thumbnail(game(), 'covers', 1)!)?.size).toBe(16);
      expect(parseMediaUrl(media.thumbnail(game(), 'covers', 99_999)!)?.size).toBe(2048);
    });
  });

  describe('a file URL', () => {
    it('names the file itself rather than a thumbnail', () => {
      expect(parseMediaUrl(media.file(COVER)!)).toMatchObject({ kind: 'file', path: COVER });
    });

    it('takes a version when the caller has one', () => {
      expect(parseMediaUrl(media.file(COVER, 42)!)?.version).toBe(42);
    });
  });

  // ── Handing a manual to the system ─────────────────────────────────────────

  describe('opening a manual externally', () => {
    it('reports success without a toast', async () => {
      ipc.handlers['media:open-external'] = () => ({ opened: true });

      expect(await media.openExternally('D:\\manual.pdf')).toBe(true);
      expect(errors.reported).toHaveLength(0);
      expect(ipc.calls[0]?.payload).toEqual({ path: 'D:\\manual.pdf' });
    });

    it('surfaces a refusal that was not an exception', async () => {
      ipc.handlers['media:open-external'] = () => ({
        opened: false,
        error: 'No application is associated with .pdf',
      });

      expect(await media.openExternally('D:\\manual.pdf')).toBe(false);
      // `{opened: false}` resolves like a success; dropping it means the user
      // clicks and nothing at all happens.
      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not open that file',
        message: 'No application is associated with .pdf',
      });
    });

    it('explains a refusal that came with no reason', async () => {
      ipc.handlers['media:open-external'] = () => ({ opened: false });

      await media.openExternally('D:\\manual.pdf');

      expect(errors.reported[0]?.message).toBe('The system had no application for it.');
    });

    it('reports a call that threw', async () => {
      ipc.handlers['media:open-external'] = () => {
        throw new IpcCallError('media:open-external', { code: 'io', message: 'the file is gone' });
      };

      expect(await media.openExternally('D:\\manual.pdf')).toBe(false);
      expect(errors.reported[0]).toMatchObject({
        summary: 'Could not open that file',
        message: 'the file is gone',
      });
    });

    it('does not let a renderer-side throw reach the user verbatim', async () => {
      ipc.handlers['media:open-external'] = () => {
        throw new TypeError('Cannot read properties of undefined (reading “opened”)');
      };

      await media.openExternally('D:\\manual.pdf');

      expect(errors.reported[0]).toMatchObject({
        code: 'unknown',
        message: 'Unexpected failure.',
      });
    });
  });
});
