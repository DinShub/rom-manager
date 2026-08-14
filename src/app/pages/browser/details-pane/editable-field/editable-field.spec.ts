import { TestBed } from '@angular/core/testing';
import { provideIcons } from '@ng-icons/core';

import { EditableField } from './editable-field';
import { appIcons } from '../../../../core/ui/icons';

/**
 * The one behaviour here that can corrupt data.
 *
 * The editor is per-field, but the *game* it belongs to changes underneath it
 * when the user clicks another row in the grid. If a half-typed draft survives
 * that, the next commit writes it to a game the user never meant to touch —
 * and the case that actually happens is the one the old guard missed: two games
 * whose field holds the same text, so `value` never changed.
 */
describe('EditableField — abandoning an edit when the game changes', () => {
  function make(owner: string, value: string) {
    const fixture = TestBed.createComponent(EditableField);
    fixture.componentRef.setInput('field', 'name');
    fixture.componentRef.setInput('label', 'Name');
    fixture.componentRef.setInput('kind', 'text');
    fixture.componentRef.setInput('owner', owner);
    fixture.componentRef.setInput('value', value);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [EditableField],
      providers: [provideIcons(appIcons)],
    }).compileComponents();
  });

  it('drops a half-typed draft when the selected game changes', () => {
    const fixture = make('gba/golden-sun', 'Golden Sun');
    const field = fixture.componentInstance;

    field.start();
    field.onInput('Golden Su');
    fixture.detectChanges();
    expect(field.editing()).toBe(true);

    fixture.componentRef.setInput('owner', 'gba/advance-wars');
    fixture.componentRef.setInput('value', 'Advance Wars');
    fixture.detectChanges();

    expect(field.editing()).toBe(false);
    expect(field.draft()).toBe('');
  });

  it('drops it even when the two games share the same value', () => {
    // The case the old guard missed entirely: it watched `value`, and two
    // unrated games — or two with no description — do not change it.
    const fixture = make('gba/one', '');
    const field = fixture.componentInstance;

    field.start();
    field.onInput('half a sentence');
    fixture.detectChanges();

    fixture.componentRef.setInput('owner', 'gba/two');
    fixture.detectChanges();

    expect(field.editing()).toBe(false);
    expect(field.draft()).toBe('');
  });

  it('reopens seeded from the new game, not from what was typed for the old one', () => {
    const fixture = make('gba/one', 'One');
    const field = fixture.componentInstance;

    field.start();
    field.onInput('typed over One');
    fixture.componentRef.setInput('owner', 'gba/two');
    fixture.componentRef.setInput('value', 'Two');
    fixture.detectChanges();

    field.start();
    expect(field.draft()).toBe('Two');
  });

  it('leaves an edit alone while the same game stays selected', () => {
    // The guard must not be so eager that it closes the editor on any render.
    const fixture = make('gba/one', 'One');
    const field = fixture.componentInstance;

    field.start();
    field.onInput('One and a half');
    fixture.detectChanges();

    expect(field.editing()).toBe(true);
    expect(field.draft()).toBe('One and a half');
  });
});
