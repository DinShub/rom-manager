import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { ImportPlan } from '../../../../shared/library/import-plan';
import type { TaskRun } from '../../../core/ipc/task.service';
import { LibraryService } from '../../../core/library/library.service';
import { MediaService } from '../../../core/media/media.service';
import { NotificationService } from '../../../core/ui/notification.service';
import { AddGames } from './add-games';

/** An import the test never finishes. */
class FakeRun {
  readonly handle = signal(undefined) as TaskRun['handle'];
  readonly status = signal('running') as unknown as TaskRun['status'];
  readonly progress = signal(undefined) as TaskRun['progress'];
  readonly percent = signal(undefined) as unknown as TaskRun['percent'];
  readonly result = signal(undefined) as TaskRun['result'];
  readonly error = signal(undefined) as TaskRun['error'];
  readonly finished = signal(false);
  readonly completion = new Promise<unknown>(() => undefined);

  cancel(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

const plan = (sources: readonly string[]): ImportPlan =>
  ({
    items: sources.map((sourcePath) => ({ sourcePath, status: 'ready' })),
    summary: { ready: sources.length },
    systems: [],
  }) as unknown as ImportPlan;

/**
 * The Add games dialog while an import runs, and a preview that lands late
 * (review 2026-12, M33).
 *
 * A drop during an import added its files to the list, cleared the run (and
 * with it the progress and every guard against a second import), and
 * re-planned beside the import still writing. And a preview still on its way
 * when the form was cleared landed afterwards, refilling the emptied form with
 * Import enabled for files no longer listed.
 */
describe('AddGames (M33)', () => {
  let view: AddGames;
  let plans: { paths: readonly string[]; answer: (plan: ImportPlan | undefined) => void }[];

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const dropOf = (...names: string[]): DragEvent =>
    ({
      preventDefault: () => undefined,
      dataTransfer: { files: names.map((name) => ({ name })) },
    }) as unknown as DragEvent;

  beforeEach(() => {
    plans = [];
    const library = {
      pathForFile: (file: { name: string }) => `D:\\Downloads\\${file.name}`,
      planImport: (paths: readonly string[]) =>
        new Promise<ImportPlan | undefined>((answer) => plans.push({ paths, answer })),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: LibraryService, useValue: library },
        { provide: MediaService, useValue: { available: signal(true) } },
        { provide: NotificationService, useValue: { success: () => undefined } },
      ],
    });
    view = TestBed.runInInjectionContext(() => new AddGames());
    view.show();
  });

  function importRunning(): FakeRun {
    const run = new FakeRun();
    view.run.set(run as unknown as TaskRun);
    return run;
  }

  it('ignores a drop while an import runs', () => {
    const run = importRunning();

    view.onDrop(dropOf('Metroid Fusion (USA).gba'));

    expect(view.paths()).toEqual([]);
    expect(view.run()).toBe(run as unknown as TaskRun);
    expect(plans).toEqual([]);
  });

  it('shows the running import when reopened, rather than a blank form', () => {
    const run = importRunning();
    view.onVisible(false);

    view.show();

    expect(view.open()).toBe(true);
    expect(view.run()).toBe(run as unknown as TaskRun);
  });

  it('drops a preview that lands after Clear', async () => {
    view.onDrop(dropOf('Metroid Fusion (USA).gba'));
    expect(view.planning()).toBe(true);

    view.clear();
    plans[0]?.answer(plan(['D:\\Downloads\\Metroid Fusion (USA).gba']));
    await flush();

    expect(view.plan()).toBeUndefined();
    expect(view.canImport()).toBe(false);
    expect(view.planning()).toBe(false);
  });

  it('drops a preview that lands after the dialog was reopened fresh', async () => {
    view.onDrop(dropOf('Metroid Fusion (USA).gba'));
    view.onVisible(false);
    view.show();

    plans[0]?.answer(plan(['D:\\Downloads\\Metroid Fusion (USA).gba']));
    await flush();

    expect(view.plan()).toBeUndefined();
    expect(view.planning()).toBe(false);
  });

  it('still shows a preview that is current', async () => {
    view.onDrop(dropOf('Metroid Fusion (USA).gba'));
    plans[0]?.answer(plan(['D:\\Downloads\\Metroid Fusion (USA).gba']));
    await flush();

    expect(view.canImport()).toBe(true);
  });
});
