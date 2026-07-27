import { normalizeGameName, planNameNormalization } from './normalize-name';
import type { IndexedGame } from './library-index';

/**
 * The proof for §8.6: `normalizeGameName` strips the No-Intro / TOSEC / GoodTools
 * tag groups to the bare title, keeps a disc marker, and never blanks a name;
 * `planNameNormalization` turns that into the preview rows the dialog renders.
 */

/** A minimal game — the planner reads only `system`, `basename` and `<name>`. */
function gameOf(system: string, basename: string, name?: string): IndexedGame {
  return {
    system,
    basename,
    metadata: name === undefined ? {} : { name },
  } as unknown as IndexedGame;
}

describe('normalizeGameName (task 17.1)', () => {
  it('strips a region group', () => {
    expect(normalizeGameName('Golden Sun (USA, Europe)')).toBe('Golden Sun');
  });

  it('strips a region group and a GoodTools dump code together', () => {
    expect(normalizeGameName('Legend of Zelda, The (USA) [!]')).toBe('Legend of Zelda, The');
  });

  it('strips a language list', () => {
    expect(normalizeGameName('Wario Land II (En,Fr,De,Es,It)')).toBe('Wario Land II');
  });

  it('strips revision, version and Rev-letter groups', () => {
    expect(normalizeGameName('Pokemon - Emerald Version (USA, Europe) (Rev 1)')).toBe(
      'Pokemon - Emerald Version',
    );
    expect(normalizeGameName('Super Mario World (USA) (Rev A)')).toBe('Super Mario World');
    expect(normalizeGameName('Doom (World) (v1.1)')).toBe('Doom');
  });

  it('strips status groups', () => {
    for (const status of ['Beta', 'Proto', 'Demo', 'Sample', 'Unl']) {
      expect(normalizeGameName(`Sonic the Hedgehog (${status})`)).toBe('Sonic the Hedgehog');
    }
  });

  it('strips the square-bracket GoodTools codes', () => {
    for (const code of ['[b]', '[h]', '[t]', '[U]', '[!]']) {
      expect(normalizeGameName(`Chrono Trigger (USA) ${code}`)).toBe('Chrono Trigger');
    }
  });

  it('keeps a multi-part disc marker so two discs stay distinct', () => {
    expect(normalizeGameName('Final Fantasy VII (USA) (Disc 1)')).toBe(
      'Final Fantasy VII (Disc 1)',
    );
    expect(normalizeGameName('Final Fantasy VII (USA) (Disc 2)')).toBe(
      'Final Fantasy VII (Disc 2)',
    );
  });

  it('keeps every kind of multi-part marker (case-insensitive)', () => {
    expect(normalizeGameName('Game (Disk 2)')).toBe('Game (Disk 2)');
    expect(normalizeGameName('Game (Side A)')).toBe('Game (Side A)');
    expect(normalizeGameName('Game (Tape 1)')).toBe('Game (Tape 1)');
    expect(normalizeGameName('Game (Track 2)')).toBe('Game (Track 2)');
    expect(normalizeGameName('Game (Part 3)')).toBe('Game (Part 3)');
    expect(normalizeGameName('Game (disc 1 of 2)')).toBe('Game (disc 1 of 2)');
  });

  it('drops a multi-part marker when preservation is turned off', () => {
    expect(
      normalizeGameName('Final Fantasy VII (USA) (Disc 1)', { preserveMultipartMarkers: false }),
    ).toBe('Final Fantasy VII');
  });

  it('does not mistake a word for a tag — nothing outside a group is touched', () => {
    expect(normalizeGameName('Disc Room (USA)')).toBe('Disc Room');
    expect(normalizeGameName('Discovery (Europe)')).toBe('Discovery');
  });

  it('cleans up a separator the removal strands at either end', () => {
    expect(normalizeGameName('Game - (USA)')).toBe('Game');
    expect(normalizeGameName('Ys ~ The Vanished Omens (USA)')).toBe('Ys ~ The Vanished Omens');
    expect(normalizeGameName('(Proto) Sonic 2')).toBe('Sonic 2');
  });

  it('collapses the doubled spaces a mid-title group leaves', () => {
    expect(normalizeGameName('Super (Ultra) Mario')).toBe('Super Mario');
  });

  it('leaves an already-clean name untouched — a no-op the caller can detect', () => {
    expect(normalizeGameName('Tetris')).toBe('Tetris');
    expect(normalizeGameName('Legend of Zelda, The')).toBe('Legend of Zelda, The');
  });

  it('never empties a name — a title that is nothing but tags is kept', () => {
    expect(normalizeGameName('(USA)')).toBe('(USA)');
    expect(normalizeGameName('[BIOS] (World)')).toBe('[BIOS] (World)');
  });

  it('leaves an unbalanced group alone rather than half-stripping it', () => {
    expect(normalizeGameName('Metroid (USA')).toBe('Metroid (USA');
  });

  it('trims surrounding whitespace on an untouched name', () => {
    expect(normalizeGameName('  Tetris  ')).toBe('Tetris');
  });
});

describe('planNameNormalization (task 17.3)', () => {
  it('proposes a cleaned title per game and flags which change', () => {
    const games = [gameOf('gba', 'Golden Sun (USA, Europe)'), gameOf('gba', 'Tetris')];
    const rows = planNameNormalization(games);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      current: 'Golden Sun (USA, Europe)',
      proposed: 'Golden Sun',
      changed: true,
    });
    expect(rows[1]).toMatchObject({ current: 'Tetris', proposed: 'Tetris', changed: false });
  });

  it('reads the scraped <name> over the basename when there is one', () => {
    const rows = planNameNormalization([
      gameOf('gba', 'sonic_the_hedgehog_usa', 'Sonic the Hedgehog (USA)'),
    ]);
    expect(rows[0]).toMatchObject({
      current: 'Sonic the Hedgehog (USA)',
      proposed: 'Sonic the Hedgehog',
    });
  });

  it('flags two games in one system that normalize to the same title', () => {
    const rows = planNameNormalization([
      gameOf('gba', 'Sonic (USA)'),
      gameOf('gba', 'Sonic (Europe)'),
    ]);
    expect(rows.every((row) => row.duplicate)).toBe(true);
  });

  it('flags a collision against an already-clean game in the same system', () => {
    const rows = planNameNormalization([gameOf('gba', 'Sonic'), gameOf('gba', 'Sonic (USA)')]);
    expect(rows.every((row) => row.duplicate)).toBe(true);
  });

  it('does not flag the same title across different systems', () => {
    const rows = planNameNormalization([
      gameOf('gba', 'Sonic (USA)'),
      gameOf('genesis', 'Sonic (USA)'),
    ]);
    expect(rows.every((row) => !row.duplicate)).toBe(true);
  });

  it('keeps distinct discs distinct — no false duplicate', () => {
    const rows = planNameNormalization([
      gameOf('psx', 'Final Fantasy VII (USA) (Disc 1)'),
      gameOf('psx', 'Final Fantasy VII (USA) (Disc 2)'),
    ]);
    expect(rows.every((row) => !row.duplicate)).toBe(true);
    expect(rows.map((row) => row.proposed)).toEqual([
      'Final Fantasy VII (Disc 1)',
      'Final Fantasy VII (Disc 2)',
    ]);
  });
});
