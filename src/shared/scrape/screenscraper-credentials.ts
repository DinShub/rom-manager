import type { ScraperAccountInfo, ScraperCredentials } from './screenscraper';

/**
 * The credentials model and connection state (§7.1, tasks 7.1/7.3).
 *
 * ScreenScraper has two kinds of credential, and they are handled differently:
 *
 * - The **developer key** (`devid`/`devpassword`) identifies ROM Manager itself.
 *   It is the app author's secret, embedded in the build (`dev-key.ts`), *never*
 *   entered by a user or stored here.
 * - The **member account** (`ssid`/`sspassword`) is the user's own ScreenScraper
 *   login. It is optional — it only raises the quota and thread limit — and is the
 *   only thing the settings form collects.
 *
 * So this module is about the *member account*: validating the form, combining it
 * with the embedded dev key into the full four-field credentials the API wants,
 * and reporting a non-secret status. All pure, so it is tested without Electron.
 * Passwords are write-only across IPC — the form shows a "saved" hint and a blank
 * password field means "keep the stored one" (§7.2).
 */

/** The member account fields the settings form collects — all strings. */
export interface ScraperAccountInput {
  readonly ssid: string;
  readonly sspassword: string;
}

/** A stored member account; either both halves or neither. */
export interface MemberAccount {
  readonly ssid?: string;
  readonly sspassword?: string;
}

/** The developer key embedded at build time (`electron/scrape/dev-key.ts`). */
export interface DeveloperKey {
  readonly devid: string;
  readonly devpassword: string;
}

/** The non-secret view the renderer holds — dev-key presence and member presence. */
export interface ScraperCredentialsStatus {
  /** The build carries a developer key — scraping is possible at all (§7.3). */
  readonly hasDevKey: boolean;
  /** The user's saved member id, shown in the form (never the password). */
  readonly ssid: string;
  readonly hasSsPassword: boolean;
  /** Whether the app can scrape — the same as {@link hasDevKey}. */
  readonly configured: boolean;
}

/** The **Test connection** lifecycle a settings view moves through (7.1). */
export type ScraperConnection =
  | { readonly state: 'unconfigured' }
  | { readonly state: 'untested' }
  | { readonly state: 'testing' }
  | { readonly state: 'connected'; readonly account: ScraperAccountInfo }
  | { readonly state: 'error'; readonly message: string };

/** Trims a member-account submission, dropping it entirely when incomplete. */
export function normaliseAccount(input: ScraperAccountInput): MemberAccount {
  const ssid = input.ssid.trim();
  const sspassword = input.sspassword;
  // Both or neither: a member id without its password is not a usable account.
  return ssid !== '' && sspassword !== '' ? { ssid, sspassword } : {};
}

/**
 * Combines the embedded developer key with the user's member account into the
 * four-field credentials the API calls take. The member half is included only
 * when complete, so a dev-only build still produces valid credentials.
 */
export function assembleCredentials(
  devKey: DeveloperKey,
  account: MemberAccount,
): ScraperCredentials {
  const ssid = account.ssid?.trim();
  const sspassword = account.sspassword;
  return {
    devid: devKey.devid,
    devpassword: devKey.devpassword,
    ...(ssid !== undefined && ssid !== '' && sspassword !== undefined && sspassword !== ''
      ? { ssid, sspassword }
      : {}),
  };
}

/** A developer key is present — the minimum to make any scrape call (§7.1). */
export function isScraperConfigured(credentials: ScraperCredentials): boolean {
  return credentials.devid.trim() !== '' && credentials.devpassword.trim() !== '';
}

/** A member account is present — raises the quota and thread allowance (§7.1). */
export function hasMemberAccount(credentials: ScraperCredentials): boolean {
  return (credentials.ssid ?? '').trim() !== '' && (credentials.sspassword ?? '').trim() !== '';
}

/** Per-field validation for the member-account form (7.1). Both-or-neither. */
export function accountFieldErrors(
  input: ScraperAccountInput,
): Partial<Record<keyof ScraperAccountInput, string>> {
  const errors: Partial<Record<keyof ScraperAccountInput, string>> = {};
  const hasId = input.ssid.trim() !== '';
  const hasPassword = input.sspassword.trim() !== '';
  if (hasId && !hasPassword) {
    errors.sspassword = 'Enter the member password, or clear the member id.';
  }
  if (hasPassword && !hasId) {
    errors.ssid = 'Enter the member id, or clear the member password.';
  }
  return errors;
}

/** The non-secret status the main process hands the renderer (§7.2). */
export function credentialsStatus(
  hasDevKey: boolean,
  account: MemberAccount,
): ScraperCredentialsStatus {
  return {
    hasDevKey,
    ssid: account.ssid ?? '',
    hasSsPassword: (account.sspassword ?? '').trim() !== '',
    configured: hasDevKey,
  };
}

/**
 * Applies a form submission over the stored member account (§7.2). A blank
 * password field keeps the saved one — the renderer never had it to resend.
 */
export function mergeAccount(
  stored: MemberAccount | undefined,
  input: ScraperAccountInput,
): MemberAccount {
  const sspassword = input.sspassword !== '' ? input.sspassword : (stored?.sspassword ?? '');
  return normaliseAccount({ ssid: input.ssid, sspassword });
}

/** The connection state implied by the dev key alone, before any test (7.3). */
export function initialConnection(hasDevKey: boolean): ScraperConnection {
  return hasDevKey ? { state: 'untested' } : { state: 'unconfigured' };
}
