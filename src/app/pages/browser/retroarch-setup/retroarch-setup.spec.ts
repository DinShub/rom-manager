import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { TaskRun } from '../../../core/ipc/task.service';
import { LibraryService } from '../../../core/library/library.service';
import { LaunchService } from '../../../core/play/launch.service';
import { NotificationService } from '../../../core/ui/notification.service';
import { RetroArchSetup } from './retroarch-setup';

/** A core install the test finishes when it chooses. */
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

/**
 * Reopening the RetroArch cores dialog during an install (review 2026-12, M35).
 *
 * *Check cores* and *Use an existing install…* each reset the dialog, and the
 * reset dropped the running install with everything else — so **Download** was
 * enabled again, and a second install could write the same cores folder at the
 * same time as the first.
 */
describe('RetroArchSetup — an install still running (M35)', () => {
  let setup: RetroArchSetup;
  let audits: number;
  let picks: number;

  beforeEach(() => {
    audits = 0;
    picks = 0;
    const launch = {
      auditCores: async () => {
        audits++;
        return undefined;
      },
      probeRetroArch: async () => {
        picks++;
        return undefined;
      },
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: LaunchService, useValue: launch },
        { provide: LibraryService, useValue: {} },
        { provide: NotificationService, useValue: { success: () => undefined } },
      ],
    });
    setup = TestBed.runInInjectionContext(() => new RetroArchSetup());
  });

  function installRunning(): FakeRun {
    const run = new FakeRun();
    setup.run.set(run as unknown as TaskRun);
    return run;
  }

  it('reattaches to the install when Check cores is used again', async () => {
    const run = installRunning();
    setup.onVisible(false);

    await setup.showAudit();

    expect(setup.open()).toBe(true);
    expect(setup.run()).toBe(run as unknown as TaskRun);
    expect(setup.running()).toBe(true);
    // No fresh audit underneath the install it would have replaced.
    expect(audits).toBe(0);
  });

  it('reattaches when the exe picker is opened again', async () => {
    installRunning();

    await setup.showPicker();

    expect(setup.running()).toBe(true);
    expect(picks).toBe(0);
  });

  it('starts fresh once the install has finished', async () => {
    const run = installRunning();
    run.finished.set(true);

    await setup.showAudit();

    expect(setup.run()).toBeUndefined();
    expect(audits).toBe(1);
  });
});
