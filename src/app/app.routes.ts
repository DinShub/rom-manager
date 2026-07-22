import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: 'library',
    title: 'ROM Manager',
    loadComponent: () => import('./pages/browser/browser'),
  },
  {
    path: 'welcome',
    title: 'Welcome · ROM Manager',
    loadComponent: () => import('./pages/welcome/welcome'),
  },
  { path: '', pathMatch: 'full', redirectTo: 'library' },
  { path: '**', redirectTo: 'library' },
];
