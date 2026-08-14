import { Injectable, computed, signal } from '@angular/core';

import type { MediaType, TileMediaType } from '../../../shared/library/media';
import {
  DEFAULT_TILE_MEDIA_TYPE,
  MEDIA_TYPES,
  TILE_MEDIA_TYPES,
  isMediaType,
} from '../../../shared/library/media';
import { pathKey } from '../../../shared/library/paths';
import { GAME_FILTERS, isGameSort } from '../library/game-view';
import type { GameFilter, GameSort } from '../library/game-view';

/**
 * How the browser looked when you closed it (tasks 5.1, 5.7).
 *
 * This is view state, not library state: pane widths and a per-system art
 * choice describe the window, not the collection, and they are worthless on
 * another machine. So they live in `localStorage` rather than in
 * `settings.json` — §5.1 rejected `localStorage` for the *index*, which is
 * megabytes, and none of that reasoning applies to a few hundred bytes.
 *
 * Anything that fails to parse falls back to defaults. A hand-mangled
 * preference must never be the reason the app will not open.
 */

const STORAGE_KEY = 'rom-manager.view.v1';

export const PANE_LIMITS = {
  left: { min: 180, max: 480, initial: 260 },
  right: { min: 280, max: 720, initial: 380 },
} as const;

/**
 * What the centre pane needs before the side panes may have the rest.
 *
 * The grid is the point of the window; a browser whose middle column has been
 * squeezed to nothing is not a layout, it is two sidebars.
 */
export const MIN_GRID_WIDTH = 320;

/**
 * Pane widths that fit the window they are in.
 *
 * Each pane was clamped only against its *own* limits, which are independent of
 * each other and of the window: 480 + 720 is 1 200 px of side panes, and the
 * app's minimum window is 900. At that size the details pane simply ran off the
 * edge and clipped. Nothing was wrong with either width on its own — the sum
 * was never checked.
 *
 * The right pane gives way first: it is the details of one game, and it degrades
 * to a narrower column readably. The left is a list of system names, which stops
 * being usable much sooner. Below the point where even both minimums fit, both
 * are pinned to their minimums — the window is then smaller than the app claims
 * to support, and something has to overflow; better the panes than the grid.
 */
export function fitPaneWidths(
  widths: { readonly left: number; readonly right: number },
  windowWidth: number,
): { left: number; right: number } {
  const left = clampTo(widths.left, PANE_LIMITS.left);
  const right = clampTo(widths.right, PANE_LIMITS.right);

  const available = Math.max(0, windowWidth - MIN_GRID_WIDTH);
  if (left + right <= available) {
    return { left, right };
  }

  const fittedRight = Math.max(PANE_LIMITS.right.min, available - left);
  if (left + fittedRight <= available) {
    return { left, right: fittedRight };
  }
  const fittedLeft = Math.max(PANE_LIMITS.left.min, available - PANE_LIMITS.right.min);
  return { left: fittedLeft, right: PANE_LIMITS.right.min };
}

function clampTo(value: number, limits: { min: number; max: number }): number {
  return Math.min(limits.max, Math.max(limits.min, Math.round(value)));
}

/** The media a scrape downloads before the user has chosen a set (task 7.12). */
export const DEFAULT_SCRAPE_MEDIA_TYPES: readonly MediaType[] = [
  'covers',
  'screenshots',
  'marquees',
  'fanart',
];

export interface ViewPreferences {
  readonly leftPaneWidth: number;
  readonly rightPaneWidth: number;
  /** The art type used for a system the user has not chosen one for. */
  readonly artType: TileMediaType;
  /** Per-system overrides, keyed case-insensitively like every other system key. */
  readonly artTypeBySystem: Readonly<Record<string, TileMediaType>>;
  /** The media types a scrape downloads by default (§7.4, task 7.12). */
  readonly scrapeMediaTypes: readonly MediaType[];
  /** Per-system scrape media selections, remembered like the art type. */
  readonly scrapeMediaTypesBySystem: Readonly<Record<string, readonly MediaType[]>>;
  readonly sort: GameSort;
  readonly filters: readonly GameFilter[];
}

export function defaultViewPreferences(): ViewPreferences {
  return {
    leftPaneWidth: PANE_LIMITS.left.initial,
    rightPaneWidth: PANE_LIMITS.right.initial,
    artType: DEFAULT_TILE_MEDIA_TYPE,
    artTypeBySystem: {},
    scrapeMediaTypes: DEFAULT_SCRAPE_MEDIA_TYPES,
    scrapeMediaTypesBySystem: {},
    sort: 'name',
    filters: [],
  };
}

/** Keeps a media-type list in the canonical order, deduped, valid only. */
function normaliseMediaTypes(value: unknown, fallback: readonly MediaType[]): readonly MediaType[] {
  if (!Array.isArray(value)) {
    return fallback;
  }
  return MEDIA_TYPES.filter((type) => value.some((item) => item === type));
}

export function isTileMediaType(value: unknown): value is TileMediaType {
  return typeof value === 'string' && (TILE_MEDIA_TYPES as readonly string[]).includes(value);
}

/** Coerces anything at all into usable preferences. */
export function normaliseViewPreferences(value: unknown): ViewPreferences {
  const defaults = defaultViewPreferences();
  if (typeof value !== 'object' || value === null) {
    return defaults;
  }
  const raw = value as Record<string, unknown>;

  const artTypeBySystem: Record<string, TileMediaType> = {};
  const stored = raw['artTypeBySystem'];
  if (typeof stored === 'object' && stored !== null) {
    for (const [key, type] of Object.entries(stored as Record<string, unknown>)) {
      if (isTileMediaType(type)) {
        artTypeBySystem[pathKey(key)] = type;
      }
    }
  }

  const scrapeMediaTypesBySystem: Record<string, readonly MediaType[]> = {};
  const storedScrape = raw['scrapeMediaTypesBySystem'];
  if (typeof storedScrape === 'object' && storedScrape !== null) {
    for (const [key, list] of Object.entries(storedScrape as Record<string, unknown>)) {
      if (Array.isArray(list) && list.some(isMediaType)) {
        scrapeMediaTypesBySystem[pathKey(key)] = normaliseMediaTypes(list, []);
      }
    }
  }

  return {
    leftPaneWidth: clamp(raw['leftPaneWidth'], PANE_LIMITS.left),
    rightPaneWidth: clamp(raw['rightPaneWidth'], PANE_LIMITS.right),
    artType: isTileMediaType(raw['artType']) ? raw['artType'] : defaults.artType,
    artTypeBySystem,
    scrapeMediaTypes: normaliseMediaTypes(raw['scrapeMediaTypes'], defaults.scrapeMediaTypes),
    scrapeMediaTypesBySystem,
    sort: isGameSort(raw['sort']) ? raw['sort'] : defaults.sort,
    // De-duplicated against the canonical order, so the chips always render in
    // the same sequence however the stored list was ordered.
    filters: GAME_FILTERS.filter(
      (filter) => Array.isArray(raw['filters']) && raw['filters'].some((item) => item === filter),
    ),
  };
}

function clamp(value: unknown, limits: { min: number; max: number; initial: number }): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(limits.max, Math.max(limits.min, Math.round(value)))
    : limits.initial;
}

@Injectable({ providedIn: 'root' })
export class ViewPreferencesService {
  readonly #preferences = signal<ViewPreferences>(read());

  readonly preferences = this.#preferences.asReadonly();
  readonly leftPaneWidth = computed(() => this.#preferences().leftPaneWidth);
  readonly rightPaneWidth = computed(() => this.#preferences().rightPaneWidth);
  readonly sort = computed(() => this.#preferences().sort);
  readonly filters = computed(() => this.#preferences().filters);

  /** The art type for a system: its own choice, or the last one chosen anywhere. */
  artTypeFor(systemKey: string | undefined): TileMediaType {
    const preferences = this.#preferences();
    if (systemKey === undefined) {
      return preferences.artType;
    }
    return preferences.artTypeBySystem[pathKey(systemKey)] ?? preferences.artType;
  }

  /** The scrape media set for a system: its own choice, or the last one anywhere (7.12). */
  scrapeMediaTypesFor(systemKey: string | undefined): readonly MediaType[] {
    const preferences = this.#preferences();
    if (systemKey === undefined) {
      return preferences.scrapeMediaTypes;
    }
    return preferences.scrapeMediaTypesBySystem[pathKey(systemKey)] ?? preferences.scrapeMediaTypes;
  }

  /** Remembers the scrape media set for this system *and* as the new default (7.12). */
  setScrapeMediaTypes(systemKey: string | undefined, types: readonly MediaType[]): void {
    const normalised = MEDIA_TYPES.filter((type) => types.includes(type));
    this.#update((current) => ({
      ...current,
      scrapeMediaTypes: normalised,
      ...(systemKey === undefined
        ? {}
        : {
            scrapeMediaTypesBySystem: {
              ...current.scrapeMediaTypesBySystem,
              [pathKey(systemKey)]: normalised,
            },
          }),
    }));
  }

  setPaneWidths(widths: { left?: number; right?: number }): void {
    this.#update((current) => ({
      ...current,
      ...(widths.left === undefined ? {} : { leftPaneWidth: clamp(widths.left, PANE_LIMITS.left) }),
      ...(widths.right === undefined
        ? {}
        : { rightPaneWidth: clamp(widths.right, PANE_LIMITS.right) }),
    }));
  }

  /**
   * Remembers the choice for this system *and* as the new default, so a library
   * where every system should show 3D boxes takes one change per system rather
   * than one per system forever.
   */
  setArtType(systemKey: string | undefined, type: TileMediaType): void {
    this.#update((current) => ({
      ...current,
      artType: type,
      ...(systemKey === undefined
        ? {}
        : { artTypeBySystem: { ...current.artTypeBySystem, [pathKey(systemKey)]: type } }),
    }));
  }

  setSort(sort: GameSort): void {
    this.#update((current) => ({ ...current, sort }));
  }

  toggleFilter(filter: GameFilter): void {
    this.#update((current) => ({
      ...current,
      filters: current.filters.includes(filter)
        ? current.filters.filter((item) => item !== filter)
        : GAME_FILTERS.filter((item) => item === filter || current.filters.includes(item)),
    }));
  }

  clearFilters(): void {
    this.#update((current) => ({ ...current, filters: [] }));
  }

  #update(change: (current: ViewPreferences) => ViewPreferences): void {
    const next = change(this.#preferences());
    this.#preferences.set(next);
    write(next);
  }
}

function read(): ViewPreferences {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
    return stored === null || stored === undefined
      ? defaultViewPreferences()
      : normaliseViewPreferences(JSON.parse(stored));
  } catch {
    return defaultViewPreferences();
  }
}

function write(preferences: ViewPreferences): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // A full or disabled store costs the user their pane widths, nothing more.
  }
}

/** Test seam: drops whatever a previous test left behind. */
export function clearStoredViewPreferences(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}
