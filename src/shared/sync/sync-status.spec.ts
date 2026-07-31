import {
  checkOutstandingSaves,
  describePresence,
  describeSaveConflict,
  findSaveConflicts,
  isReady,
  reduceEvents,
  summariseTransfer,
} from './sync-status';
import type { ConflictListingEntry, SyncthingPresence } from './sync-status';
import type { SyncthingEvent } from './syncthing-api';

describe('what probing found (§23.10, task 27.4)', () => {
  it('treats not-installed as a normal answer that offers the guide', () => {
    const presence: SyncthingPresence = { status: 'not-installed', searched: ['%LOCALAPPDATA%'] };
    expect(describePresence(presence)).toContain('works fine without it');
    expect(isReady(presence)).toBe(false);
  });

  it('separates "is it running" from "is my key right"', () => {
    // `/rest/noauth/health` needs no key, so these are two questions with two
    // answers rather than one opaque failure.
    expect(describePresence({ status: 'not-running', baseUrl: 'http://127.0.0.1:8384' })).toContain(
      'not running',
    );
    expect(describePresence({ status: 'unauthorised', baseUrl: 'http://127.0.0.1:8384' })).toContain(
      'rejected the API key',
    );
  });

  it('names the version when it has one', () => {
    const presence: SyncthingPresence = {
      status: 'ready',
      baseUrl: 'http://127.0.0.1:8384',
      version: 'v1.29.2',
    };
    expect(describePresence(presence)).toContain('v1.29.2');
    expect(isReady(presence)).toBe(true);
  });
});

describe('the pre-launch check (§23.5, Q33, task 27.7)', () => {
  const needed = [
    'file/mGBA/Advance Wars (USA).srm',
    'state/mGBA/Golden Sun (USA).state',
  ];

  it('warns only about the game being launched, not any transfer at all', () => {
    // Warning on every launch during any transfer is a warning people learn to
    // click through — which costs exactly the case this exists to catch.
    const check = checkOutstandingSaves({
      basename: 'Advance Wars (USA)',
      needed,
      deviceName: 'muOS-RG40XX',
    });
    expect(check.status).toBe('outstanding');
    if (check.status === 'outstanding') {
      expect(check.files).toEqual(['file/mGBA/Advance Wars (USA).srm']);
      expect(check.message).toContain('muOS-RG40XX');
      expect(check.message).toContain('Advance Wars (USA)');
    }
  });

  it('is clear for a game with nothing outstanding', () => {
    expect(checkOutstandingSaves({ basename: 'Pokemon - Emerald', needed })).toEqual({
      status: 'clear',
    });
  });

  it('matches a savestate and its auto-save as the same game', () => {
    const check = checkOutstandingSaves({
      basename: 'Golden Sun (USA)',
      needed: ['state/mGBA/Golden Sun (USA).state.auto'],
    });
    expect(check.status).toBe('outstanding');
  });

  it('says unknown rather than clear when Syncthing could not be asked', () => {
    const check = checkOutstandingSaves({ basename: 'x', needed: [], reachable: false });
    expect(check.status).toBe('unknown');
  });
});

describe('conflicts, after the fact (§23.5, task 27.7)', () => {
  const listing: readonly ConflictListingEntry[] = [
    {
      kind: 'save',
      path: 'D:/Saves/file/mGBA/Advance Wars (USA).srm',
      fileName: 'Advance Wars (USA).srm',
      sizeBytes: 65_536,
      mtimeMs: Date.parse('2026-07-30T20:00:00Z'),
    },
    {
      kind: 'save',
      path: 'D:/Saves/file/mGBA/Advance Wars (USA).sync-conflict-20260731-101112-ABCD123.srm',
      fileName: 'Advance Wars (USA).sync-conflict-20260731-101112-ABCD123.srm',
      sizeBytes: 65_536,
      mtimeMs: Date.parse('2026-07-31T10:11:12Z'),
    },
  ];

  it('pairs a conflict copy with the file it is a copy of', () => {
    const conflicts = findSaveConflicts(listing);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.basename).toBe('Advance Wars (USA)');
    expect(conflicts[0]?.mine.fileName).toBe('Advance Wars (USA).srm');
    expect(conflicts[0]?.theirs.device).toBe('ABCD123');
  });

  it('still reports a conflict copy whose original is gone', () => {
    // It is then the user's only remaining save, which is exactly when dropping
    // it from the list gets it deleted by accident.
    const conflicts = findSaveConflicts([listing[1]!]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.mine.fileName).toBe(conflicts[0]?.theirs.fileName);
  });

  it('reports nothing for a clean folder', () => {
    expect(findSaveConflicts([listing[0]!])).toEqual([]);
  });

  it('describes both sides and warns against the two bad guesses', () => {
    const sentence = describeSaveConflict(findSaveConflicts(listing)[0]!);
    expect(sentence).toContain('ABCD123');
    expect(sentence).toContain('64.0 KB');
    // The two things people get wrong.
    expect(sentence).toContain('bigger save file is not a newer one');
    expect(sentence).toContain('put down');
  });
});

describe('the transfer panel (§23.11, task 27.8)', () => {
  it('calls an offline device a normal state, not a failure', () => {
    const summary = summariseTransfer({ deviceConnected: false, deviceName: 'muOS-RG40XX' });
    expect(summary.state).toBe('waiting');
    expect(summary.line).toContain('when it next connects');
  });

  it('says the far side has not accepted yet rather than assuming it has', () => {
    const summary = summariseTransfer({
      completion: { completion: 0, needBytes: 0, needItems: 0, remoteState: 'notSharing' },
      deviceConnected: true,
    });
    expect(summary.state).toBe('not-shared');
    expect(summary.line).toContain('accepted on the device itself');
  });

  it('reports in-sync and transferring with a percentage when it has one', () => {
    expect(
      summariseTransfer({
        status: { needBytes: 0, needFiles: 0, globalBytes: 10, localBytes: 10, pullErrors: 0 },
        deviceConnected: true,
      }).state,
    ).toBe('in-sync');

    const busy = summariseTransfer({
      status: { needBytes: 4_096, needFiles: 2, globalBytes: 10, localBytes: 6, pullErrors: 0 },
      completion: { completion: 63.4, needBytes: 4_096, needItems: 2 },
      deviceConnected: true,
    });
    expect(busy.state).toBe('transferring');
    expect(busy.percent).toBe(63);
  });

  it('surfaces pull errors rather than showing a tidy percentage over them', () => {
    const summary = summariseTransfer({
      status: { needBytes: 0, needFiles: 0, globalBytes: 0, localBytes: 0, pullErrors: 3 },
    });
    expect(summary.state).toBe('error');
    expect(summary.line).toContain('3 file errors');
  });
});

describe('the event stream (§23.11, task 27.8)', () => {
  const event = (id: number, over: Partial<SyncthingEvent> = {}): SyncthingEvent => ({
    id,
    type: 'FolderSummary',
    folder: 'rommanager-saves',
    data: {},
    ...over,
  });

  it('advances the cursor and names what changed', () => {
    const reduction = reduceEvents({ since: 10 }, [
      event(11),
      event(12, { type: 'DeviceConnected', device: 'AAA' }),
    ]);
    expect(reduction.cursor).toEqual({ since: 12 });
    expect(reduction.folders).toEqual(['rommanager-saves']);
    expect(reduction.devices).toEqual(['AAA']);
    expect(reduction.needsFullRead).toBe(false);
  });

  it('asks for one full re-read when the daemon dropped events', () => {
    // Rather than patch a number that quietly stopped being true.
    expect(reduceEvents({ since: 10 }, [event(25)]).needsFullRead).toBe(true);
  });

  it('asks for one full re-read when the daemon restarted and renumbered', () => {
    expect(reduceEvents({ since: 900 }, [event(1), event(2)]).needsFullRead).toBe(true);
  });

  it('does not call the first batch a gap', () => {
    expect(reduceEvents({ since: 0 }, [event(4_211)]).needsFullRead).toBe(false);
  });

  it('leaves the cursor alone when nothing happened', () => {
    expect(reduceEvents({ since: 10 }, [])).toEqual({
      cursor: { since: 10 },
      folders: [],
      devices: [],
      needsFullRead: false,
    });
  });
});
