import { ROM_PLACEHOLDER } from './launch-settings';

/**
 * Building the launch command line (§11.5, task 13.6).
 *
 * Pure and Node-free: it produces the **argument array** a spawn passes to a
 * child process, so quoting is a non-issue — each element is one argument, and a
 * ROM path with spaces or an `&` never has to be escaped for a shell (there is no
 * shell). The two forms are RetroArch's fixed `-L <core> --appendconfig <cfg>
 * <rom>` and a custom emulator's `%ROM%` template, and both are unit-tested for
 * the path edge cases that would otherwise bite only at spawn time.
 */

export interface RetroArchArgsInput {
  /** Absolute path of the libretro core `.dll`. */
  readonly corePath: string;
  /** Absolute path of the ROM to run. */
  readonly romPath: string;
  /** The `--appendconfig` override the app owns (§11.4); omitted to pass none. */
  readonly appendConfigPath?: string;
  /** Appended verbatim after the built options, before the ROM. */
  readonly extraArgs?: readonly string[];
}

/**
 * RetroArch's arguments (task 13.6), the part after `retroarch.exe`:
 * `-L <core> [--appendconfig <cfg>] [extraArgs…] <rom>`. The ROM is last, the
 * positional RetroArch treats as the content to load; extra args sit among the
 * options where flags like `--fullscreen` belong.
 */
export function buildRetroArchArgs(input: RetroArchArgsInput): string[] {
  return [
    '-L',
    input.corePath,
    ...(input.appendConfigPath === undefined
      ? []
      : ['--appendconfig', input.appendConfigPath]),
    ...(input.extraArgs ?? []),
    input.romPath,
  ];
}

export interface CustomArgsInput {
  /** The user's template, e.g. `-g %ROM% --fullscreen` (§11.1). */
  readonly argsTemplate: string;
  /** Absolute path of the ROM, substituted for `%ROM%`. */
  readonly romPath: string;
  /** Appended verbatim after the template's arguments. */
  readonly extraArgs?: readonly string[];
}

/**
 * A custom emulator's arguments (task 13.6): the template tokenised into
 * arguments with every `%ROM%` replaced by the ROM path. A template that names
 * no `%ROM%` still gets the ROM, appended last — better than launching the
 * emulator with no game than to silently drop it.
 */
export function buildCustomArgs(input: CustomArgsInput): string[] {
  const tokens = tokenizeTemplate(input.argsTemplate);
  const substituted = tokens.map((token) => substituteRom(token, input.romPath));
  if (!tokens.some(hasRomPlaceholder)) {
    substituted.push(input.romPath);
  }
  return [...substituted, ...(input.extraArgs ?? [])];
}

/** True when a string contains the `%ROM%` token. */
export function hasRomPlaceholder(value: string): boolean {
  return value.includes(ROM_PLACEHOLDER);
}

/** Replaces every `%ROM%` in one token with the ROM path. */
export function substituteRom(token: string, romPath: string): string {
  return token.split(ROM_PLACEHOLDER).join(romPath);
}

/**
 * Splits an argument template into argv tokens, honouring `"…"` and `'…'`
 * quoting so a path with spaces stays one argument. Quotes group; whitespace
 * outside quotes separates. An explicit empty quoted string (`""`) is a real,
 * empty argument.
 */
export function tokenizeTemplate(template: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;

  for (const char of template) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true; // even `""` is an argument
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += char;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}
