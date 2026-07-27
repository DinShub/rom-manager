import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmPopoverImports } from '@spartan-ng/helm/popover';
import { HlmProgressImports } from '@spartan-ng/helm/progress';

import { taskKindLabel } from '../../../../shared/ipc/tasks';
import type { TaskKind } from '../../../../shared/ipc/tasks';
import { TaskService } from '../../../core/ipc/task.service';
import type { TaskRun } from '../../../core/ipc/task.service';

/**
 * The global task/progress surface (task 10.3).
 *
 * Long-running work — scan, hash, scrape, export — already runs out of process
 * as cancellable tasks (§10). This gives every one of them a home in the header:
 * a spinner while anything is running, and a popover that lists each task with
 * its live progress and a cancel button. It reads `TaskService.active`, which is
 * every run this window started and has not yet seen finish, so a scrape started
 * from one dialog and an export from another both appear here together.
 */
@Component({
  selector: 'app-global-tasks',
  imports: [HlmButtonImports, HlmPopoverImports, HlmProgressImports, NgIcon],
  templateUrl: './global-tasks.html',
  styleUrl: './global-tasks.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GlobalTasks {
  readonly #tasks = inject(TaskService);

  readonly active = this.#tasks.active;
  readonly count = computed(() => this.active().length);
  /** Only badge a genuine queue; a lone task is told by the spinner alone. */
  readonly badge = computed(() => (this.count() > 1 ? String(this.count()) : undefined));

  labelFor(kind: TaskKind | undefined): string {
    return kind === undefined ? 'Working…' : taskKindLabel(kind);
  }

  cancel(run: TaskRun): void {
    void run.cancel();
  }
}
