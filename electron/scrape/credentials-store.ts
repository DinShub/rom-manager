import { safeStorage } from 'electron';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import type { ScraperCredentials } from '../../src/shared/scrape/screenscraper';
import {
  assembleCredentials,
  credentialsStatus,
  mergeAccount,
  normaliseAccount,
} from '../../src/shared/scrape/screenscraper-credentials';
import type {
  MemberAccount,
  ScraperAccountInput,
  ScraperCredentialsStatus,
} from '../../src/shared/scrape/screenscraper-credentials';
import { writeFileAtomic } from '../fs-atomic';
import type { Logger } from '../logger';
import { EMBEDDED_DEV_ID, EMBEDDED_DEV_PASSWORD, hasEmbeddedDevKey } from './dev-key';

/**
 * Stores the user's ScreenScraper **member account** (§7.1, task 7.2).
 *
 * The *developer* key is the app's secret, injected at build time (`dev-key.ts`),
 * not stored here; this owns only the member `ssid`/`sspassword` — which is
 * optional and merely raises the quota. It is written **encrypted** (Electron
 * `safeStorage`, DPAPI on Windows), never plain text (§10 Secrets), and the
 * password never crosses back to the renderer: it gets a status of what is set,
 * and a save with a blank password keeps whatever was stored (`mergeAccount`).
 *
 * {@link fullCredentials} is the one place the member account and the embedded
 * dev key come together into the four-field credentials the API takes.
 */
const ACCOUNT_FILE_NAME = 'screenscraper.bin';

/** `'unloaded'` distinguishes "never read the file" from "read it, none there". */
type CacheState = MemberAccount | undefined | 'unloaded';

export class CredentialsStore {
  readonly filePath: string;
  readonly #logger: Logger;
  #cached: CacheState = 'unloaded';
  #queue: Promise<unknown> = Promise.resolve();

  constructor(userDataPath: string, logger: Logger) {
    this.filePath = path.join(userDataPath, ACCOUNT_FILE_NAME);
    this.#logger = logger.child('credentials');
  }

  /**
   * The full four-field credentials for an API call — the embedded dev key plus
   * the stored member account — or `undefined` when this build has no dev key and
   * therefore cannot scrape at all.
   */
  async fullCredentials(): Promise<ScraperCredentials | undefined> {
    if (!hasEmbeddedDevKey()) {
      return undefined;
    }
    const account = await this.#readAccount();
    return assembleCredentials(
      { devid: EMBEDDED_DEV_ID, devpassword: EMBEDDED_DEV_PASSWORD },
      account ?? {},
    );
  }

  /** The non-secret status for the renderer's settings form (§7.2). */
  async status(): Promise<ScraperCredentialsStatus> {
    const account = await this.#readAccount();
    return credentialsStatus(hasEmbeddedDevKey(), account ?? {});
  }

  /**
   * Saves a member-account submission, keeping any password left blank (§7.2).
   * Returns the new status so the renderer reflects it without seeing the secret.
   */
  async save(input: ScraperAccountInput): Promise<ScraperCredentialsStatus> {
    const run = this.#queue.then(async () => {
      const stored = await this.#readAccount();
      const next = mergeAccount(stored, input);
      await this.#persist(next);
      this.#cached = next;
      return credentialsStatus(hasEmbeddedDevKey(), next);
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Forgets the stored member account — deletes the encrypted file. */
  async clear(): Promise<void> {
    const run = this.#queue.then(async () => {
      this.#cached = {};
      await rm(this.filePath, { force: true }).catch((cause: unknown) => {
        this.#logger.warn('Could not delete the stored member account', { cause: describe(cause) });
      });
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #readAccount(): Promise<MemberAccount | undefined> {
    if (this.#cached !== 'unloaded') {
      return this.#cached;
    }
    this.#cached = await this.#load();
    return this.#cached;
  }

  async #load(): Promise<MemberAccount | undefined> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.filePath);
    } catch (cause) {
      if ((cause as { code?: string } | null)?.code !== 'ENOENT') {
        this.#logger.warn('Could not read the stored member account', { cause: describe(cause) });
      }
      return undefined;
    }
    if (!safeStorage.isEncryptionAvailable()) {
      this.#logger.warn(
        'OS encryption is unavailable; cannot read the stored account this session',
      );
      return undefined;
    }
    try {
      const parsed = JSON.parse(safeStorage.decryptString(bytes)) as Record<string, unknown>;
      return normaliseAccount({
        ssid: asString(parsed['ssid']),
        sspassword: asString(parsed['sspassword']),
      });
    } catch (cause) {
      this.#logger.warn('Stored member account could not be decrypted; ignoring it', {
        cause: describe(cause),
      });
      return undefined;
    }
  }

  async #persist(account: MemberAccount): Promise<void> {
    if (!safeStorage.isEncryptionAvailable()) {
      this.#logger.warn(
        'OS encryption is unavailable; the member account is kept in memory for this session only, not saved',
      );
      return;
    }
    await writeFileAtomic(this.filePath, safeStorage.encryptString(JSON.stringify(account)));
    this.#logger.info('Saved ScreenScraper member account', {
      // Never the values — only that a member account is now present.
      hasMember: (account.ssid ?? '').trim() !== '',
    });
  }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
