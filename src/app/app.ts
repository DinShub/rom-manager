import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { HlmToasterImports } from '@spartan-ng/helm/sonner';

import { ConfirmHost } from './core/ui/confirm-host';
import { AppErrorService } from './core/ipc/app-error.service';

@Component({
  selector: 'app-root',
  imports: [HlmToasterImports, ConfirmHost, RouterOutlet],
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
