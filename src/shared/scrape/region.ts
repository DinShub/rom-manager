/**
 * Region and language preference (§7.3, task 7.11).
 *
 * ScreenScraper returns a name, a release date and every piece of artwork tagged
 * by region, and a synopsis and genre tagged by language. Which one the app
 * keeps is inferred from the ROM's own filename — a `(Japan)` dump should get
 * Japanese box art and the Japanese release date — falling back to a fixed chain
 * and, ultimately, to whatever the game offers. Text always prefers English,
 * whatever the art region.
 *
 * Pure and Node-free: filename in, ordered region codes out, so the whole
 * preference logic is unit-tested without a scrape.
 */

/** No-Intro / TOSEC filename tags → ScreenScraper region codes. */
const REGION_TAG_CODES: Readonly<Record<string, string>> = {
  usa: 'us',
  us: 'us',
  u: 'us',
  canada: 'us',
  world: 'wor',
  wor: 'wor',
  europe: 'eu',
  eu: 'eu',
  e: 'eu',
  uk: 'uk',
  'united kingdom': 'uk',
  france: 'fr',
  fr: 'fr',
  germany: 'de',
  de: 'de',
  spain: 'sp',
  italy: 'it',
  netherlands: 'eu',
  sweden: 'eu',
  australia: 'au',
  japan: 'jp',
  jp: 'jp',
  j: 'jp',
  korea: 'kr',
  china: 'cn',
  asia: 'asi',
  brazil: 'br',
};

/**
 * A broad tail appended to every chain so a piece of media in a region the ROM
 * did not name is still taken as a last resort rather than dropped. The trailing
 * empty string matches region-less media (a manual, a video) last of all.
 */
const UNIVERSAL_TAIL = ['wor', 'ss', 'world', 'uk', 'fr', 'de', 'sp', 'it', 'kr', 'asi', 'br', ''];

/** Text prefers English regardless of the art region (§7.3). */
export const DEFAULT_LANGUAGE_CHAIN: readonly string[] = ['en'];

/** A region a user can put in their preference chain, with a readable label. */
export interface RegionOption {
  readonly code: string;
  readonly label: string;
}

/**
 * The regions the settings UI offers for the configurable chain (§7.3, task
 * 10.1). A subset of the codes {@link regionChain} understands — the ones worth
 * naming as a deliberate preference — kept here so the picker and the setting's
 * validation share one source of truth.
 */
export const SELECTABLE_REGIONS: readonly RegionOption[] = [
  { code: 'us', label: 'USA' },
  { code: 'eu', label: 'Europe' },
  { code: 'jp', label: 'Japan' },
  { code: 'wor', label: 'World' },
  { code: 'uk', label: 'United Kingdom' },
  { code: 'fr', label: 'France' },
  { code: 'de', label: 'Germany' },
  { code: 'sp', label: 'Spain' },
  { code: 'it', label: 'Italy' },
  { code: 'au', label: 'Australia' },
  { code: 'kr', label: 'Korea' },
  { code: 'cn', label: 'China' },
  { code: 'br', label: 'Brazil' },
  { code: 'asi', label: 'Asia' },
];

const SELECTABLE_REGION_CODES = new Set(SELECTABLE_REGIONS.map((region) => region.code));

/** True for a region code the settings picker offers (task 10.1). */
export function isSelectableRegion(value: unknown): value is string {
  return typeof value === 'string' && SELECTABLE_REGION_CODES.has(value.toLowerCase());
}

/**
 * Coerces anything at all into a valid configured region chain (task 10.1):
 * an ordered, deduped list of known region codes. Junk — non-arrays, unknown
 * codes, duplicates — is dropped rather than allowed to reach a scrape, where
 * an unknown code would simply never match and quietly widen the fallback.
 */
export function normaliseRegionChain(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return dedupe(
    value
      .filter(isSelectableRegion)
      .map((code) => code.toLowerCase()),
  );
}

/** Extracts region codes from a ROM filename's `(…)` tags, in order, deduped. */
export function regionsFromFileName(fileName: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const group of fileName.matchAll(/\(([^)]*)\)/g)) {
    for (const token of (group[1] ?? '').split(/[,+]/)) {
      const code = REGION_TAG_CODES[token.trim().toLowerCase()];
      if (code !== undefined && !seen.has(code)) {
        seen.add(code);
        found.push(code);
      }
    }
  }
  return found;
}

/** The canonical fallback order for a primary region (§7.3's table). */
function fallbackChain(primary: string | undefined): readonly string[] {
  switch (primary) {
    case 'jp':
      return ['jp', 'wor', 'us', 'eu'];
    case 'eu':
    case 'au':
    case 'uk':
    case 'fr':
    case 'de':
    case 'sp':
    case 'it':
      return ['eu', 'wor', 'us', 'jp'];
    default:
      return ['us', 'wor', 'eu', 'jp'];
  }
}

/**
 * The region preference chain for a ROM (§7.3).
 *
 * The regions the filename names come first, then `configuredChain` (a user
 * setting), then the canonical fallback, then the universal tail — all deduped.
 * So a user who always wants European art can say so without losing the
 * filename's own hint: a `(Japan)` dump still leads with Japan, and an untagged
 * one leads with Europe.
 *
 * The setting used to be spliced in *after* the fallback, which for every ROM
 * already holds us/wor/eu/jp — so choosing Europe for an untagged ROM still
 * produced `us, wor, eu, jp`, and the setting only ever mattered for the regions
 * no fallback names (review M13). With no region in the filename, the fallback
 * now follows the user's first choice rather than defaulting to USA.
 */
export function regionChain(fileName: string, configuredChain: readonly string[] = []): string[] {
  const detected = regionsFromFileName(fileName);
  const configured = configuredChain.map((code) => code.toLowerCase());
  const primary = detected[0] ?? configured[0];
  return dedupe([...detected, ...configured, ...fallbackChain(primary), ...UNIVERSAL_TAIL]);
}

/** The language preference chain — English first, then any configured extras. */
export function languageChain(configuredChain: readonly string[] = []): string[] {
  return dedupe([
    ...DEFAULT_LANGUAGE_CHAIN,
    ...configuredChain.map((code) => code.toLowerCase()),
    'wor',
    '',
  ]);
}

/**
 * Picks the item best matching a preference chain. Walks the chain in order and
 * returns the first item whose tag matches; if nothing matches, returns the
 * first item, so a game with only exotic regions still yields *something*.
 */
export function pickByPreference<T>(
  items: readonly T[],
  chain: readonly string[],
  tagOf: (item: T) => string | undefined,
): T | undefined {
  if (items.length === 0) {
    return undefined;
  }
  for (const preferred of chain) {
    const match = items.find((item) => (tagOf(item) ?? '') === preferred);
    if (match !== undefined) {
      return match;
    }
  }
  return items[0];
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}
