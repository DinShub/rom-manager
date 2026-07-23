import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { ToastModule } from 'primeng/toast';

import { AppErrorService } from './core/ipc/app-error.service';

@Component({
  selector: 'app-root',
  imports: [ConfirmDialogModule, RouterOutlet, ToastModule],
  templateUrl: './app.html',
  styleUrl: './app.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  constructor() {
    // Main-process failures surface as toasts from the moment the shell exists.
    inject(AppErrorService).start();
  }
}
