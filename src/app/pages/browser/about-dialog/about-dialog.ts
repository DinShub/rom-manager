import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmProgressImports } from '@spartan-ng/helm/progress';

import type { PortableMode } from '../../../../shared/app/portable';
import type { AppInfo } from '../../../../shared/ipc/contract';
import { UpdateService } from '../../../core/app/update.service';
import { IpcService } from '../../../core/ipc/ipc.service';

/**
 * The About dialog (task 10.5, extended by §20.6).
 *
 * A small, self-contained window onto what `app:info` already reports — the
 * version the user is running and the Electron/OS it is running on, plus the two
 * paths worth knowing when something goes wrong: where the app keeps its data and
 * where it writes its log. It renders no trigger of its own; the header brand
 * opens it via a template reference, so it costs nothing when unopened.
 *
 * Beneath that sits the update block (§20.6, surface 2): the shared state
 * sentence, the **one** button that state affords, a progress bar while
 * downloading, and a link that opens the release page in the user's browser —
 * release-note HTML is never rendered in-app.
 */
@Component({
  selector: 'app-about-dialog',
  imports: [HlmButtonImports, HlmDialogImports, HlmProgressImports, NgIcon],
  templateUrl: './about-dialog.html',
  styleUrl: './about-dialog.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AboutDialog {
  readonly #ipc = inject(IpcService);
  readonly update = inject(UpdateService);

  readonly open = signal(false);
  readonly info = signal<AppInfo | undefined>(undefined);

  /** Which single action this state affords (§20.6) — never more than one. */
  readonly action = computed<'check' | 'download' | 'install' | undefined>(() => {
    if (this.update.notifyOnly() || this.update.hidden()) {
      return undefined;
    }
    switch (this.update.state().status) {
      case 'available':
        return 'download';
      case 'ready':
        return 'install';
      case 'checking':
      case 'downloading':
        return undefined;
      default:
        return 'check';
    }
  });

  readonly actionLabel = computed(() => {
    switch (this.action()) {
      case 'download':
        return 'Download';
      case 'install':
        return 'Restart now';
      case 'check':
        return 'Check now';
      default:
        return '';
    }
  });

  readonly downloading = computed(() => this.update.state().status === 'downloading');
  /** The release page is worth offering once there is a release to point at. */
  readonly showReleaseLink = computed(
    () => this.update.available() || this.update.ready() || this.update.notifyOnly(),
  );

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

  /** Runs whichever single action the current state affords. */
  runAction(): void {
    switch (this.action()) {
      case 'download':
        void this.update.download();
        return;
      case 'install':
        void this.update.install();
        return;
      case 'check':
        void this.update.check();
        return;
      default:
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
