import { RendererRecovery } from './renderer-recovery';

/** A dead renderer used to be logged and left as a blank window. */
describe('RendererRecovery', () => {
  it('reloads a renderer that crashed, was killed or ran out of memory', () => {
    const recovery = new RendererRecovery();
    expect(recovery.onGone('crashed', 0)).toBe('reload');
    expect(recovery.onGone('killed', 70_000)).toBe('reload');
    expect(recovery.onGone('oom', 140_000)).toBe('reload');
  });

  it('leaves a clean exit alone — that is a window closing, not a crash', () => {
    const recovery = new RendererRecovery();
    expect(recovery.onGone('clean-exit', 0)).toBe('ignore');
  });

  it('stops reloading a renderer that keeps dying, instead of looping', () => {
    const recovery = new RendererRecovery(3, 60_000);
    expect(recovery.onGone('crashed', 0)).toBe('reload');
    expect(recovery.onGone('crashed', 1_000)).toBe('reload');
    expect(recovery.onGone('crashed', 2_000)).toBe('reload');
    expect(recovery.onGone('crashed', 3_000)).toBe('give-up');
  });

  it('stays given up, so the page that says so cannot start it over', () => {
    const recovery = new RendererRecovery(1, 60_000);
    recovery.onGone('crashed', 0);
    expect(recovery.onGone('crashed', 1)).toBe('give-up');
    expect(recovery.onGone('crashed', 2)).toBe('ignore');
    expect(recovery.onGone('crashed', 999_999)).toBe('ignore');
  });

  it('forgives old crashes once they fall out of the window', () => {
    const recovery = new RendererRecovery(3, 60_000);
    for (const at of [0, 1_000, 2_000]) {
      recovery.onGone('crashed', at);
    }
    expect(recovery.onGone('crashed', 61_000)).toBe('reload');
  });

  it('does not count a clean exit against the budget', () => {
    const recovery = new RendererRecovery(1, 60_000);
    recovery.onGone('clean-exit', 0);
    expect(recovery.onGone('crashed', 1)).toBe('reload');
  });
});
