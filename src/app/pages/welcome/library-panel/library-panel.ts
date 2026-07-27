import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmProgressImports } from '@spartan-ng/helm/progress';

import type { SystemEntry } from '../../../../shared/library/model';
import { fileNameOf } from '../../../../shared/library/paths';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';

/**
 * The library root picker, the index, and every rescan action (tasks 2.1, 2.2,
 * 2.9, 3.6–3.9).
 *
 * Deliberately thin: it renders `LibraryStore` signals and calls
 * `LibraryService` — no filesystem, no scan result held on the side. The real
 * three-pane browser (§4) replaces it in Phase 5; until then this is how the
 * index is inspected and a rescan is driven.
 */
@Component({
  selector: 'app-library-panel',
  imports: [HlmBadgeImports, HlmButtonImports, HlmProgressImports, NgIcon],
  templateUrl: './library-panel.html',
  styleUrl: './library-panel.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LibraryPanel {
  readonly library = inject(LibraryService);
  readonly store = inject(LibraryStore);

  /** Last folder of a path, as a friendlier label than the whole thing. */
  readonly rootLabel = computed(() => {
    const path = this.library.libraryRoot();
    return path === undefined ? undefined : fileNameOf(path);
  });

  readonly created = computed(() => {
    const directories = this.library.root()?.createdDirectories ?? [];
    return directories.map(fileNameOf);
  });

  /** When the index was built, in the reader's own locale. */
  readonly scannedAt = computed(() => {
    const stamp = this.store.scannedAt();
    return stamp === undefined ? undefined : new Date(stamp).toLocaleString();
  });

  constructor() {
    void this.library.load();
  }

  formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
  }

  selectSystem(system: SystemEntry): void {
    this.store.selectSystem(this.store.selectedSystemKey() === system.key ? undefined : system.key);
  }
}
