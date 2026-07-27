import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';

import type { PortableMode } from '../../../../shared/app/portable';
import type { AppInfo } from '../../../../shared/ipc/contract';
import { IpcService } from '../../../core/ipc/ipc.service';

/**
 * The About dialog (task 10.5).
 *
 * A small, self-contained window onto what `app:info` already reports — the
 * version the user is running and the Electron/OS it is running on, plus the two
 * paths worth knowing when something goes wrong: where the app keeps its data and
 * where it writes its log. It renders no trigger of its own; the header brand
 * opens it via a template reference, so it costs nothing when unopened.
 */
@Component({
  selector: 'app-about-dialog',
  imports: [HlmButtonImports, HlmDialogImports, NgIcon],
  templateUrl: './about-dialog.html',
  styleUrl: './about-dialog.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AboutDialog {
  readonly #ipc = inject(IpcService);

  readonly open = signal(false);
  readonly info = signal<AppInfo | undefined>(undefined);

  async show(): Promise<void> {
    this.open.set(true);
    if (this.info() === undefined && this.#ipc.available()) {
      try {
        this.info.set(await this.#ipc.appInfo());
      } catch {
        // The version block stays empty; the dialog is still a valid "about".
      }
    }
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
    }
  }

  /** How the app resolved where its data lives (§17.6, task 15.3). */
  portableLabel(mode: PortableMode): string {
    switch (mode) {
      case 'portable':
        return 'Portable — data beside the app';
      case 'portable-fallback':
        return 'Portable — fell back to %APPDATA%';
      case 'installed':
        return 'Installed';
    }
  }
}
