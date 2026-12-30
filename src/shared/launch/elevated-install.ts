/**
 * Installing cores into a read-only RetroArch, as administrator (§22.3, task 23.4).
 *
 * §21.2's write probe turns a `C:\Program Files\…` install into a warning that
 * steers to the managed copy. This is the second option: **install the cores as
 * administrator**, with the elevation kept as small as it can be.
 *
 * Cores download **unelevated** into the app's own temp folder exactly as they do
 * now; only the final move is elevated, and only once for the whole batch — one
 * UAC prompt for "5 downloads", not five. Everything here is the pure half: which
 * files may move where, and the script that moves them. The spawn lives in
 * `electron/launch/elevated-move.ts`, and it decides nothing.
 *
 * The §21.4 guarantees are unchanged, and they are the reason this is safe to
 * offer at all: only the install's own cores folder, only the chosen cores,
 * **never over an existing `.dll`** without an explicit *Replace*, and
 * `retroarch.cfg`, playlists and saves still never touched. Elevation widens
 * *where* the app may write, never *what*.
 */

/** One staged core waiting to be moved into place. */
export interface StagedCore {
  readonly core: string;
  /** Where the unelevated download put it — inside the app's own folder. */
  readonly stagedPath: string;
  /** SHA-256 of that file, so the elevated half installs these bytes or nothing. */
  readonly sha256: string;
  /** Its destination file name; the folder comes from the plan. */
  readonly fileName: string;
  /** Whether a file of that name is already in the install. */
  readonly present: boolean;
  /** An explicit per-row *Replace* (§21.4) — the only way over an existing dll. */
  readonly replace?: boolean;
}

export interface ElevatedMove {
  readonly core: string;
  readonly from: string;
  readonly to: string;
  readonly sha256: string;
}

export type ElevatedSkipReason = 'already-installed' | 'outside-cores-folder';

export interface ElevatedInstallPlan {
  readonly coresDir: string;
  readonly moves: readonly ElevatedMove[];
  readonly skipped: readonly { core: string; reason: ElevatedSkipReason }[];
}

/**
 * What an elevated batch would move, and what it deliberately would not.
 *
 * The two refusals are the whole safety story: a core already in the install is
 * left alone unless *Replace* was ticked, and a destination that is not directly
 * inside the cores folder is dropped outright — a core basename is never allowed
 * to become a path, elevated least of all.
 */
export function planElevatedInstall(
  coresDir: string,
  staged: readonly StagedCore[],
): ElevatedInstallPlan {
  const moves: ElevatedMove[] = [];
  const skipped: { core: string; reason: ElevatedSkipReason }[] = [];
  const dir = stripTrailing(coresDir);

  for (const entry of staged) {
    const fileName = entry.fileName.trim();
    if (fileName === '' || !isPlainFileName(fileName)) {
      skipped.push({ core: entry.core, reason: 'outside-cores-folder' });
      continue;
    }
    if (entry.present && entry.replace !== true) {
      skipped.push({ core: entry.core, reason: 'already-installed' });
      continue;
    }
    moves.push({
      core: entry.core,
      from: entry.stagedPath,
      to: joinInto(dir, fileName),
      sha256: entry.sha256,
    });
  }
  return { coresDir: dir, moves, skipped };
}

/**
 * The PowerShell the elevated child runs: create the folder if it is somehow
 * gone, then move each file, stopping at the first failure so a half-finished
 * batch is reported rather than mistaken for success. Every path is passed with
 * `-LiteralPath`, so a core folder containing `[` or `]` is not read as a
 * wildcard.
 *
 * **Copied, not moved, from the staging folder.** A same-volume move keeps the
 * source's permissions, which would leave a DLL in `Program Files` that any
 * program running as the user can rewrite; a copy takes the cores folder's. The
 * copy is hashed where the user can no longer touch it, and only then renamed
 * into place, so a staged file swapped during the prompt is not installed. Hashed
 * with .NET rather than `Get-FileHash`, which Windows PowerShell cannot load when
 * PowerShell 7 started the app and left its module path behind.
 */
export function elevatedMoveScript(plan: ElevatedInstallPlan): string {
  const lines = [
    `$ErrorActionPreference = 'Stop'`,
    `New-Item -ItemType Directory -Force -Path ${quote(plan.coresDir)} | Out-Null`,
  ];
  if (plan.moves.length > 0) {
    lines.push(
      'function Install-Core($from, $to, $sha) {',
      `  $new = $to + '.new'`,
      '  Copy-Item -LiteralPath $from -Destination $new -Force',
      '  $stream = [System.IO.File]::OpenRead($new)',
      '  try { $hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($stream) }',
      '  finally { $stream.Dispose() }',
      `  if (([System.BitConverter]::ToString($hash) -replace '-', '') -ne $sha) {`,
      '    Remove-Item -LiteralPath $new -Force',
      `    throw "$from changed after it was downloaded."`,
      '  }',
      '  Move-Item -LiteralPath $new -Destination $to -Force',
      '  Remove-Item -LiteralPath $from -Force',
      '}',
    );
  }
  for (const move of plan.moves) {
    lines.push(`Install-Core ${quote(move.from)} ${quote(move.to)} ${quote(move.sha256)}`);
  }
  lines.push('exit 0');
  return lines.join('\n');
}

/**
 * The exit code the launcher uses for a declined UAC prompt: Win32's own
 * `ERROR_CANCELLED` (1223), "The operation was canceled by the user".
 */
export const UAC_DECLINED_EXIT_CODE = 1223;

/**
 * The outer command: one elevated `Process.Start` (verb `runas`), waited on,
 * whose exit code becomes ours. The inner script travels **base64-encoded**
 * (`-EncodedCommand`) so no amount of quoting in a Windows path can change what
 * runs.
 *
 * **The separator is `;` and that is the whole point of this function.** It used
 * to be built as four lines joined by a *space*, which produces
 * `$ErrorActionPreference = 'Stop' $p = Start-Process …` — not valid
 * PowerShell. Its own parser answers *"Unexpected token '$p' in expression or
 * statement"*, so "Install as administrator" could never do anything but fail,
 * and it failed **after** the user had been shown and accepted a UAC prompt.
 * Each element below is therefore one complete statement.
 *
 * **A declined prompt is detected by number, not by text** (review 2026-12).
 * Matching *"canceled by the user"* only works on an English Windows. The
 * number is in the `Win32Exception` underneath — but `Start-Process` throws an
 * `InvalidOperationException` carrying only the localised message (checked on
 * PowerShell 5.1), so the start goes through `[Diagnostics.Process]::Start`,
 * whose exception chain keeps the `Win32Exception` and its `NativeErrorCode`.
 * The catch walks that chain and turns 1223 into the exit code
 * {@link UAC_DECLINED_EXIT_CODE}; anything else is rethrown as before.
 */
export function elevatedLauncherScript(encodedCommand: string): string {
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$s = New-Object System.Diagnostics.ProcessStartInfo -ArgumentList ([Environment]::SystemDirectory + '\\WindowsPowerShell\\v1.0\\powershell.exe')`,
    `$s.Verb = 'runas'`,
    `$s.UseShellExecute = $true`,
    `$s.WindowStyle = 'Hidden'`,
    `$s.Arguments = '-NoProfile -NonInteractive -EncodedCommand ${encodedCommand}'`,
    `try { $p = [System.Diagnostics.Process]::Start($s) } catch { $e = $_.Exception; while ($null -ne $e) { if ($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq ${UAC_DECLINED_EXIT_CODE}) { exit ${UAC_DECLINED_EXIT_CODE} }; $e = $e.InnerException }; throw }`,
    `$p.WaitForExit()`,
    `exit $p.ExitCode`,
  ].join('; ');
}

/**
 * Whether the user declined the UAC prompt — a **first-class outcome**, not an
 * error (§22.3). Read from the launcher's exit code, which the script sets from
 * Windows' error number, so it holds on every display language.
 */
export function isUacDeclined(exitCode: number | null | undefined): boolean {
  return exitCode === UAC_DECLINED_EXIT_CODE;
}

/**
 * How many planned moves actually landed, for an honest "only 2 of 5" (§22.3).
 *
 * A move has landed when its staged source is gone **and** the destination is
 * there. Checking the destination alone counted every *Replace* row as moved
 * even when its move failed, because the old `.dll` was already in place.
 * The script removes the source only once the destination is written, so the
 * source's absence is the evidence.
 */
export function countLandedMoves(
  plan: ElevatedInstallPlan,
  exists: (path: string) => boolean,
): number {
  return plan.moves.filter((move) => !exists(move.from) && exists(move.to)).length;
}

/** The sentence the picker shows when the prompt was declined (§21.4's fallback). */
export const UAC_DECLINED_MESSAGE =
  'Windows did not grant permission, so nothing was written. The downloads are kept — you can try again, or use the app-managed RetroArch instead.';

/** The sentence for an elevated move that started and failed part-way. */
export function elevatedFailureMessage(moved: number, total: number): string {
  const kept = 'The downloaded cores are kept, so trying again costs no bandwidth.';
  return moved === 0
    ? `The cores could not be moved into that install. ${kept}`
    : `Only ${moved} of ${total} cores could be moved into that install. ${kept}`;
}

/** A bare file name: no separators, no drive, no `..` — never a path. */
function isPlainFileName(fileName: string): boolean {
  return (
    !/[\\/]/.test(fileName) && fileName !== '.' && fileName !== '..' && !/^[a-zA-Z]:/.test(fileName)
  );
}

function joinInto(dir: string, fileName: string): string {
  const separator = dir.includes('\\') || !dir.includes('/') ? '\\' : '/';
  return `${dir}${separator}${fileName}`;
}

function stripTrailing(value: string): string {
  return value.length > 1 ? value.replace(/[\\/]+$/, '') : value;
}

/**
 * PowerShell single-quoting: the only escape inside `'…'` is a doubled quote.
 *
 * PowerShell treats the typographic single quotes — U+2018 ‘, U+2019 ’, U+201A ‚
 * and U+201B ‛ — exactly like `'`: any of them ends the string. A folder named
 * `Dad’s Games` (the apostrophe Windows' own autocorrecting apps type) would
 * otherwise close the literal early, inside a script that runs elevated. Each
 * is doubled as itself, which PowerShell reads back as that one character.
 */
const SINGLE_QUOTES = new RegExp(`['${String.fromCodePoint(0x2018, 0x2019, 0x201a, 0x201b)}]`, 'g');

function quote(value: string): string {
  return `'${value.replace(SINGLE_QUOTES, '$&$&')}'`;
}
