import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDropdownMenuImports } from '@spartan-ng/helm/dropdown-menu';
import { HlmSelectImports } from '@spartan-ng/helm/select';

import { gameKey } from '../../../../shared/library/library-index';
import { MEDIA_TYPES, isMediaType } from '../../../../shared/library/media';
import type { MediaType } from '../../../../shared/library/media';
import type { GameMetadata } from '../../../../shared/library/model';
import { normalizeGameName } from '../../../../shared/library/normalize-name';
import { extensionOf, fileNameOf } from '../../../../shared/library/paths';
import {
  displayNameOf,
  formatReleaseDate,
  gameSubtitle,
  ratingStars,
  technicalRows,
} from '../../../core/library/game-details';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { ConfirmService } from '../../../core/ui/confirm.service';
import {
  EDITABLE_METADATA_FIELDS,
  applyEdit,
  editableValueOf,
  ratingForStar,
  toggleFlag,
} from '../../../core/library/metadata-edit';
import type { EditableField, EditableValue, FlagField } from '../../../core/library/metadata-edit';
import { CollectionsService } from '../../../core/library/collections.service';
import { applyMetadataPatch, isEmptyPatch, undoPatch } from '../../../core/library/metadata-patch';
import type { MetadataPatch } from '../../../core/library/metadata-patch';
import { MediaService } from '../../../core/media/media.service';
import { mediaLabel, mediaSlots, primarySlot } from '../../../core/media/media-slots';
import type { MediaSlot } from '../../../core/media/media-slots';
import { NotificationService } from '../../../core/ui/notification.service';
import { SyncService } from '../../../core/sync/sync.service';
import { EditableField as EditableFieldComponent } from './editable-field/editable-field';
import { PlayGame } from './play-game/play-game';
import { RomManage } from './rom-manage/rom-manage';
import { ScrapeGame } from './scrape-game/scrape-game';

/**
 * The right pane (§4.3, tasks 5.12–5.15 and Phase 6).
 *
 * Phase 5 made this a picture of what a game *has*; Phase 6 makes it the place
 * that changes it. Every field edits in place (6.1) with the validation proven
 * in `metadata-edit.ts` (6.2); the flags toggle (6.3); and the active artwork
 * can be replaced from a local file (6.5) or deleted (6.6). The two kinds of
 * change get the two affordances §8 asks for: a metadata edit is reversible, so
 * it offers an **Undo**; an artwork change touches disk irreversibly, so it asks
 * to **confirm** first (6.7). Everything that decides *what* a value becomes is a
 * pure function; this component only decides *when* to call it and how to draw it.
 */
@Component({
  selector: 'app-details-pane',
  imports: [
    EditableFieldComponent,
    FormsModule,
    HlmBadgeImports,
    HlmButtonImports,
    HlmDropdownMenuImports,
    HlmSelectImports,
    NgIcon,
    PlayGame,
    RomManage,
    ScrapeGame,
  ],
  templateUrl: './details-pane.html',
  styleUrl: './details-pane.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DetailsPane {
  readonly #store = inject(LibraryStore);
  readonly #collections = inject(CollectionsService);
  readonly #media = inject(MediaService);
  readonly #library = inject(LibraryService);
  readonly #confirmService = inject(ConfirmService);
  readonly #notify = inject(NotificationService);
  readonly #sync = inject(SyncService);

  readonly game = this.#store.selectedGame;
  /** Editing and artwork writes both go over IPC, so both need the desktop app. */
  readonly writable = this.#media.available;

  /** The inline name editor, so Normalize can seed its draft (§8.6, task 17.4). */
  readonly nameField = viewChild<EditableFieldComponent>('nameField');
  /** The ROM-operations component; its dialogs are driven by the header Manage menu. */
  readonly romManage = viewChild(RomManage);

  /** Description can be collapsed out of the way; the preference persists per game. */
  readonly descCollapsed = signal(false);

  // The header "Manage" menu (§8.4: rename/move/reveal/delete) is now a declarative
  // Spartan dropdown in the template — each row drives the matching dialog on
  // `romManage`, which still owns the operations and their confirmations. Move is
  // disabled in the template when there is nowhere to move to.

  readonly title = computed(() => {
    const game = this.game();
    return game === undefined ? undefined : displayNameOf(game);
  });
  readonly nameValue = computed(() => {
    const game = this.game();
    return game === undefined ? '' : editableValueOf(game.metadata, 'name');
  });
  readonly descValue = computed(() => this.game()?.metadata.desc ?? '');
  readonly subtitle = computed(() => {
    const game = this.game();
    return game === undefined ? undefined : gameSubtitle(game);
  });
  readonly stars = computed(() => ratingStars(this.game()?.metadata.rating));
  /** Show the star row when there is a rating, or when one can be added. */
  readonly showRating = computed(() => this.writable() || this.stars() !== undefined);

  readonly technical = computed(() => {
    const game = this.game();
    return game === undefined ? [] : technicalRows(game);
  });

  /**
   * Every editable Details field with the value to seed its editor and the
   * pretty rendering to show. A field with no value is still listed when the
   * app can write, so it can be filled in; read-only, empties are hidden.
   */
  readonly metadataFields = computed(() => {
    const game = this.game();
    if (game === undefined) {
      return [];
    }
    return EDITABLE_METADATA_FIELDS.map((descriptor) => {
      const value = editableValueOf(game.metadata, descriptor.field);
      const display =
        descriptor.field === 'releasedate'
          ? (formatReleaseDate(game.metadata.releasedate) ?? '')
          : '';
      return { descriptor, value, display, hasValue: value.trim() !== '' };
    });
  });

  /** `playcount` / `lastplayed`, read-only — Phase 1 never plays anything (§8.2). */
  readonly playInfo = computed(() => {
    const metadata = this.game()?.metadata;
    if (metadata === undefined) {
      return [];
    }
    const rows: { label: string; value: string }[] = [];
    if (typeof metadata.playcount === 'number' && metadata.playcount > 0) {
      rows.push({ label: 'Play count', value: String(metadata.playcount) });
    }
    if (metadata.lastplayed !== undefined && metadata.lastplayed !== '') {
      rows.push({
        label: 'Last played',
        value: formatReleaseDate(metadata.lastplayed) ?? metadata.lastplayed,
      });
    }
    // §23.9: what the shared saves folder holds for this game, joined by ROM
    // basename. Absent — not "0 saves" — for a game that has never been played,
    // and absent entirely until the saves folder has been scanned once.
    const romPath = this.game()?.romPath;
    const saves = romPath === undefined ? undefined : this.#sync.savesLineFor(romPath);
    if (saves !== undefined) {
      rows.push({ label: 'Saves', value: saves });
    }
    return rows;
  });

  readonly slots = computed<MediaSlot[]>(() => {
    const game = this.game();
    return game === undefined ? [] : mediaSlots(game);
  });

  /** Media types the game does not have yet — the "Add artwork" options (6.5). */
  readonly addableTypes = computed(() => {
    const game = this.game();
    if (game === undefined) {
      return [];
    }
    return MEDIA_TYPES.filter((type) => game.media[type] === undefined).map((type) => ({
      label: mediaLabel(type),
      value: type,
    }));
  });

  /** Which strip item fills the hero. Reset only when the *game* changes. */
  readonly #activeType = signal<string | undefined>(undefined);
  readonly activeSlot = computed<MediaSlot | undefined>(() => {
    const slots = this.slots();
    const type = this.#activeType();
    return slots.find((slot) => slot.type === type) ?? primarySlot(slots);
  });

  readonly heroUrl = computed(() => {
    const slot = this.activeSlot();
    const game = this.game();
    return slot === undefined || game === undefined
      ? undefined
      : this.#media.file(slot.path, game.mediaMtimeMs[slot.type]);
  });

  readonly favorite = computed(() => this.game()?.metadata.favorite === true);
  readonly hidden = computed(() => this.game()?.metadata.hidden === true);
  readonly kidgame = computed(() => this.game()?.metadata.kidgame === true);

  /**
   * The last edit, as the patch that takes it back, offered for one-click undo
   * (6.7). A patch rather than the metadata as it was: restoring a snapshot
   * would also undo every collection, scrape and play count since (M2).
   */
  readonly #lastEdit = signal<{ key: string; undo: MetadataPatch } | undefined>(undefined);
  readonly #selectedKey = computed(() => {
    const game = this.game();
    return game === undefined ? undefined : gameKey(game);
  });
  /**
   * The selected game's identity, handed to each inline editor.
   *
   * They used to abandon a half-typed edit by watching their own `value` input,
   * which fails in the case that matters: two games whose field happens to hold
   * the same text — two unrated games, two with no description — produce no
   * change for the editor to notice, so it stayed open and the draft committed
   * against whichever game was now selected. Identity changes even when the
   * value does not.
   */
  readonly selectedKey = computed(() => this.#selectedKey() ?? '');
  readonly canUndo = computed(() => {
    const edit = this.#lastEdit();
    return edit !== undefined && edit.key === this.#selectedKey();
  });

  constructor() {
    // A different game — not merely a re-patched entry of the same one — means
    // the last game's chosen strip item and pending undo are both meaningless.
    effect(() => {
      this.#selectedKey();
      this.#activeType.set(undefined);
      this.#lastEdit.set(undefined);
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

  /** Show or hide the description body (task: collapse the description). */
  toggleDesc(): void {
    this.descCollapsed.update((collapsed) => !collapsed);
  }

  // --- Metadata editing (6.1–6.3) -------------------------------------------

  /** A committed field value (task 6.1); an empty value clears the field (§6). */
  commitField(field: EditableField, value: EditableValue): void {
    const game = this.game();
    if (game !== undefined) {
      void this.#save((current) => applyEdit(current, field, value));
    }
  }

  /**
   * Proposes the bare title behind a raw dump name (§8.6, task 17.4) and seeds
   * the name editor with it, so the user eyeballs the change before committing —
   * the normal commit path then gives it one write, one Undo, and `name`
   * protected from a later overwrite-scrape (§8.1). A no-op said plainly when the
   * name is already tidy.
   */
  normalizeName(): void {
    const game = this.game();
    if (game === undefined) {
      return;
    }
    const current = displayNameOf(game);
    const proposed = normalizeGameName(current);
    if (proposed === current) {
      this.#notify.info('Name is already tidy', current);
      return;
    }
    this.nameField()?.startWith(proposed);
  }

  setRating(starIndex: number): void {
    const game = this.game();
    if (game !== undefined) {
      void this.#save((current) => applyEdit(current, 'rating', ratingForStar(starIndex)));
    }
  }

  clearRating(): void {
    const game = this.game();
    if (game !== undefined) {
      void this.#save((current) => applyEdit(current, 'rating', undefined));
    }
  }

  toggleFlag(flag: FlagField): void {
    const game = this.game();
    if (game !== undefined) {
      void this.#save((current) => toggleFlag(current, flag));
    }
  }

  // --- collections (§22.7, task 25.2) ----------------------------------------

  /** The collections this game is in, as the user spelled them. */
  readonly collections = computed(() => this.#collections.namesFor(this.game()));

  readonly addingCollection = signal(false);
  readonly collectionDraft = signal('');

  /** Existing collections this game is *not* in — one click instead of typing. */
  readonly collectionSuggestions = computed(() => {
    const game = this.game();
    return this.#collections
      .all()
      .map((entry) => entry.name)
      .filter((name) => !this.#collections.contains(game, name))
      .slice(0, 6);
  });

  startCollection(): void {
    this.collectionDraft.set('');
    this.addingCollection.set(true);
  }

  cancelCollection(): void {
    this.addingCollection.set(false);
    this.collectionDraft.set('');
  }

  /** Adds or removes this game — the chips are toggles, so a click undoes one. */
  async toggleCollection(name: string): Promise<void> {
    const game = this.game();
    if (game !== undefined) {
      await this.#collections.toggle(game, name);
    }
  }

  /**
   * Leaving the name input commits it — unless focus went to one of the
   * suggestions, whose own click is the user's choice. Committing there would
   * file the game under the half-typed draft as well as the suggestion.
   */
  async onCollectionBlur(event: FocusEvent): Promise<void> {
    const next = event.relatedTarget;
    if (next instanceof Element && next.closest('[data-collection-suggestion]') !== null) {
      return;
    }
    await this.commitCollection();
  }

  /** Commits the typed name; an empty one simply closes the input. */
  async commitCollection(): Promise<void> {
    const name = this.collectionDraft().trim();
    this.cancelCollection();
    const game = this.game();
    if (name !== '' && game !== undefined) {
      await this.#collections.add([game], name);
    }
  }

  async pickCollection(name: string): Promise<void> {
    this.cancelCollection();
    const game = this.game();
    if (game !== undefined) {
      await this.#collections.add([game], name);
    }
  }

  /**
   * Takes the last edit back (6.7): the field it changed returns to its old
   * value and its old manual mark, applied to the game's metadata as it is
   * now — so whatever else changed since the edit stays changed (M2).
   */
  async undo(): Promise<void> {
    const edit = this.#lastEdit();
    const game = this.game();
    if (edit === undefined || game === undefined || gameKey(game) !== edit.key) {
      return;
    }
    this.#lastEdit.set(undefined);
    // Not a hand edit: the patch restores the marks the edit moved, rather
    // than the write re-deriving them from the "change" an undo represents.
    await this.#library.updateMetadata(
      game,
      (current) => applyMetadataPatch(current, edit.undo),
      {},
    );
  }

  /**
   * Applies one hand edit. It starts from the game with every edit still on its
   * way to disk, not from what the pane last drew: a flag switched on and straight
   * off again would otherwise compare equal to the old copy and be dropped.
   */
  async #save(edit: (current: GameMetadata) => GameMetadata): Promise<void> {
    const game = this.game();
    if (game === undefined) {
      return;
    }
    const before = this.#library.currentMetadata(game);
    const next = edit(before);
    const undo = undoPatch(before, next);
    const key = gameKey(game);
    const saved = await this.#library.saveMetadata({ ...game, metadata: before }, next, {
      manual: true,
    });
    if (saved !== undefined && !isEmptyPatch(undo)) {
      this.#lastEdit.set({ key, undo });
    }
  }

  // --- Artwork (6.5–6.6) ----------------------------------------------------

  replaceActive(): void {
    const slot = this.activeSlot();
    if (slot !== undefined) {
      void this.#importMedia(slot.type, true);
    }
  }

  addMedia(type: unknown): void {
    // The select emits its value; a cleared select emits null.
    if (isMediaType(type)) {
      void this.#importMedia(type, false);
    }
  }

  deleteActive(): void {
    const slot = this.activeSlot();
    const game = this.game();
    if (slot === undefined || game === undefined) {
      return;
    }
    this.#confirm({
      header: `Delete ${slot.label.toLowerCase()}?`,
      message: `Delete “${fileNameOf(slot.path)}” from ${game.system}/${slot.type}. This removes the file from disk and cannot be undone.`,
      acceptLabel: 'Delete',
      danger: true,
      successMessage: `Deleted ${slot.label.toLowerCase()}`,
      accept: () => {
        // A media change supersedes any pending metadata undo.
        this.#lastEdit.set(undefined);
        return this.#library.deleteMedia(game, slot.type);
      },
    });
  }

  /** Pick a local file for `type`, confirm the exact change, then copy it in. */
  async #importMedia(type: MediaType, replacing: boolean): Promise<void> {
    const game = this.game();
    if (game === undefined) {
      return;
    }
    const sourcePath = await this.#library.chooseMediaFile(type);
    if (sourcePath === undefined) {
      return; // cancelled the picker
    }

    const label = mediaLabel(type).toLowerCase();
    const destination = `${game.system}/${type}/${game.basename}${extensionOf(sourcePath)}`;
    this.#confirm({
      header: replacing ? `Replace ${label}?` : `Add ${label}?`,
      message: replacing
        ? `Copy “${fileNameOf(sourcePath)}” to ${destination} in the media folder, replacing the current ${label}. The existing file is overwritten.`
        : `Copy “${fileNameOf(sourcePath)}” to ${destination} in the media folder.`,
      acceptLabel: replacing ? 'Replace' : 'Add',
      successMessage: replacing ? `Replaced ${label}` : `Added ${label}`,
      accept: () => {
        this.#lastEdit.set(undefined);
        return this.#library.replaceMedia(game, type, sourcePath);
      },
    });
  }

  #confirm(options: {
    header: string;
    message: string;
    acceptLabel: string;
    danger?: boolean;
    /** Toasted when the action resolves with a result (task 10.4). */
    successMessage?: string;
    accept: () => Promise<unknown>;
  }): void {
    void this.#confirmService
      .confirm({
        header: options.header,
        message: options.message,
        acceptLabel: options.acceptLabel,
        rejectLabel: 'Cancel',
        danger: options.danger,
      })
      .then((confirmed) => {
        if (!confirmed) {
          return;
        }
        void options.accept().then((result) => {
          // A store method returns `undefined` on failure (it toasts its own
          // error); only announce a genuine success.
          if (result !== undefined && options.successMessage !== undefined) {
            this.#notify.success(options.successMessage);
          }
        });
      });
  }
}
