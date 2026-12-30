import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { HlmDialogImports } from '@spartan-ng/helm/dialog';

import { HoldOpenWhile } from './hold-open';

/**
 * Keeping a dialog open while its work runs (review 2026-12, M34/M35), against
 * the real Spartan dialog rather than a stand-in — the bug was in assuming how
 * that dialog behaves, so a fake of it would only repeat the assumption.
 *
 * The trap: brain reads `disableClose` once, when the dialog opens. A dialog
 * whose busy flag goes up *after* that can still be dismissed with Escape, and
 * the component that owns it is left believing it is open — its button then
 * does nothing, because setting `open` to true again is no change at all.
 */
@Component({
  selector: 'hold-open-host',
  imports: [HlmDialogImports, HoldOpenWhile],
  template: `
    <hlm-dialog
      [state]="open() ? 'open' : 'closed'"
      (closed)="closedCount.set(closedCount() + 1)"
      closeOnOutsidePointerEvents
      [disableClose]="busy()"
      [holdOpenWhile]="busy()"
    >
      <hlm-dialog-content *hlmDialogPortal>
        <p>DIALOG_BODY</p>
      </hlm-dialog-content>
    </hlm-dialog>
  `,
})
class HoldOpenHost {
  readonly open = signal(false);
  readonly busy = signal(false);
  readonly closedCount = signal(0);
}

describe('HoldOpenWhile', () => {
  let fixture: ComponentFixture<HoldOpenHost>;
  let host: HoldOpenHost;

  const settle = async (): Promise<void> => {
    fixture.detectChanges();
    await fixture.whenStable();
    // Brain finishes a close after the next render, then after its animations.
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const escape = (): void => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  };
  const bodyShown = (): boolean => document.body.textContent?.includes('DIALOG_BODY') === true;

  beforeEach(async () => {
    fixture = TestBed.createComponent(HoldOpenHost);
    host = fixture.componentInstance;
    await settle();
    host.open.set(true);
    await settle();
    expect(bodyShown()).toBe(true);
  });

  afterEach(async () => {
    host.busy.set(false);
    host.open.set(false);
    await settle();
  });

  it('closes on Escape as usual while nothing is running', async () => {
    escape();
    await settle();

    expect(bodyShown()).toBe(false);
    expect(host.closedCount()).toBe(1);
  });

  it('stays open on Escape while the work it started is running', async () => {
    // The work starts after the dialog opened — the case `disableClose` misses.
    host.busy.set(true);
    await settle();

    escape();
    await settle();

    expect(bodyShown()).toBe(true);
    expect(host.closedCount()).toBe(0);
  });

  it('closes normally again once the work has finished', async () => {
    host.busy.set(true);
    await settle();
    escape();
    await settle();

    host.busy.set(false);
    await settle();
    escape();
    await settle();

    expect(bodyShown()).toBe(false);
    expect(host.closedCount()).toBe(1);
  });
});

/**
 * A dialog opened from inside another — the RetroArch cores dialog lives in
 * Settings. Brain decides whether an outside click is "nested" from the child
 * overlay's position origin, and a dialog has none, so a click on the child's
 * backdrop dismisses *both*. Closing the parent destroys the child with it, and
 * the child's running install with that — so the parent has to be held by the
 * child's work too (M35).
 */
@Component({
  selector: 'nested-hold-host',
  imports: [HlmDialogImports, HoldOpenWhile],
  template: `
    <hlm-dialog
      [state]="outer() ? 'open' : 'closed'"
      closeOnOutsidePointerEvents
      [holdOpenWhile]="holdOuter() && busy()"
    >
      <hlm-dialog-content *hlmDialogPortal>
        <p>OUTER_BODY</p>
        <hlm-dialog
          [state]="inner() ? 'open' : 'closed'"
          closeOnOutsidePointerEvents
          [holdOpenWhile]="busy()"
        >
          <hlm-dialog-content *hlmDialogPortal><p>INNER_BODY</p></hlm-dialog-content>
        </hlm-dialog>
      </hlm-dialog-content>
    </hlm-dialog>
  `,
})
class NestedHoldHost {
  readonly outer = signal(false);
  readonly inner = signal(false);
  readonly busy = signal(false);
  readonly holdOuter = signal(true);
}

describe('HoldOpenWhile, one dialog inside another', () => {
  let fixture: ComponentFixture<NestedHoldHost>;
  let host: NestedHoldHost;

  const settle = async (): Promise<void> => {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const clickTopBackdrop = (): void => {
    const backdrops = document.querySelectorAll('.cdk-overlay-backdrop');
    const top = backdrops[backdrops.length - 1] as HTMLElement;
    top.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    top.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  };
  const shown = (text: string): boolean => document.body.textContent?.includes(text) === true;

  beforeEach(async () => {
    fixture = TestBed.createComponent(NestedHoldHost);
    host = fixture.componentInstance;
    await settle();
    host.outer.set(true);
    await settle();
    host.inner.set(true);
    await settle();
    host.busy.set(true);
    await settle();
  });

  afterEach(async () => {
    host.busy.set(false);
    host.inner.set(false);
    host.outer.set(false);
    await settle();
  });

  it('keeps both open when the inner backdrop is clicked mid-work', async () => {
    clickTopBackdrop();
    await settle();

    expect(shown('OUTER_BODY')).toBe(true);
    expect(shown('INNER_BODY')).toBe(true);
  });

  it('loses the inner dialog with the outer one if only the inner is held', async () => {
    // Pins the brain behaviour the parent's hold exists for; if a brain upgrade
    // stops a child's backdrop dismissing its parent, this fails and the
    // parent's hold can go.
    host.holdOuter.set(false);
    await settle();

    clickTopBackdrop();
    await settle();

    expect(shown('INNER_BODY')).toBe(false);
  });
});
