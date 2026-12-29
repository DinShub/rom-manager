import {
  describeScraperRequest,
  gameInfoRequest,
  mediaDownloadUrl,
  scraperRequestUrl,
  userInfoRequest,
} from './screenscraper-request';
import type { ScraperCredentials } from './screenscraper';

const DEV: ScraperCredentials = { devid: 'appdev', devpassword: 'devsecret' };
const FULL: ScraperCredentials = {
  devid: 'appdev',
  devpassword: 'devsecret',
  ssid: 'member',
  sspassword: 'membersecret',
};

describe('userInfoRequest (7.1)', () => {
  it('carries the developer key, software name and JSON output', () => {
    const { endpoint, params } = userInfoRequest(DEV);
    expect(endpoint).toBe('ssuserInfos.php');
    expect(params).toMatchObject({
      devid: 'appdev',
      devpassword: 'devsecret',
      softname: 'rommanager',
      output: 'json',
    });
  });

  it('includes the member account when both id and password are present', () => {
    expect(userInfoRequest(FULL).params).toMatchObject({
      ssid: 'member',
      sspassword: 'membersecret',
    });
  });

  it('omits the member account unless both halves are given', () => {
    expect(userInfoRequest({ ...DEV, ssid: 'member' }).params).not.toHaveProperty('ssid');
    expect(userInfoRequest({ ...DEV, sspassword: 'x' }).params).not.toHaveProperty('sspassword');
    expect(userInfoRequest({ ...DEV, ssid: '', sspassword: '' }).params).not.toHaveProperty('ssid');
  });
});

describe('gameInfoRequest (§7.2)', () => {
  it('builds a hash query with the system, lower-cased crc and size', () => {
    const { endpoint, params } = gameInfoRequest(FULL, {
      systemId: 12,
      crc: 'A1B2C3D4',
      romSize: 4194304,
      romName: 'Golden Sun (USA, Europe).gba',
    });
    expect(endpoint).toBe('jeuInfos.php');
    expect(params).toMatchObject({
      systemeid: '12',
      romtype: 'rom',
      crc: 'a1b2c3d4',
      romtaille: '4194304',
      romnom: 'Golden Sun (USA, Europe).gba',
    });
  });

  it('supports a filename-only fallback with no hash', () => {
    const { params } = gameInfoRequest(DEV, { systemId: 1, romName: 'Sonic.md' });
    expect(params).toMatchObject({ systemeid: '1', romnom: 'Sonic.md' });
    expect(params).not.toHaveProperty('crc');
    expect(params).not.toHaveProperty('romtaille');
  });

  it('drops a negative or non-finite size rather than sending nonsense', () => {
    expect(gameInfoRequest(DEV, { systemId: 1, romSize: -1 }).params).not.toHaveProperty(
      'romtaille',
    );
    expect(gameInfoRequest(DEV, { systemId: 1, romSize: NaN }).params).not.toHaveProperty(
      'romtaille',
    );
  });
});

describe('scraperRequestUrl / describeScraperRequest', () => {
  it('builds an absolute, url-encoded request URL', () => {
    const url = scraperRequestUrl(gameInfoRequest(DEV, { systemId: 1, romName: 'A B.gba' }));
    expect(url.startsWith('https://api.screenscraper.fr/api2/jeuInfos.php?')).toBe(true);
    expect(url).toContain('romnom=A+B.gba');
  });

  it('redacts every secret in the loggable description, keeping the rest', () => {
    const described = describeScraperRequest(userInfoRequest(FULL));
    expect(described).toContain('softname=rommanager');
    expect(described).toContain('devpassword=***'); // URLSearchParams leaves '*' unencoded
    expect(described).toContain('sspassword=***');
    expect(described).not.toContain('devsecret');
    expect(described).not.toContain('membersecret');
    // The dev id and member id are secret-adjacent too — never in a log line.
    expect(described).not.toContain('appdev');
    expect(described).not.toContain('=member');
  });
});

describe('mediaDownloadUrl (task 7.13)', () => {
  it('adds credentials to a ScreenScraper media URL, keeping its own params', () => {
    const url = mediaDownloadUrl(
      'https://api.screenscraper.fr/api2/mediaJeu.php?jeuid=1234&media=box-2D(us)',
      FULL,
    );
    const parsed = new URL(url);
    expect(parsed.searchParams.get('jeuid')).toBe('1234');
    expect(parsed.searchParams.get('devid')).toBe('appdev');
    expect(parsed.searchParams.get('devpassword')).toBe('devsecret');
    expect(parsed.searchParams.get('ssid')).toBe('member');
  });

  it('leaves an external mirror URL untouched', () => {
    const external = 'https://cdn.example.com/art/cover.png';
    expect(mediaDownloadUrl(external, FULL)).toBe(external);
  });
});
