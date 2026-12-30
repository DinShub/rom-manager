import {
  FORCE_STOP_WAIT_MS,
  GRACEFUL_STOP_TIMEOUT_MS,
  afterCloseRequest,
  countsAsPlayed,
  gracefulCloseRequest,
} from './game-stop';

describe('stopping a running game (§11.5, review 2026-12 H9)', () => {
  describe('gracefulCloseRequest', () => {
    it('asks Windows to close the window — taskkill without /F', () => {
      const request = gracefulCloseRequest(4242, 'win32');
      expect(request).toEqual({ file: 'taskkill', args: ['/PID', '4242'] });
      // /F is TerminateProcess — the SRAM-losing kill this replaces — and /T
      // would ask processes the app never started.
      if (request !== 'sigterm') {
        expect(request.args.map((arg) => arg.toUpperCase())).not.toContain('/F');
        expect(request.args.map((arg) => arg.toUpperCase())).not.toContain('/T');
      }
    });

    it('uses SIGTERM where a signal is already the polite form', () => {
      expect(gracefulCloseRequest(4242, 'linux')).toBe('sigterm');
    });
  });

  describe('afterCloseRequest', () => {
    it('waits for a game that accepted the request', () => {
      expect(afterCloseRequest(true)).toBe('wait');
    });

    it('goes straight to force when the request was refused (no window to close)', () => {
      expect(afterCloseRequest(false)).toBe('force');
    });
  });

  describe('countsAsPlayed', () => {
    it('counts a clean exit', () => {
      expect(countsAsPlayed({ code: 0, stopRequested: false })).toBe(true);
    });

    it('counts a stop the user asked for, even when it had to be forced (exit code null)', () => {
      expect(countsAsPlayed({ code: null, stopRequested: true })).toBe(true);
      expect(countsAsPlayed({ code: 1, stopRequested: true })).toBe(true);
    });

    it('does not count a crash nobody asked for', () => {
      expect(countsAsPlayed({ code: null, stopRequested: false })).toBe(false);
      expect(countsAsPlayed({ code: 3221225477, stopRequested: false })).toBe(false);
    });
  });

  it('gives a game seconds, not minutes, to flush before it is ended', () => {
    expect(GRACEFUL_STOP_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
    expect(GRACEFUL_STOP_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(FORCE_STOP_WAIT_MS).toBeGreaterThan(0);
  });
});
