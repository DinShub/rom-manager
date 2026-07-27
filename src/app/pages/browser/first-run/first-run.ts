import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { NgIcon } from '@ng-icons/core';
import { HlmButtonImports } from '@spartan-ng/helm/button';

import { LibraryService } from '../../../core/library/library.service';

/**
 * The first-run / no-library-open screen (task 10.2).
 *
 * The app opens straight into the browser, so this is what fills it when there
 * is no library yet: the welcome, the one thing the user has to do (point it at
 * the folder that holds their `Roms/`), a plain description of the layout it
 * expects so they know they are choosing the right folder, and — once they have
 * opened one before — their recent libraries to reopen with a click. Choosing a
 * folder runs the same open→scan flow as everywhere else; the browser's three
 * panes replace this the moment a library is open.
 */
@Component({
  selector: 'app-first-run',
  imports: [HlmButtonImports, NgIcon],
  templateUrl: './first-run.html',
  styleUrl: './first-run.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FirstRun {
  readonly #library = inject(LibraryService);

  readonly opening = this.#library.opening;
  readonly recents = this.#library.recentRoots;
  /** True the very first time — no library has ever been opened. */
  readonly firstTime = computed(() => this.recents().length === 0);

  choose(): void {
    void this.#library.chooseRoot();
  }

  open(path: string): void {
    void this.#library.openRoot(path);
  }

  forget(path: string): void {
    void this.#library.forgetRoot(path);
  }
}
