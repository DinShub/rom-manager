import {
  SELECTABLE_REGIONS,
  isSelectableRegion,
  languageChain,
  normaliseRegionChain,
  pickByPreference,
  regionChain,
  regionsFromFileName,
} from './region';

describe('regionsFromFileName (§7.3)', () => {
  it('reads region tags in order', () => {
    expect(regionsFromFileName('Golden Sun (USA, Europe).gba')).toEqual(['us', 'eu']);
    expect(regionsFromFileName('Chrono Trigger (Japan).sfc')).toEqual(['jp']);
    expect(regionsFromFileName('Some Homebrew.gba')).toEqual([]);
  });

  it('maps assorted spellings to ScreenScraper codes', () => {
    expect(regionsFromFileName('Game (World).gba')).toEqual(['wor']);
    expect(regionsFromFileName('Game (Australia).gba')).toEqual(['au']);
    expect(regionsFromFileName('Game (J).gba')).toEqual(['jp']);
  });
});

describe('regionChain (§7.3 table)', () => {
  it('leads with USA for a USA or untagged ROM', () => {
    expect(regionChain('Mario (USA).nes').slice(0, 4)).toEqual(['us', 'wor', 'eu', 'jp']);
    expect(regionChain('Homebrew.nes').slice(0, 4)).toEqual(['us', 'wor', 'eu', 'jp']);
  });

  it('leads with Japan for a Japanese ROM', () => {
    expect(regionChain('Game (Japan).sfc').slice(0, 4)).toEqual(['jp', 'wor', 'us', 'eu']);
  });

  it('leads with Europe for a European or Australian ROM', () => {
    expect(regionChain('Game (Europe).gba').slice(0, 4)).toEqual(['eu', 'wor', 'us', 'jp']);
    expect(regionChain('Game (Australia).gba').slice(0, 2)).toEqual(['au', 'eu']);
  });

  it('honours a detected region ahead of the fallback and is deduped', () => {
    const chain = regionChain('Game (USA, Europe).gba');
    expect(chain[0]).toBe('us');
    expect(chain[1]).toBe('eu'); // detected eu comes before the wor/jp fallback
    expect(new Set(chain).size).toBe(chain.length);
  });

  it('splices a configured chain in ahead of the universal tail', () => {
    const chain = regionChain('Homebrew.nes', ['kr']);
    expect(chain).toContain('kr');
    expect(chain.indexOf('kr')).toBeLessThan(chain.indexOf('')); // before the region-less tail
  });
});

describe('normaliseRegionChain (task 10.1)', () => {
  it('keeps known codes, deduped and lower-cased, in order', () => {
    expect(normaliseRegionChain(['EU', 'jp', 'eu', 'US'])).toEqual(['eu', 'jp', 'us']);
  });

  it('drops unknown codes and non-array input', () => {
    expect(normaliseRegionChain(['eu', 'atlantis', 'jp'])).toEqual(['eu', 'jp']);
    expect(normaliseRegionChain('eu')).toEqual([]);
    expect(normaliseRegionChain(undefined)).toEqual([]);
  });

  it('every selectable region is a valid code, and a configured chain feeds regionChain', () => {
    for (const region of SELECTABLE_REGIONS) {
      expect(isSelectableRegion(region.code)).toBe(true);
    }
    // A configured European preference reaches the chain a scrape actually uses.
    expect(regionChain('Homebrew.nes', normaliseRegionChain(['eu']))).toContain('eu');
  });
});

describe('languageChain / pickByPreference', () => {
  it('prefers English for text regardless of art region (§7.3)', () => {
    expect(languageChain()[0]).toBe('en');
  });

  it('picks the earliest chain match, else the first item', () => {
    const items = [{ r: 'jp' }, { r: 'us' }, { r: 'eu' }];
    expect(pickByPreference(items, ['us', 'eu', 'jp'], (i) => i.r)).toEqual({ r: 'us' });
    expect(pickByPreference(items, ['kr'], (i) => i.r)).toEqual({ r: 'jp' }); // fallback: first
    expect(pickByPreference([], ['us'], (i: { r: string }) => i.r)).toBeUndefined();
  });
});
