/**
 * A mock ScreenScraper server (task 7.20).
 *
 * Everything in the scrape pipeline can be exercised against this without a live
 * dev key: it answers `ssuserInfos`, `jeuInfos` (by CRC and by filename),
 * `jeuRecherche` and the media endpoint with canned, well-formed responses in the
 * API's own (irregular) JSON shape. Injected as the client's `fetch`, it drives
 * unit tests here and the phase-7 smoke script; it is Node-free, so a real
 * `http.Server` can wrap {@link mockScreenScraperResponse} when an over-the-wire
 * test is wanted too.
 */

/** The credentials the mock accepts; anything else gets a 401 (auth testing). */
export interface MockConfig {
  readonly devid: string;
  readonly devpassword: string;
  /** Games the mock knows, keyed for CRC and filename lookups. */
  readonly games: readonly MockGame[];
  /** Force a quota response, to exercise the hard stop (§7.6). */
  readonly quotaExhausted?: boolean;
}

export interface MockGame {
  readonly id: number;
  readonly name: string;
  readonly crc: string;
  readonly romName: string;
  readonly developer?: string;
  readonly publisher?: string;
  readonly genre?: string;
  readonly players?: string;
  readonly note?: string;
  readonly date?: string;
  readonly synopsis?: string;
  /** ScreenScraper media types offered, e.g. `['box-2D', 'ss']`. */
  readonly media?: readonly string[];
}

/** A 1×1 transparent PNG — enough bytes for a media download to be real. */
export const MOCK_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

export const DEFAULT_MOCK_GAME: MockGame = {
  id: 4001,
  name: 'Golden Sun',
  crc: 'a1b2c3d4',
  romName: 'Golden Sun (USA, Europe).gba',
  developer: 'Camelot Software Planning',
  publisher: 'Nintendo',
  genre: 'Role playing game',
  players: '1',
  note: '18',
  date: '2001-11-11',
  synopsis: 'Isaac and his friends set out to save the world of Weyard.',
  media: ['box-2D', 'ss', 'wheel'],
};

export function defaultMockConfig(over: Partial<MockConfig> = {}): MockConfig {
  return { devid: 'testdev', devpassword: 'testpass', games: [DEFAULT_MOCK_GAME], ...over };
}

interface MockResponse {
  readonly status: number;
  /** A string for JSON endpoints, bytes for the media endpoint. */
  readonly body: string | Uint8Array;
}

/**
 * The canned response for one request — the pure heart of the mock. `params` is
 * the query string parsed into a map (secrets included, as the real API sees).
 */
export function mockScreenScraperResponse(
  endpoint: string,
  params: Record<string, string>,
  config: MockConfig,
): MockResponse {
  if (config.quotaExhausted === true) {
    return { status: 430, body: 'Votre quota de scrape est dépassé pour aujourd’hui !' };
  }
  if (params['devid'] !== config.devid || params['devpassword'] !== config.devpassword) {
    return { status: 401, body: 'Erreur : Vérifiez vos identifiants développeur.' };
  }

  switch (endpoint) {
    case 'ssuserInfos.php':
      return { status: 200, body: JSON.stringify(userInfoBody(params)) };
    case 'jeuInfos.php':
      return gameInfo(params, config);
    case 'jeuRecherche.php':
      return search(params, config);
    case 'mediaJeu.php':
      return { status: 200, body: MOCK_PNG };
    default:
      return { status: 404, body: 'Not found' };
  }
}

/** A `fetch`-shaped function over the mock — inject as the client's transport. */
export function mockScreenScraperFetch(config: MockConfig = defaultMockConfig()) {
  return async (
    url: string,
  ): Promise<{ status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }> => {
    const parsed = new URL(url);
    const endpoint = parsed.pathname.split('/').pop() ?? '';
    const params: Record<string, string> = {};
    for (const [key, value] of parsed.searchParams) {
      params[key] = value;
    }
    const { status, body } = mockScreenScraperResponse(endpoint, params, config);
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
    return {
      status,
      text: async () => (typeof body === 'string' ? body : new TextDecoder().decode(body)),
      arrayBuffer: async () => {
        const out = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(out).set(bytes);
        return out;
      },
    };
  };
}

function userInfoBody(params: Record<string, string>): unknown {
  // With a member account the mock reports a higher allowance, like the real API.
  const member = params['ssid'] !== undefined && params['ssid'] !== '';
  return {
    response: {
      ssuser: {
        id: member ? params['ssid'] : 'anon',
        niveau: member ? '1' : '0',
        maxthreads: member ? '2' : '1',
        requeststoday: '5',
        maxrequestsperday: member ? '20000' : '400',
        favregion: 'us',
      },
    },
  };
}

function gameInfo(params: Record<string, string>, config: MockConfig): MockResponse {
  const byCrc = params['crc'] !== undefined ? findByCrc(config.games, params['crc']) : undefined;
  const byId =
    params['gameid'] !== undefined ? findById(config.games, params['gameid']) : undefined;
  const byName =
    params['romnom'] !== undefined ? findByName(config.games, params['romnom']) : undefined;
  const game = byId ?? byCrc ?? byName;
  return game === undefined
    ? { status: 404, body: JSON.stringify({ response: {} }) }
    : { status: 200, body: JSON.stringify({ response: { jeu: gameRecord(game) } }) };
}

function search(params: Record<string, string>, config: MockConfig): MockResponse {
  const term = (params['recherche'] ?? '').toLowerCase();
  const matches = config.games.filter((game) => game.name.toLowerCase().includes(term));
  return {
    status: 200,
    body: JSON.stringify({ response: { jeux: matches.map(gameRecord) } }),
  };
}

/** Builds the irregular `jeu` shape the real API returns. */
function gameRecord(game: MockGame): unknown {
  return {
    id: String(game.id),
    noms: [{ region: 'us', text: game.name }],
    ...(game.synopsis === undefined ? {} : { synopsis: [{ langue: 'en', text: game.synopsis }] }),
    ...(game.developer === undefined ? {} : { developpeur: { text: game.developer } }),
    ...(game.publisher === undefined ? {} : { editeur: { text: game.publisher } }),
    ...(game.players === undefined ? {} : { joueurs: { text: game.players } }),
    ...(game.note === undefined ? {} : { note: { text: game.note } }),
    ...(game.date === undefined ? {} : { dates: [{ region: 'us', text: game.date }] }),
    ...(game.genre === undefined
      ? {}
      : { genres: [{ principale: '1', noms: [{ langue: 'en', text: game.genre }] }] }),
    medias: (game.media ?? []).map((type) => ({
      type,
      region: 'us',
      format: type === 'video' ? 'mp4' : 'png',
      url: `https://api.screenscraper.fr/api2/mediaJeu.php?jeuid=${game.id}&media=${type}`,
    })),
  };
}

function findByCrc(games: readonly MockGame[], crc: string): MockGame | undefined {
  return games.find((game) => game.crc.toLowerCase() === crc.toLowerCase());
}

function findById(games: readonly MockGame[], id: string): MockGame | undefined {
  return games.find((game) => String(game.id) === id);
}

function findByName(games: readonly MockGame[], name: string): MockGame | undefined {
  const wanted = name.toLowerCase();
  return games.find(
    (game) => game.romName.toLowerCase() === wanted || wanted.includes(game.name.toLowerCase()),
  );
}
