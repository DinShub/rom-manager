import { matchGame } from '../match';
import type { GameLookup } from '../match';
import { classifyHttpStatus, parseAccountInfo, parseGame } from '../screenscraper-parse';
import type { ScraperCredentials } from '../screenscraper';
import { gameInfoRequest, scraperRequestUrl, userInfoRequest } from '../screenscraper-request';
import {
  DEFAULT_MOCK_GAME,
  defaultMockConfig,
  mockScreenScraperFetch,
  mockScreenScraperResponse,
} from './mock-screenscraper';

const CREDS: ScraperCredentials = {
  devid: 'testdev',
  devpassword: 'testpass',
  ssid: 'me',
  sspassword: 'pw',
};

/** Rebuilds the client's lookup out of the pure pieces, over the mock (7.20). */
function makeLookup(config = defaultMockConfig()): GameLookup {
  const fetch = mockScreenScraperFetch(config);
  return async (query) => {
    const response = await fetch(scraperRequestUrl(gameInfoRequest(CREDS, query)));
    const body = await response.text();
    const error = classifyHttpStatus(response.status, body);
    if (error !== undefined) {
      return { error };
    }
    const game = parseGame(JSON.parse(body));
    return game === undefined
      ? { error: { kind: 'not-found', message: 'miss', retryable: false } }
      : { game };
  };
}

describe('mock ScreenScraper server (task 7.20)', () => {
  it('answers ssuserInfos in a shape the parser reads', async () => {
    const fetch = mockScreenScraperFetch();
    const response = await fetch(scraperRequestUrl(userInfoRequest(CREDS)));
    const account = parseAccountInfo(JSON.parse(await response.text()));
    expect(account).toMatchObject({ id: 'me', maxThreads: 2 });
  });

  it('reports the lower allowance without a member account', () => {
    const { body } = mockScreenScraperResponse(
      'ssuserInfos.php',
      {
        devid: 'testdev',
        devpassword: 'testpass',
      },
      defaultMockConfig(),
    );
    expect(parseAccountInfo(JSON.parse(body as string))?.maxThreads).toBe(1);
  });

  it('rejects wrong developer credentials with an auth error', async () => {
    const fetch = mockScreenScraperFetch();
    const bad = gameInfoRequest(
      { devid: 'nope', devpassword: 'nope' },
      { systemId: 12, crc: 'a1b2c3d4' },
    );
    const response = await fetch(scraperRequestUrl(bad));
    expect(classifyHttpStatus(response.status, await response.text())).toMatchObject({
      kind: 'auth',
    });
  });

  it('signals an exhausted quota', () => {
    const { status, body } = mockScreenScraperResponse(
      'jeuInfos.php',
      { devid: 'testdev', devpassword: 'testpass' },
      defaultMockConfig({ quotaExhausted: true }),
    );
    expect(classifyHttpStatus(status, body as string)).toMatchObject({
      kind: 'quota',
      retryable: false,
    });
  });
});

describe('the whole shared pipeline over the mock', () => {
  it('matches a known ROM by its CRC', async () => {
    const outcome = await matchGame(
      { systemId: 12, romName: DEFAULT_MOCK_GAME.romName, crc: DEFAULT_MOCK_GAME.crc },
      makeLookup(),
    );
    expect(outcome).toMatchObject({ kind: 'matched', via: 'hash' });
    if (outcome.kind === 'matched') {
      expect(outcome.game.developer).toBe('Camelot Software Planning');
      expect(outcome.game.media.map((m) => m.type)).toContain('covers');
    }
  });

  it('falls back to the filename when the CRC is unknown', async () => {
    const outcome = await matchGame(
      { systemId: 12, romName: DEFAULT_MOCK_GAME.romName, crc: 'ffffffff' },
      makeLookup(),
    );
    expect(outcome).toMatchObject({ kind: 'matched', via: 'filename' });
  });

  it('reports unmatched for a ROM the mock does not know', async () => {
    const outcome = await matchGame(
      { systemId: 12, romName: 'Unknown Game.gba', crc: '00000000' },
      makeLookup(),
    );
    expect(outcome.kind).toBe('unmatched');
  });
});
