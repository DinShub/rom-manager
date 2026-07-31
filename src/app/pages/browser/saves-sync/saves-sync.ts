import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmInputImports } from '@spartan-ng/helm/input';

import { formatFileSize } from '../../../core/library/game-details';
import { SyncService } from '../../../core/sync/sync.service';
import { NotificationService } from '../../../core/ui/notification.service';

/**
 * Settings ▸ **Saves & sync** (§23.14, task 27.8).
 *
 * The shape follows §23's tiers, and so does what it refuses to do. The section
 * is useful with Syncthing **not installed at all** — that state gets the same
 * space as any other, points at the guide, and offers a link rather than a fix
 * (§23.1: the app never installs, starts or manages the daemon).
 *
 * Everything below the shared-folder row degrades: no daemon means no folder
 * buttons, no pairing, no transfer line — and the manual still works, which is
 * the test §23.16 sets for whether the tiers are optional or quietly
 * load-bearing.
 *
 * The transfer line is a **passive panel, not a task** (§23.11). There is no
 * cancel button because the app is not performing the transfer, and a cancel
 * button here would be a button that lies.
 */
@Component({
  selector: 'app-saves-sync',
  imports: [FormsModule, HlmBadgeImports, HlmButtonImports, HlmInputImports, NgIcon],
  templateUrl: './saves-sync.html',
  styleUrl: './saves-sync.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SavesSync {
  readonly sync = inject(SyncService);
  readonly #notify = inject(NotificationService);

  /** The pasted-id field (§23.11's fallback when there is no card in a reader). */
  readonly pastedId = signal('');
  readonly deviceName = signal('muOS handheld');
  readonly showPairing = signal(false);
  readonly showMaintenance = signal(false);

  readonly settings = this.sync.settings;
  readonly savestates = computed(() => this.settings().syncSavestates);
  readonly scanAfterPlay = computed(() => this.settings().scanAfterPlay);
  readonly warnOnOutstanding = computed(() => this.settings().warnOnOutstanding);

  /** Only meaningful once a folder exists — pairing before that shares nothing. */
  readonly canPair = computed(() => this.sync.ready() && this.sync.folder() !== undefined);

  /**
   * §23.4's checks on the folders being adopted, de-duplicated across the pair —
   * reported, never fixed, because they belong to whoever set them up.
   */
  readonly adoptionProblems = computed(() => {
    const adoption = this.sync.adoption();
    return adoption === undefined
      ? []
      : [...new Set([...adoption.saves.problems, ...adoption.states.problems])];
  });

  readonly formatFileSize = formatFileSize;

  async refresh(): Promise<void> {
    await this.sync.refresh();
    await this.sync.scanSaves();
  }

  /**
   * Picks the folder whose `file/` and `state/` children hold both kinds — the
   * shape the app creates. Only offered when the app is not using an adopted
   * pair, where the two directories are independent (task 27.13).
   */
  async chooseFolder(): Promise<void> {
    const path = await this.sync.chooseDirectory('saves');
    if (path !== undefined) {
      await this.sync.configure({ sharedSavesPath: path });
    }
  }

  /**
   * Re-points one half of an adopted pair.
   *
   * The other half is passed through explicitly because the pair is stored as
   * both-or-neither: sending one alone would drop the settings back to
   * unconfigured, which looks like the app forgetting where the saves went.
   */
  async chooseAdoptedFolder(kind: 'saves' | 'states'): Promise<void> {
    const chosen = await this.sync.chooseDirectory(kind);
    if (chosen === undefined) {
      return;
    }
    const saveDir = kind === 'saves' ? chosen : this.sync.saveDir();
    const stateDir = kind === 'states' ? chosen : this.sync.stateDir();
    if (saveDir === undefined || stateDir === undefined) {
      return;
    }
    await this.sync.configure({ saveDir, stateDir });
  }

  /** Stops the app choosing save folders at all — back to RetroArch's own. */
  async stopOverriding(): Promise<void> {
    await this.sync.configure({ sharedSavesPath: '', saveDir: '', stateDir: '' });
  }

  async toggleSavestates(): Promise<void> {
    await this.sync.configure({ syncSavestates: !this.savestates() });
    // The choice compiles to an ignore line, so it only takes effect once the
    // patterns are rewritten — doing that here keeps the switch honest.
    if (this.sync.folder() !== undefined) {
      await this.sync.writeIgnores();
    }
  }

  async toggleScanAfterPlay(): Promise<void> {
    await this.sync.configure({ scanAfterPlay: !this.scanAfterPlay() });
  }

  async toggleWarnOnOutstanding(): Promise<void> {
    await this.sync.configure({ warnOnOutstanding: !this.warnOnOutstanding() });
  }

  /** §23.11: learn the handheld's id from a card in a reader, then pair PC-first. */
  async pairFromCard(): Promise<void> {
    const cardRoot = await this.sync.chooseDirectory('card');
    if (cardRoot !== undefined) {
      await this.sync.pair({ cardRoot, name: this.deviceName().trim() });
    }
  }

  /** The fallback: an id read off the device's own screen (§23.11). */
  async pairFromId(): Promise<void> {
    const deviceId = this.pastedId().trim();
    if (deviceId === '') {
      return;
    }
    await this.sync.pair({ deviceId, name: this.deviceName().trim() });
    this.pastedId.set('');
  }

  /** Every manual fallback needs this PC's id, so it is one click away. */
  async copyMyId(): Promise<void> {
    const id = this.sync.myId();
    if (id === undefined) {
      return;
    }
    await navigator.clipboard.writeText(id);
    this.#notify.success('Device ID copied');
  }

  openSyncthingSite(): void {
    window.open('https://syncthing.net/downloads/', '_blank', 'noopener');
  }

  openWebUi(): void {
    const presence = this.sync.presence();
    if (presence?.status === 'ready') {
      window.open(presence.baseUrl, '_blank', 'noopener');
    }
  }
}
