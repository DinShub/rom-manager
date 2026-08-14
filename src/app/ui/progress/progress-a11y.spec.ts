import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HlmProgressImports } from '@spartan-ng/helm/progress';

/**
 * What a progress bar tells a screen reader.
 *
 * The 2026-08 review filed this as missing — "`<hlm-progress>` carries no
 * `aria-valuenow`" — and the answer turned out to be that it does, via the
 * `BrnProgress` host directive, whenever the value is known. What it correctly
 * does *not* do is claim a value while the run is indeterminate.
 *
 * Kept because the app renders these through a helm wrapper it vendors itself
 * (§19), so a future edit to `HlmProgress`'s `hostDirectives` could drop the
 * ARIA without anything else noticing.
 */
@Component({
  imports: [HlmProgressImports],
  template: `
    <hlm-progress [value]="value">
      <hlm-progress-indicator />
    </hlm-progress>
  `,
})
class ProgressHost {
  value: number | null = 42;
}

describe('hlm-progress accessibility', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [ProgressHost] }).compileComponents();
  });

  it('is a progressbar with its value, when the value is known', () => {
    const fixture = TestBed.createComponent(ProgressHost);
    fixture.detectChanges();

    const bar = (fixture.nativeElement as HTMLElement).querySelector('hlm-progress');
    expect(bar?.getAttribute('role')).toBe('progressbar');
    expect(bar?.getAttribute('aria-valuenow')).toBe('42');
    expect(bar?.getAttribute('aria-valuemin')).toBe('0');
    expect(bar?.getAttribute('aria-valuemax')).toBe('100');
  });

  it('claims no value while the run is indeterminate', () => {
    // Every dialog passes `null` until the task reports a percentage; a bar
    // that announced "0%" then would be reporting a number nobody measured.
    const fixture = TestBed.createComponent(ProgressHost);
    fixture.componentInstance.value = null;
    fixture.detectChanges();

    const bar = (fixture.nativeElement as HTMLElement).querySelector('hlm-progress');
    expect(bar?.getAttribute('role')).toBe('progressbar');
    expect(bar?.getAttribute('aria-valuenow')).toBeNull();
  });
});
