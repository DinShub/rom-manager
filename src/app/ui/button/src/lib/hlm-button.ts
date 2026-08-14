import { Directive, input, signal } from '@angular/core';
import { BrnButton } from '@spartan-ng/brain/button';
import { classes } from '@spartan-ng/helm/utils';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ClassValue } from 'clsx';
import { injectBrnButtonConfig } from './hlm-button.token';

export const buttonVariants = cva(
  // The focus ring is `ring-ring` at full strength and 2px, not `ring-ring/50`
  // at 1px. With `--ring` previously equal to `--primary`, a half-alpha 1px ring
  // on a primary button measured 1.00:1 against the button it was drawn on —
  // WCAG 2.2 SC 2.4.11 asks for 3:1 and 2px. `--ring` is now a distinct colour
  // (see styles.scss); this is the other half of that fix, and it applies to
  // every button because the variants below only override the ring's *colour*.
  "focus-visible:border-ring focus-visible:ring-ring data-[matches-spartan-invalid=true]:ring-destructive/20 dark:data-[matches-spartan-invalid=true]:ring-destructive/40 data-[matches-spartan-invalid=true]:border-destructive dark:data-[matches-spartan-invalid=true]:border-destructive/50 rounded-none border border-transparent bg-clip-padding text-xs font-medium focus-visible:ring-2 active:not-aria-[haspopup]:translate-y-px data-[matches-spartan-invalid=true]:ring-1 [&_ng-icon:not([class*='text-'])]:text-[length:--spacing(4)] group/button inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-all outline-none select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_ng-icon]:pointer-events-none [&_ng-icon]:shrink-0",
  {
    variants: {
      variant: {
        // The hero action. Brand magenta that lights up like an arcade button
        // on hover (CRT-bloom glow via .arcade-glow-primary) and dips on press
        // (active:translate-y-px, from the base classes above).
        default:
          'bg-primary text-primary-foreground hover:brightness-110 arcade-glow-primary [a]:hover:bg-primary/90',
        outline:
          'border-border bg-background hover:bg-muted hover:text-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50 aria-expanded:bg-muted aria-expanded:text-foreground',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
        ghost:
          'hover:bg-muted hover:text-foreground dark:hover:bg-muted/50 aria-expanded:bg-muted aria-expanded:text-foreground',
        destructive:
          'bg-destructive/10 hover:bg-destructive/20 arcade-glow-danger focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/20 text-destructive focus-visible:border-destructive/40 dark:hover:bg-destructive/30',
        link: 'text-primary underline-offset-4 hover:underline',
        // Solid "arcade cabinet" action buttons — a lit neon fill (phosphor
        // green / marquee amber / electric cyan) with near-black ink and a
        // matching bloom on hover. These give the button set the same semantic
        // vocabulary the badge already had (success/warn/info, spec §5.10) but
        // treated as pressable actions, not status labels.
        success:
          'bg-green-400 text-zinc-950 font-semibold hover:brightness-110 arcade-glow-success focus-visible:ring-green-400/60',
        warn: 'bg-amber-400 text-zinc-950 font-semibold hover:brightness-110 arcade-glow-warn focus-visible:ring-amber-400/60',
        info: 'bg-cyan-400 text-zinc-950 font-semibold hover:brightness-110 arcade-glow-info focus-visible:ring-cyan-400/60',
        // Tinted "neon chip" accents — a lit outline (coloured border + soft
        // fill + coloured text, so the icon inherits the accent) that brightens
        // and blooms on hover. These colour the otherwise-grey toolbar and flag
        // buttons without the weight of a solid fill; the colour is decorative /
        // functional-grouping (scan=cyan, add=green, attention=amber, brand=magenta).
        'accent-cyan':
          'border-cyan-500/35 bg-cyan-500/12 text-cyan-300 hover:bg-cyan-500/22 hover:text-cyan-200 hover:border-cyan-400/50 accent-glow-cyan',
        'accent-green':
          'border-green-500/35 bg-green-500/12 text-green-300 hover:bg-green-500/22 hover:text-green-200 hover:border-green-400/50 accent-glow-green',
        'accent-amber':
          'border-amber-500/35 bg-amber-500/12 text-amber-300 hover:bg-amber-500/22 hover:text-amber-200 hover:border-amber-400/50 accent-glow-amber',
        'accent-magenta':
          'border-fuchsia-500/40 bg-fuchsia-500/12 text-fuchsia-300 hover:bg-fuchsia-500/22 hover:text-fuchsia-200 hover:border-fuchsia-400/50 accent-glow-magenta',
      },
      size: {
        default:
          'h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pe-2 has-data-[icon=inline-start]:ps-2',
        xs: "h-6 gap-1 rounded-none px-2 text-xs has-data-[icon=inline-end]:pe-1.5 has-data-[icon=inline-start]:ps-1.5 [&_ng-icon:not([class*='text-'])]:text-[length:--spacing(3)]",
        sm: "h-7 gap-1 rounded-none px-2.5 has-data-[icon=inline-end]:pe-1.5 has-data-[icon=inline-start]:ps-1.5 [&_ng-icon:not([class*='text-'])]:text-[length:--spacing(3.5)]",
        lg: 'h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pe-3 has-data-[icon=inline-start]:ps-3',
        icon: 'size-8',
        'icon-xs':
          "size-6 rounded-none [&_ng-icon:not([class*='text-'])]:text-[length:--spacing(3)]",
        'icon-sm': 'size-7 rounded-none',
        'icon-lg': 'size-9',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export type ButtonVariants = VariantProps<typeof buttonVariants>;

@Directive({
  selector: 'button[hlmBtn], a[hlmBtn]',
  exportAs: 'hlmBtn',
  hostDirectives: [{ directive: BrnButton, inputs: ['disabled'] }],
  host: { 'data-slot': 'button' },
})
export class HlmButton {
  private readonly _config = injectBrnButtonConfig();

  private readonly _additionalClasses = signal<ClassValue>('');

  public readonly variant = input<ButtonVariants['variant']>(this._config.variant);

  public readonly size = input<ButtonVariants['size']>(this._config.size);

  constructor() {
    classes(() => [
      buttonVariants({ variant: this.variant(), size: this.size() }),
      this._additionalClasses(),
    ]);
  }

  setClass(classes: string): void {
    this._additionalClasses.set(classes);
  }
}
