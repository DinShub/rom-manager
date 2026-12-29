import {
  MUOS_DISC_DIRECTORY,
  discNumberOf,
  groupDiscs,
  planDiscGroups,
  playlistFor,
  withoutDiscMarkers,
} from './multi-disc';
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
    // A track is a file inside one disc, never a disc of its own.
    expect(discNumberOf('Game (USA) (Track 2)')).toBeUndefined();
  });

  it('takes only the marker out of a display name', () => {
    expect(withoutDiscMarkers('Final Fantasy VII (Disc 1)')).toBe('Final Fantasy VII');
    expect(withoutDiscMarkers('Riven (Special Edition) (Disc 2 of 5)')).toBe(
      'Riven (Special Edition)',
    );
  });

  describe('a disc is its sheet, and its tracks travel with it (review H6)', () => {
    it('never makes a set of a single-disc redump’s tracks', () => {
      // One disc: a sheet and the two tracks it names. Reading `(Track N)` as a
      // disc made a two-"disc" playlist and moved the tracks out from under
      // the `.cue`, which then named files that were gone.
      const plan = planDiscGroups([
        disc('Ridge Racer (USA)', '.cue'),
        disc('Ridge Racer (USA) (Track 01)', '.bin'),
        disc('Ridge Racer (USA) (Track 02)', '.bin'),
      ]);
      expect(plan.groups).toEqual([]);
      expect(plan.ungrouped).toEqual([]);
    });

    it('lists each disc’s sheet once, and moves the sheet’s tracks with it', () => {
      const groups = groupDiscs([
        disc('Final Fantasy VII (USA) (Disc 1)', '.bin'),
        disc('Final Fantasy VII (USA) (Disc 1)', '.cue'),
        disc('Final Fantasy VII (USA) (Disc 2)', '.cue'),
        disc('Final Fantasy VII (USA) (Disc 2) (Track 1)', '.bin'),
        disc('Final Fantasy VII (USA) (Disc 2) (Track 2)', '.bin'),
      ]);
      expect(groups).toHaveLength(1);
      // One playlist line per disc — the sheet, never a `.bin` beside it.
      expect(groups[0]?.playlist).toBe(
        `${MUOS_DISC_DIRECTORY}/Final Fantasy VII (USA) (Disc 1).cue\n` +
          `${MUOS_DISC_DIRECTORY}/Final Fantasy VII (USA) (Disc 2).cue\n`,
      );
      // …and every file that makes up a disc moves into the folder with it.
      expect(groups[0]?.files.map((entry) => entry.fileName)).toEqual([
        'Final Fantasy VII (USA) (Disc 1).cue',
        'Final Fantasy VII (USA) (Disc 1).bin',
        'Final Fantasy VII (USA) (Disc 2).cue',
        'Final Fantasy VII (USA) (Disc 2) (Track 1).bin',
        'Final Fantasy VII (USA) (Disc 2) (Track 2).bin',
      ]);
    });

    it('does not take a track whose sheet is missing for a disc', () => {
      const plan = planDiscGroups([
        disc('Game (USA) (Disc 1) (Track 1)', '.bin'),
        disc('Game (USA) (Disc 2) (Track 1)', '.bin'),
      ]);
      expect(plan.groups).toEqual([]);
    });

    it('never treats a .m3u as a disc', () => {
      expect(groupDiscs([disc('Game (Disc 1)', '.m3u'), disc('Game (Disc 2)', '.m3u')])).toEqual(
        [],
      );
    });
  });

  describe('two releases of one title (review M28)', () => {
    it('gives each release its own playlist rather than interleaving them', () => {
      const plan = planDiscGroups(
        ['USA', 'Europe'].flatMap((region) =>
          [1, 2, 3].map((number) => disc(`Final Fantasy VII (${region}) (Disc ${number})`)),
        ),
      );
      expect(plan.ungrouped).toEqual([]);
      expect(plan.groups.map((group) => group.playlistFileName)).toEqual([
        'Final Fantasy VII (Europe).m3u',
        'Final Fantasy VII (USA).m3u',
      ]);
      for (const group of plan.groups) {
        expect(group.title).toBe('Final Fantasy VII');
        expect(group.discs.map((entry) => discNumberOf(entry.basename))).toEqual([1, 2, 3]);
        expect(group.discs.every((entry) => entry.basename.includes(group.basename))).toBe(true);
      }
    });

    it('tells a revision from the original the same way', () => {
      const groups = groupDiscs([
        disc('Game (USA) (Disc 1)'),
        disc('Game (USA) (Disc 2)'),
        disc('Game (USA) (Rev 1) (Disc 1)'),
        disc('Game (USA) (Rev 1) (Disc 2)'),
      ]);
      expect(groups.map((group) => group.basename)).toEqual(['Game (USA)', 'Game (USA) (Rev 1)']);
    });

    it('leaves discs the tags cannot tell apart ungrouped, and says so', () => {
      // Disc 1 twice in one release — two formats of the same disc. No order
      // is right, so nothing is grouped and nothing is moved.
      const plan = planDiscGroups([
        disc('Game (USA) (Disc 1)', '.chd'),
        disc('Game (USA) (Disc 1)', '.pbp'),
        disc('Game (USA) (Disc 2)', '.chd'),
      ]);
      expect(plan.groups).toEqual([]);
      expect(plan.ungrouped).toHaveLength(1);
      expect(plan.ungrouped[0]?.playlistFileName).toBe('Game (USA).m3u');
      expect(plan.ungrouped[0]?.files.map((entry) => entry.fileName).sort()).toEqual([
        'Game (USA) (Disc 1).chd',
        'Game (USA) (Disc 1).pbp',
        'Game (USA) (Disc 2).chd',
      ]);
    });

    it('counts a .chd beside a .cue as a second copy of the disc, not a track', () => {
      const plan = planDiscGroups([
        disc('Game (USA) (Disc 1)', '.cue'),
        disc('Game (USA) (Disc 1)', '.chd'),
        disc('Game (USA) (Disc 2)', '.cue'),
      ]);
      expect(plan.groups).toEqual([]);
      expect(plan.ungrouped).toHaveLength(1);
    });
  });

  describe('tracks and markers the first version misread (PR 3 review)', () => {
    it('moves a sheet’s tracks whatever format they are in', () => {
      const [group] = groupDiscs([
        disc('Game (Disc 1)'),
        disc('Game (Disc 1) (Track 1)', '.iso'),
        disc('Game (Disc 1) (Track 2)', '.mp3'),
        disc('Game (Disc 2)'),
      ]);
      expect(group?.files.map((entry) => entry.fileName)).toEqual([
        'Game (Disc 1).cue',
        'Game (Disc 1) (Track 1).iso',
        'Game (Disc 1) (Track 2).mp3',
        'Game (Disc 2).cue',
      ]);
    });

    it('finds the sheet of a track that carries a tag of its own', () => {
      const [group] = groupDiscs([
        disc('Game (USA) (Disc 1)'),
        disc('Game (USA) (Disc 1) (Track 2) (Audio)', '.bin'),
        disc('Game (USA) (Disc 2)'),
      ]);
      expect(group?.files).toHaveLength(3);
    });

    it('leaves a set alone when a track could belong to two releases', () => {
      const plan = planDiscGroups([
        disc('Game (USA) (Disc 1)'),
        disc('Game (USA) (Disc 2)'),
        disc('Game (Europe) (Disc 1)'),
        disc('Game (Europe) (Disc 2)'),
        disc('Game (Disc 1) (Track 2) (Audio)', '.bin'),
      ]);
      expect(plan.groups).toEqual([]);
      expect(plan.ungrouped).toHaveLength(2);
    });

    it('tells Disk 1A from Disk 1B, and a disc from a side', () => {
      const [lettered] = groupDiscs([
        disc('Game (Disk 1B)', '.adf'),
        disc('Game (Disk 1A)', '.adf'),
      ]);
      expect(lettered?.discs.map((entry) => entry.basename)).toEqual([
        'Game (Disk 1A)',
        'Game (Disk 1B)',
      ]);
      const plan = planDiscGroups([disc('Tune (Disc 1)', '.d64'), disc('Tune (Side A)', '.d64')]);
      expect(plan.ungrouped).toEqual([]);
    });
  });
});
