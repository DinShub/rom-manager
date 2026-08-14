import { TestBed } from '@angular/core/testing';

import {
  MIN_GRID_WIDTH,
  PANE_LIMITS,
  ViewPreferencesService,
  clearStoredViewPreferences,
  defaultViewPreferences,
  fitPaneWidths,
  normaliseViewPreferences,
} from './view-preferences';

/**
 * The jsdom environment these tests run in has a `window` but no
 * `localStorage`, where the real Electron renderer has both. A minimal
 * in-memory shim lets the service's actual persistence path run, so the
 * round-trip test proves the real code rather than a mock of it.
 */
function installLocalStorage(): void {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

beforeAll(() => installLocalStorage());

describe('normaliseViewPreferences', () => {
  it('falls back to defaults for junk', () => {
    expect(normaliseViewPreferences(null)).toEqual(defaultViewPreferences());
    expect(normaliseViewPreferences('nonsense')).toEqual(defaultViewPreferences());
    expect(normaliseViewPreferences(42)).toEqual(defaultViewPreferences());
  });

  it('clamps pane widths into their limits', () => {
    const wide = normaliseViewPreferences({ leftPaneWidth: 9999, rightPaneWidth: 10 });
    expect(wide.leftPaneWidth).toBe(PANE_LIMITS.left.max);
    expect(wide.rightPaneWidth).toBe(PANE_LIMITS.right.min);
  });

  it('keeps only known art types, sorts, and filters', () => {
    const prefs = normaliseViewPreferences({
      artType: 'covers',
      artTypeBySystem: { GBA: '3dboxes', bad: 'not-a-type' },
      sort: 'released',
      filters: ['favorite', 'bogus', 'hidden'],
    });
    expect(prefs.artType).toBe('covers');
    expect(prefs.artTypeBySystem).toEqual({ gba: '3dboxes' });
    expect(prefs.sort).toBe('released');
    expect(prefs.filters).toEqual(['favorite', 'hidden']);
  });

  it('de-duplicates filters into canonical order', () => {
    const prefs = normaliseViewPreferences({ filters: ['hidden', 'favorite', 'favorite'] });
    // Canonical order is favorite, hidden, unscraped, missing-art.
    expect(prefs.filters).toEqual(['favorite', 'hidden']);
  });
});

describe('ViewPreferencesService', () => {
  let service: ViewPreferencesService;

  beforeEach(() => {
    clearStoredViewPreferences();
    TestBed.configureTestingModule({});
    service = TestBed.inject(ViewPreferencesService);
  });

  afterEach(() => clearStoredViewPreferences());

  it('returns the default art type for a system with no override', () => {
    expect(service.artTypeFor('snes')).toBe('covers');
  });

  it('remembers a per-system art type and the new default together', () => {
    service.setArtType('snes', '3dboxes');
    expect(service.artTypeFor('snes')).toBe('3dboxes');
    // A system never chosen for now shows the last choice made anywhere.
    expect(service.artTypeFor('gba')).toBe('3dboxes');
  });

  it('matches system keys case-insensitively', () => {
    service.setArtType('GBA', 'screenshots');
    expect(service.artTypeFor('gba')).toBe('screenshots');
  });

  it('toggles a filter on and off', () => {
    service.toggleFilter('favorite');
    expect(service.filters()).toEqual(['favorite']);
    service.toggleFilter('favorite');
    expect(service.filters()).toEqual([]);
  });

  it('persists across a fresh service instance', () => {
    service.setPaneWidths({ left: 300 });
    service.setSort('missing-art');

    const reborn = new ViewPreferencesService();
    expect(reborn.leftPaneWidth()).toBe(300);
    expect(reborn.sort()).toBe('missing-art');
  });

  it('clamps a width set through the service', () => {
    service.setPaneWidths({ left: 5 });
    expect(service.leftPaneWidth()).toBe(PANE_LIMITS.left.min);
  });
});

describe('fitPaneWidths', () => {
  /** `package.json` sets `minWidth: 900` on the BrowserWindow. */
  const MINIMUM_WINDOW = 900;

  it('leaves both panes alone when the window has room', () => {
    expect(fitPaneWidths({ left: 260, right: 380 }, 1400)).toEqual({ left: 260, right: 380 });
  });

  it('fits both panes and a usable grid into the smallest window the app allows', () => {
    // Each pane at its own maximum is legal on its own — and 480 + 720 does not
    // fit in 900, which is how the details pane came to run off the edge.
    const fitted = fitPaneWidths({ left: 480, right: 720 }, MINIMUM_WINDOW);

    expect(fitted.left + fitted.right + MIN_GRID_WIDTH).toBeLessThanOrEqual(MINIMUM_WINDOW);
    expect(fitted.left).toBeGreaterThanOrEqual(PANE_LIMITS.left.min);
    expect(fitted.right).toBeGreaterThanOrEqual(PANE_LIMITS.right.min);
  });

  it('takes it off the right pane first, and only then the left', () => {
    // The right is one game's details and narrows readably; the left is a list
    // of system names and stops being usable much sooner.
    const gentle = fitPaneWidths({ left: 260, right: 720 }, 1200);
    expect(gentle.left).toBe(260);
    expect(gentle.right).toBeLessThan(720);

    const severe = fitPaneWidths({ left: 480, right: 720 }, MINIMUM_WINDOW);
    expect(severe.right).toBe(PANE_LIMITS.right.min);
    expect(severe.left).toBeLessThan(480);
  });

  it('pins both to their minimums rather than going negative in a tiny window', () => {
    // Smaller than the app claims to support: something must overflow, and the
    // grid is the thing the window is for.
    expect(fitPaneWidths({ left: 480, right: 720 }, 400)).toEqual({
      left: PANE_LIMITS.left.min,
      right: PANE_LIMITS.right.min,
    });
  });

  it('still honours each pane’s own limits', () => {
    expect(fitPaneWidths({ left: 5, right: 9_000 }, 4000)).toEqual({
      left: PANE_LIMITS.left.min,
      right: PANE_LIMITS.right.max,
    });
  });
});
