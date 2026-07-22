import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
} from '@angular/core';

/**
 * A drag handle between two panes (task 5.1).
 *
 * It reports deltas and leaves the arithmetic to the parent, which is the only
 * place that knows each pane's min and max. Pointer capture means a fast drag
 * that leaves the 6-px handle keeps resizing rather than stopping dead — the
 * whole reason to use pointer events over a plain `mousedown`/`mousemove` pair.
 */
@Component({
  selector: 'app-pane-resizer',
  imports: [],
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'pane-resizer',
    role: 'separator',
    'aria-orientation': 'vertical',
    tabindex: '0',
    '[attr.aria-label]': 'label()',
    '(pointerdown)': 'onPointerDown($event)',
    '(keydown)': 'onKeydown($event)',
    '(dblclick)': 'reset.emit()',
  },
})
export class PaneResizer {
  readonly #element = inject(ElementRef<HTMLElement>);
  readonly #destroyRef = inject(DestroyRef);

  readonly label = input('Resize pane');
  /** +1 when dragging right grows the pane, −1 when it shrinks it. */
  readonly direction = input<1 | -1>(1);
  readonly keyboardStep = input(24);

  /** Pixels moved since the last event, already signed by `direction`. */
  readonly resize = output<number>();
  readonly reset = output<void>();

  #lastX = 0;

  onPointerDown(event: PointerEvent): void {
    event.preventDefault();
    this.#lastX = event.clientX;
    const element = this.#element.nativeElement;
    element.setPointerCapture(event.pointerId);
    element.classList.add('pane-resizer--active');

    const move = (moveEvent: PointerEvent): void => {
      const delta = moveEvent.clientX - this.#lastX;
      this.#lastX = moveEvent.clientX;
      if (delta !== 0) {
        this.resize.emit(delta * this.direction());
      }
    };
    const end = (): void => {
      element.classList.remove('pane-resizer--active');
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', end);
      element.removeEventListener('pointercancel', end);
    };

    element.addEventListener('pointermove', move);
    element.addEventListener('pointerup', end);
    element.addEventListener('pointercancel', end);
    this.#destroyRef.onDestroy(end);
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const step = event.key === 'ArrowRight' ? this.keyboardStep() : -this.keyboardStep();
      this.resize.emit(step * this.direction());
    }
  }
}
