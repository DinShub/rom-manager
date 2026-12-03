import {
  applyGamelistChanges,
  applyGamelistWrites,
  changedFields,
  detectGamelistStyle,
  emptyGamelistDocument,
  gamelistPathValue,
  joinGamelistEntries,
  markManualFields,
  parseGamelist,
  serializeGamelist,
} from './gamelist';
import type { GamelistChanges, GamelistWrite } from './gamelist';
import type { GameMetadata } from './model';
import { GBA_GAMELIST } from './testing/fixture-library';

function write(fileName: string, metadata: GameMetadata): GamelistWrite {
  return { fileName, metadata };
}

/** Reads a file, writes the given entries back, and returns the new text. */
function rewrite(source: string, writes: readonly GamelistWrite[]): string {
  return serializeGamelist(
    applyGamelistWrites(parseGamelist(source).document, writes),
    detectGamelistStyle(source),
  );
}

/** Reads a file, applies writes and removals, and returns the new text. */
function applyChanges(source: string, changes: GamelistChanges): string {
  return serializeGamelist(
    applyGamelistChanges(parseGamelist(source).document, changes),
    detectGamelistStyle(source),
  );
}

/**
 * Trimmed from `D:\Emulators Stuff\gamelists\psx\gamelist.xml`: tabs, CRLF,
 * and `<alternativeEmulator>` sitting *before* `<gameList>` as a second root.
 */
const REAL_ES_DE_GAMELIST = [
  '<?xml version="1.0"?>',
  '<alternativeEmulator>',
  '\t<label>DuckStation (Standalone)</label>',
  '</alternativeEmulator>',
  '<gameList>',
  '\t<game>',
  '\t\t<path>./Shin Megami Tensei (English v1.1).cue</path>',
  '\t\t<name>Shin Megami Tensei</name>',
  '\t\t<genre>Role-Playing</genre>',
  '\t</game>',
  '</gameList>',
  '',
].join('\r\n');

function entryFor(text: string, basename: string) {
  return parseGamelist(text).entries.find((entry) => entry.basename === basename);
}

describe('parseGamelist', () => {
  it('reads every field the app models (§6)', () => {
    expect(entryFor(GBA_GAMELIST, 'Golden Sun (USA, Europe)')).toEqual({
      path: './Golden Sun (USA, Europe).gba',
      basename: 'Golden Sun (USA, Europe)',
      metadata: {
        name: 'Golden Sun',
        desc: 'Isaac & his friends set out to save Weyard.',
        rating: 0.85,
        releasedate: '20010801T000000',
        developer: 'Camelot Software Planning',
        publisher: 'Nintendo',
        genre: 'Role-Playing Game',
        players: '1',
        favorite: true,
      },
    });
  });

  it('keeps an explicit false flag, which is not the same as an absent one', () => {
    expect(entryFor(GBA_GAMELIST, 'Advance Wars (USA)')?.metadata).toEqual({
      name: 'Advance Wars',
      hidden: false,
    });
  });

  it('ignores `<folder>` entries and anything without a `<path>`', () => {
    const parsed = parseGamelist(GBA_GAMELIST);

    expect(parsed.entries.map((entry) => entry.basename)).toEqual([
      'Golden Sun (USA, Europe)',
      'Advance Wars (USA)',
      'Deleted Game (USA)',
    ]);
    expect(parsed.malformed).toBe(false);
  });

  it('degrades one field at a time when values are nonsense', () => {
    const parsed = parseGamelist(`<gameList>
      <game>
        <path>./x.gba</path>
        <name>X</name>
        <rating>excellent</rating>
        <playcount>-4</playcount>
        <favorite>yes</favorite>
        <desc>   </desc>
      </game>
    </gameList>`);

    expect(parsed.entries[0]?.metadata).toEqual({ name: 'X', playcount: 0 });
  });

  it('clamps a rating that is out of range rather than store it', () => {
    expect(
      entryFor('<gameList><game><path>./x</path><rating>7</rating></game></gameList>', 'x')
        ?.metadata.rating,
    ).toBe(1);
  });

  it('flags a file that is not a gamelist at all', () => {
    for (const junk of ['', 'nonsense', '<systemList><system /></systemList>']) {
      const parsed = parseGamelist(junk);
      expect(parsed.entries).toEqual([]);
      expect(parsed.malformed).toBe(true);
    }
  });

  it('recovers the entries a truncated file did finish', () => {
    const parsed = parseGamelist(
      '<gameList><game><path>./a.gba</path><name>A</name></game><game><path>./b.gba',
    );

    expect(parsed.malformed).toBe(true);
    expect(parsed.entries.map((entry) => entry.basename)).toEqual(['a', 'b']);
  });
});

describe('applyGamelistWrites (§6 writing rules)', () => {
  it('writes a `./`-relative path and omits every empty field', () => {
    const text = serializeGamelist(
      applyGamelistWrites(emptyGamelistDocument(), [
        write('Golden Sun (USA, Europe).gba', { name: 'Golden Sun', desc: '  ', players: '' }),
      ]),
    );

    // A file with no style of its own is written in ES-DE's: tabs and CRLF.
    expect(text).toBe(
      [
        '<?xml version="1.0"?>',
        '<gameList>',
        '\t<game>',
        '\t\t<path>./Golden Sun (USA, Europe).gba</path>',
        '\t\t<name>Golden Sun</name>',
        '\t</game>',
        '</gameList>',
        '',
      ].join('\r\n'),
    );
  });

  it('escapes what has to be escaped', () => {
    const text = rewrite('<gameList />', [write('a.gba', { desc: 'Tom & Jerry <3' })]);

    expect(text).toContain('<desc>Tom &amp; Jerry &lt;3</desc>');
    expect(entryFor(text, 'a')?.metadata.desc).toBe('Tom & Jerry <3');
  });

  it('formats the values ES-DE expects', () => {
    const text = rewrite('<gameList />', [
      write('a.gba', {
        rating: 0.85,
        favorite: true,
        hidden: false,
        kidgame: undefined,
        playcount: 3,
      }),
    ]);

    expect(text).toContain('<rating>0.85</rating>');
    expect(text).toContain('<favorite>true</favorite>');
    expect(text).toContain('<hidden>false</hidden>');
    expect(text).not.toContain('kidgame');
  });

  it('updates an existing entry in place instead of adding a second one', () => {
    const text = rewrite(GBA_GAMELIST, [
      write('Golden Sun (USA, Europe).gba', { name: 'Golden Sun', rating: 0.9 }),
    ]);

    expect(parseGamelist(text).entries).toHaveLength(3);
    expect(entryFor(text, 'Golden Sun (USA, Europe)')?.metadata).toEqual({
      name: 'Golden Sun',
      rating: 0.9,
    });
  });

  it('matches the entry by basename, so a re-encoded ROM keeps its metadata', () => {
    const text = rewrite(GBA_GAMELIST, [
      write('Golden Sun (USA, Europe).zip', { name: 'Golden Sun' }),
    ]);

    expect(parseGamelist(text).entries).toHaveLength(3);
    expect(entryFor(text, 'Golden Sun (USA, Europe)')?.path).toBe('./Golden Sun (USA, Europe).zip');
  });

  it('removes an element whose field is now empty (§6)', () => {
    const text = rewrite(GBA_GAMELIST, [
      write('Golden Sun (USA, Europe).gba', { name: 'Golden Sun' }),
    ]);

    expect(text).not.toContain('<rating>');
    expect(text).not.toContain('<favorite>');
  });

  it('appends a game the file has never seen, leaving the others alone', () => {
    const text = rewrite(GBA_GAMELIST, [write('Mother 3 (Japan).gba', { name: 'Mother 3' })]);
    const parsed = parseGamelist(text);

    expect(parsed.entries.map((entry) => entry.basename)).toEqual([
      'Golden Sun (USA, Europe)',
      'Advance Wars (USA)',
      'Deleted Game (USA)',
      'Mother 3 (Japan)',
    ]);
  });

  it('starts a fresh document rather than append a second root to a broken file', () => {
    const text = rewrite('<notAGameList><game /></notAGameList>', [write('a.gba', { name: 'A' })]);

    expect(text.match(/<gameList>/g)).toHaveLength(1);
    expect(text).not.toContain('notAGameList');
  });
});

describe('preserving what other tools wrote (task 4.4)', () => {
  it('drops nothing at all from a round trip that changes one field', () => {
    const text = rewrite(GBA_GAMELIST, [
      write('Advance Wars (USA).gba', { name: 'Advance Wars', rating: 0.7, hidden: false }),
    ]);

    // Elements this app has never heard of, at both levels of the file.
    expect(text).toContain('<scrap-source>skraper</scrap-source>');
    expect(text).toContain('<alternativeEmulator>');
    expect(text).toContain('<label>RetroArch mGBA</label>');
    expect(text).toContain('<!-- Written by ES-DE 3.1.0 -->');
    // `<folder>` entries are ES-DE's, and are not this app's to rewrite.
    expect(text).toContain('<folder>');
    expect(text).toContain('<name>Multi Disc</name>');
    // The entries that were not written are untouched, orphan and all.
    expect(entryFor(text, 'Deleted Game (USA)')?.metadata).toEqual({ name: 'Deleted Game' });
    expect(entryFor(text, 'Golden Sun (USA, Europe)')?.metadata.desc).toBe(
      'Isaac & his friends set out to save Weyard.',
    );
    // …and the one that was, changed exactly as asked.
    expect(entryFor(text, 'Advance Wars (USA)')?.metadata.rating).toBe(0.7);
  });

  it('is a fixed point: writing back what was read changes nothing', () => {
    const parsed = parseGamelist(GBA_GAMELIST);
    const writes = parsed.entries.map((entry) => write(`${entry.basename}.gba`, entry.metadata));

    const once = rewrite(GBA_GAMELIST, writes);
    expect(rewrite(once, writes)).toBe(once);
    expect(once).toBe(GBA_GAMELIST);
  });

  it('leaves another game’s mixed `"`/`&quot;` description byte for byte on an edit', () => {
    // The reference library's snes gamelist writes a description that mixes a
    // literal `"` and an escaped `&quot;`. Editing a *different* game must not
    // renormalise it — that would be a whole-file diff, not one game's worth (§6).
    const descLine = '\t\t<desc>It has a "literal" quote and a &quot;Mode 7&quot; one.</desc>';
    const source = [
      '<?xml version="1.0"?>',
      '<gameList>',
      '\t<game>',
      '\t\t<path>./Alpha.snes</path>',
      '\t\t<name>Alpha</name>',
      '\t</game>',
      '\t<game>',
      '\t\t<path>./Beta.snes</path>',
      '\t\t<name>Beta</name>',
      descLine,
      '\t</game>',
      '</gameList>',
      '',
    ].join('\r\n');

    const text = rewrite(source, [write('Alpha.snes', { name: 'Alpha', rating: 0.6 })]);

    expect(text).toContain(descLine); // Beta's description, untouched to the byte
    expect(entryFor(text, 'Alpha')?.metadata.rating).toBe(0.6);
  });
});

describe('renaming and removing entries (§8.4, tasks 8.2–8.4)', () => {
  it('rewrites <path> in place on a rename, keeping position and unknown fields', () => {
    const text = applyChanges(GBA_GAMELIST, {
      writes: [
        {
          fileName: 'Golden Sun Remastered (USA, Europe).gba',
          matchName: 'Golden Sun (USA, Europe).gba',
          metadata: entryFor(GBA_GAMELIST, 'Golden Sun (USA, Europe)')!.metadata,
        },
      ],
    });
    const parsed = parseGamelist(text);

    // Updated, not duplicated, and in the same position as before.
    expect(parsed.entries.map((entry) => entry.basename)).toEqual([
      'Golden Sun Remastered (USA, Europe)',
      'Advance Wars (USA)',
      'Deleted Game (USA)',
    ]);
    expect(entryFor(text, 'Golden Sun Remastered (USA, Europe)')?.path).toBe(
      './Golden Sun Remastered (USA, Europe).gba',
    );
    // The other tool's element on that very game rode along with the rename.
    expect(text).toContain('<scrap-source>skraper</scrap-source>');
    expect(entryFor(text, 'Golden Sun Remastered (USA, Europe)')?.metadata.desc).toBe(
      'Isaac & his friends set out to save Weyard.',
    );
  });

  it('drops a <game> entirely on a removal, leaving every other entry alone', () => {
    const text = applyChanges(GBA_GAMELIST, {
      removals: [{ fileName: 'Advance Wars (USA).gba' }],
    });
    const parsed = parseGamelist(text);

    expect(parsed.entries.map((entry) => entry.basename)).toEqual([
      'Golden Sun (USA, Europe)',
      'Deleted Game (USA)',
    ]);
    // ES-DE's own structures are none of a removal's business.
    expect(text).toContain('<folder>');
    expect(text).toContain('<alternativeEmulator>');
    expect(text).toContain('<!-- Written by ES-DE 3.1.0 -->');
  });

  it('moves an entry between files as a removal here and a write there', () => {
    const removed = applyChanges(GBA_GAMELIST, {
      removals: [{ fileName: 'Golden Sun (USA, Europe).gba' }],
    });
    expect(entryFor(removed, 'Golden Sun (USA, Europe)')).toBeUndefined();

    const added = applyChanges('<gameList />', {
      writes: [
        {
          fileName: 'Golden Sun (USA, Europe).gba',
          metadata: entryFor(GBA_GAMELIST, 'Golden Sun (USA, Europe)')!.metadata,
        },
      ],
    });
    expect(entryFor(added, 'Golden Sun (USA, Europe)')?.metadata.name).toBe('Golden Sun');
  });

  it('a write claims a shared basename before a removal can', () => {
    // Both target the same entry; the write wins, so nothing is dropped.
    const text = applyChanges(GBA_GAMELIST, {
      writes: [{ fileName: 'Advance Wars (USA).gba', metadata: { name: 'Renamed' } }],
      removals: [{ fileName: 'Advance Wars (USA).gba' }],
    });

    expect(entryFor(text, 'Advance Wars (USA)')?.metadata.name).toBe('Renamed');
    expect(parseGamelist(text).entries).toHaveLength(3);
  });
});

describe('what a real ES-DE gamelist looks like', () => {
  it('finds `<gameList>` even when it is not the first element', () => {
    // Six of the twelve gamelists in the reference library are shaped this way.
    // Taking the first element as the root would lose every one of them.
    const parsed = parseGamelist(REAL_ES_DE_GAMELIST);

    expect(parsed.malformed).toBe(false);
    expect(parsed.entries[0]?.metadata).toEqual({
      name: 'Shin Megami Tensei',
      genre: 'Role-Playing',
    });
  });

  it('keeps `<alternativeEmulator>` in front of the games it precedes', () => {
    const text = rewrite(REAL_ES_DE_GAMELIST, [
      write('Shin Megami Tensei (English v1.1).cue', {
        name: 'Shin Megami Tensei',
        genre: 'Role-Playing',
        rating: 0.8,
      }),
    ]);

    expect(text.indexOf('<alternativeEmulator>')).toBeLessThan(text.indexOf('<gameList>'));
    expect(text).toContain('<label>DuckStation (Standalone)</label>');
    expect(text).toContain('<rating>0.8</rating>');
  });

  it('writes it back in its own tabs and CRLF, byte for byte', () => {
    const writes = parseGamelist(REAL_ES_DE_GAMELIST).entries.map((entry) =>
      write(`${entry.basename}.cue`, entry.metadata),
    );

    expect(rewrite(REAL_ES_DE_GAMELIST, writes)).toBe(REAL_ES_DE_GAMELIST);
  });

  it('leaves a multi-line description exactly as it was when it did not change', () => {
    const source = `<gameList>\n\t<game>\n\t\t<path>./a.cue</path>\n\t\t<desc>First line.\n Second line.\n</desc>\n\t\t<rating>0.5</rating>\n\t</game>\n</gameList>\n`;
    const desc = 'First line.\n Second line.';

    // Editing the rating must not reflow the description around it.
    const text = rewrite(source, [write('a.cue', { desc, rating: 0.9 })]);

    expect(text).toContain('<desc>First line.\n Second line.\n</desc>');
    expect(text).toContain('<rating>0.9</rating>');
  });

  it('keeps a `.cue` and its `.bin` apart, though they share a basename', () => {
    // Straight from the reference library's psx gamelist: matching on basename
    // alone would give one entry the other's path and drop a write.
    const source = `<gameList>\n\t<game>\n\t\t<path>./Game (v1.1).cue</path>\n\t\t<name>Cue</name>\n\t</game>\n\t<game>\n\t\t<path>./Game (v1.1).bin</path>\n\t\t<name>Bin</name>\n\t</game>\n</gameList>\n`;

    const text = rewrite(source, [
      write('Game (v1.1).cue', { name: 'Cue', rating: 0.5 }),
      write('Game (v1.1).bin', { name: 'Bin' }),
    ]);
    const parsed = parseGamelist(text);

    expect(parsed.entries.map((entry) => entry.path)).toEqual([
      './Game (v1.1).cue',
      './Game (v1.1).bin',
    ]);
    expect(parsed.entries[0]?.metadata).toEqual({ name: 'Cue', rating: 0.5 });
    expect(parsed.entries[1]?.metadata).toEqual({ name: 'Bin' });
  });

  describe('when two entries share a basename', () => {
    // `Zelda.gb` and `Zelda.gbc` are one library's Game Boy and Game Boy Color
    // releases of the same title. The basename fallback used to hand the first
    // one reached in document order a write meant for the second.
    const TWO_ZELDAS =
      `<gameList>\n\t<game>\n\t\t<path>./Zelda.gb</path>\n\t\t<name>Link's Awakening</name>\n\t\t<rating>0.7</rating>\n\t</game>\n` +
      `\t<game>\n\t\t<path>./Zelda.gbc</path>\n\t\t<name>Oracle of Ages</name>\n\t</game>\n</gameList>\n`;

    it('writes to the one the path names, and leaves the other untouched', () => {
      const text = rewrite(TWO_ZELDAS, [
        write('Zelda.gbc', { name: 'Oracle of Ages', rating: 0.9 }),
      ]);
      const parsed = parseGamelist(text);

      // Both entries survive, each still claiming its own file.
      expect(parsed.entries.map((entry) => entry.path)).toEqual(['./Zelda.gb', './Zelda.gbc']);
      expect(parsed.entries[0]?.metadata).toEqual({ name: "Link's Awakening", rating: 0.7 });
      expect(parsed.entries[1]?.metadata).toEqual({ name: 'Oracle of Ages', rating: 0.9 });
    });

    it('adds a new entry rather than guess which one a re-encode replaced', () => {
      // No exact match, and the basename cannot choose between the two. A
      // visible duplicate is recoverable; overwriting the wrong game is not.
      const text = rewrite(TWO_ZELDAS, [write('Zelda.zip', { name: "Link's Awakening" })]);
      const parsed = parseGamelist(text);

      expect(parsed.entries.map((entry) => entry.path)).toEqual([
        './Zelda.gb',
        './Zelda.gbc',
        './Zelda.zip',
      ]);
      expect(parsed.entries[0]?.metadata).toEqual({ name: "Link's Awakening", rating: 0.7 });
    });

    it('removes the entry the path names, not the first one reached', () => {
      const text = applyChanges(TWO_ZELDAS, { removals: [{ fileName: 'Zelda.gbc' }] });
      const parsed = parseGamelist(text);

      expect(parsed.entries.map((entry) => entry.path)).toEqual(['./Zelda.gb']);
      expect(parsed.entries[0]?.metadata).toEqual({ name: "Link's Awakening", rating: 0.7 });
    });

    it('removes neither when the removal matches only by an ambiguous basename', () => {
      const text = applyChanges(TWO_ZELDAS, { removals: [{ fileName: 'Zelda.zip' }] });

      expect(parseGamelist(text).entries.map((entry) => entry.path)).toEqual([
        './Zelda.gb',
        './Zelda.gbc',
      ]);
    });
  });
});

describe('detectGamelistStyle', () => {
  it('follows the file it is given', () => {
    expect(detectGamelistStyle(REAL_ES_DE_GAMELIST)).toEqual({ indent: '\t', newline: '\r\n' });
    expect(detectGamelistStyle(GBA_GAMELIST)).toEqual({ indent: '  ', newline: '\n' });
    expect(detectGamelistStyle('<gameList>\n    <game />\n</gameList>')).toEqual({
      indent: '    ',
      newline: '\n',
    });
  });

  it('falls back to what ES-DE writes when there is nothing to go on', () => {
    expect(detectGamelistStyle(undefined)).toEqual({ indent: '\t', newline: '\r\n' });
    expect(detectGamelistStyle('<gameList />')).toEqual({ indent: '\t', newline: '\n' });
  });

  it('reads the line ending from structure, not from a description’s content', () => {
    // A real defect this caught: a scraped <desc> carrying CRLFs of its own used
    // to flip a whole LF file to CRLF on the next write — a hundred changed
    // lines for a newline that was never a line ending (§6's byte-exactness).
    const lines = [
      '<?xml version="1.0"?>',
      '<gameList>',
      '\t<game>',
      '\t\t<desc>One line.\r\nAnd another.\r\nAnd a third.</desc>',
      '\t</game>',
      '</gameList>',
      '',
    ];
    expect(detectGamelistStyle(lines.join('\n'))).toEqual({ indent: '\t', newline: '\n' });
    // And a genuinely CRLF file is still CRLF, whatever its descriptions hold.
    expect(detectGamelistStyle(lines.join('\r\n')).newline).toBe('\r\n');
  });

  it('round-trips a file whose description holds CRLFs, byte for byte', () => {
    const source = [
      '<?xml version="1.0"?>',
      '<gameList>',
      '\t<game>',
      '\t\t<path>./A.sfc</path>',
      '\t\t<desc>First.\r\nSecond.</desc>',
      '\t</game>',
      '</gameList>',
      '',
    ].join('\n');
    const parsed = parseGamelist(source);
    expect(serializeGamelist(parsed.document, detectGamelistStyle(source))).toBe(source);
  });
});

describe('manualFields (task 4.6)', () => {
  it('records only the fields whose value actually changed', () => {
    expect(changedFields({ name: 'A', desc: 'x' }, { name: 'B', desc: 'x' })).toEqual(['name']);
    expect(markManualFields({ name: 'A' }, { name: 'B', rating: 0.5 })).toEqual(['name', 'rating']);
  });

  it('keeps fields marked by an earlier edit', () => {
    expect(
      markManualFields({ name: 'A', manualFields: ['desc'] }, { name: 'B', desc: 'x' }),
    ).toEqual(['desc', 'name']);
  });

  it('stops protecting a field the user cleared', () => {
    expect(markManualFields({ desc: 'x', manualFields: ['desc'] }, {})).toBeUndefined();
  });

  it('survives the round trip through the file', () => {
    const text = rewrite('<gameList />', [
      write('a.gba', { name: 'A', manualFields: ['name', 'name', 'nonsense'] }),
    ]);

    expect(text).toContain('<rommanager-manual>name</rommanager-manual>');
    expect(entryFor(text, 'a')?.metadata.manualFields).toEqual(['name']);
  });
});

describe('gamelistPathValue', () => {
  it('always produces a `./`-prefixed, forward-slashed path', () => {
    expect(gamelistPathValue('Golden Sun.gba')).toBe('./Golden Sun.gba');
    expect(gamelistPathValue('./Golden Sun.gba')).toBe('./Golden Sun.gba');
    expect(gamelistPathValue('.\\Golden Sun.gba')).toBe('./Golden Sun.gba');
    expect(gamelistPathValue('Disc 1\\game.chd')).toBe('./Disc 1/game.chd');
  });
});

describe('collections in the gamelist (§22.7, task 25.1)', () => {
  const lines = (...body: string[]): string =>
    ['<?xml version="1.0"?>', '<gameList>', ...body, '</gameList>', ''].join('\n');

  it('reads the element back as names', () => {
    const source = lines(
      '\t<game>',
      '\t\t<path>./Golden Sun.gba</path>',
      '\t\t<rommanager-collections>Beat these,Co-op night</rommanager-collections>',
      '\t</game>',
    );
    const parsed = parseGamelist(source);
    expect(parsed.entries[0]?.metadata.collections).toEqual(['Beat these', 'Co-op night']);
  });

  it('leaves a game with no element without the field at all', () => {
    const parsed = parseGamelist(lines('\t<game>', '\t\t<path>./A.gba</path>', '\t</game>'));
    expect(parsed.entries[0]?.metadata.collections).toBeUndefined();
  });

  it('writes the element, and omits it when the last collection is removed (§6)', () => {
    const write = (collections?: string[]): string =>
      serializeGamelist(
        applyGamelistChanges(parseGamelist(lines()).document, {
          writes: [
            {
              fileName: 'Golden Sun.gba',
              metadata: collections === undefined ? {} : { collections },
            },
          ],
        }),
        detectGamelistStyle(lines()),
      );
    expect(write(['Beat these'])).toContain(
      '<rommanager-collections>Beat these</rommanager-collections>',
    );
    expect(write([])).not.toContain('rommanager-collections');
    expect(write()).not.toContain('rommanager-collections');
  });

  it('round-trips a gamelist that already had the element, byte for byte', () => {
    // The [[gamelist-quote-roundtrip]] standard: reading and re-writing a file
    // nobody edited must reproduce it exactly, new element included.
    const source = lines(
      '\t<game>',
      '\t\t<path>./Golden Sun.gba</path>',
      '\t\t<name>Golden Sun</name>',
      '\t\t<rommanager-collections>Beat these\\, someday,Co-op night</rommanager-collections>',
      '\t\t<rommanager-manual>name</rommanager-manual>',
      '\t</game>',
    );
    const parsed = parseGamelist(source);
    expect(parsed.entries[0]?.metadata.collections).toEqual(['Beat these, someday', 'Co-op night']);
    expect(serializeGamelist(parsed.document, detectGamelistStyle(source))).toBe(source);
  });

  it('leaves another game’s collections alone when one game is edited', () => {
    const source = lines(
      '\t<game>',
      '\t\t<path>./A.gba</path>',
      '\t\t<rommanager-collections>Keep me</rommanager-collections>',
      '\t</game>',
      '\t<game>',
      '\t\t<path>./B.gba</path>',
      '\t</game>',
    );
    const document = applyGamelistChanges(parseGamelist(source).document, {
      writes: [{ fileName: 'B.gba', metadata: { collections: ['Added'] } }],
    });
    const written = serializeGamelist(document, detectGamelistStyle(source));
    expect(written).toContain('<rommanager-collections>Keep me</rommanager-collections>');
    expect(written).toContain('<rommanager-collections>Added</rommanager-collections>');
  });
});

describe('joinGamelistEntries (review H5)', () => {
  const entriesOf = (...games: [path: string, name: string][]) =>
    parseGamelist(
      `<gameList>${games.map(([path, name]) => `<game><path>${path}</path><name>${name}</name></game>`).join('')}</gameList>`,
    ).entries;

  it('pairs by exact path first, whatever order the file lists them in', () => {
    const joined = joinGamelistEntries(
      entriesOf(['./Game.bin', 'Track'], ['./Game.cue', 'Sheet']),
      ['Game.cue', 'Game.bin'],
    );

    expect(joined.get('Game.cue')?.metadata.name).toBe('Sheet');
    expect(joined.get('Game.bin')?.metadata.name).toBe('Track');
  });

  it('falls back to the basename only when one entry and one ROM share it', () => {
    expect(
      joinGamelistEntries(entriesOf(['./Game.zip', 'Zip']), ['Game.7z']).get('Game.7z')?.metadata
        .name,
    ).toBe('Zip');
    // Two ROMs answer to `Game`: neither gets the other's entry by guesswork.
    expect(
      joinGamelistEntries(entriesOf(['./Game.bin', 'Track']), ['Game.cue', 'Game.bin']).get(
        'Game.cue',
      ),
    ).toBeUndefined();
    const neither = joinGamelistEntries(entriesOf(['./Game.zip', 'Zip']), ['Game.7z', 'Game.rar']);
    expect([neither.get('Game.7z'), neither.get('Game.rar')]).toEqual([undefined, undefined]);
    // Two entries answer to `Game`: the fallback cannot pick one.
    expect(
      joinGamelistEntries(entriesOf(['./Game.a', 'A'], ['./Game.b', 'B']), ['Game.c']).get(
        'Game.c',
      ),
    ).toBeUndefined();
  });
});

describe('exact-only matching and carried elements (review M5, M6)', () => {
  const source = [
    '<?xml version="1.0"?>',
    '<gameList>',
    '\t<game>',
    '\t\t<path>./Game.7z</path>',
    '\t\t<name>Seven</name>',
    '\t</game>',
    '</gameList>',
    '',
  ].join('\n');

  it('never lets an exact-only removal reach a sibling’s entry by basename', () => {
    expect(applyChanges(source, { removals: [{ fileName: 'Game.zip' }] })).not.toContain('Seven');
    expect(applyChanges(source, { removals: [{ fileName: 'Game.zip', exact: true }] })).toBe(
      source,
    );
  });

  it('never lets an exact-only write take over a sibling’s entry', () => {
    const written = applyChanges(source, {
      writes: [{ fileName: 'Game.zip', metadata: { name: 'Zip' }, exact: true }],
    });

    expect(written).toContain('<path>./Game.7z</path>');
    expect(written).toContain('<name>Seven</name>');
    expect(written).toContain('<path>./Game.zip</path>');
  });

  it('starts a fresh entry from the carried element’s unmanaged fields and attributes', () => {
    const carried = parseGamelist(
      '<gameList><game id="7"><path>./Moved.gba</path><name>Old</name><altemulator>mGBA</altemulator><!-- kept --></game></gameList>',
    );
    const element = carried.document.nodes.flatMap((node) =>
      node.kind === 'element' ? node.children : [],
    )[0];
    if (element?.kind !== 'element') {
      throw new Error('no game element');
    }

    const written = applyChanges(source, {
      writes: [{ fileName: 'Moved.gba', metadata: { name: 'New' }, carry: element }],
    });

    expect(written).toContain('<game id="7">');
    expect(written).toContain('<name>New</name>');
    expect(written).not.toContain('<name>Old</name>');
    expect(written).toContain('<altemulator>mGBA</altemulator>');
    expect(written).toContain('<!-- kept -->');
  });
});
