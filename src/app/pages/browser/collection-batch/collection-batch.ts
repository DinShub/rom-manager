import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';

import { CollectionsService } from '../../../core/library/collections.service';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';

/**
 * Collections over the current selection (§22.7, task 25.2).
 *
 * The batch half of the feature: pick a collection (or type a new one) and add
 * or remove **every selected game at once**, through the existing
 * `library:write-metadata-batch` seam (§8.6) — so a whole-library pass is one
 * index patch, not one per game.
 *
 * Self-contained like its siblings in the toolbar: it renders its own trigger,
 * and shows nothing at all until games are selected, because a batch action
 * with no selection is a button that can only disappoint.
 */
@Component({
  selector: 'app-collection-batch',
  imports: [HlmBadgeImports, HlmButtonImports, HlmDialogImports, NgIcon],
  templateUrl: './collection-batch.html',
  styleUrl: './collection-batch.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CollectionBatch {
  readonly #collections = inject(CollectionsService);
  readonly #store = inject(LibraryStore);
  /** Editing goes over IPC, so it needs the desktop app. */
  readonly available = inject(MediaService).available;

  readonly open = signal(false);
  readonly busy = signal(false);
  readonly draft = signal('');

  readonly selection = this.#store.selectedGames;
  readonly selectionCount = this.#store.selectionCount;
  readonly collections = this.#collections.all;

  /** How many of the selected games are already in each collection. */
  readonly membership = computed(() => {
    const games = this.selection();
    return this.collections().map((collection) => ({
      collection,
      inSet: games.filter((game) => this.#collections.contains(game, collection.name)).length,
    }));
  });

  readonly canCreate = computed(() => {
    const name = this.draft().trim();
    return (
      name !== '' &&
      !this.collections().some((entry) => entry.name.toLowerCase() === name.toLowerCase())
    );
  });

  show(): void {
    this.draft.set('');
    this.open.set(true);
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
    }
  }

  async add(name: string): Promise<void> {
    await this.#run(() => this.#collections.add(this.selection(), name));
  }

  async remove(name: string): Promise<void> {
    await this.#run(() => this.#collections.remove(this.selection(), name));
  }

  /** Creates a collection from the typed name and puts the selection in it. */
  async create(): Promise<void> {
    const name = this.draft().trim();
    if (name === '') {
      return;
    }
    this.draft.set('');
    await this.add(name);
  }

  setDraft(value: string): void {
    this.draft.set(value);
  }

  async #run(action: () => Promise<number>): Promise<void> {
    if (this.busy()) {
      return;
    }
    this.busy.set(true);
    try {
      await action();
    } finally {
      this.busy.set(false);
    }
  }
}
