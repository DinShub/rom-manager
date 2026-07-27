import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { NgIcon } from '@ng-icons/core';

import { validateField } from '../../../../core/library/metadata-edit';
import type {
  EditKind,
  EditableField as Field,
  EditableValue,
} from '../../../../core/library/metadata-edit';

/**
 * One metadata field, editable in place (§8.1, tasks 6.1–6.2).
 *
 * The value shows as text until you click it; then it becomes an input with a
 * commit and a cancel, and an inline error if what you typed is not a valid
 * rating, date or players value. All the deciding — what is valid, what an empty
 * value means — is `metadata-edit.ts`, proven there; this component only shows
 * the control and reports a committed value. The parent owns the write.
 */
@Component({
  selector: 'app-editable-field',
  imports: [NgIcon],
  templateUrl: './editable-field.html',
  styleUrl: './editable-field.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'editable-field',
    '[class.editable-field--title]': "variant() === 'title'",
    '[class.editable-field--block]': "variant() === 'block'",
  },
})
export class EditableField {
  /** The gamelist field, which decides how a commit is validated. */
  readonly field = input.required<Field>();
  readonly label = input.required<string>();
  readonly kind = input.required<EditKind>();
  /** The current value as an editable string — the editor's seed. */
  readonly value = input('');
  /** A prettier rendering for the read-only state; falls back to `value`. */
  readonly display = input('');
  /** Shown in place of an empty value; defaults to "Add <label>". */
  readonly placeholder = input('');
  readonly variant = input<'row' | 'block' | 'title'>('row');
  /** No library open, or not the desktop app: the field is read-only. */
  readonly disabled = input(false);

  readonly commit = output<EditableValue>();

  readonly editing = signal(false);
  readonly draft = signal('');
  readonly error = signal<string | undefined>(undefined);

  readonly inputRef = viewChild<ElementRef<HTMLInputElement | HTMLTextAreaElement>>('input');

  readonly shown = computed(() => (this.display() !== '' ? this.display() : this.value()));
  readonly isEmpty = computed(() => this.shown().trim() === '');
  readonly hint = computed(() => this.placeholder() || `Add ${this.label().toLowerCase()}`);

  constructor() {
    // Selecting another game replaces the seed value, which abandons a
    // half-typed edit rather than carrying it onto a different game.
    effect(() => {
      this.value();
      this.editing.set(false);
      this.error.set(undefined);
    });
  }

  start(): void {
    this.startWith(this.value());
  }

  /**
   * Opens the editor seeded with a given draft instead of the current value —
   * how Normalize (§8.6, task 17.4) proposes a cleaned title for the user to
   * eyeball and commit, rather than writing it blind.
   */
  startWith(seed: string): void {
    if (this.disabled() || this.editing()) {
      return;
    }
    this.draft.set(seed);
    this.error.set(undefined);
    this.editing.set(true);
    queueMicrotask(() => {
      const element = this.inputRef()?.nativeElement;
      element?.focus();
      if (element instanceof HTMLInputElement && element.type === 'text') {
        element.select();
      }
    });
  }

  cancel(): void {
    this.editing.set(false);
    this.error.set(undefined);
  }

  save(): void {
    const result = validateField(this.field(), this.draft());
    if (!result.ok) {
      this.error.set(result.error);
      return;
    }
    this.editing.set(false);
    this.error.set(undefined);
    this.commit.emit(result.value);
  }

  onInput(value: string): void {
    this.draft.set(value);
    if (this.error() !== undefined) {
      this.error.set(undefined);
    }
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancel();
      return;
    }
    if (event.key === 'Enter') {
      // In a textarea a bare Enter is a newline; Ctrl/⌘+Enter commits.
      if (this.kind() === 'multiline' && !event.ctrlKey && !event.metaKey) {
        return;
      }
      event.preventDefault();
      this.save();
    }
  }
}
