import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCheckboxImports } from '@spartan-ng/helm/checkbox';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';
import { HlmSelectImports } from '@spartan-ng/helm/select';

import type { PlannedChange, RomOperationRequest } from '../../../../../shared/library/file-ops';
import { MEDIA_TYPES } from '../../../../../shared/library/media';
import { LibraryService } from '../../../../core/library/library.service';
import { LibraryStore } from '../../../../core/library/library-store';
import { mediaLabel } from '../../../../core/media/media-slots';
import { MediaService } from '../../../../core/media/media.service';
import { HoldOpenWhile } from '../../../../core/ui/hold-open';
import { NotificationService } from '../../../../core/ui/notification.service';

type ManageMode = 'rename' | 'move' | 'delete';

/**
 * ROM file operations in the details pane (§8.4, tasks 8.2–8.5, 8.7).
 *
 * The four things §8 lets a manager do to a ROM — rename it, move it to another
 * system, reveal it in the file manager, delete it — with the safety §8 demands
 * around the three destructive ones: each opens a dialog that lists *exactly*
 * the files about to change (task 8.5), computed from the very plan the main
 * process will run (`planOperation`), so a name collision or a bad target is
 * caught before anything is confirmed. Reveal is not destructive and needs no
 * dialog. The component decides only *when* to plan and confirm; the store and
 * the pure planner decide *what*.
 */
@Component({
  selector: 'app-rom-manage',
  imports: [
    FormsModule,
    HlmButtonImports,
    HlmCheckboxImports,
    HlmDialogImports,
    HlmInputImports,
    HlmSelectImports,
    HoldOpenWhile,
    NgIcon,
  ],
  templateUrl: './rom-manage.html',
  styleUrl: './rom-manage.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RomManage {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);

  readonly game = this.#store.selectedGame;
  /** File operations go over IPC, so they need the desktop app. */
  readonly available = inject(MediaService).available;

  readonly #mode = signal<ManageMode | undefined>(undefined);
  readonly mode = this.#mode.asReadonly();
  /** True while an operation is in flight, to disable the confirm button. */
  readonly busy = signal(false);

  // Dialog inputs.
  readonly newName = signal('');
  readonly moveTarget = signal<string | undefined>(undefined);
  readonly deleteMedia = signal(true);
  readonly deleteGamelistEntry = signal(true);

  /** Every other system a move could target. */
  readonly otherSystems = computed(() => {
    const game = this.game();
    if (game === undefined) {
      return [];
    }
    return this.#store
      .systems()
      .filter((system) => system.key !== game.system)
      .map((system) => ({ label: `${system.displayName} (${system.key})`, value: system.key }));
  });

  /** How many media files the game has — the number the delete dialog offers. */
  readonly mediaCount = computed(() => {
    const game = this.game();
    return game === undefined
      ? 0
      : MEDIA_TYPES.filter((type) => game.media[type] !== undefined).length;
  });

  /** The live plan for whatever dialog is open, or the reason there is none. */
  readonly preview = computed(() => {
    const request = this.#currentRequest();
    return request === undefined ? {} : this.#library.planOperation(request);
  });
  readonly plan = computed(() => this.preview().plan);
  readonly previewError = computed(() => this.preview().error);

  #currentRequest(): RomOperationRequest | undefined {
    const game = this.game();
    const mode = this.#mode();
    if (game === undefined || mode === undefined) {
      return undefined;
    }
    if (mode === 'rename') {
      return this.newName().trim() === ''
        ? undefined
        : { kind: 'rename', system: game.system, romPath: game.romPath, newName: this.newName() };
    }
    if (mode === 'move') {
      const targetSystem = this.moveTarget();
      return targetSystem === undefined
        ? undefined
        : { kind: 'move', system: game.system, romPath: game.romPath, targetSystem };
    }
    return {
      kind: 'delete',
      system: game.system,
      romPath: game.romPath,
      deleteMedia: this.deleteMedia(),
      deleteGamelistEntry: this.deleteGamelistEntry(),
    };
  }

  openRename(): void {
    const game = this.game();
    if (game !== undefined) {
      this.newName.set(game.basename);
      this.#mode.set('rename');
    }
  }

  openMove(): void {
    this.moveTarget.set(undefined);
    this.#mode.set('move');
  }

  openDelete(): void {
    this.deleteMedia.set(true);
    this.deleteGamelistEntry.set(true);
    this.#mode.set('delete');
  }

  /** The Cancel button: an operation in flight keeps its dialog. */
  close(): void {
    if (!this.busy()) {
      this.#mode.set(undefined);
    }
  }

  /**
   * The `mode` dialog has actually closed — whatever closed it. While busy it
   * is held open (`holdOpenWhile`), so this is never a close mid-operation;
   * left set, `mode` would keep the dialog "open" in name only and the Manage
   * menu could not reopen it (M34). Only its own mode is cleared: the last
   * dialog's close can land after the next one has opened.
   */
  onClosed(mode: ManageMode): void {
    if (this.#mode() === mode) {
      this.#mode.set(undefined);
    }
  }

  reveal(): void {
    const game = this.game();
    if (game !== undefined) {
      void this.#library.reveal(game.romPath);
    }
  }

  async confirmRename(): Promise<void> {
    const game = this.game();
    // Enter in the name field reaches here as well as the button, which is
    // disabled while busy and the field is not: a second Enter must not
    // rename again (the first one's plan is already stale).
    if (game === undefined || this.plan() === undefined || this.busy()) {
      return;
    }
    const newName = this.newName().trim();
    await this.#run(
      () => this.#library.renameRom(game, this.newName()).then(Boolean),
      `Renamed to “${newName}”`,
    );
  }

  async confirmMove(): Promise<void> {
    const game = this.game();
    const targetSystem = this.moveTarget();
    if (
      game === undefined ||
      targetSystem === undefined ||
      this.plan() === undefined ||
      this.busy()
    ) {
      return;
    }
    await this.#run(
      () => this.#library.moveRom(game, targetSystem).then(Boolean),
      `Moved to ${targetSystem}`,
    );
  }

  async confirmDelete(): Promise<void> {
    const game = this.game();
    if (game === undefined || this.busy()) {
      return;
    }
    const name = game.basename;
    await this.#run(
      () =>
        this.#library.deleteRom(game, {
          deleteMedia: this.deleteMedia(),
          deleteGamelistEntry: this.deleteGamelistEntry(),
        }),
      `Deleted “${name}”`,
    );
  }

  /** A readable line for one planned change (task 8.5). */
  changeLabel(change: PlannedChange): string {
    const noun =
      change.role === 'rom'
        ? 'ROM'
        : change.role === 'gamelist'
          ? 'Gamelist entry'
          : mediaLabel(change.mediaType ?? 'covers');
    if (change.action === 'rename') {
      return `${noun}: ${change.name} → ${change.newName}`;
    }
    if (change.action === 'move') {
      return change.role === 'gamelist'
        ? `Gamelist entry → ${change.toSystem}`
        : `${noun}: ${change.name} → ${change.toSystem}`;
    }
    if (change.action === 'update') {
      return `${noun} updated`;
    }
    return change.role === 'gamelist' ? 'Gamelist entry removed' : `${noun}: ${change.name}`;
  }

  async #run(operation: () => Promise<boolean>, successMessage: string): Promise<void> {
    this.busy.set(true);
    try {
      if (await operation()) {
        this.#mode.set(undefined);
        this.#notify.success(successMessage);
      }
    } finally {
      this.busy.set(false);
    }
  }
}
