import {
  CLOSE_REQUEST_TIMEOUT_MS,
  FORCE_STOP_WAIT_MS,
  GRACEFUL_STOP_TIMEOUT_MS,
} from '../launch/game-stop';
import {
  EMULATOR_CLOSE_TIMEOUT_MS,
  QuitGate,
  quitConfirmation,
  settleWithin,
  waitUntil,
} from './shutdown';

/**
 * Closing the window used to kill emulators and cancel tasks with no question
 * and no waiting (H9). These pin the two decisions `main.ts` now wires up: when
 * to ask, and how a quit waits without being able to wedge.
 */
describe('shutting down while work is running (H9)', () => {
  describe('quitConfirmation', () => {
    it('lets the window close without a word when nothing is running', () => {
      expect(quitConfirmation({ tasks: [], games: [] })).toBeUndefined();
      expect(quitConfirmation({ tasks: ['  '], games: [''] })).toBeUndefined();
    });

    it('names the running game and says what quitting costs', () => {
      const prompt = quitConfirmation({ tasks: [], games: ['Super Metroid (USA)'] });

      expect(prompt?.message).toBe('Super Metroid (USA) is still running — quit anyway?');
      expect(prompt?.detail).toContain('• Super Metroid (USA)');
      expect(prompt?.detail).toMatch(/closes the emulator/);
      expect(prompt?.detail).toMatch(/not saved/);
    });

    it('names the running task', () => {
      const prompt = quitConfirmation({ tasks: ['Scraping'], games: [] });

      expect(prompt?.message).toBe('Scraping is still running — quit anyway?');
      expect(prompt?.detail).toContain('• Scraping');
      expect(prompt?.detail).toMatch(/cancelled/);
      expect(prompt?.detail).not.toMatch(/emulator/);
    });

    it('counts a mix, and lists every name up to a limit', () => {
      const prompt = quitConfirmation({
        tasks: ['Scraping', 'Importing games'],
        games: ['A', 'B', 'C', 'D', 'E'],
      });

      expect(prompt?.message).toBe('5 games and 2 tasks are still running — quit anyway?');
      expect(prompt?.detail).toContain('• E');
      expect(prompt?.detail).not.toContain('• Scraping');
      expect(prompt?.detail).toContain('• and 2 more');
    });

    it('defaults to Cancel, so a stray Enter or Esc quits nothing', () => {
      const prompt = quitConfirmation({ tasks: ['Exporting'], games: [] });

      expect(prompt?.buttons).toEqual(['Quit anyway', 'Cancel']);
      expect(prompt?.defaultId).toBe(1);
      expect(prompt?.cancelId).toBe(1);
    });
  });

  describe('QuitGate', () => {
    it('holds the first quit to drain, holds repeats, then lets one through', () => {
      const gate = new QuitGate();
      expect(gate.quitting).toBe(false);

      expect(gate.beforeQuit()).toBe('drain');
      expect(gate.quitting).toBe(true);
      // A second `app.quit()` while the work runs must neither restart the work
      // nor let the process exit under it.
      expect(gate.beforeQuit()).toBe('wait');
      expect(gate.beforeQuit()).toBe('wait');

      gate.drained();
      expect(gate.beforeQuit()).toBe('proceed');
      expect(gate.beforeQuit()).toBe('proceed');
    });
  });

  describe('waitUntil', () => {
    it('returns as soon as the condition holds', async () => {
      let polls = 0;
      const held = await waitUntil(() => ++polls >= 3, { timeoutMs: 1_000, intervalMs: 1 });

      expect(held).toBe(true);
      expect(polls).toBe(3);
    });

    it('gives up at the ceiling rather than waiting forever', async () => {
      const started = Date.now();
      const held = await waitUntil(() => false, { timeoutMs: 30, intervalMs: 5 });

      expect(held).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });

  describe('settleWithin', () => {
    it('waits for asynchronous work', async () => {
      let done = false;
      const outcome = await settleWithin(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        done = true;
      }, 1_000);

      expect(outcome).toBe('settled');
      expect(done).toBe(true);
    });

    it('accepts work that is still synchronous', async () => {
      // `LaunchStore.terminateAll()` is sync today and becomes async; the quit
      // path has to be right on both sides of that change.
      expect(await settleWithin(() => undefined, 1_000)).toBe('settled');
    });

    it('turns a throw or a rejection into an outcome, never an exception', async () => {
      expect(
        await settleWithin(() => {
          throw new Error('boom');
        }, 1_000),
      ).toBe('failed');
      expect(await settleWithin(() => Promise.reject(new Error('boom')), 1_000)).toBe('failed');
    });

    it('leaves an emulator time for the polite close and the forced one', () => {
      expect(EMULATOR_CLOSE_TIMEOUT_MS).toBeGreaterThan(
        CLOSE_REQUEST_TIMEOUT_MS + GRACEFUL_STOP_TIMEOUT_MS + FORCE_STOP_WAIT_MS,
      );
    });

    it('stops waiting at the ceiling', async () => {
      expect(await settleWithin(() => new Promise(() => undefined), 10)).toBe('timed-out');
    });
  });
});
