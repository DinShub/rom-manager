import { Component, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TestBed } from '@angular/core/testing';
import { HlmSelectImports } from '@spartan-ng/helm/select';

/**
 * Regression guard: a Spartan `<hlm-select>` only shows its options through the
 * CDK overlay, and its `<hlm-select-content>` MUST be wrapped in the structural
 * `*hlmSelectPortal` so the options are captured as a template instead of
 * rendered inline. Without it, every select renders its list open, always
 * (the options sit in the component's own view). This asserts the closed state
 * keeps them out of the inline view.
 */
@Component({
  selector: 'select-overlay-host',
  imports: [FormsModule, HlmSelectImports],
  template: `
    <hlm-select [ngModel]="value()" (ngModelChange)="value.set($event)" aria-label="fruit">
      <hlm-select-trigger class="w-full">
        <hlm-select-value placeholder="Pick" />
      </hlm-select-trigger>
      <hlm-select-content *hlmSelectPortal>
        <hlm-select-item value="a">FIRST_OPTION</hlm-select-item>
        <hlm-select-item value="b">SECOND_OPTION</hlm-select-item>
      </hlm-select-content>
    </hlm-select>
  `,
})
class SelectOverlayHost {
  readonly value = signal<string | null>(null);
}

describe('hlm-select overlay', () => {
  it('does not render its options inline while closed', () => {
    const fixture = TestBed.createComponent(SelectOverlayHost);
    fixture.detectChanges();
    const inlineView = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(inlineView).not.toContain('FIRST_OPTION');
    expect(document.querySelector('hlm-select-content')).toBeNull();
  });
});
