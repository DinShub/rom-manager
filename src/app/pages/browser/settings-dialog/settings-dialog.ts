import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NgIcon } from '@ng-icons/core';
import { HlmBadgeImports } from '@spartan-ng/helm/badge';
import { HlmButtonImports } from '@spartan-ng/helm/button';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';
import { HlmInputImports } from '@spartan-ng/helm/input';

import type { AppInfo } from '../../../../shared/ipc/contract';
import type { EmulatorConfig, EmulatorKind } from '../../../../shared/launch/launch-settings';
import type { GamelistLocation, GamelistLocationMode } from '../../../../shared/library/layout';
import { MEDIA_TYPES } from '../../../../shared/library/media';
import type { MediaType } from '../../../../shared/library/media';
import { SELECTABLE_REGIONS } from '../../../../shared/scrape/region';
import { mediaLabel } from '../../../core/media/media-slots';
import { UpdateService } from '../../../core/app/update.service';
import { BiosService } from '../../../core/bios/bios.service';
import { IpcService } from '../../../core/ipc/ipc.service';
import { LibraryService } from '../../../core/library/library.service';
import { LibraryStore } from '../../../core/library/library-store';
import { LaunchService } from '../../../core/play/launch.service';
import { ScraperService } from '../../../core/scrape/scraper.service';
import { SyncService } from '../../../core/sync/sync.service';
import { HoldOpenWhile } from '../../../core/ui/hold-open';
import { NotificationService } from '../../../core/ui/notification.service';
import { ViewPreferencesService } from '../../../core/ui/view-preferences';
import { RetroArchSetup } from '../retroarch-setup/retroarch-setup';
import { SavesSync } from '../saves-sync/saves-sync';
import type { TaskRun } from '../../../core/ipc/task.service';

interface GamelistOption {
  readonly mode: GamelistLocationMode;
  readonly label: string;
  readonly hint: string;
}

/** The four gamelist locations (§6, task 4.5), described for the settings form. */
const GAMELIST_OPTIONS: readonly GamelistOption[] = [
  {
    mode: 'gamelists',
    label: 'gamelists/',
    hint: 'The ES-DE default — a sibling of Roms and Data.',
  },
  { mode: 'roms', label: 'Roms/<system>/', hint: 'Beside the ROMs, where older forks keep them.' },
  { mode: 'data', label: 'Data/<system>/', hint: 'Inside the media folder.' },
  {
    mode: 'custom',
    label: 'Custom folder…',
    hint: 'A folder you choose, even outside the library.',
  },
];

/**
 * The consolidated settings dialog (§10.1) — one place for every preference the
 * app keeps: the library root and recents, where gamelists live, the optional
 * ScreenScraper account, the media a scrape downloads by default, a region
 * preference, and the thumbnail cache. It folds in the standalone scraper dialog
 * Phase 7 stood up (task 7.1), which no longer has its own button.
 *
 * Thin by design: it renders `LibraryService`/`ViewPreferencesService`/
 * `ScraperService` signals and calls their methods. The only local state is the
 * two write-only scraper fields (§7.2) and the fetched app-info paths.
 */
@Component({
  selector: 'app-settings-dialog',
  imports: [
    FormsModule,
    HlmBadgeImports,
    HlmButtonImports,
    HlmDialogImports,
    HlmInputImports,
    HoldOpenWhile,
    NgIcon,
    RetroArchSetup,
    SavesSync,
  ],
  templateUrl: './settings-dialog.html',
  styleUrl: './settings-dialog.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsDialog {
  readonly library = inject(LibraryService);
  readonly #preferences = inject(ViewPreferencesService);
  readonly #scraper = inject(ScraperService);
  readonly #bios = inject(BiosService);
  readonly #launch = inject(LaunchService);
  readonly update = inject(UpdateService);
  readonly #store = inject(LibraryStore);
  readonly #ipc = inject(IpcService);
  readonly #notify = inject(NotificationService);
  readonly #sync = inject(SyncService);

  readonly available = this.#ipc.available;
  readonly open = signal(false);
  readonly appInfo = signal<AppInfo | undefined>(undefined);
  readonly clearing = signal(false);

  // --- library ---------------------------------------------------------------
  readonly settings = this.library.settings;
  readonly root = this.library.libraryRoot;
  readonly recents = computed(() =>
    this.library.recentRoots().filter((recent) => recent !== this.root()),
  );

  // --- gamelist location -----------------------------------------------------
  readonly gamelistOptions = GAMELIST_OPTIONS;
  readonly gamelistMode = computed(() => this.settings().gamelistLocation.mode);
  readonly gamelistCustomPath = computed(() => this.settings().gamelistLocation.path);

  // --- default scrape media (§7.4, task 7.12) --------------------------------
  readonly allMediaTypes = MEDIA_TYPES;
  readonly defaultMedia = computed(() => this.#preferences.preferences().scrapeMediaTypes);
  readonly mediaLabelFor = mediaLabel;
  /** Memoised membership, rebuilt only when the set changes (cf. orphan-cleanup). */
  readonly #selectedMedia = computed(() => new Set(this.defaultMedia()));

  // --- region preference (§7.3) ----------------------------------------------
  readonly regions = SELECTABLE_REGIONS;
  readonly regionChain = computed(() => this.settings().scraperRegionChain);
  readonly #selectedRegions = computed(() => new Set(this.regionChain()));

  // --- BIOS folder (§10.2, task 12.2) ----------------------------------------
  readonly biosPath = computed(() => this.settings().biosPath);

  // --- launching / emulators (§11.1, tasks 13.1, 13.9–13.10) -----------------
  readonly defaultKind = computed(() => this.settings().launch.defaultKind);
  readonly retroarchDir = computed(() => this.settings().launch.retroarchDir);
  /** True when that folder is the user's own install rather than the app's (§21.2). */
  readonly externalRetroArch = computed(
    () => this.settings().launch.retroarchSource === 'external',
  );
  readonly retroarchSetup = viewChild(RetroArchSetup);
  /** The per-system overrides, as a stable, sorted list for the settings table. */
  readonly emulatorOverrides = computed<readonly EmulatorConfig[]>(() =>
    Object.values(this.settings().launch.emulators).sort((a, b) =>
      a.system.localeCompare(b.system),
    ),
  );
  /** Every present system's key — the scope of "Prepare launching" (§11.5). */
  readonly presentSystems = computed(() => this.#store.systems().map((system) => system.key));
  readonly prepareRun = signal<TaskRun | undefined>(undefined);
  readonly preparing = computed(() => {
    const run = this.prepareRun();
    return run !== undefined && !run.finished();
  });

  // --- updates (§20.6, task 20.10) -------------------------------------------
  /** When the updater last completed a check, in the user's own locale. */
  readonly lastCheckedLabel = computed(() => {
    const iso = this.update.lastCheckedAt();
    if (iso === undefined) {
      return undefined;
    }
    const at = new Date(iso);
    return Number.isNaN(at.getTime()) ? undefined : at.toLocaleString();
  });

  // --- thumbnails (open question Q3) -----------------------------------------
  readonly thumbnailDir = computed(() => this.settings().thumbnailCacheDir);
  /** Where the cache actually sits, custom or the default under userData. */
  readonly thumbnailLocation = computed(() => {
    const base = this.thumbnailDir() ?? this.appInfo()?.userDataPath;
    return base === undefined ? undefined : `${base}\\thumbnails`;
  });

  // --- scraper account (§7.1, folded in from the old dialog) -----------------
  readonly scraperStatus = this.#scraper.status;
  readonly scraperConnection = this.#scraper.connection;
  readonly scraperConfigured = this.#scraper.configured;
  readonly scraperTesting = this.#scraper.testing;
  readonly savingScraper = signal(false);
  readonly ssid = signal('');
  readonly sspassword = signal('');

  readonly scraperAccount = computed(() => {
    const connection = this.scraperConnection();
    return connection.state === 'connected' ? connection.account : undefined;
  });
  readonly scraperConnectionError = computed(() => {
    const connection = this.scraperConnection();
    return connection.state === 'error' ? connection.message : undefined;
  });
  readonly memberError = computed(() => {
    const hasId = this.ssid().trim() !== '';
    const hasPassword = this.sspassword() !== '' || this.scraperStatus().hasSsPassword;
    if (hasId && !hasPassword) {
      return 'Enter the member password, or clear the member id.';
    }
    if (!hasId && this.sspassword() !== '') {
      return 'Enter the member id, or clear the member password.';
    }
    return '';
  });
  readonly canSaveScraper = computed(() => this.memberError() === '');

  async show(): Promise<void> {
    this.ssid.set(this.scraperStatus().ssid);
    this.sspassword.set('');
    this.open.set(true);
    // §23: probing means filesystem reads and an HTTP call, so it happens when
    // the panel that shows it is opened — never on every start.
    void this.#sync.refresh();
    void this.#sync.scanSaves();
    // Live while the panel is open, and only while it is open (§23.11).
    void this.#sync.startWatching();
    if (this.appInfo() === undefined && this.available()) {
      try {
        this.appInfo.set(await this.#ipc.appInfo());
      } catch {
        // The thumbnail-location line simply stays blank; nothing else needs it.
      }
    }
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      void this.#sync.stopWatching();
      this.open.set(false);
    }
  }

  // --- library actions -------------------------------------------------------
  changeLibrary(): void {
    void this.library.chooseRoot();
  }

  openRecent(path: string): void {
    void this.library.openRoot(path);
  }

  forgetRecent(path: string): void {
    void this.library.forgetRoot(path);
  }

  async toggleWatch(): Promise<void> {
    const next = !this.settings().watchLibrary;
    if (await this.library.updateSettings({ watchLibrary: next })) {
      this.#notify.success(
        next ? 'Watching the library for changes' : 'Stopped watching the library',
      );
    }
  }

  // --- gamelist actions ------------------------------------------------------
  async chooseGamelistMode(mode: GamelistLocationMode): Promise<void> {
    if (mode === this.gamelistMode() && mode !== 'custom') {
      return;
    }
    let location: GamelistLocation;
    if (mode === 'custom') {
      const path = await this.library.chooseDirectory(
        'Choose the folder that holds your gamelists',
      );
      if (path === undefined) {
        return; // Cancelled — leave the current location untouched.
      }
      location = { mode: 'custom', path };
    } else {
      location = { mode };
    }
    if (await this.library.setGamelistLocation(location)) {
      this.#notify.info('Gamelist location updated', 'Rescanning the library…');
    }
  }

  // --- default media actions -------------------------------------------------
  isDefaultMedia(type: MediaType): boolean {
    return this.#selectedMedia().has(type);
  }

  toggleDefaultMedia(type: MediaType): void {
    const current = this.defaultMedia();
    const next = current.includes(type)
      ? current.filter((item) => item !== type)
      : [...current, type];
    // Undefined system = set the global default only, not a per-system override.
    this.#preferences.setScrapeMediaTypes(undefined, next);
  }

  // --- region actions --------------------------------------------------------
  isRegionSelected(code: string): boolean {
    return this.#selectedRegions().has(code);
  }

  async toggleRegion(code: string): Promise<void> {
    const selected = new Set(this.regionChain());
    if (selected.has(code)) {
      selected.delete(code);
    } else {
      selected.add(code);
    }
    // Kept in the canonical region order, so the chain is stable however chips
    // were clicked; the filename's own tags still come first at scrape time.
    const chain = this.regions.map((region) => region.code).filter((c) => selected.has(c));
    await this.library.updateSettings({ scraperRegionChain: chain });
  }

  // --- BIOS folder actions (§10.2, task 12.2) --------------------------------
  async chooseBiosDir(): Promise<void> {
    const path = await this.library.chooseDirectory('Choose the folder that holds your BIOS files');
    if (path !== undefined && (await this.library.updateSettings({ biosPath: path }))) {
      this.#bios.rescan(); // scan the newly chosen folder
      this.#notify.success('BIOS folder changed', 'Rescanning for BIOS files…');
    }
  }

  async useDefaultBiosDir(): Promise<void> {
    if (await this.library.updateSettings({ biosPath: '' })) {
      this.#bios.rescan();
      this.#notify.success(
        'BIOS folder back to the default',
        'The BIOS folder in the library root.',
      );
    }
  }

  // --- launching / emulator actions (§11.1, tasks 13.1, 13.9–13.10) ----------
  async setDefaultKind(kind: EmulatorKind): Promise<void> {
    if (kind === this.defaultKind()) {
      return;
    }
    if (await this.#launch.configure({ defaultKind: kind })) {
      this.#notify.success(
        kind === 'retroarch' ? 'Default: managed RetroArch' : 'Default: a custom emulator',
      );
    }
  }

  async chooseRetroArchDir(): Promise<void> {
    const path = await this.library.chooseDirectory('Choose where to keep RetroArch');
    if (path !== undefined && (await this.#launch.configure({ retroarchDir: path }))) {
      this.#notify.success('RetroArch folder changed');
    }
  }

  async useDefaultRetroArchDir(): Promise<void> {
    if (await this.#launch.configure({ retroarchDir: '' })) {
      this.#notify.success('RetroArch will be kept in the default app folder');
    }
  }

  /** §21.2 — pick your own RetroArch, verify it, then fill only its gaps. */
  useExistingRetroArch(): void {
    void this.retroarchSetup()?.showPicker();
  }

  /** §21.4's standing action: an install changes, and a library gains systems. */
  checkCores(): void {
    void this.retroarchSetup()?.showAudit();
  }

  async forgetEmulator(system: string): Promise<void> {
    if (await this.#launch.configure({ forgetEmulator: system })) {
      this.#notify.success(`Reset the emulator for ${system}`);
    }
  }

  /** Pre-download RetroArch and every present system's core (§11.5, task 13.10). */
  prepareLaunching(): void {
    if (this.preparing()) {
      return;
    }
    const run = this.#launch.startPrepare(this.presentSystems());
    if (run === undefined) {
      return;
    }
    this.prepareRun.set(run);
    run.completion.then(
      () =>
        this.#notify.success(
          'Launcher ready',
          'RetroArch and the recommended cores are downloaded.',
        ),
      () => undefined,
    );
  }

  // --- update actions (§20.3's single switch) --------------------------------
  async toggleAutomaticUpdates(): Promise<void> {
    const next = !this.update.automatic();
    if (await this.update.setAutomatic(next)) {
      this.#notify.success(
        next ? 'Checking for updates automatically' : 'Automatic update checks are off',
        next ? undefined : 'Use Check now whenever you want to look.',
      );
    }
  }

  /**
   * §22.1: hold automatic checks on a metered connection. Only the automatic
   * ones — the toggle's hint says so, because a switch that looked like it
   * turned updating off would be a worse lie than no switch at all.
   */
  async toggleMeteredSkip(): Promise<void> {
    const next = !this.update.skipOnMetered();
    if (await this.update.setSkipOnMetered(next)) {
      this.#notify.success(
        next
          ? 'Automatic checks will wait for an unmetered connection'
          : 'Automatic checks will run on any connection',
        next ? 'Check now still works whenever you ask.' : undefined,
      );
    }
  }

  // --- thumbnail actions -----------------------------------------------------
  async chooseThumbnailDir(): Promise<void> {
    const path = await this.library.chooseDirectory('Choose a folder for the thumbnail cache');
    if (path !== undefined && (await this.library.updateSettings({ thumbnailCacheDir: path }))) {
      this.#notify.success('Thumbnail cache folder changed');
    }
  }

  async useDefaultThumbnailDir(): Promise<void> {
    if (await this.library.updateSettings({ thumbnailCacheDir: '' })) {
      this.#notify.success('Thumbnail cache back in the default folder');
    }
  }

  async clearCache(): Promise<void> {
    this.clearing.set(true);
    const cleared = await this.library.clearThumbnailCache();
    this.clearing.set(false);
    if (cleared !== undefined) {
      this.#notify.success(
        cleared === 0
          ? 'The thumbnail cache was already empty'
          : `Cleared ${cleared} cached thumbnails`,
      );
    }
  }

  // --- scraper actions -------------------------------------------------------
  async saveScraper(): Promise<void> {
    if (!this.canSaveScraper() || this.savingScraper()) {
      return;
    }
    this.savingScraper.set(true);
    const ok = await this.#scraper.saveCredentials({
      ssid: this.ssid(),
      sspassword: this.sspassword(),
    });
    this.savingScraper.set(false);
    if (ok) {
      this.sspassword.set('');
      this.#notify.success('ScreenScraper account saved');
    }
  }

  testScraper(): void {
    void this.#scraper.testConnection();
  }

  async clearScraper(): Promise<void> {
    await this.#scraper.clearCredentials();
    this.ssid.set('');
    this.sspassword.set('');
    this.#notify.success('Signed out of ScreenScraper');
  }
}
