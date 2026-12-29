import {
  accountFieldErrors,
  assembleCredentials,
  credentialsStatus,
  hasMemberAccount,
  initialConnection,
  isScraperConfigured,
  mergeAccount,
  normaliseAccount,
} from './screenscraper-credentials';
import type { ScraperAccountInput } from './screenscraper-credentials';

const DEV = { devid: 'appdev', devpassword: 'devsecret' };
const account = (over: Partial<ScraperAccountInput> = {}): ScraperAccountInput => ({
  ssid: 'member',
  sspassword: 'membersecret',
  ...over,
});

describe('normaliseAccount / assembleCredentials (§7.1)', () => {
  it('keeps a complete member account and drops an incomplete one', () => {
    expect(normaliseAccount(account({ ssid: ' member ' }))).toEqual({
      ssid: 'member',
      sspassword: 'membersecret',
    });
    expect(normaliseAccount(account({ sspassword: '' }))).toEqual({});
  });

  it('combines the embedded dev key with the member account', () => {
    expect(assembleCredentials(DEV, normaliseAccount(account()))).toEqual({
      devid: 'appdev',
      devpassword: 'devsecret',
      ssid: 'member',
      sspassword: 'membersecret',
    });
  });

  it('produces valid dev-only credentials when there is no member account', () => {
    const creds = assembleCredentials(DEV, {});
    expect(creds).toEqual({ devid: 'appdev', devpassword: 'devsecret' });
    expect(isScraperConfigured(creds)).toBe(true);
    expect(hasMemberAccount(creds)).toBe(false);
  });

  it('sees a member account once one is assembled', () => {
    expect(hasMemberAccount(assembleCredentials(DEV, normaliseAccount(account())))).toBe(true);
  });
});

describe('accountFieldErrors (task 7.1)', () => {
  it('flags half a member account, both ways, but accepts empty or complete', () => {
    expect(accountFieldErrors(account({ sspassword: '' })).sspassword).toBeDefined();
    expect(accountFieldErrors(account({ ssid: '' })).ssid).toBeDefined();
    expect(accountFieldErrors(account({ ssid: '', sspassword: '' }))).toEqual({});
    expect(accountFieldErrors(account())).toEqual({});
  });
});

describe('credentialsStatus / mergeAccount (§7.2)', () => {
  it('reports the dev-key gate and member presence without leaking passwords', () => {
    const status = credentialsStatus(true, normaliseAccount(account()));
    expect(status).toEqual({
      hasDevKey: true,
      ssid: 'member',
      hasSsPassword: true,
      configured: true,
    });
    expect(JSON.stringify(status)).not.toContain('membersecret');
  });

  it('is unconfigured when the build carries no dev key', () => {
    expect(credentialsStatus(false, {}).configured).toBe(false);
    expect(initialConnection(false)).toEqual({ state: 'unconfigured' });
    expect(initialConnection(true).state).toBe('untested');
  });

  it('keeps a saved member password when the form leaves it blank', () => {
    const stored = normaliseAccount(account());
    expect(mergeAccount(stored, account({ sspassword: '' })).sspassword).toBe('membersecret');
    expect(mergeAccount(stored, account({ sspassword: 'rotated' })).sspassword).toBe('rotated');
  });
});
