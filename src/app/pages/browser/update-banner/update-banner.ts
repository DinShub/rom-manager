import { ChangeDetectionStrategy, Component, computed, inject, output } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';

import { UpdateService } from '../../../core/app/update.service';

/**
 * The header's update badge-button (§20.6, surface 1).
 *
 * Visible **only** when an update is available or ready, and never for a version
 * the user dismissed — the header is not a status console. Clicking opens the
 * About dialog on its update block (the parent owns the dialog, so this only
 * says "open"); the ✕ records `skippedVersion`, so this version stops asking and
 * a newer one still speaks up (§20.3).
 *
 * It sits outside the library-dependent part of the header on purpose: the
 * updater has to work on the welcome screen with no library open (§20.5).
 */
@Component({
  selector: 'app-update-banner',
  imports: [HlmButtonImports, NgIcon],
  templateUrl: './update-banner.html',
  styleUrl: './update-banner.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UpdateBanner {
  readonly update = inject(UpdateService);

  /** The user wants to see the update block — the parent opens About. */
  readonly open = output<void>();

  readonly label = computed(() => {
    if (this.update.ready()) {
      return 'Update ready — restart';
    }
    const version = this.update.version();
    return version === undefined ? 'An update is available' : `v${version} available`;
  });

  dismiss(): void {
    void this.update.dismiss();
  }
}
