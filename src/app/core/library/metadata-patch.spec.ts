import type { GameMetadata } from '../../../shared/library/model';
import { applyMetadataPatch, diffMetadata, isEmptyPatch, undoPatch } from './metadata-patch';

/**
 * Metadata edits as patches (review 2026-12, M2/M3).
 *
 * The write contract replaces a game's metadata wholesale, so whatever builds
 * the payload decides what survives. These specs pin the two properties the
 * write queue and the details pane's Undo rest on:
 *
 * **A patch touches only what its edit touched.** Applied to metadata that has
 * moved on since — a collection joined, a play counted, a scrape landed — it
 * leaves all of that alone.
 *
 * **Applying a patch twice is the same as once.** The write queue re-applies
 * the writes it has already sent, in case the store has not caught up yet;
 * that is only safe because a patch says "this field is now X", never "flip it".
 */

const golden: GameMetadata = {
  name: 'Golden Sun',
  rating: 0.8,
  genre: 'RPG',
  manualFields: ['name'],
};

describe('diffMetadata / applyMetadataPatch', () => {
  it('records only the fields an edit changed', () => {
    const patch = diffMetadata(golden, { ...golden, rating: 0.6, favorite: true });

    expect(patch.set).toEqual({ rating: 0.6, favorite: true });
    expect(patch.clear).toEqual([]);
    expect(patch.mark).toEqual([]);
    expect(patch.unmark).toEqual([]);
  });

  it('records a field the edit removed as cleared, not as untouched', () => {
    const { genre: _genre, ...withoutGenre } = golden;
    const patch = diffMetadata(golden, withoutGenre);

    expect(patch.clear).toEqual(['genre']);
    expect(applyMetadataPatch({ ...golden, desc: 'later' }, patch)).not.toHaveProperty('genre');
  });

  it('leaves everything that changed since the edit was made alone', () => {
    const patch = diffMetadata(golden, { ...golden, kidgame: true });
    // Since the pane drew: a collection joined, a play counted, a scrape landed.
    const current: GameMetadata = {
      ...golden,
      collections: ['Beat these'],
      playcount: 4,
      desc: 'An RPG.',
    };

    expect(applyMetadataPatch(current, patch)).toEqual({ ...current, kidgame: true });
  });

  it('is the same applied twice as once', () => {
    const patch = diffMetadata(golden, { ...golden, rating: 0.6, collections: ['A'] });
    const once = applyMetadataPatch(golden, patch);

    expect(applyMetadataPatch(once, patch)).toEqual(once);
  });

  it('compares a list by its entries, not its identity', () => {
    const tagged = { ...golden, collections: ['A', 'B'] };
    expect(isEmptyPatch(diffMetadata(tagged, { ...tagged, collections: ['A', 'B'] }))).toBe(true);
    expect(diffMetadata(tagged, { ...tagged, collections: ['B', 'A'] }).set).toEqual({
      collections: ['B', 'A'],
    });
  });

  it('moves manual marks one by one rather than replacing the list', () => {
    const patch = diffMetadata(golden, { ...golden, manualFields: ['name', 'rating'] });
    expect(patch.mark).toEqual(['rating']);

    // A mark another write added meanwhile is still there afterwards.
    const current = { ...golden, manualFields: ['collections', 'name'] };
    expect(applyMetadataPatch(current, patch).manualFields).toEqual([
      'collections',
      'name',
      'rating',
    ]);
  });

  it('drops the manual list entirely when the last mark goes', () => {
    const patch = diffMetadata(golden, { ...golden, manualFields: [] });
    expect(applyMetadataPatch(golden, patch)).not.toHaveProperty('manualFields');
  });

  it('leaves an unmarked base alone when the patch moves no marks', () => {
    const patch = diffMetadata(golden, { ...golden, rating: 0.2 });
    const current = { ...golden, manualFields: ['zzz', 'name'] };
    // Not re-sorted, not rebuilt: nothing about the marks changed.
    expect(applyMetadataPatch(current, patch).manualFields).toBe(current.manualFields);
  });
});

describe('undoPatch', () => {
  it('puts back the edited field and nothing else (M2)', () => {
    const edited = { ...golden, rating: 0.4, manualFields: ['name', 'rating'] };
    const undo = undoPatch(golden, edited);
    // After the edit: joined a collection, played twice, got a description.
    const current: GameMetadata = {
      ...edited,
      collections: ['Beat these'],
      playcount: 2,
      desc: 'An RPG.',
    };

    expect(applyMetadataPatch(current, undo)).toEqual({
      ...golden,
      collections: ['Beat these'],
      playcount: 2,
      desc: 'An RPG.',
    });
  });

  it('takes back the manual mark the edit added', () => {
    const edited = { ...golden, genre: 'Action RPG', manualFields: ['genre', 'name'] };
    const restored = applyMetadataPatch(edited, undoPatch(golden, edited));

    expect(restored.genre).toBe('RPG');
    // The scraper may own `genre` again, exactly as before the edit.
    expect(restored.manualFields).toEqual(['name']);
  });

  it('keeps a mark the field already had before the edit', () => {
    const before = { ...golden, manualFields: ['name', 'rating'] };
    const edited = { ...before, rating: 1 };
    expect(applyMetadataPatch(edited, undoPatch(before, edited)).manualFields).toEqual([
      'name',
      'rating',
    ]);
  });

  it('removes a field the edit added, and restores one it cleared', () => {
    const added = { ...golden, favorite: true };
    expect(applyMetadataPatch(added, undoPatch(golden, added))).not.toHaveProperty('favorite');

    const { genre: _genre, ...cleared } = golden;
    expect(applyMetadataPatch(cleared, undoPatch(golden, cleared)).genre).toBe('RPG');
  });

  it('is empty for an edit that changed nothing', () => {
    expect(isEmptyPatch(undoPatch(golden, { ...golden }))).toBe(true);
  });
});
