import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: 'library',
    title: 'ROM Manager',
    loadComponent: () => import('./pages/browser/browser'),
  },
  { path: '', pathMatch: 'full', redirectTo: 'library' },
  { path: '**', redirectTo: 'library' },
];
