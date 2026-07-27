import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIcons } from '@ng-icons/core';
import { App } from './app';
import { appIcons } from './core/ui/icons';
import { routes } from './app.routes';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter(routes), provideIcons(appIcons)],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('renders the Spartan shell (Sonner toaster + confirm host) instead of PrimeNG', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    // The migrated shell: Sonner toaster + the imperative confirm host + the router
    // outlet. No PrimeNG toast/confirmdialog elements survive the migration.
    expect(host.querySelector('hlm-toaster')).toBeTruthy();
    expect(host.querySelector('app-confirm-host')).toBeTruthy();
    expect(host.querySelector('p-toast')).toBeNull();
    expect(host.querySelector('p-confirmdialog')).toBeNull();
  });
});
