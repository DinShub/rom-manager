import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
} from '@angular/core';
import { NgIcon } from '@ng-icons/core';

import type { IndexedGame } from '../../../../../shared/library/library-index';
import type { TileMediaType } from '../../../../../shared/library/media';
import { displayNameOf } from '../../../../core/library/game-view';
import { MediaService } from '../../../../core/media/media.service';

/**
 * One tile in the grid (task 5.5).
 *
 * The art is a thumbnail rather than the file itself: a console's worth of
 * 600 px covers is tens of megabytes to decode, and the tile is 150 px wide
 * (task 5.6). A game with no art of the chosen type gets a placeholder that is
 * deliberately *not* tile-shaped artwork — §4.2 asks for the gaps to be obvious
 * at a glance, and a neutral grey rectangle would blend into a wall of covers.
 */
@Component({
  selector: 'app-game-card',
  imports: [NgIcon],
  templateUrl: './game-card.html',
  styleUrl: './game-card.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'game-card-host',
    '[class.game-card-host--selected]': 'selected()',
    '[class.game-card-host--focused]': 'focused()',
  },
})
export class GameCard {
  readonly #media = inject(MediaService);

  readonly game = input.required<IndexedGame>();
  readonly artType = input.required<TileMediaType>();
  readonly thumbnailSize = input(320);
  readonly selected = input(false);
  readonly focused = input(false);
  readonly stale = input(false);

  readonly title = computed(() => displayNameOf(this.game()));
  readonly artUrl = computed(() =>
    this.#media.thumbnail(this.game(), this.artType(), this.thumbnailSize()),
  );

  /**
   * A file the index knows about can still be gone, or be a `.png` that is not
   * one. Either way the tile falls back to the placeholder — and the flag
   * resets whenever the URL changes, so switching art type re-tries.
   */
  readonly broken = linkedSignal<string | undefined, boolean>({
    source: this.artUrl,
    computation: () => false,
  });

  readonly favorite = computed(() => this.game().metadata.favorite === true);
  readonly hidden = computed(() => this.game().metadata.hidden === true);
}
