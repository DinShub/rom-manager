import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmAlertDialogImports } from '@spartan-ng/helm/alert-dialog';

import { ConfirmService } from './confirm.service';

/**
 * The single app-level Alert Dialog that `ConfirmService` drives (§6.2). Lives
 * once in the app shell; its open state and copy come from the service, and its
 * two buttons settle the pending promise.
 */
@Component({
  selector: 'app-confirm-host',
  imports: [HlmAlertDialogImports, NgIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hlm-alert-dialog [state]="confirm.state()" (closed)="confirm.cancel()">
      @let o = confirm.options();
      @if (o) {
        <hlm-alert-dialog-content *hlmAlertDialogPortal class="!max-w-md">
          <hlm-alert-dialog-header>
            <h3 hlmAlertDialogTitle class="flex items-center gap-2">
              <ng-icon
                [name]="o.danger ? 'lucideTriangleAlert' : 'lucideCircleHelp'"
                [class]="o.danger ? 'text-destructive' : 'text-muted-foreground'"
              />
              {{ o.header }}
            </h3>
            <p hlmAlertDialogDescription>{{ o.message }}</p>
          </hlm-alert-dialog-header>
          <hlm-alert-dialog-footer>
            <button hlmAlertDialogCancel (click)="confirm.cancel()">{{ o.rejectLabel }}</button>
            <button
              hlmAlertDialogAction
              [variant]="o.danger ? 'destructive' : 'default'"
              (click)="confirm.accept()"
            >
              {{ o.acceptLabel }}
            </button>
          </hlm-alert-dialog-footer>
        </hlm-alert-dialog-content>
      }
    </hlm-alert-dialog>
  `,
})
export class ConfirmHost {
  protected readonly confirm = inject(ConfirmService);
}
