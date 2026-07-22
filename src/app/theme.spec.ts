import { TestBed } from '@angular/core/testing';
import { providePrimeNG } from 'primeng/config';
import { ButtonModule } from 'primeng/button';
import { Component } from '@angular/core';
import { AppPreset } from './theme';

@Component({ imports: [ButtonModule], template: `<p-button label="x" />` })
class Host {}

describe('theme', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [Host],
      providers: [
        providePrimeNG({
          theme: {
            preset: AppPreset,
            options: { darkModeSelector: '.app-dark' },
          },
        }),
      ],
    }).compileComponents();
    TestBed.createComponent(Host).detectChanges();
  });

  const injectedCss = () =>
    Array.from(document.head.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n');

  it('emits dark-mode tokens scoped to .app-dark', () => {
    expect(injectedCss()).toContain('.app-dark');
  });

  it('uses the purple primary palette', () => {
    expect(injectedCss()).toContain('#a855f7');
  });
});
