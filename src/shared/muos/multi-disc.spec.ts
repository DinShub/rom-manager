import { MUOS_DISC_DIRECTORY, discNumberOf, groupDiscs, playlistFor } from './multi-disc';
import type { DiscCandidate } from './multi-disc';

describe('multi-disc playlists for muOS (§22.10, task 26.2)', () => {
  const disc = (basename: string, extension = '.cue'): DiscCandidate => ({
    basename,
    fileName: `${basename}${extension}`,
  });

  it('groups two discs of one game', () => {
    const groups = groupDiscs([
      disc('Final Fantasy VII (USA) (Disc 1)'),
      disc('Final Fantasy VII (USA) (Disc 2)'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.basename).toBe('Final Fantasy VII');
    expect(groups[0]?.playlistFileName).toBe('Final Fantasy VII.m3u');
    expect(groups[0]?.discs.map((entry) => entry.basename)).toEqual([
      'Final Fantasy VII (USA) (Disc 1)',
      'Final Fantasy VII (USA) (Disc 2)',
    ]);
  });

  it('orders five discs numerically, not alphabetically', () => {
    const groups = groupDiscs(
      [3, 10, 1, 2, 9].map((number) => disc(`Long Game (USA) (Disc ${number})`)),
    );
    expect(groups[0]?.discs.map((entry) => discNumberOf(entry.basename))).toEqual([1, 2, 3, 9, 10]);
  });

  it('orders lettered sides too', () => {
    const groups = groupDiscs([disc('Cassette Game (Side B)'), disc('Cassette Game (Side A)')]);
    expect(groups[0]?.discs.map((entry) => entry.basename)).toEqual([
      'Cassette Game (Side A)',
      'Cassette Game (Side B)',
    ]);
  });

  it('leaves a group of one completely alone', () => {
    // A single-disc game is not a playlist, and moving it into a hidden folder
    // for no reason is exactly the round-trip §22.10 must not break.
    expect(groupDiscs([disc('Metroid Fusion (USA) (Disc 1)')])).toEqual([]);
    expect(groupDiscs([disc('Golden Sun (USA)')])).toEqual([]);
    expect(groupDiscs([])).toEqual([]);
  });

  it('ignores a game with no marker at all', () => {
    expect(groupDiscs([disc('Golden Sun (USA)'), disc('Metroid Fusion (USA)')])).toEqual([]);
  });

  it('does not group a title that merely contains the word "disc"', () => {
    // "Disc" inside a title is not a marker: the marker is a whole tag group.
    const groups = groupDiscs([disc('Disc Jockey (USA)'), disc('Disc Room (USA)')]);
    expect(groups).toEqual([]);
  });

  it('keeps two different games apart, even with the same marker', () => {
    const groups = groupDiscs([
      disc('Game A (USA) (Disc 1)'),
      disc('Game A (USA) (Disc 2)'),
      disc('Game B (USA) (Disc 1)'),
      disc('Game B (USA) (Disc 2)'),
    ]);
    expect(groups.map((group) => group.basename)).toEqual(['Game A', 'Game B']);
    expect(groups.every((group) => group.discs.length === 2)).toBe(true);
  });

  it('groups across regions, since the marker is what differs', () => {
    // Both discs of one release: the tags other than the marker are stripped,
    // so `(USA)` and `(USA, Europe)` still meet.
    const groups = groupDiscs([
      disc('Parasite Eve (USA) (Disc 1)'),
      disc('Parasite Eve (USA, Europe) (Disc 2)'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.discs).toHaveLength(2);
  });

  it('writes the playlist as paths into the folder the device does not browse', () => {
    const playlist = playlistFor([disc('A (Disc 1)', '.cue'), disc('A (Disc 2)', '.cue')]);
    expect(playlist).toBe(
      `${MUOS_DISC_DIRECTORY}/A (Disc 1).cue\n${MUOS_DISC_DIRECTORY}/A (Disc 2).cue\n`,
    );
    expect(MUOS_DISC_DIRECTORY.startsWith('.')).toBe(true);
  });

  it('reads a disc number, or says it cannot', () => {
    expect(discNumberOf('Game (Disc 3)')).toBe(3);
    expect(discNumberOf('Game (Disk 3 of 4)')).toBe(3);
    expect(discNumberOf('Game (Side A)')).toBe(1);
    expect(discNumberOf('Game (USA)')).toBeUndefined();
    expect(discNumberOf('Game')).toBeUndefined();
  });
});
