import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCardImports } from '@spartan-ng/helm/card';
import { HlmProgressImports } from '@spartan-ng/helm/progress';

import type { AppInfo } from '../../../shared/ipc/contract';
import { IpcCallError } from '../../../shared/ipc/errors';
import { AppErrorService } from '../../core/ipc/app-error.service';
import { IpcService } from '../../core/ipc/ipc.service';
import { TaskService } from '../../core/ipc/task.service';
import type { TaskRun } from '../../core/ipc/task.service';
import { LibraryPanel } from './library-panel/library-panel';

@Component({
  selector: 'app-welcome',
  imports: [
    HlmBadgeImports,
    HlmButtonImports,
    HlmCardImports,
    HlmProgressImports,
    LibraryPanel,
    NgIcon,
  ],
  templateUrl: './welcome.html',
  styleUrl: './welcome.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export default class Welcome {
  readonly #ipc = inject(IpcService);
  readonly #tasks = inject(TaskService);
  readonly #errors = inject(AppErrorService);

  readonly connected = this.#ipc.available;
  readonly info = signal<AppInfo | undefined>(undefined);
  readonly selfTest = signal<TaskRun | undefined>(undefined);

  constructor() {
    if (this.connected()) {
      void this.#loadInfo();
    }
  }

  /** Exercises the IPC round trip end to end: start → progress → complete/cancel. */
  runSelfTest(): void {
    const run = this.#tasks.start('diagnostics:selftest', { steps: 10, stepMs: 150 });
    // Signals carry the outcome; the rejection is expected on cancel.
    run.completion.catch(() => undefined);
    this.selfTest.set(run);
  }

  cancelSelfTest(): void {
    void this.selfTest()?.cancel();
  }

  async #loadInfo(): Promise<void> {
    try {
      const info = await this.#ipc.appInfo();
      this.info.set(info);
      this.#ipc.log('info', 'Renderer connected to the main process', { version: info.version });
    } catch (cause) {
      this.#errors.report(
        'Could not reach the desktop shell',
        cause instanceof IpcCallError
          ? cause.toIpcError()
          : { code: 'unknown', message: 'Unexpected failure.' },
      );
    }
  }
}
