import type { GameMetadata } from '../../../shared/library/model';
import {
  applyEdit,
  editableValueOf,
  ratingForStar,
  releaseDateToInputValue,
  toggleFlag,
  validateField,
} from './metadata-edit';

describe('validateField', () => {
  it('treats an empty value as clearing the field', () => {
    for (const field of ['name', 'players', 'rating', 'releasedate'] as const) {
      expect(validateField(field, '   ')).toEqual({ ok: true, value: undefined });
    }
  });

  it('trims plain text', () => {
    expect(validateField('developer', '  Camelot  ')).toEqual({ ok: true, value: 'Camelot' });
  });

  describe('rating (task 6.2)', () => {
    it('accepts a number in 0..1', () => {
      expect(validateField('rating', '0.85')).toEqual({ ok: true, value: 0.85 });
      expect(validateField('rating', '0')).toEqual({ ok: true, value: 0 });
      expect(validateField('rating', '1')).toEqual({ ok: true, value: 1 });
    });

    it('rejects a rating outside 0..1 or not a number', () => {
      expect(validateField('rating', '1.5').ok).toBe(false);
      expect(validateField('rating', '-0.1').ok).toBe(false);
      expect(validateField('rating', 'five').ok).toBe(false);
    });
  });

  describe('players pattern (task 6.2)', () => {
    it('accepts a single count or a range, normalising the dash', () => {
      expect(validateField('players', '1')).toEqual({ ok: true, value: '1' });
      expect(validateField('players', '1-2')).toEqual({ ok: true, value: '1-2' });
      expect(validateField('players', '2 - 4')).toEqual({ ok: true, value: '2-4' });
    });

    it('rejects anything that is not a count or a range', () => {
      expect(validateField('players', 'many').ok).toBe(false);
      expect(validateField('players', '1 to 2').ok).toBe(false);
      expect(validateField('players', '1-').ok).toBe(false);
    });
  });

  describe('date format (task 6.2)', () => {
    it('turns a picked day into ES-DE ISO basic', () => {
      expect(validateField('releasedate', '2001-08-01')).toEqual({
        ok: true,
        value: '20010801T000000',
      });
    });

    it('rejects an impossible or malformed date', () => {
      expect(validateField('releasedate', '2001-02-30').ok).toBe(false);
      expect(validateField('releasedate', '2001-13-01').ok).toBe(false);
      expect(validateField('releasedate', '01/08/2001').ok).toBe(false);
    });
  });
});

describe('releaseDateToInputValue', () => {
  it('is the inverse of a date commit', () => {
    expect(releaseDateToInputValue('20010801T000000')).toBe('2001-08-01');
    expect(releaseDateToInputValue('19950101')).toBe('1995-01-01');
  });

  it('is empty for a missing or unusable date', () => {
    expect(releaseDateToInputValue(undefined)).toBe('');
    expect(releaseDateToInputValue('junk')).toBe('');
  });
});

describe('editableValueOf', () => {
  it('seeds each editor from the stored metadata', () => {
    const metadata: GameMetadata = {
      developer: 'Camelot',
      rating: 0.7,
      releasedate: '20010801T000000',
    };
    expect(editableValueOf(metadata, 'developer')).toBe('Camelot');
    expect(editableValueOf(metadata, 'rating')).toBe('0.7');
    expect(editableValueOf(metadata, 'releasedate')).toBe('2001-08-01');
    expect(editableValueOf(metadata, 'genre')).toBe('');
  });
});

describe('applyEdit', () => {
  const base: GameMetadata = { name: 'Golden Sun', developer: 'Camelot', rating: 0.7 };

  it('sets the edited field and leaves the rest untouched', () => {
    expect(applyEdit(base, 'developer', 'Camelot Software Planning')).toEqual({
      name: 'Golden Sun',
      developer: 'Camelot Software Planning',
      rating: 0.7,
    });
  });

  it('removes a field cleared to empty — a field left out is a field cleared', () => {
    const next = applyEdit(base, 'developer', undefined);
    expect('developer' in next).toBe(false);
    expect(next).toEqual({ name: 'Golden Sun', rating: 0.7 });
  });

  it('does not mutate the input', () => {
    applyEdit(base, 'rating', 1);
    expect(base.rating).toBe(0.7);
  });
});

describe('ratingForStar', () => {
  it('maps a whole-star click to a 0..1 rating', () => {
    expect(ratingForStar(0)).toBeCloseTo(0.2);
    expect(ratingForStar(2)).toBeCloseTo(0.6);
    expect(ratingForStar(4)).toBeCloseTo(1);
  });
});

describe('toggleFlag', () => {
  it('sets a flag that was off', () => {
    expect(toggleFlag({}, 'favorite')).toEqual({ favorite: true });
  });

  it('removes a flag that was on, rather than writing false', () => {
    const next = toggleFlag({ favorite: true, name: 'X' }, 'favorite');
    expect('favorite' in next).toBe(false);
    expect(next).toEqual({ name: 'X' });
  });

  it('does not disturb the other flags', () => {
    expect(toggleFlag({ favorite: true, hidden: true }, 'kidgame')).toEqual({
      favorite: true,
      hidden: true,
      kidgame: true,
    });
  });
});
