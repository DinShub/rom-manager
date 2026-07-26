import { bumpPlayStats, formatPlayedAt } from './play-tracking';

describe('play tracking (§11.6, task 13.11)', () => {
  it('formats a date as ES-DE ISO 8601 basic', () => {
    expect(formatPlayedAt(new Date(2026, 6, 26, 14, 30, 5))).toBe('20260726T143005');
    expect(formatPlayedAt(new Date(1999, 0, 1, 0, 0, 0))).toBe('19990101T000000');
  });

  it('bumps playcount from absent and sets lastplayed', () => {
    const after = bumpPlayStats({ name: 'Golden Sun' }, new Date(2026, 6, 26, 9, 0, 0));
    expect(after.playcount).toBe(1);
    expect(after.lastplayed).toBe('20260726T090000');
    expect(after.name).toBe('Golden Sun'); // everything else carried through
  });

  it('increments an existing playcount and carries other fields unchanged', () => {
    const before = { name: 'Advance Wars', playcount: 4, favorite: true, developer: 'IS' };
    const after = bumpPlayStats(before, new Date(2026, 6, 26, 12, 0, 0));
    expect(after.playcount).toBe(5);
    expect(after.favorite).toBe(true);
    expect(after.developer).toBe('IS');
    expect(before.playcount).toBe(4); // pure — input untouched
  });
});
