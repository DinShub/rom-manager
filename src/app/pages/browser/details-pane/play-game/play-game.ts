import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';
import { HlmProgressImports } from '@spartan-ng/helm/progress';
import { HlmTooltipImports } from '@spartan-ng/helm/tooltip';

import type {
  EmulatorPathProblem,
  LaunchResolution,
} from '../../../../../shared/launch/launch-ipc';
import type { EmulatorConfig, EmulatorKind } from '../../../../../shared/launch/launch-settings';
import { ROM_PLACEHOLDER } from '../../../../../shared/launch/launch-settings';
import type { IndexedGame } from '../../../../../shared/library/library-index';
import { LaunchService } from '../../../../core/play/launch.service';
import { LibraryStore } from '../../../../core/library/library-store';
import { HoldOpenWhile } from '../../../../core/ui/hold-open';
import { NotificationService } from '../../../../core/ui/notification.service';
import type { TaskRun } from '../../../../core/ipc/task.service';

type Phase =
  | 'first-launch'
  | 'preparing'
  | 'blocked'
  /**
   * §23.5: the other device has changes for this game that have not arrived.
   * Deliberately **not** a variant of `blocked` — it is a warning with two real
   * choices, and Q33 resolved that it must never stop a launch (someone whose
   * handheld is not with them still gets to play).
   */
  | 'outstanding-saves'
  | 'emulator-invalid';

/**
 * The Play action for a game (§11.5, task 13.9).
 *
 * Self-contained like the scrape and rom-manage dialogs: it reads the selected
 * game itself, shows a Play button (or a Running/Stop pair), and runs the launch
 * flow — resolve, first-launch prompt when nothing is configured, a cancellable
 * prepare (download) step when RetroArch or the core is missing, and a BIOS
 * warning when a required BIOS is absent (§11.4). The managed download appears in
 * the global task surface for free; here it drives a small progress dialog too.
 */
@Component({
  selector: 'app-play-game',
  imports: [
    FormsModule,
    HlmButtonImports,
    HlmDialogImports,
    HlmInputImports,
    HlmProgressImports,
    HlmTooltipImports,
    NgIcon,
    HoldOpenWhile,
  ],
  templateUrl: './play-game.html',
  styleUrl: './play-game.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlayGame {
  readonly #store = inject(LibraryStore);
  readonly #launch = inject(LaunchService);
  readonly #notify = inject(NotificationService);

  readonly game = this.#store.selectedGame;
  readonly available = this.#launch.available;

  /** The running-game handle for the selected game, when it is playing now. */
  readonly running = computed(() => {
    const game = this.game();
    return game === undefined ? undefined : this.#launch.runningFor(game.romPath);
  });

  readonly open = signal(false);
  readonly phase = signal<Phase>('first-launch');
  readonly busy = signal(false);
  readonly resolution = signal<LaunchResolution | undefined>(undefined);

  // Broken-emulator recovery state (§17.4).
  readonly emulatorProblem = signal<EmulatorPathProblem | undefined>(undefined);
  readonly emulatorKindLabel = computed(() =>
    this.emulatorProblem()?.kind === 'retroarch' ? 'RetroArch folder' : 'emulator',
  );

  // First-launch prompt state.
  readonly chosenKind = signal<EmulatorKind>('retroarch');
  readonly executablePath = signal('');
  readonly argsTemplate = signal(ROM_PLACEHOLDER);

  // Prepare (download) task state.
  readonly prepareRun = signal<TaskRun | undefined>(undefined);
  readonly preparePercent = computed(() => this.prepareRun()?.percent());
  readonly prepareMessage = computed(() => this.prepareRun()?.progress()?.message ?? 'Preparing…');

  readonly dialogHeader = computed(() => {
    switch (this.phase()) {
      case 'first-launch':
        return 'How should this game launch?';
      case 'preparing':
        return 'Preparing RetroArch';
      case 'blocked':
        return this.misnamedBios().length > 0 && this.missingBios().length === 0
          ? 'A BIOS has the wrong name'
          : 'A required BIOS is missing';
      case 'outstanding-saves':
        return 'A newer save may be on the way';
      case 'emulator-invalid':
        return 'That emulator could not be found';
    }
  });

  readonly standalonePreferred = computed(() => this.resolution()?.standalonePreferred === true);
  readonly recommendedCore = computed(() => this.resolution()?.recommendedCore);
  /** On disk, but under a name the core will not look for: *Fix name*, not an import. */
  readonly misnamedBios = computed(() => this.resolution()?.bios.misnamed ?? []);
  /** Not on disk at all. The gate lists a misnamed one as missing too. */
  readonly missingBios = computed(() => {
    const present = new Set(this.misnamedBios().map((file) => file.requirement.filename));
    return (this.resolution()?.bios.missing ?? []).filter((bios) => !present.has(bios.filename));
  });
  /** §23.5's warning, present only when there is one to show. */
  readonly outstandingSaves = computed(() => {
    const saves = this.resolution()?.saves;
    return saves?.status === 'outstanding' ? saves : undefined;
  });
  readonly biosChecked = computed(() => this.resolution()?.bios.checked === true);

  /** Play — resolve, then prompt / prepare / warn / spawn as the resolution says. */
  async onPlay(): Promise<void> {
    const game = this.game();
    if (game === undefined || !this.available() || this.busy() || this.running() !== undefined) {
      return;
    }
    this.busy.set(true);
    const resolution = await this.#launch.resolve(game);
    this.busy.set(false);
    if (resolution === undefined) {
      return;
    }
    this.resolution.set(resolution);

    if (resolution.needsFirstLaunch) {
      this.#openFirstLaunch(resolution);
      return;
    }
    await this.#continue(game, resolution);
  }

  /** Stop a running game. */
  stop(): void {
    const running = this.running();
    if (running !== undefined) {
      void this.#launch.terminate(running.launchId);
    }
  }

  onVisible(visible: boolean): void {
    if (!visible && this.phase() !== 'preparing') {
      this.open.set(false);
    }
  }

  chooseKind(kind: EmulatorKind): void {
    this.chosenKind.set(kind);
  }

  async browseExecutable(): Promise<void> {
    const game = this.game();
    const chosen = await this.#launch.chooseExecutable(game?.system);
    if (chosen !== undefined) {
      this.executablePath.set(chosen);
    }
  }

  /** Whether the first-launch prompt can be confirmed with the current inputs. */
  readonly canConfirm = computed(() =>
    this.chosenKind() === 'retroarch'
      ? !this.standalonePreferred()
      : this.executablePath().trim() !== '',
  );

  /** Confirm the first-launch prompt, store the config, then continue the launch. */
  async confirmFirstLaunch(): Promise<void> {
    const game = this.game();
    if (game === undefined || !this.canConfirm() || this.busy()) {
      return;
    }
    const config = this.#buildConfig(game);
    if (config === undefined) {
      return;
    }
    this.busy.set(true);
    const ok = await this.#launch.configure({ setEmulator: config });
    if (!ok) {
      this.busy.set(false);
      return;
    }
    const resolution = await this.#launch.resolve(game);
    this.busy.set(false);
    if (resolution === undefined) {
      this.open.set(false);
      return;
    }
    this.resolution.set(resolution);
    this.open.set(false);
    await this.#continue(game, resolution);
  }

  cancelPrepare(): void {
    void this.prepareRun()?.cancel();
  }

  dismiss(): void {
    this.open.set(false);
  }

  #buildConfig(game: IndexedGame): EmulatorConfig | undefined {
    if (this.chosenKind() === 'custom') {
      const executablePath = this.executablePath().trim();
      if (executablePath === '') {
        return undefined;
      }
      const template = this.argsTemplate().trim();
      return {
        system: game.system,
        kind: 'custom',
        executablePath,
        argsTemplate: template === '' ? ROM_PLACEHOLDER : template,
      };
    }
    return { system: game.system, kind: 'retroarch' };
  }

  #openFirstLaunch(resolution: LaunchResolution): void {
    // Steer a standalone-only system straight to a custom emulator (§11.3).
    this.chosenKind.set(resolution.standalonePreferred ? 'custom' : 'retroarch');
    this.executablePath.set('');
    this.argsTemplate.set(ROM_PLACEHOLDER);
    this.phase.set('first-launch');
    this.open.set(true);
  }

  /** After resolution: warn on a blocked BIOS, prepare if needed, else spawn. */
  async #continue(game: IndexedGame, resolution: LaunchResolution): Promise<void> {
    if (resolution.bios.blocked) {
      this.phase.set('blocked');
      this.open.set(true);
      return;
    }
    // §23.5, and only once per Play: `playAnyway` re-enters through `#launchNow`,
    // which skips this check rather than asking again.
    if (resolution.saves?.status === 'outstanding') {
      this.phase.set('outstanding-saves');
      this.open.set(true);
      return;
    }
    const needsPrepare =
      resolution.kind === 'retroarch' && (!resolution.retroarchReady || !resolution.coreReady);
    if (needsPrepare) {
      await this.#prepareThenPlay(game);
      return;
    }
    await this.#doPlay(game);
  }

  /**
   * *Play anyway* from the §23.5 warning. The user has been told what will most
   * likely happen and chosen to go ahead, so this continues past the check —
   * asking twice would be the blocking behaviour Q33 refuses, with extra steps.
   */
  async playAnyway(): Promise<void> {
    const game = this.game();
    const resolution = this.resolution();
    if (game === undefined || resolution === undefined) {
      return;
    }
    this.open.set(false);
    await this.#continue(game, { ...resolution, saves: { status: 'clear' } });
  }

  /** *Wait* — close and leave the save to arrive. Nothing is launched. */
  waitForSaves(): void {
    this.open.set(false);
  }

  async #prepareThenPlay(game: IndexedGame): Promise<void> {
    const run = this.#launch.startPrepare([game.system]);
    if (run === undefined) {
      return;
    }
    this.prepareRun.set(run);
    this.phase.set('preparing');
    this.open.set(true);
    try {
      await run.completion;
    } catch {
      // A cancel or failure surfaces through the task's own error toast; leave the
      // dialog for the user to close.
      this.open.set(false);
      return;
    }
    this.open.set(false);
    await this.#doPlay(game);
  }

  async #doPlay(game: IndexedGame): Promise<void> {
    const result = await this.#launch.play(game);
    if (result === undefined) {
      return;
    }
    if (result.launched) {
      this.#notify.success('Launching', game.basename);
      this.open.set(false);
      return;
    }
    switch (result.reason) {
      case 'bios-blocked':
        this.resolution.update((current) =>
          current === undefined || result.bios === undefined
            ? current
            : { ...current, bios: result.bios },
        );
        this.phase.set('blocked');
        this.open.set(true);
        break;
      case 'needs-first-launch':
      case 'not-configured': {
        const resolution = this.resolution();
        if (resolution !== undefined) {
          this.#openFirstLaunch(resolution);
        }
        break;
      }
      case 'no-core':
        this.#notify.info(
          'Standalone emulator needed',
          'RetroArch has no core for this system — set a custom emulator in Settings.',
        );
        break;
      case 'needs-preparation':
        this.#notify.info('Preparation needed', 'RetroArch or the core still needs downloading.');
        break;
      case 'emulator-path-invalid':
        if (result.emulator !== undefined) {
          this.emulatorProblem.set(result.emulator);
          this.phase.set('emulator-invalid');
          this.open.set(true);
        }
        break;
      case 'launch-failed':
        // The emulator was spawned and refused to start. This used to be
        // unreachable, because a launch reported success before the child had
        // said anything at all — so the user was told "Launching" and then
        // watched for a window that never came.
        this.#notify.failure(
          'The emulator did not start',
          result.detail ?? 'Windows would not run it. Check the emulator in Settings.',
        );
        break;
      default:
        break;
    }
  }

  /** §17.4 recovery — switch the broken emulator to managed RetroArch, then retry. */
  useManagedEmulator(): Promise<void> {
    return this.#recover((problem) => this.#launch.useManagedRetroArch(problem));
  }

  /** §17.4 recovery — re-point the broken emulator path, then retry. */
  repointEmulator(): Promise<void> {
    return this.#recover((problem) => this.#launch.repointEmulator(problem));
  }

  /** Applies a recovery fix and, if it took, re-resolves and continues the launch. */
  async #recover(fix: (problem: EmulatorPathProblem) => Promise<boolean>): Promise<void> {
    const problem = this.emulatorProblem();
    const game = this.game();
    if (problem === undefined || game === undefined || this.busy()) {
      return;
    }
    this.busy.set(true);
    const ok = await fix(problem);
    this.busy.set(false);
    if (!ok) {
      return; // cancelled or failed — leave the dialog for another try
    }
    this.open.set(false);
    await this.#retry(game);
  }

  async #retry(game: IndexedGame): Promise<void> {
    const resolution = await this.#launch.resolve(game);
    if (resolution === undefined) {
      return;
    }
    this.resolution.set(resolution);
    await this.#continue(game, resolution);
  }
}
