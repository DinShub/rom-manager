import {
  isScrapablePlatform,
  platformKey,
  registerPlatformOverrides,
  screenScraperPlatformId,
} from './platform-map';

describe('screenScraperPlatformId (7.19)', () => {
  it('resolves the common systems to their ScreenScraper ids', () => {
    expect(screenScraperPlatformId('gba', 'gba')).toBe(12);
    expect(screenScraperPlatformId('snes', 'snes')).toBe(4);
    expect(screenScraperPlatformId('nes', 'nes')).toBe(3);
    expect(screenScraperPlatformId('megadrive', 'genesis')).toBe(1);
    expect(screenScraperPlatformId('psx', 'psx')).toBe(57);
  });

  it('normalises spacing and case', () => {
    expect(platformKey('Game Boy Advance')).toBe('gameboyadvance');
    expect(screenScraperPlatformId('Game Boy Advance', 'gba')).toBe(12);
    expect(screenScraperPlatformId(undefined, 'Nintendo 64')).toBe(14);
  });

  it('prefers the scrape-platform hint over the folder key', () => {
    // A folder named oddly but with a correct scrape platform still resolves.
    expect(screenScraperPlatformId('snes', 'my-snes-collection')).toBe(4);
  });

  it('returns undefined for an unknown system, and reports it unscrapable', () => {
    expect(screenScraperPlatformId('nonsense', 'nonsense')).toBeUndefined();
    expect(isScrapablePlatform('nonsense', 'nonsense')).toBe(false);
    expect(isScrapablePlatform('gba', 'gba')).toBe(true);
  });

  it('takes a live override on top of the static table (§14.1)', () => {
    registerPlatformOverrides({ 'my-obscure-system': 9999 });
    expect(screenScraperPlatformId('my-obscure-system', 'my-obscure-system')).toBe(9999);
  });
});
