import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmCheckboxImports } from '@spartan-ng/helm/checkbox';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmProgressImports } from '@spartan-ng/helm/progress';
import { HlmSelectImports } from '@spartan-ng/helm/select';

import type { LibraryExportResult, MuosExportPayloadOptions } from '../../../../shared/ipc/tasks';
import type { ScanExportTargetResult } from '../../../../shared/ipc/contract';
import type { ExportFormat, ExportScope } from '../../../../shared/library/export-plan';
import { applyTargetProfile } from '../../../../shared/library/target-scan';
import type { MuosArtwork, MuosExportOptions, MuosSdSlot } from '../../../../shared/muos/muos-plan';
import { MUOS_PANELS } from '../../../../shared/muos/artwork-scale';
import type { MuosPanel } from '../../../../shared/muos/artwork-scale';
import { sameCollection } from '../../../../shared/library/collections';
import { fileNameOf } from '../../../../shared/library/paths';
import { formatFileSize } from '../../../core/library/game-details';
import type { TaskRun } from '../../../core/ipc/task.service';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { MediaService } from '../../../core/media/media.service';
import { HoldOpenWhile } from '../../../core/ui/hold-open';
import { NotificationService } from '../../../core/ui/notification.service';

/** The label an option list gives a value, falling back to the value itself. */
function label<T extends string>(
  options: readonly { readonly label: string; readonly value: T }[],
  value: T,
): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

type ScopeKind = ExportScope['kind'];
/** `sync` scans an existing card and writes only the difference (§19). */
type TargetKind = 'sync' | 'folder' | 'zip';

/**
 * The export wizard (§9, tasks 9.1, 9.4–9.7).
 *
 * Renders its own trigger in the header and a dialog that walks the three
 * choices §9 asks for: what to export (whole library, this system, or the
 * current selection), where it goes (a folder for an SD card / device, or a zip),
 * and whether to overwrite what is already there. It previews the plan live from
 * the held index — the same pure `planExport` the main process runs, so the game
 * and file counts are exact without a round trip — then runs the export as a
 * cancellable task, showing streamed progress and an end-of-run summary.
 *
 * The component only decides *when*; the planner decides *what* and the
 * main-process engine does the copying.
 */
@Component({
  selector: 'app-export-wizard',
  imports: [
    FormsModule,
    HlmBadgeImports,
    HlmButtonImports,
    HlmCheckboxImports,
    HlmDialogImports,
    HlmProgressImports,
    HlmSelectImports,
    NgIcon,
    HoldOpenWhile,
  ],
  templateUrl: './export-wizard.html',
  styleUrl: './export-wizard.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExportWizard {
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);
  /** Export goes over IPC, so it needs the desktop app. */
  readonly available = inject(MediaService).available;
  readonly loaded = this.#store.loaded;

  readonly open = signal(false);
  /** ES-DE's tree (§9) or muOS's (§18) — the choice that swaps the option block. */
  readonly format = signal<ExportFormat>('es-de');
  readonly scopeKind = signal<ScopeKind>('library');
  /**
   * The systems ticked in the picker — what the `systems` scope actually means.
   *
   * The scope used to be "whichever system the browser is filtered to", which
   * made "these four systems" impossible without exporting the whole library.
   * `ExportScope` has always carried a list; this is the UI that fills it.
   */
  readonly pickedSystems = signal<ReadonlySet<string>>(new Set<string>());
  /** §22.7 (task 25.3): the collection to export, when the scope is one. */
  readonly collectionName = signal<string | undefined>(undefined);
  readonly targetKind = signal<TargetKind>('folder');
  readonly destination = signal<string | undefined>(undefined);
  readonly overwrite = signal(false);
  readonly includeBios = signal(false);
  readonly choosing = signal(false);

  // Sync-to-card state (§19). The scan is bounded and fast (an invoke), so it
  // runs whenever the card, scope, format or options change; `syncScan` holds the
  // resolved card, and the diff is re-derived locally for either overwrite.
  readonly scanningTarget = signal(false);
  readonly syncScan = signal<ScanExportTargetResult | undefined>(undefined);
  #lastScanKey: string | undefined;

  // muOS-format options (§18.3–§18.5), inert while the format is ES-DE.
  readonly artworkSets = signal<ReadonlySet<MuosArtwork>>(new Set<MuosArtwork>(['box', 'preview']));
  readonly descriptions = signal(true);
  readonly displayNames = signal(true);
  readonly favourites = signal(false);
  /** §22.7 (task 25.3): write each custom collection natively on the card too. */
  readonly customCollections = signal(false);
  /**
   * §22.9 (task 26.1): re-encode artwork down to what the panel can show.
   * On by default for a muOS export — the format *is* a handheld, and a 1200px
   * scan on a 640×480 screen is the case the option exists for; it is still one
   * visible checkbox away from off.
   */
  readonly downscaleArtwork = signal(true);
  /** Which panel that downscale fits — the user's device, not our guess. */
  readonly artworkPanel = signal<MuosPanel>('sd');
  /** §22.10 (task 26.2): one `.m3u` entry for a multi-disc game. */
  readonly multiDiscPlaylists = signal(false);
  readonly sdSlot = signal<MuosSdSlot>('sd1');

  /**
   * ES-DE system keys the user has chosen to drop — the one-click "deselect the
   * systems muOS has no core for" edits the scope by adding to this, so the
   * decision stays in the scope, never a filter the app applies behind them
   * (§18.2, step 3). Always empty for an ES-DE export.
   */
  readonly excluded = signal<ReadonlySet<string>>(new Set<string>());

  readonly artworkChoices: readonly {
    readonly key: MuosArtwork;
    readonly label: string;
    readonly hint: string;
  }[] = [
    { key: 'box', label: 'Box art', hint: 'covers, then 3D boxes' },
    { key: 'preview', label: 'Preview', hint: 'mix images or screenshots' },
    { key: 'splash', label: 'Splash', hint: 'shown while a game loads' },
    { key: 'grid', label: 'Grid', hint: 'grid-mode themes only' },
    { key: 'video', label: 'Video', hint: '.mp4 previews only' },
  ];

  /** Dropdown options — cleaner than a wall of radio buttons for one-of-N choices. */
  readonly formatOptions: { label: string; value: ExportFormat }[] = [
    { label: 'ES-DE — Roms + ES-DE folder (also for Cocoon)', value: 'es-de' },
    { label: 'muOS — handheld (ROMS + catalogue art)', value: 'muos' },
  ];
  readonly targetOptions: { label: string; value: TargetKind }[] = [
    { label: "Sync to card — add only what's missing", value: 'sync' },
    { label: 'Folder — write the whole tree', value: 'folder' },
    { label: 'Zip archive', value: 'zip' },
  ];
  readonly sdSlotOptions: { label: string; value: MuosSdSlot }[] = [
    { label: 'SD1 — /mnt/mmc', value: 'sd1' },
    { label: 'SD2 — /mnt/sdcard', value: 'sd2' },
  ];
  readonly panelOptions: { label: string; value: MuosPanel }[] = MUOS_PANELS.map((panel) => ({
    label: panel.label,
    value: panel.key,
  }));

  /** The scope choices for the dropdown, labelled with their live game counts. */
  readonly scopeOptions = computed<{ label: string; value: ScopeKind }[]>(() => {
    const options: { label: string; value: ScopeKind }[] = [
      { label: `Whole library — ${this.totalGames()} games`, value: 'library' },
    ];
    // Always offered, whatever the browser is filtered to: the systems the user
    // ticks below, which is the only way to say "these four and not the rest".
    if (this.systems().length > 0) {
      options.push({ label: this.systemsScopeLabel(), value: 'systems' });
    }
    if (this.selectionCount() > 0) {
      options.push({ label: `Selected games — ${this.selectionCount()} chosen`, value: 'games' });
    }
    // §22.7 (task 25.3): a collection is a scope beside the other three, and it
    // crosses systems, which is the point of having one.
    if (this.collections().length > 0) {
      const active = this.activeCollection();
      options.push({
        label:
          active === undefined
            ? 'Collection…'
            : `${active.name} — ${active.gameCount} ${active.gameCount === 1 ? 'game' : 'games'}`,
        value: 'collection',
      });
    }
    return options;
  });

  /** The collection the scope currently names, when it names one that exists. */
  readonly activeCollection = computed(() => {
    const name = this.collectionName();
    return name === undefined
      ? this.collections()[0]
      : this.collections().find((entry) => sameCollection(entry.name, name));
  });

  /** BIOS can be carried only when the folder holds some (§10.7). */
  readonly hasBios = computed(() => (this.#store.bios()?.files.length ?? 0) > 0);

  /** The active export run, or the last finished one while its summary shows. */
  readonly run = signal<TaskRun | undefined>(undefined);

  readonly formatFileSize = formatFileSize;

  // --- Context the scope options are built from ------------------------------

  readonly selectedSystem = computed(() => this.#store.selectedSystem());
  readonly selectionCount = this.#store.selectionCount;
  readonly totalGames = this.#store.gameCount;
  /** Every system in the library, the picker's rows. */
  readonly systems = this.#store.systems;

  /** Games across the ticked systems — what the `systems` scope would export. */
  readonly systemGameCount = computed(() => {
    const picked = this.pickedSystems();
    let total = 0;
    for (const system of this.systems()) {
      if (picked.has(system.key)) {
        total += system.gameCount;
      }
    }
    return total;
  });

  /** How the `systems` scope reads in the dropdown, whatever is ticked. */
  readonly systemsScopeLabel = computed(() => {
    const picked = this.pickedSystems();
    if (picked.size === 0) {
      return 'Choose systems…';
    }
    const games = this.systemGameCount();
    if (picked.size === 1) {
      const only = this.systems().find((system) => picked.has(system.key));
      return `${only?.displayName ?? 'One system'} — ${games} games`;
    }
    return `${picked.size} systems — ${games} games`;
  });

  /** The scope the current choice resolves to, or `undefined` if it cannot. */
  readonly scope = computed<ExportScope | undefined>(() => {
    switch (this.scopeKind()) {
      case 'library':
        return { kind: 'library' };
      case 'systems': {
        const picked = this.systems()
          .map((system) => system.key)
          .filter((key) => this.pickedSystems().has(key));
        return picked.length === 0 ? undefined : { kind: 'systems', systems: picked };
      }
      case 'games': {
        const games = this.#store.selectedGames();
        return games.length === 0
          ? undefined
          : {
              kind: 'games',
              games: games.map((game) => ({
                system: game.system,
                basename: game.basename,
                romPath: game.romPath,
              })),
            };
      }
      case 'collection': {
        const name = this.collectionName();
        return name === undefined || name.trim() === '' ? undefined : { kind: 'collection', name };
      }
    }
  });

  /** Every collection in the library, for the scope selector (§22.7). */
  readonly collections = this.#store.collections;

  /** The scope after the muOS "deselect unsupported" refinement (§18.2, step 3). */
  readonly effectiveScope = computed<ExportScope | undefined>(() => {
    const base = this.scope();
    const excluded = this.excluded();
    if (base === undefined || excluded.size === 0) {
      return base;
    }
    if (base.kind === 'library') {
      const systems = this.#store
        .systems()
        .map((system) => system.key)
        .filter((key) => !excluded.has(key));
      return systems.length === 0 ? undefined : { kind: 'systems', systems };
    }
    if (base.kind === 'systems') {
      const systems = base.systems.filter((key) => !excluded.has(key));
      return systems.length === 0 ? undefined : { kind: 'systems', systems };
    }
    if (base.kind === 'collection') {
      // §18.2's "deselect unsupported" drops whole systems; a collection is
      // resolved to its games first so the same exclusion can apply to it.
      const games = this.#store
        .gamesInCollection(base.name)
        .filter((game) => !excluded.has(game.system))
        .map((game) => ({ system: game.system, basename: game.basename, romPath: game.romPath }));
      return games.length === 0 ? undefined : { kind: 'games', games };
    }
    const games = base.games.filter((game) => !excluded.has(game.system));
    return games.length === 0 ? undefined : { kind: 'games', games };
  });

  /**
   * The muOS choices as they cross IPC (§18.12) — the **single** description of
   * what the user asked for. The preview, the sync scan and the run that
   * actually copies files all read this one value, so a toggle can never be
   * shown in the preview and then dropped on the way to the exporter.
   */
  readonly muosPayload = computed<MuosExportPayloadOptions>(() => ({
    artwork: [...this.artworkSets()],
    descriptions: this.descriptions(),
    displayNames: this.displayNames(),
    favourites: this.favourites(),
    customCollections: this.customCollections(),
    downscaleArtwork: this.downscaleArtwork(),
    artworkPanel: this.artworkPanel(),
    multiDiscPlaylists: this.multiDiscPlaylists(),
    sdSlot: this.sdSlot(),
  }));

  /** The same choices as the planner takes them, for the live preview. */
  readonly muosOptions = computed<MuosExportOptions>(() => ({
    ...this.muosPayload(),
    includeBios: this.includeBios(),
  }));

  /** The live preview of what would be exported — the same pure plan (task 9.1, §18.9). */
  readonly plan = computed(() => {
    const scope = this.effectiveScope();
    if (scope === undefined) {
      return undefined;
    }
    return this.format() === 'muos'
      ? this.#library.planMuosExport(scope, this.muosOptions())
      : this.#library.planExport(scope, { includeBios: this.includeBios() });
  });

  /** The muOS preflight (§18.9), present only for a muOS plan. */
  readonly preflight = computed(() => this.plan()?.muos);

  /**
   * The sync confirmation, re-derived locally from the scanned profile and the
   * current plan — so toggling Overwrite updates it with no re-scan (§19.2).
   * Carries both the diff counts and the rewritten plan, whose files ARE the
   * ones that will be copied. Undefined until a scan has produced a profile.
   */
  readonly syncResult = computed(() => {
    const scan = this.syncScan();
    const plan = this.plan();
    if (scan === undefined || plan === undefined) {
      return undefined;
    }
    return applyTargetProfile(plan, scan.profile, { overwrite: this.overwrite() });
  });

  readonly syncDiff = computed(() => this.syncResult()?.diff);

  /**
   * Exactly what a sync would add, grouped by system (§19.5) — the list behind
   * the "Show what will be added" toggle, so the user can see the work, not just
   * a count. A game is listed by its ROM file name; media and BIOS are tallied.
   */
  readonly syncAdditions = computed(() => {
    const result = this.syncResult();
    if (result === undefined) {
      return undefined;
    }
    const bySystem = new Map<string, { system: string; games: string[]; media: number }>();
    let bios = 0;
    for (const file of result.plan.files) {
      if (file.role === 'bios') {
        bios += 1;
        continue;
      }
      let entry = bySystem.get(file.system);
      if (entry === undefined) {
        entry = { system: file.system, games: [], media: 0 };
        bySystem.set(file.system, entry);
      }
      if (file.role === 'rom') {
        entry.games.push(fileNameOf(file.path));
      } else {
        entry.media += 1;
      }
    }
    return { systems: [...bySystem.values()], bios };
  });

  constructor() {
    // Scan (or re-scan) the card whenever the target is Sync and the inputs that
    // shape the plan change — the card, the scope, the format or the muOS options.
    // Overwrite is deliberately *not* here: it changes the diff, not the scan, and
    // `syncDiff` re-derives it locally (§19.2). The scan clears the stale profile
    // synchronously, so a scope change never shows another scope's diff.
    effect(() => {
      const target = this.targetKind();
      const destination = this.destination();
      const scope = this.effectiveScope();
      const format = this.format();
      const muos = format === 'muos' ? this.muosPayload() : undefined;
      const includeBios = this.includeBios();

      if (target !== 'sync' || destination === undefined || scope === undefined) {
        this.#lastScanKey = undefined;
        this.syncScan.set(undefined);
        return;
      }
      const key = JSON.stringify({ destination, format, scope, muos, includeBios });
      if (key === this.#lastScanKey) {
        return;
      }
      this.#lastScanKey = key;
      void this.#scanCard(destination, format, scope, includeBios, muos);
    });
  }

  /**
   * Which card scan is the current one.
   *
   * The path check below is necessary and was not sufficient. The scan re-runs
   * whenever the scope, the format or the options change, so two can be in
   * flight for the *same* path at once — and if the older finishes last it
   * overwrote the newer with a diff computed for a scope the user has already
   * changed. Swapping to another card and back reaches the same state by a
   * different route: the path matches again, so a result for the first card
   * would be accepted as a description of the second.
   *
   * A monotonic token says "this is the answer to the question being asked"
   * in a way a path cannot.
   */
  #scanToken = 0;

  async #scanCard(
    path: string,
    format: ExportFormat,
    scope: ExportScope,
    includeBios: boolean,
    muos: MuosExportPayloadOptions | undefined,
  ): Promise<void> {
    const token = ++this.#scanToken;
    this.syncScan.set(undefined);
    this.scanningTarget.set(true);
    try {
      const result = await this.#library.scanExportTarget(path, format, scope, {
        includeBios,
        ...(muos ? { muos } : {}),
      });
      // Ignore a result the user has already navigated away from, or one that a
      // newer scan has superseded.
      if (
        token === this.#scanToken &&
        this.targetKind() === 'sync' &&
        this.destination() === path
      ) {
        this.syncScan.set(result);
      }
    } finally {
      // Only the newest scan owns the spinner — an older one finishing must not
      // report "done" while the current one is still reading the card.
      if (token === this.#scanToken) {
        this.scanningTarget.set(false);
      }
    }
  }

  /** Systems muOS has no core for — drives the "deselect these" convenience (§18.2). */
  readonly unsupportedSystems = computed(() =>
    (this.preflight()?.systems ?? []).filter((system) => !system.supported),
  );

  readonly excludedCount = computed(() => this.excluded().size);

  // --- Run state, derived from the task ---------------------------------------

  readonly status = computed(() => this.run()?.status());
  readonly running = computed(() => {
    const status = this.status();
    // `cancelling` counts as running: the work has not stopped, so the
    // progress UI stays up rather than jumping to a terminal state early.
    return status === 'starting' || status === 'running' || status === 'cancelling';
  });
  readonly percent = computed(() => this.run()?.percent());
  readonly progressMessage = computed(() => this.run()?.progress()?.message);
  readonly summary = computed<LibraryExportResult | undefined>(() =>
    this.status() === 'completed' ? (this.run()?.result() as LibraryExportResult) : undefined,
  );
  readonly failed = computed(() => this.status() === 'failed');

  readonly canExport = computed(() => {
    if (this.destination() === undefined || this.running() || this.summary() !== undefined) {
      return false;
    }
    if ((this.plan()?.games ?? 0) === 0) {
      return false;
    }
    // A sync needs a scanned card and something to add — "Add 0 files" is disabled (§19.5).
    if (this.targetKind() === 'sync') {
      const diff = this.syncDiff();
      return diff !== undefined && diff.filesToCopy > 0;
    }
    return true;
  });

  /** The action button's label — "Add N files" names the difference for a sync (§19.5). */
  readonly exportLabel = computed(() => {
    if (this.targetKind() !== 'sync') {
      return 'Export';
    }
    const diff = this.syncDiff();
    if (diff === undefined) {
      return 'Add files';
    }
    return `Add ${diff.filesToCopy} file${diff.filesToCopy === 1 ? '' : 's'}`;
  });

  /** A friendly default file name for the zip save dialog. */
  readonly suggestedArchiveName = computed(() => {
    switch (this.scopeKind()) {
      case 'systems': {
        const picked = [...this.pickedSystems()];
        return picked.length === 1 ? `${picked[0]}.zip` : `${picked.length}-systems.zip`;
      }
      case 'games':
        return 'selection.zip';
      case 'collection':
        // §22.7: a collection crosses systems, so its own name is the only
        // sensible file name — sanitised, since this becomes a real file.
        return `${(this.collectionName() ?? 'collection').replace(/[<>:"/\\|?*]/g, '-')}.zip`;
      case 'library':
        return 'rom-library.zip';
    }
  });

  /** The chosen destination shown to the user — just the file/folder name. */
  readonly destinationName = computed(() => {
    const path = this.destination();
    return path === undefined ? undefined : fileNameOf(path);
  });

  // --- Trigger labels ---------------------------------------------------------
  // The select's own value display reads the options, which live in a portal
  // that is only built once the dropdown has been opened — so until then it
  // falls back to the raw value and the closed field reads `muos`, `library`,
  // `folder`. Naming the label here means the field always reads as its choice.

  readonly formatLabel = computed(() => label(this.formatOptions, this.format()));
  readonly scopeLabel = computed(() => label(this.scopeOptions(), this.scopeKind()));
  readonly targetLabel = computed(() => label(this.targetOptions, this.targetKind()));
  readonly sdSlotLabel = computed(() => label(this.sdSlotOptions, this.sdSlot()));
  readonly panelLabel = computed(() => label(this.panelOptions, this.artworkPanel()));
  readonly collectionLabel = computed(() => {
    const active = this.activeCollection();
    return active === undefined
      ? 'Choose a collection…'
      : `${active.name} — ${active.gameCount} ${active.gameCount === 1 ? 'game' : 'games'}`;
  });

  show(): void {
    // Default the scope to whatever the user's current context implies: a
    // deliberate multi-selection means "these games", otherwise the whole library.
    this.scopeKind.set(this.selectionCount() > 1 ? 'games' : 'library');
    // Seed the picker from the browser's filter, so the system on screen is
    // already ticked — but every other system is one click away, not a reopen.
    this.pickedSystems.set(this.#defaultPickedSystems());
    this.collectionName.set(undefined);
    this.format.set('es-de');
    this.targetKind.set('folder');
    this.destination.set(undefined);
    this.overwrite.set(false);
    // Default the BIOS toggle on when there is a BIOS folder to draw from (§10.7).
    this.includeBios.set(this.hasBios());
    this.artworkSets.set(new Set<MuosArtwork>(['box', 'preview']));
    this.descriptions.set(true);
    this.displayNames.set(true);
    this.favourites.set(false);
    this.customCollections.set(false);
    this.downscaleArtwork.set(true);
    this.artworkPanel.set('sd');
    this.multiDiscPlaylists.set(false);
    this.sdSlot.set('sd1');
    this.excluded.set(new Set<string>());
    this.syncScan.set(undefined);
    this.#lastScanKey = undefined;
    this.run.set(undefined);
    this.open.set(true);
  }

  /** The system on screen if the browser is filtered to one, else all of them. */
  #defaultPickedSystems(): ReadonlySet<string> {
    const selected = this.selectedSystem();
    return selected === undefined
      ? new Set(this.systems().map((system) => system.key))
      : new Set([selected.key]);
  }

  hide(): void {
    // A running export owns the dialog until it finishes or is cancelled, so its
    // progress cannot be lost by an accidental dismissal.
    if (!this.running()) {
      this.open.set(false);
    }
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.hide();
    }
  }

  setFormat(format: ExportFormat): void {
    this.format.set(format);
    // Exclusions are muOS-specific (unsupported systems); a format change drops them.
    this.excluded.set(new Set<string>());
    this.#reset();
  }

  setScopeKind(kind: ScopeKind): void {
    this.scopeKind.set(kind);
    if (kind === 'systems' && this.pickedSystems().size === 0) {
      // Landing on an empty picker would read as "nothing to export"; the
      // browser's own filter is the better opening position.
      this.pickedSystems.set(this.#defaultPickedSystems());
    }
    if (kind === 'collection' && this.collectionName() === undefined) {
      // Default to the collection the browser is filtered by, else the first.
      this.collectionName.set(this.#store.activeCollection() ?? this.collections()[0]?.name);
    }
    // The excluded set names systems in the old scope; it no longer applies.
    this.excluded.set(new Set<string>());
    this.#reset();
  }

  // --- The system picker (the `systems` scope) --------------------------------

  isSystemPicked(key: string): boolean {
    return this.pickedSystems().has(key);
  }

  toggleSystem(key: string, on: boolean): void {
    this.pickedSystems.update((previous) => {
      const next = new Set(previous);
      if (on) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
    this.#reset();
  }

  pickAllSystems(): void {
    this.pickedSystems.set(new Set(this.systems().map((system) => system.key)));
    this.#reset();
  }

  pickNoSystems(): void {
    this.pickedSystems.set(new Set<string>());
    this.#reset();
  }

  isArtwork(set: MuosArtwork): boolean {
    return this.artworkSets().has(set);
  }

  toggleArtwork(set: MuosArtwork, on: boolean): void {
    this.artworkSets.update((previous) => {
      const next = new Set(previous);
      if (on) {
        next.add(set);
      } else {
        next.delete(set);
      }
      return next;
    });
    this.#reset();
  }

  setDescriptions(value: boolean): void {
    this.descriptions.set(value);
    this.#reset();
  }

  setDisplayNames(value: boolean): void {
    this.displayNames.set(value);
    this.#reset();
  }

  setFavourites(value: boolean): void {
    this.favourites.set(value);
    this.#reset();
  }

  /** §22.7 (task 25.3): also write each custom collection as a muOS collection. */
  setCustomCollections(value: boolean): void {
    this.customCollections.set(value);
    this.#reset();
  }

  /** §22.9 (task 26.1): downscale artwork for the device's panel. */
  setDownscaleArtwork(value: boolean): void {
    this.downscaleArtwork.set(value);
    this.#reset();
  }

  /** Which panel that downscale fits — the sizes come from the device. */
  setArtworkPanel(panel: MuosPanel): void {
    this.artworkPanel.set(panel);
    this.#reset();
  }

  /** §22.10 (task 26.2): one `.m3u` entry per multi-disc game. */
  setMultiDiscPlaylists(value: boolean): void {
    this.multiDiscPlaylists.set(value);
    this.#reset();
  }

  /** Which collection the `collection` scope names. */
  setCollectionName(name: string): void {
    this.collectionName.set(name);
    this.#reset();
  }

  setSdSlot(slot: MuosSdSlot): void {
    this.sdSlot.set(slot);
    this.#reset();
  }

  /** Drops the systems muOS has no core for from the scope (§18.2, step 3). */
  deselectUnsupported(): void {
    const keys = this.unsupportedSystems().map((system) => system.esdeKey);
    if (keys.length === 0) {
      return;
    }
    if (this.scopeKind() === 'systems') {
      // The picker is the scope here, so unticking *is* the deselection — two
      // representations of the same choice would let the boxes disagree with
      // the preview.
      this.pickedSystems.update((previous) => {
        const next = new Set(previous);
        for (const key of keys) {
          next.delete(key);
        }
        return next;
      });
    } else {
      this.excluded.update((previous) => new Set([...previous, ...keys]));
    }
    this.#reset();
  }

  clearExclusions(): void {
    this.excluded.set(new Set<string>());
    this.#reset();
  }

  setTargetKind(kind: TargetKind): void {
    if (kind === this.targetKind()) {
      return;
    }
    const wasFolder = this.targetKind() !== 'zip';
    const isFolder = kind !== 'zip';
    this.targetKind.set(kind);
    // A chosen folder works for both Sync and Folder; only a change to or from a
    // zip needs a fresh pick.
    if (!(wasFolder && isFolder)) {
      this.destination.set(undefined);
    }
    this.#reset();
  }

  setOverwrite(value: boolean): void {
    this.overwrite.set(value);
    this.#reset();
  }

  setIncludeBios(value: boolean): void {
    this.includeBios.set(value);
    this.#reset();
  }

  async chooseDestination(): Promise<void> {
    this.choosing.set(true);
    try {
      const path =
        this.targetKind() === 'zip'
          ? await this.#library.chooseExportArchive(this.suggestedArchiveName())
          : await this.#library.chooseExportDirectory();
      if (path !== undefined) {
        this.destination.set(path);
        this.run.set(undefined);
      }
    } finally {
      this.choosing.set(false);
    }
  }

  start(): void {
    const scope = this.effectiveScope();
    const path = this.destination();
    if (scope === undefined || path === undefined || !this.canExport()) {
      return;
    }
    const run = this.#library.startExport(
      scope,
      { kind: this.targetKind(), path },
      this.overwrite(),
      this.format() === 'muos'
        ? { format: 'muos', includeBios: this.includeBios(), muos: this.muosPayload() }
        : { includeBios: this.includeBios() },
    );
    if (run !== undefined) {
      this.run.set(run);
      // The run's signals drive the UI; a rejection is already surfaced as a toast.
      run.completion.then(
        (result) => {
          const summary = result as LibraryExportResult;
          this.#notify.success(
            'Export finished',
            `${summary.games} games · ${summary.filesWritten} files · ${formatFileSize(summary.bytesWritten)}`,
          );
        },
        () => undefined,
      );
    }
  }

  cancel(): void {
    void this.run()?.cancel();
  }

  /** Clears a finished run's summary so the inputs are live again. */
  #reset(): void {
    if (!this.running()) {
      this.run.set(undefined);
    }
  }
}
