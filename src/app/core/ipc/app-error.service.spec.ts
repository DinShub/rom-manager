import { TestBed } from '@angular/core/testing';
import { toast } from '@spartan-ng/brain/sonner';

import type { IpcError } from '../../../shared/ipc/errors';
import { AppErrorService } from './app-error.service';
import { IpcService } from './ipc.service';

/**
 * What the user is actually shown when something fails.
 *
 * S4 changed this from passing `cause.message` through verbatim — which put
 * `ENOENT: no such file or directory, open 'D:\Emulators Stuff\Roms\gba\Golden
 * Sun.gba'` in a toast — to a sentence. That wiring is one line and is exactly
 * the sort of thing a later refactor un-does silently, because nothing else in
 * the app reads the string.
 */
describe('AppErrorService', () => {
  let service: AppErrorService;
  let shown: { level: string; title: string; description?: string }[];

  beforeEach(() => {
    shown = [];
    for (const level of ['error', 'warning', 'info', 'success'] as const) {
      vi.spyOn(toast, level).mockImplementation(((
        title: string,
        options?: { description?: string },
      ) => {
        shown.push({
          level,
          title,
          ...(options?.description === undefined ? {} : { description: options.description }),
        });
        return 0;
      }) as never);
    }

    TestBed.configureTestingModule({
      providers: [
        {
          provide: IpcService,
          useValue: { available: () => false, listen: () => undefined, log: () => undefined },
        },
      ],
    });
    service = TestBed.inject(AppErrorService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ipcError = (over: Partial<IpcError> = {}): IpcError => ({
    code: 'io',
    message:
      "ENOENT: no such file or directory, open 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba'",
    ...over,
  });

  it('turns a raw errno into a sentence, and shortens the path', () => {
    service.report('Could not open that game', ipcError());

    expect(shown).toHaveLength(1);
    expect(shown[0]?.description).toBe('…\\gba\\Golden Sun.gba is no longer there.');
    // The things that must not survive into the UI.
    expect(shown[0]?.description).not.toContain('ENOENT');
    expect(shown[0]?.description).not.toContain('Emulators Stuff');
  });

  it('drops the code prefix, which was a label in front of a sentence', () => {
    service.report(
      'Could not write',
      ipcError({ code: 'io', message: 'EBUSY: resource busy or locked' }),
    );
    expect(shown[0]?.description).toBe('That file is open in another program.');
    expect(shown[0]?.description).not.toContain('File system error');
  });

  it('keeps a sentence the app wrote itself exactly as written', () => {
    const written = 'Advance Wars (USA) already exists in gba. Turn on “Overwrite” to replace it.';
    service.report('Import skipped', ipcError({ code: 'invalid-request', message: written }));
    expect(shown[0]?.description).toBe(written);
  });

  it('still explains the one code that is not about a file', () => {
    service.report('Not available', ipcError({ code: 'unavailable', message: 'whatever' }));
    expect(shown[0]?.description).toBe('This action requires the desktop app.');
  });

  it('distinguishes a fatal notice from a recoverable one', () => {
    service.show({ error: ipcError(), source: 'uncaughtException', fatal: true });
    service.show({ error: ipcError(), source: 'task:library:scan', fatal: false });

    expect(shown[0]?.level).toBe('error');
    expect(shown[0]?.title).toBe('Something went wrong');
    expect(shown[1]?.level).toBe('warning');
    expect(shown[1]?.title).toBe('Action failed');
  });

  it('reports a renderer-side failure as an error, under its own summary', () => {
    service.report('Could not save that name', ipcError());
    expect(shown[0]?.level).toBe('error');
    expect(shown[0]?.title).toBe('Could not save that name');
  });
});
