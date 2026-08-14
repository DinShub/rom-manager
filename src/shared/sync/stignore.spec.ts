import {
  IGNORE_BLOCK_END,
  IGNORE_BLOCK_START,
  describeIgnoreImpact,
  ignoreLinesOf,
  ignoreTextOf,
  savestateIgnorePattern,
  mergeIgnoreFile,
  renderIgnoreBlock,
} from './stignore';

describe('.stignore (§23.8, task 27.5)', () => {
  it('always renders the hygiene block', () => {
    const lines = renderIgnoreBlock();
    expect(lines[0]).toBe(IGNORE_BLOCK_START);
    expect(lines).toContain('(?d)*.sync-conflict-*');
    expect(lines).toContain('(?d).stversions');
    // Both temp spellings, for the same reason `sync-artefacts.ts` matches both.
    expect(lines).toContain('(?d)~syncthing~*.tmp');
    expect(lines).toContain('(?d).syncthing.*.tmp');
    expect(lines[lines.length - 1]).toBe(IGNORE_BLOCK_END);
  });

  it('compiles §23.7 opt-out to one rooted line', () => {
    // Rooted, so a game whose *name* contains "state" is untouched.
    expect(renderIgnoreBlock({ syncSavestates: false })).toContain('/state');
    expect(renderIgnoreBlock({ syncSavestates: true })).not.toContain('/state');
  });

  it("leaves the handheld's other emulators alone when asked", () => {
    const lines = renderIgnoreBlock({ excludeForeignSaves: true });
    expect(lines).toContain('/pico8');
    expect(lines).toContain('/drastic-legacy');
  });

  describe('merging into a file the app did not write', () => {
    it('appends the block, keeping user lines first — first match wins', () => {
      // Prepending would silently change what an existing folder ignores.
      const merge = mergeIgnoreFile(['// mine', '!keep-this', '*.bak']);
      expect(merge.replaced).toBe(false);
      expect(merge.preservedCount).toBe(3);
      expect(merge.lines.slice(0, 3)).toEqual(['// mine', '!keep-this', '*.bak']);
      expect(merge.lines[3]).toBe(IGNORE_BLOCK_START);
    });

    it('preserves user lines above and below an existing block, in order', () => {
      const before = [
        '!Important.srm',
        IGNORE_BLOCK_START,
        '(?d)old-pattern',
        IGNORE_BLOCK_END,
        '// trailing note',
        '*.tmp',
      ];
      const merge = mergeIgnoreFile(before, { syncSavestates: false });
      expect(merge.replaced).toBe(true);
      expect(merge.lines[0]).toBe('!Important.srm');
      expect(merge.lines.slice(-2)).toEqual(['// trailing note', '*.tmp']);
      expect(merge.lines).toContain('/state');
      expect(merge.lines).not.toContain('(?d)old-pattern');
      expect(merge.preservedCount).toBe(3);
    });

    it('is idempotent — a second run over its own output changes nothing', () => {
      const first = mergeIgnoreFile(['!Important.srm']);
      const second = mergeIgnoreFile(first.lines);
      expect(second.lines).toEqual(first.lines);
      const third = mergeIgnoreFile(second.lines);
      expect(third.lines).toEqual(first.lines);
    });

    it('rebuilds a block whose end marker somebody deleted, keeping what follows', () => {
      const merge = mergeIgnoreFile([IGNORE_BLOCK_START, '(?d)stale', '!Mine.srm']);
      // With no end marker the block ran to the end of the file, so `!Mine.srm`
      // was inside it — rebuilt above, and the stale pattern is gone.
      expect(merge.lines).not.toContain('(?d)stale');
      expect(merge.lines[0]).toBe(IGNORE_BLOCK_START);
    });

    it('writes a clean file for an empty one, with no leading blank', () => {
      expect(mergeIgnoreFile([]).lines[0]).toBe(IGNORE_BLOCK_START);
      expect(mergeIgnoreFile(['']).lines[0]).toBe(IGNORE_BLOCK_START);
    });
  });

  it('round-trips either line ending and always ends with a newline', () => {
    expect(ignoreLinesOf('a\r\nb\n')).toEqual(['a', 'b', '']);
    expect(ignoreTextOf(['a', 'b'])).toBe('a\nb\n');
    expect(ignoreTextOf(['a', ''])).toBe('a\n');
  });

  it('says plainly that ignoring is not deleting', () => {
    // The thing everybody assumes wrongly.
    expect(describeIgnoreImpact().summary).toContain('does not delete');
    const impact = describeIgnoreImpact({ syncSavestates: false, excludeForeignSaves: true });
    expect(impact.savestatesExcluded).toBe(true);
    expect(impact.foreignSavesExcluded).toBe(true);
    expect(impact.summary).toContain('savestates will not sync');
  });
});

describe('savestateIgnorePattern', () => {
  it('gives `/state` for the layout this app creates', () => {
    expect(savestateIgnorePattern('D:/Games/Saves', 'D:/Games/Saves/state')).toBe('/state');
    // The two sides reach this function from different places and do not agree
    // on separators or case — Syncthing's config and RetroArch's config.
    expect(savestateIgnorePattern('D:\\Games\\Saves', 'd:/games/saves/state')).toBe('/state');
  });

  it("gives the user's own subfolder for an adopted layout", () => {
    // The whole point: `/state` is a fact about *our* layout, and under theirs
    // it matched nothing, so turning savestate sync off did nothing at all.
    expect(savestateIgnorePattern('E:/Sync/RetroArch', 'E:/Sync/RetroArch/states')).toBe('/states');
    expect(savestateIgnorePattern('E:/Sync', 'E:/Sync/retroarch/savestates')).toBe(
      '/retroarch/savestates',
    );
  });

  it('answers undefined when the states are not inside the synced folder', () => {
    // No line in *this* folder's .stignore can exclude them. Saying so is the
    // point; writing a pattern anyway is what made the switch look functional.
    expect(savestateIgnorePattern('E:/Sync/saves', 'E:/Sync/states')).toBeUndefined();
    expect(savestateIgnorePattern('E:/Sync', 'F:/Elsewhere/states')).toBeUndefined();
  });

  it('answers undefined when the states *are* the whole folder', () => {
    // Excluding everything is not an opt-out, it is switching the sync off.
    expect(savestateIgnorePattern('E:/Sync/states', 'E:/Sync/states/')).toBeUndefined();
  });

  it('renders the supplied pattern instead of the default', () => {
    const lines = renderIgnoreBlock({ syncSavestates: false, savestatePattern: '/states' });
    expect(lines).toContain('/states');
    expect(lines).not.toContain('/state');
  });
});
