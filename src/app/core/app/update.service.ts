import { Injectable, computed, inject, signal } from '@angular/core';

import {
  RELEASES_URL,
  canCheckForUpdates,
  describeUpdateState,
  isUpdateBusy,
  releaseUrl,
  shouldAnnounce,
  updatePercent,
  updateVersion,
} from '../../../shared/app/update';
import type { UpdateState } from '../../../shared/app/update';
import { IpcCallError } from '../../../shared/ipc/errors';
import { AppErrorService } from '../ipc/app-error.service';
import { IpcService } from '../ipc/ipc.service';
import { LibraryService } from '../library/library.service';

/**
 * The renderer's window onto the updater (§20.6, task 20.9).
 *
 * Thin, like `LaunchService`: it holds the pushed `UpdateState`, renders the pure
 * decisions in `src/shared/app/update.ts` — it never repeats them — and drives the
 * four invokes. The dismissed-version and automatic-check flags ride the shared
 * settings signal, so Settings and the header banner cannot disagree about them.
 */
@Injectable({ providedIn: 'root' })
export class UpdateService {
  readonly #ipc = inject(IpcService);
  readonly #errors = inject(AppErrorService);
  readonly #library = inject(LibraryService);

  /**
   * Starts inert outside the Electron shell (a plain `ng serve` tab), so the
   * surfaces hide themselves instead of offering buttons that can only fail —
   * the same posture as the unpackaged build (§20.1).
   */
  readonly #state = signal<UpdateState>(
    this.#ipc.available()
      ? { status: 'idle' }
      : {
          status: 'unavailable',
          availability: {
            capability: 'inert',
            build: 'unpackaged',
            reason: 'Updates need the desktop app.',
          },
        },
  );
  readonly state = this.#state.asReadonly();

  /** The §20.4 refusal from the last install attempt, until something else happens. */
  readonly #refusal = signal<string | undefined>(undefined);
  readonly refusal = this.#refusal.asReadonly();

  readonly settings = computed(() => this.#library.settings().updates);
  readonly automatic = computed(() => this.settings().automatic);
  /** §22.1's second gate — only meaningful while `automatic` is on. */
  readonly skipOnMetered = computed(() => this.settings().skipOnMetered);
  readonly lastCheckedAt = computed(() => this.settings().lastCheckedAt);
  /** True when the last automatic check stood down for the connection (§22.1). */
  readonly meteredSkip = computed(() => {
    const state = this.#state();
    return state.status === 'idle' && state.skipped === 'metered';
  });

  /** The one-line status every surface shares (§20.6). */
  readonly statusLine = computed(() => describeUpdateState(this.#state()));
  readonly version = computed(() => updateVersion(this.#state()));
  readonly percent = computed(() => updatePercent(this.#state()));
  readonly busy = computed(() => isUpdateBusy(this.#state()));
  /** Whether *Check now* is offered — not while a downloaded update waits (M31). */
  readonly canCheck = computed(() => canCheckForUpdates(this.#state()));
  readonly available = computed(() => this.#state().status === 'available');
  readonly ready = computed(() => this.#state().status === 'ready');
  readonly failed = computed(() => this.#state().status === 'failed');

  /** True on a build that cannot update itself — portable, or unpackaged (§20.1). */
  readonly unavailable = computed(() => this.#state().status === 'unavailable');
  readonly availability = computed(() => {
    const state = this.#state();
    return state.status === 'unavailable' ? state.availability : undefined;
  });
  /** An unpackaged build hides the section entirely rather than explaining itself. */
  readonly hidden = computed(() => this.availability()?.capability === 'inert');
  /** A portable build shows the state and a link out, and no actions (§20.1). */
  readonly notifyOnly = computed(() => this.availability()?.capability === 'notify-only');

  /** Whether the header should announce this update — dismissals respected (§20.3). */
  readonly announce = computed(() =>
    shouldAnnounce(this.#state(), this.settings().skippedVersion),
  );

  /** Where *Open release notes* / the portable link points. */
  readonly releasePage = computed(() => {
    const state = this.#state();
    return state.status === 'available' || state.status === 'ready' ? state.url : RELEASES_URL;
  });

  constructor() {
    this.#ipc.listen('update:changed', (state) => {
      this.#state.set(state);
      // Any movement supersedes the last refusal — it named work that has since
      // changed, and a stale sentence is worse than none.
      this.#refusal.set(undefined);
    });
    void this.#load();
  }

  /** Checks the feed now. Manual by default — this is the *Check now* button. */
  async check(manual = true): Promise<void> {
    if (!this.canCheck() || this.hidden()) {
      return;
    }
    try {
      this.#state.set(await this.#ipc.invoke('update:check', { manual }));
    } catch (cause) {
      this.#report('Could not check for updates', cause);
    }
  }

  /** Downloads the available update — never automatic (§20.3). */
  async download(): Promise<void> {
    if (!this.available()) {
      return;
    }
    try {
      this.#state.set(await this.#ipc.invoke('update:download', undefined));
    } catch (cause) {
      this.#report('Could not download the update', cause);
    }
  }

  /**
   * Installs and restarts, or records the §20.4 refusal. Returns true only when
   * the install actually started — the app is on its way out at that point.
   */
  async install(): Promise<boolean> {
    if (!this.ready()) {
      return false;
    }
    try {
      const result = await this.#ipc.invoke('update:install', undefined);
      this.#refusal.set(result.refusal);
      return result.installing;
    } catch (cause) {
      this.#report('Could not install the update', cause);
      return false;
    }
  }

  /** Dismisses this version's banner for good; a newer one still announces (§20.3). */
  async dismiss(): Promise<void> {
    const version = this.version();
    if (version === undefined) {
      return;
    }
    await this.#library.updateSettings({ updates: { skippedVersion: version } });
  }

  /** §20.3's single switch. */
  async setAutomatic(automatic: boolean): Promise<boolean> {
    return this.#library.updateSettings({ updates: { automatic } });
  }

  /** §22.1's gate. *Check now* is unaffected either way — asking is consent. */
  async setSkipOnMetered(skipOnMetered: boolean): Promise<boolean> {
    return this.#library.updateSettings({ updates: { skipOnMetered } });
  }

  /**
   * Opens the release page in the user's browser. Release-note HTML is never
   * rendered in-app (§20.6) — `setWindowOpenHandler` denies the window and hands
   * the URL to `shell.openExternal`.
   */
  openReleaseNotes(version?: string): void {
    const url = version === undefined ? this.releasePage() : releaseUrl(version);
    window.open(url, '_blank', 'noopener');
  }

  async #load(): Promise<void> {
    if (!this.#ipc.available()) {
      return;
    }
    try {
      this.#state.set(await this.#ipc.invoke('update:status', undefined));
    } catch {
      // A failed initial read leaves the state idle; the next check corrects it.
    }
  }

  #report(summary: string, cause: unknown): void {
    this.#errors.report(
      summary,
      cause instanceof IpcCallError
        ? cause.toIpcError()
        : { code: 'unknown', message: 'Unexpected failure.' },
    );
  }
}
