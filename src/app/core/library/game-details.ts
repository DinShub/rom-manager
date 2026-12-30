import type { IndexedGame } from '../../../shared/library/library-index';
import { fileNameOf } from '../../../shared/library/paths';
import { displayNameOf, releaseYearOf } from './game-view';

/**
 * Metadata and technical facts shaped for the details pane (§4.3, tasks 5.14,
 * 5.15). Pure, so the numbers and dates are proved here rather than eyeballed
 * in a running app.
 */

export interface MetadataRow {
  readonly label: string;
  readonly value: string;
}

export interface TechnicalRow {
  readonly label: string;
  readonly value: string;
  /** Rendered in a monospace cell — paths, sizes, CRC32s. */
  readonly mono?: boolean;
}

/**
 * `19950101T000000` → `1 January 1995`. ES-DE stores ISO 8601 basic; showing it
 * raw would read as a serial number. A date-only value (no `T`) is handled too,
 * because legacy gamelists have both.
 *
 * A year with an impossible month or day — `19950000`, `19951300`, `19950231`,
 * all real in the wild — shows as just the year. Handed to `Date` they roll
 * over into a different, perfectly plausible day (`19950100` is 31 December
 * 1994), which is worse than showing less.
 */
export function formatReleaseDate(releasedate: string | undefined): string | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})/.exec(releasedate ?? '');
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1) {
    return undefined;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  const real =
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
  if (!real) {
    return String(year);
  }
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/** A 0..1 rating as whole and half stars out of five — how ES-DE means it. */
export function ratingStars(
  rating: number | undefined,
): { full: number; half: boolean } | undefined {
  if (rating === undefined || !Number.isFinite(rating) || rating <= 0) {
    return undefined;
  }
  const clamped = Math.min(1, Math.max(0, rating));
  const halves = Math.round(clamped * 10); // out of 10 half-stars
  return { full: Math.floor(halves / 2), half: halves % 2 === 1 };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** The one-line summary under the title: genre · players · developer, year. */
export function gameSubtitle(game: IndexedGame): string | undefined {
  const parts: string[] = [];
  const { genre, players, developer } = game.metadata;
  if (genre !== undefined && genre.trim() !== '') {
    parts.push(genre.trim());
  }
  if (players !== undefined && players.trim() !== '') {
    parts.push(`${players.trim()} ${players.trim() === '1' ? 'player' : 'players'}`);
  }
  const lead = parts.join(' · ');

  const maker = developer?.trim();
  const year = releaseYearOf(game);
  const credit = [maker, year?.toString()].filter((part) => part !== undefined && part !== '');

  const subtitle = [lead, credit.join(', ')].filter((part) => part !== '').join(' — ');
  return subtitle === '' ? undefined : subtitle;
}

/** The editable metadata fields that have a value, in reading order (5.14). */
export function metadataRows(game: IndexedGame): MetadataRow[] {
  const { metadata } = game;
  const rows: MetadataRow[] = [];
  const push = (label: string, value: string | undefined): void => {
    if (value !== undefined && value.trim() !== '') {
      rows.push({ label, value: value.trim() });
    }
  };

  push('Developer', metadata.developer);
  push('Publisher', metadata.publisher);
  push('Genre', metadata.genre);
  push('Players', metadata.players);
  const released = formatReleaseDate(metadata.releasedate);
  push('Released', released);
  return rows;
}

/** Path, size, extension, CRC32 and match state (task 5.15). */
export function technicalRows(game: IndexedGame): TechnicalRow[] {
  const rows: TechnicalRow[] = [
    { label: 'File', value: fileNameOf(game.romPath), mono: true },
    { label: 'Path', value: game.romPath, mono: true },
    { label: 'Size', value: formatFileSize(game.romSize) },
    { label: 'Extension', value: game.extension || '—', mono: true },
    {
      label: 'CRC32',
      // Computed only when a scrape or a hash pass has run (Phase 7); until
      // then the honest answer is that it has not been computed, not `0`.
      value: game.hashes?.crc32?.toUpperCase() ?? 'Not computed',
      mono: true,
    },
    { label: 'Match', value: matchStateLabel(game.scrapeState) },
  ];
  return rows;
}

function matchStateLabel(state: IndexedGame['scrapeState']): string {
  switch (state) {
    case 'scraped':
      return 'Scraped';
    case 'partial':
      return 'Partially scraped';
    case 'unmatched':
      return 'No match found';
    case 'error':
      return 'Scrape error';
    case 'unscraped':
      return 'Not scraped';
  }
}

export { displayNameOf };
