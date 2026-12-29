import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmProgressImports } from '@spartan-ng/helm/progress';
import { HlmSelectImports } from '@spartan-ng/helm/select';

import {
  UAC_DECLINED_MESSAGE,
  elevatedFailureMessage,
} from '../../../../shared/launch/elevated-install';
import { sameSystemDir } from '../../../../shared/launch/retroarch-config';
import { plannedCoreDownloads } from '../../../../shared/launch/core-inventory';
import type { CoreAuditRow, CoreDownloadRow } from '../../../../shared/launch/core-inventory';
import type {
  CoreAuditResult,
  CoreInstallChoice,
  RetroArchProbe,
} from '../../../../shared/launch/launch-ipc';
import type { LibraryPrepareLaunchResult } from '../../../../shared/ipc/tasks';
import { formatFileSize } from '../../../core/library/game-details';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { LaunchService } from '../../../core/play/launch.service';
import { HoldOpenWhile } from '../../../core/ui/hold-open';
import { NotificationService } from '../../../core/ui/notification.service';
import type { TaskRun } from '../../../core/ipc/task.service';

/** One picker row as the dialog holds it — the audit row plus the user's choices. */
interface PickerRow {
  readonly row: CoreAuditRow;
  readonly core: string;
  readonly include: boolean;
  /** True when the chosen core is already in the install — served, not fetched. */
  readonly present: boolean;
}

/**
 * "Use an existing RetroArch" — pick → verify → audit → picker → download (§21,
 * task 21.11).
 *
 * The flow this section exists for: the user points at their own `retroarch.exe`,
 * the app verifies it, inventories its `cores/` folder, joins that to the
 * library's systems, and offers a per-system choice **only for the systems still
 * uncovered** — then downloads exactly that deduplicated set. An install that
 * already has `nestopia` for NES is not handed `mesen`.
 *
 * Every judgement is made in `src/shared/launch/` (`retroarch-probe.ts`,
 * `core-inventory.ts`); this renders them. The three guarantees it keeps are
 * §21.4's: only `<root>/cores/` is written, an existing `.dll` is never replaced
 * without an explicit per-row choice, and `retroarch.cfg` is never touched — the
 * app has always passed its own settings with `--appendconfig` (§11.4), which is
 * exactly what makes pointing at a personal install safe.
 *
 * It renders no trigger of its own; the Settings dialog opens it by reference.
 */
@Component({
  selector: 'app-retroarch-setup',
  imports: [
    FormsModule,
    NgIcon,
    HlmBadgeImports,
    HlmButtonImports,
    HlmDialogImports,
    HlmProgressImports,
    HlmSelectImports,
    HoldOpenWhile,
  ],
  templateUrl: './retroarch-setup.html',
  styleUrl: './retroarch-setup.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RetroArchSetup {
  readonly #launch = inject(LaunchService);
  readonly #store = inject(LibraryStore);
  readonly #library = inject(LibraryService);
  readonly #notify = inject(NotificationService);

  readonly open = signal(false);
  readonly busy = signal(false);
  /** The verified pick, before it is confirmed and stored (§21.2). */
  readonly probe = signal<RetroArchProbe | undefined>(undefined);
  readonly audit = signal<CoreAuditResult | undefined>(undefined);
  readonly run = signal<TaskRun | undefined>(undefined);
  readonly showCovered = signal(false);
  /** §22.3: what the elevated attempt did, when it did not simply work. */
  readonly elevatedNote = signal<string | undefined>(undefined);

  /** Per-system choices: the core, and whether the row is included. */
  readonly #chosen = signal<Record<string, string>>({});
  readonly #excluded = signal<Record<string, boolean>>({});
  readonly #replace = signal<Record<string, boolean>>({});

  readonly verdict = computed(() => this.probe()?.verdict);
  readonly refused = computed(() => {
    const verdict = this.verdict();
    return verdict !== undefined && !verdict.accepted ? verdict.reason : undefined;
  });
  readonly notes = computed(() => this.verdict()?.notes ?? []);
  /** True once an install is verified and waiting for the user's confirmation. */
  readonly awaitingConfirm = computed(
    () =>
      this.probe() !== undefined && this.verdict()?.accepted === true && this.audit() === undefined,
  );

  readonly rows = computed<readonly PickerRow[]>(() => {
    const audit = this.audit();
    if (audit === undefined) {
      return [];
    }
    const chosen = this.#chosen();
    const excluded = this.#excluded();
    return audit.audit.rows
      .filter((row) => row.coverage !== 'standalone')
      .map((row) => {
        const core =
          chosen[row.system] ?? row.installed[0] ?? row.download ?? row.recommended ?? '';
        const present = row.installed.includes(core);
        return {
          row,
          core,
          // A covered row is "on" because it is already served; an uncovered one
          // is on because it is the work — either way the user can switch it off.
          include: excluded[row.system] !== true,
          present,
        };
      });
  });

  readonly uncoveredRows = computed(() =>
    this.rows().filter((row) => row.row.coverage === 'uncovered'),
  );
  readonly coveredRows = computed(() =>
    this.rows().filter((row) => row.row.coverage === 'covered'),
  );
  readonly standaloneRows = computed(
    () => this.audit()?.audit.rows.filter((row) => row.coverage === 'standalone') ?? [],
  );
  readonly unrecognised = computed(() => this.audit()?.audit.unrecognised ?? []);

  /** The §21.4 arithmetic, stated before anything runs. */
  readonly plan = computed(() =>
    plannedCoreDownloads(
      this.rows().map((row): CoreDownloadRow => ({
        system: row.row.system,
        core: row.core,
        include: row.include,
        present: row.present && this.#replace()[row.row.system] !== true,
      })),
    ),
  );

  readonly summaryLine = computed(() => {
    const plan = this.plan();
    const needing = this.uncoveredRows().filter((row) => row.include).length;
    if (plan.cores.length === 0) {
      return needing === 0
        ? 'Every system with a managed core is already covered — nothing to download.'
        : 'Nothing to download for the systems you chose.';
    }
    const systems = `${needing} ${needing === 1 ? 'system needs' : 'systems need'} a core`;
    const downloads = `${plan.cores.length} ${plan.cores.length === 1 ? 'download' : 'downloads'}`;
    return `${systems} · ${downloads} · ~${formatFileSize(plan.estimatedBytes)}`;
  });

  readonly canDownload = computed(
    () =>
      this.plan().cores.length > 0 &&
      this.audit()?.canInstallCores !== false &&
      !this.busy() &&
      !this.running(),
  );
  readonly running = computed(() => {
    const run = this.run();
    return run !== undefined && !run.finished();
  });
  readonly readOnly = computed(() => this.audit()?.canInstallCores === false);
  readonly external = computed(() => this.audit()?.source === 'external');

  /**
   * §22.4: the folder this install really keeps its cores in, shown only when it
   * is *not* the assumed `<root>/cores`. Stated as a fact, never as a warning —
   * a moved `libretro_directory` is a normal thing to have done.
   */
  readonly movedCoresDir = computed(() => {
    const audit = this.audit();
    if (audit?.coresMoved === true && audit.coresDir !== undefined) {
      return audit.coresDir;
    }
    const probe = this.probe();
    return probe?.coresMoved === true ? probe.coresDir : undefined;
  });

  /**
   * §22.4 (task 23.2): RetroArch's own BIOS folder, offered when the library is
   * not already pointed at it. An **offer** — §10.2 leaves this to the user.
   */
  readonly systemDirOffer = computed(() => {
    const dir = this.audit()?.systemDir ?? this.probe()?.systemDir;
    if (dir === undefined || this.#adoptedBios()) {
      return undefined;
    }
    return sameSystemDir(dir, this.#library.settings().biosPath) ? undefined : dir;
  });
  readonly #adoptedBios = signal(false);

  /** §22.2 (task 23.3): what RetroArch calls a core, with the basename beside it. */
  coreLabel(core: string): string {
    const labels = this.audit()?.coreLabels;
    const label = labels?.[core];
    return label === undefined || label === core ? core : `${label} (${core})`;
  }

  /** Opens straight into the exe picker (*Use an existing install…*). */
  async showPicker(): Promise<void> {
    if (this.#reattach()) {
      return;
    }
    this.#reset();
    this.open.set(true);
    await this.chooseExe();
  }

  /** Opens on the audit of whatever install is configured (*Check cores*). */
  async showAudit(): Promise<void> {
    if (this.#reattach()) {
      return;
    }
    this.#reset();
    this.open.set(true);
    await this.runAudit();
  }

  /**
   * A core install still running owns this dialog (M35). Reopening shows that
   * install's progress rather than starting a fresh flow beside it — a fresh
   * flow would forget the run, re-enable **Download**, and let a second
   * install write the same cores folder at the same time.
   */
  #reattach(): boolean {
    if (!this.running()) {
      return false;
    }
    this.open.set(true);
    return true;
  }

  /**
   * Closed, by whatever means. The dialog is held open while an install runs
   * (`holdOpenWhile`), so this is never mid-install; the run itself survives
   * either way, and reopening re-attaches to it.
   */
  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
    }
  }

  /** Step 1 — pick and verify. Nothing is stored yet (§21.2). */
  async chooseExe(): Promise<void> {
    this.busy.set(true);
    const probe = await this.#launch.probeRetroArch();
    this.busy.set(false);
    if (probe === undefined) {
      return; // cancelled — leave whatever was on screen alone
    }
    this.probe.set(probe);
    this.audit.set(undefined);
  }

  /** Step 2 — confirm the verified install, then inventory it. */
  async useThisInstall(): Promise<void> {
    const probe = this.probe();
    if (probe === undefined || probe.verdict.accepted !== true) {
      return;
    }
    this.busy.set(true);
    const stored = await this.#launch.useExternalRetroArch(probe.installDir, probe.exePath);
    this.busy.set(false);
    if (!stored) {
      return;
    }
    this.#notify.success('Using your RetroArch install', probe.installDir);
    await this.runAudit();
  }

  /** Step 3 — the inventory and the join (§21.3). */
  async runAudit(): Promise<void> {
    this.busy.set(true);
    const audit = await this.#launch.auditCores(
      this.#store.systems().map((system) => ({ system: system.key, games: system.gameCount })),
    );
    this.busy.set(false);
    if (audit === undefined) {
      return;
    }
    this.audit.set(audit);
    this.#chosen.set({});
    this.#excluded.set({});
    this.#replace.set({});
  }

  /** The system's own name, so a row reads "Game Boy Advance", not "gba". */
  displayNameFor(system: string): string {
    return this.#store.systems().find((entry) => entry.key === system)?.displayName ?? system;
  }

  coreFor(row: PickerRow): string {
    return row.core;
  }

  setCore(row: PickerRow, core: string): void {
    this.#chosen.update((current) => ({ ...current, [row.row.system]: core }));
  }

  toggleInclude(row: PickerRow): void {
    this.#excluded.update((current) => ({
      ...current,
      [row.row.system]: current[row.row.system] !== true,
    }));
  }

  isReplacing(row: PickerRow): boolean {
    return this.#replace()[row.row.system] === true;
  }

  /** Re-downloading over a core that is already there is always explicit (§21.9). */
  toggleReplace(row: PickerRow): void {
    this.#replace.update((current) => ({
      ...current,
      [row.row.system]: current[row.row.system] !== true,
    }));
  }

  /**
   * §22.3 (task 23.4): the same download, with the final move elevated. Offered
   * beside — never instead of — §21.4's steer to the managed install, because
   * elevating is a real decision and the managed copy is the answer that needs
   * no permission at all.
   */
  async installElevated(): Promise<void> {
    await this.install({ elevate: true });
  }

  /**
   * Step 4 — store the per-system choices, then fetch the deduplicated set.
   *
   * The overrides matter as much as the download: a system covered by an
   * alternate is only *really* covered once the launch resolves to that core, so
   * every included row whose choice differs from the table's recommendation is
   * written as a per-system override (§21.5 made those authoritative).
   */
  async install(options: { elevate?: boolean } = {}): Promise<void> {
    if (this.busy() || this.running()) {
      return;
    }
    this.busy.set(true);
    const selection: CoreInstallChoice[] = [];
    for (const row of this.rows()) {
      if (!row.include || row.core === '') {
        continue;
      }
      if (row.core !== row.row.recommended) {
        await this.#launch.configure({
          setEmulator: { system: row.row.system, kind: 'retroarch', core: row.core },
        });
      }
      const replace = this.isReplacing(row);
      if (!row.present || replace) {
        selection.push({
          system: row.row.system,
          core: row.core,
          ...(replace ? { replace: true } : {}),
        });
      }
    }
    this.busy.set(false);

    if (selection.length === 0) {
      this.#notify.success('Nothing to download', 'Your install already covers those systems.');
      return;
    }
    const run = this.#launch.installCores(
      selection,
      options.elevate === true ? { elevate: true } : {},
    );
    if (run === undefined) {
      return;
    }
    this.elevatedNote.set(undefined);
    this.run.set(run);
    run.completion.then(
      (result) => {
        // §22.3: a declined UAC prompt is an outcome, not a failure — the task
        // completed, nothing was written, and the downloads are kept.
        const elevated = (result as LibraryPrepareLaunchResult | undefined)?.elevated;
        if (elevated?.status === 'declined') {
          this.elevatedNote.set(UAC_DECLINED_MESSAGE);
          // An outcome rather than an error — but the user asked for an install
          // and did not get one, so it must not arrive looking like a success.
          this.#notify.failure('Nothing was installed', 'Windows did not grant permission.');
          return;
        }
        if (elevated?.status === 'failed') {
          this.elevatedNote.set(elevatedFailureMessage(elevated.moved, selection.length));
          return;
        }
        this.#notify.success(
          'Cores installed',
          `${this.plan().cores.length} downloaded into your RetroArch.`,
        );
        void this.runAudit();
      },
      () => undefined,
    );
  }

  /**
   * §22.4 (task 23.2): adopt RetroArch's `system_directory` as the library's
   * BIOS folder, because the user said so. Nothing is adopted silently, and the
   * launch override (§11.4) keeps pointing RetroArch at the library either way —
   * so this only changes where the app *looks*, never what RetroArch is told.
   */
  async adoptSystemDir(): Promise<void> {
    const dir = this.systemDirOffer();
    if (dir === undefined || this.busy()) {
      return;
    }
    this.busy.set(true);
    const stored = await this.#library.updateSettings({ biosPath: dir });
    this.busy.set(false);
    if (stored) {
      this.#adoptedBios.set(true);
      this.#notify.success('Using RetroArch’s BIOS folder', dir);
    }
  }

  /** Keeps the offer from coming back for this session, without changing anything. */
  dismissSystemDir(): void {
    this.#adoptedBios.set(true);
  }

  /** A read-only install cannot receive files — offer the managed one (§21.4). */
  async useManagedInstead(): Promise<void> {
    this.busy.set(true);
    const switched = await this.#launch.configure({ retroarchDir: '' });
    this.busy.set(false);
    if (switched) {
      this.probe.set(undefined);
      this.#notify.info(
        'Switched to the app-managed RetroArch',
        'Cores will be downloaded there instead.',
      );
      await this.runAudit();
    }
  }

  cancel(): void {
    void this.run()?.cancel();
  }

  #reset(): void {
    this.probe.set(undefined);
    this.audit.set(undefined);
    // An unfinished run is never dropped: it is the only guard against a
    // second, concurrent install (M35).
    if (!this.running()) {
      this.run.set(undefined);
    }
    this.showCovered.set(false);
    this.elevatedNote.set(undefined);
    this.#chosen.set({});
    this.#excluded.set({});
    this.#replace.set({});
  }
}
