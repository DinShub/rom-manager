import { parseKeyValueLines } from './retroarch-config';

/**
 * Core labels from RetroArch's own `info/*.info` files (§22.2, task 23.3).
 *
 * The picker lists `mgba_libretro.dll` as `mgba`. RetroArch ships
 * `<root>/info/<core>_libretro.info` — the same flat `key = "value"` text
 * `retroarch.cfg` uses — whose `display_name` is what RetroArch itself shows.
 * When that folder exists, the picker reads nicer; when it does not, everything
 * behaves exactly as it did before, which is the acceptance test for this whole
 * feature and not a footnote.
 *
 * Scope is deliberately **labels only**. The tempting second half — learning
 * which systems a core supports from the install instead of from `CORE_TABLE` —
 * is not taken: an `.info` carries **one** `systemname` string
 * (`genesis_plus_gx`'s reads "Sega - MS/GG/MD/CD"), which cannot express the
 * many-to-many the bundled table exists to hold. Reading it as the join would
 * *narrow* the table, not widen it. `systemName` below is carried for display
 * and for nothing else.
 */

/** The suffix RetroArch gives an info file — `mgba` → `mgba_libretro.info`. */
export const CORE_INFO_SUFFIX = '_libretro.info';

export interface CoreInfo {
  /** The buildbot basename this describes — the identity every surface uses (§21.5). */
  readonly core: string;
  /** What RetroArch shows: "Nintendo - Game Boy Advance (mGBA)". */
  readonly displayName?: string;
  /** The short name: "mGBA". */
  readonly coreName?: string;
  /** One string per core, so **display only** — never a join key (§22.2). */
  readonly systemName?: string;
  readonly manufacturer?: string;
  readonly license?: string;
}

/** `mgba_libretro.info` → `mgba`; anything else → `undefined`. */
export function coreFromInfoFileName(fileName: string): string | undefined {
  const name = fileName.trim();
  if (!name.toLowerCase().endsWith(CORE_INFO_SUFFIX)) {
    return undefined;
  }
  const core = name.slice(0, name.length - CORE_INFO_SUFFIX.length);
  return core === '' ? undefined : core;
}

/** The info file name for a core — the reader's other direction. */
export function coreInfoFileName(core: string): string {
  return `${core}${CORE_INFO_SUFFIX}`;
}

/**
 * One `.info` file's contents as the fields the picker uses. Every field is
 * optional: a malformed or half-written file yields whatever parsed, and the
 * label falls back a step at a time rather than failing.
 */
export function parseCoreInfo(core: string, text: string): CoreInfo {
  const values = parseKeyValueLines(text);
  const field = (key: string): string | undefined => {
    const value = values[key]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  return {
    core,
    ...(field('display_name') === undefined ? {} : { displayName: field('display_name')! }),
    ...(field('corename') === undefined ? {} : { coreName: field('corename')! }),
    ...(field('systemname') === undefined ? {} : { systemName: field('systemname')! }),
    ...(field('manufacturer') === undefined ? {} : { manufacturer: field('manufacturer')! }),
    ...(field('license') === undefined ? {} : { license: field('license')! }),
  };
}

/** A `core → info` lookup, as the picker consumes it. */
export type CoreInfoIndex = Readonly<Record<string, CoreInfo>>;

/**
 * The label for a core: RetroArch's display name, then its short name, then the
 * basename — which is what every surface showed before this existed, and what
 * they all still show on an install with no `info/` folder.
 */
export function labelFor(core: string, info?: CoreInfo | CoreInfoIndex): string {
  const trimmed = core.trim();
  const entry = infoFor(trimmed, info);
  return entry?.displayName ?? entry?.coreName ?? trimmed;
}

/**
 * A one-line secondary for the picker: the label with the basename beside it,
 * because the basename is the identity the rest of the app speaks (§21.5). When
 * there is no label to add, it is *just* the basename — never `mgba (mgba)`.
 */
export function describeCore(core: string, info?: CoreInfo | CoreInfoIndex): string {
  const trimmed = core.trim();
  const label = labelFor(trimmed, info);
  return label === trimmed ? trimmed : `${label} (${trimmed})`;
}

function infoFor(core: string, info?: CoreInfo | CoreInfoIndex): CoreInfo | undefined {
  if (info === undefined) {
    return undefined;
  }
  if (typeof (info as CoreInfo).core === 'string') {
    const single = info as CoreInfo;
    return single.core.toLowerCase() === core.toLowerCase() ? single : undefined;
  }
  const index = info as CoreInfoIndex;
  return index[core] ?? index[core.toLowerCase()];
}
