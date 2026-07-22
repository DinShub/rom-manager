import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ButtonModule } from 'primeng/button';
import { TagModule } from 'primeng/tag';

import type { IndexedGame } from '../../../../shared/library/library-index';
import {
  displayNameOf,
  gameSubtitle,
  metadataRows,
  ratingStars,
  technicalRows,
} from '../../../core/library/game-details';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { mediaSlots, primarySlot } from '../../../core/media/media-slots';
import type { MediaSlot } from '../../../core/media/media-slots';

/**
 * The right pane (§4.3, tasks 5.12–5.15).
 *
 * Large artwork with a strip to move between everything the game has, the
 * metadata block, and the technical facts. Editing is Phase 6; the actions here
 * are the ones that do not touch disk — open the manual, and switch which media
 * fills the hero. What is missing is left blank rather than shown as an empty
 * field, so the pane is a picture of what the game *has*.
 */
@Component({
  selector: 'app-details-pane',
  imports: [ButtonModule, TagModule],
  templateUrl: './details-pane.html',
  styleUrl: './details-pane.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DetailsPane {
  readonly #store = inject(LibraryStore);
  readonly #media = inject(MediaService);

  readonly game = this.#store.selectedGame;

  readonly title = computed(() => {
    const game = this.game();
    return game === undefined ? undefined : displayNameOf(game);
  });
  readonly subtitle = computed(() => {
    const game = this.game();
    return game === undefined ? undefined : gameSubtitle(game);
  });
  readonly stars = computed(() => ratingStars(this.game()?.metadata.rating));
  readonly description = computed(() => {
    const desc = this.game()?.metadata.desc;
    return desc === undefined || desc.trim() === '' ? undefined : desc.trim();
  });
  readonly metadata = computed(() => {
    const game = this.game();
    return game === undefined ? [] : metadataRows(game);
  });
  readonly technical = computed(() => {
    const game = this.game();
    return game === undefined ? [] : technicalRows(game);
  });

  readonly slots = computed<MediaSlot[]>(() => {
    const game = this.game();
    return game === undefined ? [] : mediaSlots(game);
  });

  /** Which strip item fills the hero. Reset whenever the game changes. */
  readonly #activeType = signal<string | undefined>(undefined);
  readonly activeSlot = computed<MediaSlot | undefined>(() => {
    const slots = this.slots();
    const type = this.#activeType();
    return slots.find((slot) => slot.type === type) ?? primarySlot(slots);
  });

  readonly heroUrl = computed(() => this.#media.file(this.activeSlot()?.path));
  readonly mediaAvailable = this.#media.available;

  readonly favorite = computed(() => this.game()?.metadata.favorite === true);
  readonly hidden = computed(() => this.game()?.metadata.hidden === true);

  constructor() {
    // A different game means the last game's chosen strip item is meaningless.
    effect(() => {
      this.game();
      this.#activeType.set(undefined);
    });
  }

  thumbUrl(slot: MediaSlot): string | undefined {
    return this.#media.thumbnail(this.game()!, slot.type, 200);
  }

  showSlot(slot: MediaSlot): void {
    this.#activeType.set(slot.type);
  }

  isActive(slot: MediaSlot): boolean {
    return this.activeSlot()?.type === slot.type;
  }

  async openActive(): Promise<void> {
    const slot = this.activeSlot();
    if (slot !== undefined) {
      await this.#media.openExternally(slot.path);
    }
  }

  clearSelection(): void {
    this.#store.selectGame(undefined);
  }
}
