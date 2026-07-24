import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { TagModule } from 'primeng/tag';

import { IpcService } from '../../../core/ipc/ipc.service';
import { ScraperService } from '../../../core/scrape/scraper.service';

/**
 * The ScreenScraper **account** dialog and the **Test connection** check (§7.1,
 * tasks 7.1/7.3).
 *
 * The developer key is baked into the build (`dev-key.ts`), so this collects only
 * the user's own ScreenScraper member account — which is optional and just raises
 * the quota and thread limit. A self-contained feature dialog, gated on the
 * desktop being present. The password is write-only: the form shows a "saved"
 * hint and a blank field on save keeps the stored one (§7.2).
 */
@Component({
  selector: 'app-scraper-settings',
  imports: [FormsModule, ButtonModule, DialogModule, InputTextModule, TagModule],
  templateUrl: './scraper-settings.html',
  styleUrl: './scraper-settings.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScraperSettings {
  readonly #scraper = inject(ScraperService);
  readonly available = inject(IpcService).available;

  readonly status = this.#scraper.status;
  readonly connection = this.#scraper.connection;
  readonly configured = this.#scraper.configured;
  readonly testing = this.#scraper.testing;

  readonly open = signal(false);
  readonly saving = signal(false);

  /** The account shown on a successful test — quota and thread allowance (7.1). */
  readonly account = computed(() => {
    const connection = this.connection();
    return connection.state === 'connected' ? connection.account : undefined;
  });
  readonly connectionError = computed(() => {
    const connection = this.connection();
    return connection.state === 'error' ? connection.message : undefined;
  });

  readonly ssid = signal('');
  readonly sspassword = signal('');

  readonly memberError = computed(() => {
    const hasId = this.ssid().trim() !== '';
    // A blank password is fine when one is already stored — it means "keep it".
    const hasPassword = this.sspassword() !== '' || this.status().hasSsPassword;
    if (hasId && !hasPassword) {
      return 'Enter the member password, or clear the member id.';
    }
    if (!hasId && this.sspassword() !== '') {
      return 'Enter the member id, or clear the member password.';
    }
    return '';
  });
  readonly canSave = computed(() => this.memberError() === '');

  /** Opens the dialog, pre-filling the visible member id and clearing the password. */
  show(): void {
    this.ssid.set(this.status().ssid);
    this.sspassword.set('');
    this.open.set(true);
  }

  onVisible(visible: boolean): void {
    if (!visible) {
      this.open.set(false);
    }
  }

  async save(): Promise<void> {
    if (!this.canSave() || this.saving()) {
      return;
    }
    this.saving.set(true);
    const ok = await this.#scraper.saveCredentials({ ssid: this.ssid(), sspassword: this.sspassword() });
    this.saving.set(false);
    if (ok) {
      this.sspassword.set('');
    }
  }

  test(): void {
    void this.#scraper.testConnection();
  }

  async clear(): Promise<void> {
    await this.#scraper.clearCredentials();
    this.ssid.set('');
    this.sspassword.set('');
  }
}
