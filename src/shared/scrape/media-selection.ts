import { MEDIA_EXTENSIONS, MEDIA_TYPES } from '../library/media';
import type { MediaType } from '../library/media';
import { pickByPreference } from './region';
import { SS_MEDIA_TYPE_PREFERENCE } from './screenscraper';
import type { ScrapedGame, ScrapedMedia } from './screenscraper';

/**
 * Choosing which file to download for each media slot (§7.4, tasks 7.12/7.13).
 *
 * A game usually offers several files per slot — box art per region, a wheel and
 * a marquee both wanting the marquee slot. The pick is region first (the ROM's
 * own preference chain, §7.3), then the API's source preference to break a tie
 * within a region. Pure, so the exact choice is unit-tested without a download.
 */

export interface MediaSelection {
  /** The chosen file per slot, among the types asked for. */
  readonly chosen: Partial<Record<MediaType, ScrapedMedia>>;
  /** Every slot the game offers at least one file for — drives the dialog (§7.4). */
  readonly offered: readonly MediaType[];
}

export interface SelectMediaOptions {
  /** Region preference, from {@link import('./region').regionChain}. */
  readonly regionChain: readonly string[];
  /** Restrict to these slots; omitted means every slot the game offers. */
  readonly types?: readonly MediaType[];
}

/** Groups a game's (already slot-mapped) media by media type, in API order. */
function groupByType(game: ScrapedGame): Map<MediaType, ScrapedMedia[]> {
  const groups = new Map<MediaType, ScrapedMedia[]>();
  for (const media of game.media) {
    const list = groups.get(media.type) ?? [];
    list.push(media);
    groups.set(media.type, list);
  }
  return groups;
}

/** Orders candidates so the API's preferred source for the slot comes first. */
function orderBySourcePreference(
  candidates: readonly ScrapedMedia[],
  type: MediaType,
): ScrapedMedia[] {
  const preference = SS_MEDIA_TYPE_PREFERENCE[type];
  const rank = (media: ScrapedMedia): number => {
    const index = preference.indexOf(media.ssType);
    return index === -1 ? preference.length : index;
  };
  return [...candidates].sort((a, b) => rank(a) - rank(b));
}

/**
 * Picks the best media per requested slot (§7.4). Within a slot, region
 * preference decides first; the source-preference order breaks ties so the
 * choice is deterministic — the same game and chain always yield the same files.
 */
export function selectMedia(game: ScrapedGame, options: SelectMediaOptions): MediaSelection {
  const groups = groupByType(game);
  const offered = MEDIA_TYPES.filter((type) => groups.has(type));
  const wanted = options.types ?? offered;

  const chosen: Partial<Record<MediaType, ScrapedMedia>> = {};
  for (const type of wanted) {
    const candidates = groups.get(type);
    if (candidates === undefined || candidates.length === 0) {
      continue;
    }
    const ordered = orderBySourcePreference(candidates, type);
    const best = pickByPreference(ordered, options.regionChain, (media) => media.region);
    if (best !== undefined) {
      chosen[type] = best;
    }
  }
  return { chosen, offered };
}

/**
 * The extension (with dot) a downloaded media file should be saved under. Uses
 * the API's `format` when the slot accepts it, else the slot's default — so a
 * cover always lands as an image the resolver will pick up, whatever odd format
 * string the API sent.
 */
export function mediaTargetExtension(media: Pick<ScrapedMedia, 'type' | 'format'>): string {
  const accepted = MEDIA_EXTENSIONS[media.type];
  const candidate = `.${media.format.toLowerCase().replace(/^\./, '')}`;
  return accepted.includes(candidate) ? candidate : (accepted[0] ?? candidate);
}
