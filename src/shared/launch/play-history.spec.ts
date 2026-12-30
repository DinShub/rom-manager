import {
  PLAY_SESSION_MIN_MS,
  corruptPlayHistoryName,
  describeHistory,
  emptyPlayHistory,
  formatDuration,
  isoWeekOf,
  normalisePlayHistory,
  playHistoryRecovery,
  pruneHistory,
  recordSession,
  sessionsFor,
  totalsByGame,
  totalsBySystem,
  totalsByWeek,
} from './play-history';
import type { PlayHistory, PlaySession } from './play-history';

describe('session history (§22.8, task 25.4)', () => {
  const session = (extra: Partial<PlaySession> = {}): PlaySession => ({
    rootPath: 'D:\\Emulators Stuff',
    system: 'gba',
    romPath: 'D:\\Emulators Stuff\\Roms\\gba\\Golden Sun.gba',
    basename: 'Golden Sun',
    startedAt: '2026-07-31T18:00:00.000Z',
    durationMs: 45 * 60_000,
    ...extra,
  });

  describe('recording', () => {
    it('appends a finished session', () => {
      const history = recordSession(emptyPlayHistory(), session());
      expect(history.sessions).toHaveLength(1);
      expect(history.sessions[0]?.basename).toBe('Golden Sun');
    });

    it('ignores a session too short to be one', () => {
      // A launch that failed to open is not a play session, and a history full
      // of three-second rows hides the real ones.
      const before = emptyPlayHistory();
      expect(recordSession(before, session({ durationMs: 1_000 }))).toBe(before);
      expect(recordSession(before, session({ durationMs: PLAY_SESSION_MIN_MS - 1 }))).toBe(before);
      expect(
        recordSession(before, session({ durationMs: PLAY_SESSION_MIN_MS })).sessions,
      ).toHaveLength(1);
    });

    it('ignores a malformed session rather than storing junk', () => {
      const before = emptyPlayHistory();
      expect(recordSession(before, session({ startedAt: 'yesterday' }))).toBe(before);
      expect(recordSession(before, session({ durationMs: Number.NaN }))).toBe(before);
      expect(recordSession(before, session({ romPath: '   ' }))).toBe(before);
    });

    it('prunes the oldest rows past the bound', () => {
      let history = emptyPlayHistory();
      for (let index = 0; index < 10; index += 1) {
        history = recordSession(history, session({ basename: `Game ${index}` }), { maxRows: 4 });
      }
      expect(history.sessions).toHaveLength(4);
      expect(history.sessions.map((entry) => entry.basename)).toEqual([
        'Game 6',
        'Game 7',
        'Game 8',
        'Game 9',
      ]);
    });

    it('prunes an over-long history in place', () => {
      const history: PlayHistory = {
        version: 1,
        sessions: [
          session({ basename: 'A' }),
          session({ basename: 'B' }),
          session({ basename: 'C' }),
        ],
      };
      expect(pruneHistory(history, 2).sessions.map((entry) => entry.basename)).toEqual(['B', 'C']);
      expect(pruneHistory(history, 5)).toBe(history);
      expect(pruneHistory(history, 0).sessions).toEqual([]);
    });
  });

  describe('reading a file that has been through something', () => {
    it('degrades to what survives, never throwing', () => {
      expect(normalisePlayHistory(undefined)).toEqual({ version: 1, sessions: [] });
      expect(normalisePlayHistory('nonsense')).toEqual({ version: 1, sessions: [] });
      expect(normalisePlayHistory({ sessions: 'no' })).toEqual({ version: 1, sessions: [] });
      const mixed = normalisePlayHistory({
        sessions: [session(), { rootPath: 'x' }, null, session({ basename: 'Second' })],
      });
      expect(mixed.sessions.map((entry) => entry.basename)).toEqual(['Golden Sun', 'Second']);
    });
  });

  describe('aggregations', () => {
    const sessions: readonly PlaySession[] = [
      session({ durationMs: 30 * 60_000, startedAt: '2026-07-27T10:00:00.000Z' }),
      session({ durationMs: 20 * 60_000, startedAt: '2026-07-31T10:00:00.000Z' }),
      session({
        system: 'snes',
        romPath: 'D:\\Emulators Stuff\\Roms\\snes\\Chrono Trigger.sfc',
        basename: 'Chrono Trigger',
        durationMs: 90 * 60_000,
        startedAt: '2026-07-30T10:00:00.000Z',
      }),
    ];

    it('totals per game, longest first', () => {
      const totals = totalsByGame(sessions);
      expect(totals.map((entry) => entry.label)).toEqual(['Chrono Trigger', 'Golden Sun']);
      expect(totals[1]?.sessions).toBe(2);
      expect(totals[1]?.totalMs).toBe(50 * 60_000);
      expect(totals[1]?.lastPlayedAt).toBe('2026-07-31T10:00:00.000Z');
    });

    it('totals per system', () => {
      expect(totalsBySystem(sessions).map((entry) => `${entry.key}:${entry.sessions}`)).toEqual([
        'snes:1',
        'gba:2',
      ]);
    });

    it('totals per ISO week', () => {
      // 2026-07-27 is a Monday, so all three fall in the same ISO week.
      expect(isoWeekOf('2026-07-27T10:00:00.000Z')).toBe('2026-W31');
      expect(isoWeekOf('2026-07-26T10:00:00.000Z')).toBe('2026-W30');
      expect(isoWeekOf('nonsense')).toBe('');
      const weeks = totalsByWeek(sessions);
      expect(weeks).toHaveLength(1);
      expect(weeks[0]?.key).toBe('2026-W31');
      expect(weeks[0]?.totalMs).toBe(140 * 60_000);
    });

    it('scopes sessions to one library, newest first', () => {
      const history: PlayHistory = {
        version: 1,
        sessions: [...sessions, session({ rootPath: 'E:\\Other', basename: 'Elsewhere' })],
      };
      const mine = sessionsFor(history, 'd:\\emulators stuff');
      expect(mine).toHaveLength(3);
      expect(mine[0]?.startedAt).toBe('2026-07-31T10:00:00.000Z');
      expect(sessionsFor(history, 'E:\\Other').map((entry) => entry.basename)).toEqual([
        'Elsewhere',
      ]);
    });
  });

  describe('presentation', () => {
    it('says a duration the way a person would', () => {
      expect(formatDuration(45_000)).toBe('45s');
      expect(formatDuration(12 * 60_000)).toBe('12m');
      expect(formatDuration(60 * 60_000)).toBe('1h');
      expect(formatDuration(84 * 60_000)).toBe('1h 24m');
      expect(formatDuration(0)).toBe('0s');
      expect(formatDuration(-5)).toBe('0s');
    });

    it('summarises a history in one line', () => {
      expect(describeHistory([])).toBe('No play sessions recorded yet.');
      const line = describeHistory([session(), session({ basename: 'Other', romPath: 'x' })]);
      expect(line).toContain('2 sessions');
      expect(line).toContain('2 games');
    });
  });

  describe('a file that could not be loaded is never overwritten blind (review 2026-12)', () => {
    it('starts empty only when there is no file yet', () => {
      expect(playHistoryRecovery({ code: 'ENOENT' })).toBe('start-empty');
    });

    it('refuses to write over a file it merely failed to read', () => {
      // A locked, permission-denied or briefly busy file may be perfectly good.
      for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EISDIR', 'EMFILE']) {
        expect(playHistoryRecovery({ code }), code).toBe('refuse');
      }
      expect(playHistoryRecovery({})).toBe('refuse');
    });

    it('sets a file that is not JSON aside before starting a new one', () => {
      expect(playHistoryRecovery({ unparsable: true })).toBe('set-aside');
    });

    it('names the set-aside copy by time, without characters Windows refuses', () => {
      const name = corruptPlayHistoryName(
        'play-history.json',
        new Date('2026-12-03T20:30:05.123Z'),
      );
      expect(name).toBe('play-history.json.corrupt-2026-12-03T20-30-05-123Z');
      expect(name).not.toMatch(/[:<>"|?*]/);
    });
  });
});
