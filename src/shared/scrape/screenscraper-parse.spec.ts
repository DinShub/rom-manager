import {
  classifyHttpStatus,
  parseAccountInfo,
  parseGame,
  parseMediaList,
  parseSystemList,
} from './screenscraper-parse';

describe('classifyHttpStatus (§7.6)', () => {
  it('reads a clean 200 as no error', () => {
    expect(classifyHttpStatus(200)).toBeUndefined();
  });

  it('classifies auth, not-found, rate-limit, quota and server codes', () => {
    expect(classifyHttpStatus(401)).toMatchObject({ kind: 'auth', retryable: false });
    expect(classifyHttpStatus(403)).toMatchObject({ kind: 'auth', retryable: false });
    expect(classifyHttpStatus(404)).toMatchObject({ kind: 'not-found', retryable: false });
    expect(classifyHttpStatus(429)).toMatchObject({ kind: 'rate-limit', retryable: true });
    expect(classifyHttpStatus(430)).toMatchObject({ kind: 'quota', retryable: false });
    expect(classifyHttpStatus(503)).toMatchObject({ kind: 'server', retryable: true });
  });

  it('keeps 431’s own message when its body mentions a quota', () => {
    expect(classifyHttpStatus(431, 'Votre quota de roms non reconnues du jour')?.message).toContain(
      'unrecognised',
    );
  });

  it('reads 431 as the daily unrecognised-ROM quota, which halts the run', () => {
    // Review M14: this spec used to assert `rate-limit`, so every remaining
    // game retried four times against an answer that holds until tomorrow.
    const error = classifyHttpStatus(431);
    expect(error).toMatchObject({ kind: 'quota', retryable: false, status: 431 });
    expect(error?.message).toContain('unrecognised');
  });

  it('trusts a French error sentence over the status code', () => {
    // ScreenScraper sometimes flattens a quota error to a 200 or 500 body.
    expect(
      classifyHttpStatus(200, 'Votre quota de scrape est dépassé pour aujourd’hui !'),
    ).toMatchObject({ kind: 'quota', retryable: false });
    expect(classifyHttpStatus(500, 'API totalement fermée !')).toMatchObject({
      kind: 'maintenance',
      retryable: true,
    });
    expect(classifyHttpStatus(200, 'Erreur de login : vérifiez vos identifiants')).toMatchObject({
      kind: 'auth',
      retryable: false,
    });
  });

  it('does not mistake a JSON payload for an error sentence', () => {
    expect(classifyHttpStatus(200, '{"response":{"jeu":{"id":"1"}}}')).toBeUndefined();
  });
});

describe('parseAccountInfo (7.1)', () => {
  const body = {
    response: {
      ssuser: {
        id: 'member',
        niveau: '1',
        maxthreads: '2',
        requeststoday: '37',
        maxrequestsperday: '20000',
        requestskotoday: '3',
        favregion: 'us',
      },
    },
  };

  it('normalises the account standing, coercing string numbers', () => {
    expect(parseAccountInfo(body)).toEqual({
      id: 'member',
      level: '1',
      maxThreads: 2,
      requestsToday: 37,
      maxRequestsPerDay: 20000,
      requestsKoToday: 3,
      preferredRegion: 'us',
    });
  });

  it('floors the thread allowance at 1 even when the field is missing or zero', () => {
    expect(
      parseAccountInfo({ response: { ssuser: { id: 'x', maxthreads: '0' } } })?.maxThreads,
    ).toBe(1);
    expect(parseAccountInfo({ response: { ssuser: { id: 'x' } } })?.maxThreads).toBe(1);
  });

  it('returns undefined when the body is not a user record', () => {
    expect(parseAccountInfo({ response: {} })).toBeUndefined();
    expect(parseAccountInfo('nonsense')).toBeUndefined();
  });
});

describe('parseGame (§7.2)', () => {
  const jeu = {
    response: {
      jeu: {
        id: '1234',
        noms: [
          { region: 'us', text: 'Golden Sun' },
          { region: 'jp', text: ' golden sun jp' },
        ],
        synopsis: [
          { langue: 'en', text: 'Isaac and his friends set out.' },
          { langue: 'fr', text: 'Isaac et ses amis.' },
        ],
        editeur: { id: '5', text: 'Nintendo' },
        developpeur: { id: '9', text: 'Camelot Software Planning' },
        joueurs: { text: '1' },
        note: { text: '18' },
        dates: [
          { region: 'us', text: '2001-11-11' },
          { region: 'eu', text: '2002-02-22' },
        ],
        genres: [
          {
            id: '10',
            principale: '1',
            noms: [
              { langue: 'en', text: 'Role playing game' },
              { langue: 'fr', text: 'Jeu de rôle' },
            ],
          },
          { id: '11', noms: [{ langue: 'en', text: 'Adventure' }] },
        ],
        medias: [
          {
            type: 'box-2D',
            region: 'us',
            format: 'png',
            url: 'https://api.screenscraper.fr/x?media=box-2D',
            crc: 'AABBCCDD',
            size: '12345',
          },
          { type: 'ss', region: 'wor', format: 'png', url: 'https://x/ss.png' },
          { type: 'video', format: 'mp4', url: 'https://x/v.mp4' },
          { type: 'totally-unknown', region: 'us', format: 'png', url: 'https://x/u.png' },
        ],
      },
    },
  };

  it('normalises names, text, rating and dates', () => {
    const game = parseGame(jeu)!;
    expect(game.gameId).toBe('1234');
    expect(game.names[0]).toEqual({ region: 'us', text: 'Golden Sun' });
    expect(game.developer).toBe('Camelot Software Planning');
    expect(game.publisher).toBe('Nintendo');
    expect(game.players).toBe('1');
    expect(game.rating).toBeCloseTo(0.9, 5); // 18 / 20
    expect(game.releaseDates).toContainEqual({ region: 'eu', text: '2002-02-22' });
  });

  it('keeps only the principal genre and its localised names', () => {
    const game = parseGame(jeu)!;
    expect(game.genres).toContainEqual({ lang: 'en', text: 'Role playing game' });
    expect(game.genres).toContainEqual({ lang: 'fr', text: 'Jeu de rôle' });
    expect(game.genres.some((g) => g.text === 'Adventure')).toBe(false);
  });

  it('maps media to our slots, lower-cases the crc, and drops unmapped types', () => {
    const game = parseGame(jeu)!;
    const slots = game.media.map((m) => m.type);
    expect(slots).toEqual(['covers', 'screenshots', 'videos']); // the unknown one is gone
    const cover = game.media.find((m) => m.type === 'covers')!;
    expect(cover).toMatchObject({ ssType: 'box-2D', region: 'us', crc: 'aabbccdd', size: 12345 });
  });

  it('reads the object-map name form older records use', () => {
    const game = parseGame({
      response: { jeu: { id: '7', nom: { nom_us: 'Sonic', nom_eu: 'Sonic EU' } } },
    })!;
    expect(game.names).toContainEqual({ region: 'us', text: 'Sonic' });
    expect(game.names).toContainEqual({ region: 'eu', text: 'Sonic EU' });
  });

  it('drops a zero rating rather than storing it', () => {
    const game = parseGame({ response: { jeu: { id: '7', note: { text: '0' } } } })!;
    expect(game.rating).toBeUndefined();
  });

  it('returns undefined when the response carries no game', () => {
    expect(parseGame({ response: {} })).toBeUndefined();
    expect(parseGame({})).toBeUndefined();
  });
});

describe('parseMediaList', () => {
  it('falls back to the extension in the URL when format is absent', () => {
    const media = parseMediaList([{ type: 'box-2D', url: 'https://x/cover.jpg' }]);
    expect(media[0]).toMatchObject({ type: 'covers', format: 'jpg' });
  });

  it('skips entries with no url', () => {
    expect(parseMediaList([{ type: 'ss' }, { type: 'ss', url: '' }])).toEqual([]);
  });
});

describe('parseSystemList (7.19)', () => {
  it('pulls id and names for the platform-id table', () => {
    const systems = parseSystemList({
      response: {
        systemes: [{ id: 12, noms: { nom_eu: 'Game Boy Advance', nom_us: 'Game Boy Advance' } }],
      },
    });
    expect(systems[0]).toEqual({ id: 12, names: ['Game Boy Advance', 'Game Boy Advance'] });
  });
});
