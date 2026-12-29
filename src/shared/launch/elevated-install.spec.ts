import {
  UAC_DECLINED_EXIT_CODE,
  countLandedMoves,
  elevatedFailureMessage,
  elevatedLauncherScript,
  elevatedMoveScript,
  isUacDeclined,
  planElevatedInstall,
} from './elevated-install';
import type { StagedCore } from './elevated-install';

/** Splits a one-line PowerShell script on the `;`s outside any `{ … }` block. */
function topLevelStatements(script: string): string[] {
  const statements: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of script) {
    if (char === '{') depth++;
    if (char === '}') depth--;
    if (char === ';' && depth === 0) {
      statements.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  statements.push(current.trim());
  return statements;
}

describe('installing cores as administrator (§22.3, task 23.4)', () => {
  const coresDir = 'C:\\Program Files\\RetroArch\\cores';
  const staged = (core: string, extra: Partial<StagedCore> = {}): StagedCore => ({
    core,
    stagedPath: `C:\\Users\\Din\\AppData\\Roaming\\rom-manager\\retroarch-staging\\${core}\\${core}_libretro.dll`,
    fileName: `${core}_libretro.dll`,
    sha256: 'A'.repeat(64),
    present: false,
    ...extra,
  });

  describe('the plan', () => {
    it('moves each staged core into the install’s cores folder', () => {
      const plan = planElevatedInstall(coresDir, [staged('mgba'), staged('snes9x')]);
      expect(plan.moves.map((move) => move.to)).toEqual([
        'C:\\Program Files\\RetroArch\\cores\\mgba_libretro.dll',
        'C:\\Program Files\\RetroArch\\cores\\snes9x_libretro.dll',
      ]);
      expect(plan.skipped).toEqual([]);
    });

    it('never goes over an existing dll without an explicit Replace (§21.4)', () => {
      const plan = planElevatedInstall(coresDir, [
        staged('mgba', { present: true }),
        staged('snes9x', { present: true, replace: true }),
      ]);
      expect(plan.moves.map((move) => move.core)).toEqual(['snes9x']);
      expect(plan.skipped).toEqual([{ core: 'mgba', reason: 'already-installed' }]);
    });

    it('refuses a file name that is really a path — elevated least of all', () => {
      const escapes = ['..\\..\\Windows\\System32\\evil.dll', 'sub/dir.dll', 'C:\\evil.dll', '..'];
      for (const fileName of escapes) {
        const plan = planElevatedInstall(coresDir, [staged('evil', { fileName })]);
        expect(plan.moves, fileName).toEqual([]);
        expect(plan.skipped).toEqual([{ core: 'evil', reason: 'outside-cores-folder' }]);
      }
    });

    it('normalises a trailing separator on the cores folder', () => {
      const plan = planElevatedInstall('E:\\cores\\', [staged('mgba')]);
      expect(plan.moves[0]?.to).toBe('E:\\cores\\mgba_libretro.dll');
    });

    it('keeps a forward-slash folder as it found it', () => {
      const plan = planElevatedInstall('D:/Emulators Stuff/cores', [staged('mgba')]);
      expect(plan.moves[0]?.to).toBe('D:/Emulators Stuff/cores/mgba_libretro.dll');
    });
  });

  describe('the script', () => {
    it('moves every planned file and nothing else', () => {
      const plan = planElevatedInstall(coresDir, [staged('mgba'), staged('snes9x')]);
      const script = elevatedMoveScript(plan);
      expect(script).toContain(`$ErrorActionPreference = 'Stop'`);
      expect(script.match(/^Install-Core /gm)).toHaveLength(2);
      // Only the cores folder, only the chosen files — §21.4's guarantees, in
      // the one place they could be widened by accident.
      expect(script).not.toMatch(/retroarch\.cfg|playlists|saves/i);
      expect(script).toContain('exit 0');
    });

    it('copies and checks the hash before the file goes live, so permissions are not carried over', () => {
      const script = elevatedMoveScript(planElevatedInstall(coresDir, [staged('mgba')]));
      const steps = ['Copy-Item', 'Get-FileHash', 'Move-Item -LiteralPath $new', "'AAAA"];
      const at = steps.map((step) => script.indexOf(step));
      expect(at.every((index) => index >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(script).not.toContain('Move-Item -LiteralPath $from');
    });

    it('uses -LiteralPath, so a folder with [brackets] is not a wildcard', () => {
      const plan = planElevatedInstall('C:\\Games\\RetroArch [x64]\\cores', [staged('mgba')]);
      const script = elevatedMoveScript(plan);
      expect(script).toContain(`-LiteralPath`);
      expect(script).toContain(`'C:\\Games\\RetroArch [x64]\\cores\\mgba_libretro.dll'`);
    });

    it('escapes a single quote in a path the only way PowerShell allows', () => {
      const plan = planElevatedInstall("D:\\Dad's Games\\cores", [staged('mgba')]);
      expect(elevatedMoveScript(plan)).toContain("'D:\\Dad''s Games\\cores\\mgba_libretro.dll'");
    });

    it('doubles the typographic single quotes too — PowerShell ends a string on any of them', () => {
      // U+2018 ‘ U+2019 ’ U+201A ‚ U+201B ‛ each close a '…' literal exactly like '.
      for (const mark of ['\u2018', '\u2019', '\u201A', '\u201B']) {
        const plan = planElevatedInstall(`D:\\Dad${mark}s Games\\cores`, [staged('mgba')]);
        const script = elevatedMoveScript(plan);
        expect(script, `U+${mark.codePointAt(0)!.toString(16)}`).toContain(
          `'D:\\Dad${mark}${mark}s Games\\cores\\mgba_libretro.dll'`,
        );
        // And no lone one survives anywhere a literal could end early.
        expect(script).not.toMatch(new RegExp(`[^${mark}]${mark}[^${mark}]`));
      }
    });

    it('asks for one elevation for the whole batch, and returns its exit code', () => {
      // The point of §22.3: one UAC prompt for "5 downloads", not five.
      const launcher = elevatedLauncherScript('QQBCAEMA');
      expect(launcher.match(/::Start\(/g)).toHaveLength(1);
      expect(launcher).toContain(`$s.Verb = 'runas'`);
      expect(launcher).toContain('$p.WaitForExit()');
      expect(launcher).toContain('-EncodedCommand QQBCAEMA');
      expect(launcher).toContain('exit $p.ExitCode');
    });

    it('turns a declined prompt into exit code 1223 by its Win32 number, not its text', () => {
      // `Start-Process` loses the number (it rethrows the localised message
      // alone), so the launcher must start the process itself and read
      // `NativeErrorCode` off the exception chain.
      const launcher = elevatedLauncherScript('QQBCAEMA');
      expect(launcher).not.toContain('Start-Process');
      expect(launcher).toContain('[System.ComponentModel.Win32Exception]');
      expect(launcher).toContain(`NativeErrorCode -eq ${UAC_DECLINED_EXIT_CODE}`);
      expect(launcher).toContain(`exit ${UAC_DECLINED_EXIT_CODE}`);
      expect(launcher).toContain('$e.InnerException');
      // Anything that is not a decline is still a failure.
      expect(launcher).toMatch(/; throw \}/);
      expect(launcher.toLowerCase()).not.toContain('canceled by the user');
    });

    // Every assertion above passed while the launcher was a **parse error** —
    // the four statements were joined with a space, so PowerShell read
    // `$ErrorActionPreference = 'Stop' $p = Start-Process …` and answered
    // "Unexpected token '$p' in expression or statement". Substrings cannot
    // tell you a script runs; separation between statements is what does, and
    // that is what these pin. `scripts/smoke-s4.mjs` puts the real parser on it.
    it('separates its statements, which is what makes it run at all', () => {
      const launcher = elevatedLauncherScript('QQBCAEMA');

      // Split on the `;` at brace depth 0 — the try/catch block has its own.
      const statements = topLevelStatements(launcher);
      expect(statements).toEqual([
        `$ErrorActionPreference = 'Stop'`,
        `$s = New-Object System.Diagnostics.ProcessStartInfo -ArgumentList ([Environment]::SystemDirectory + '\\WindowsPowerShell\\v1.0\\powershell.exe')`,
        `$s.Verb = 'runas'`,
        `$s.UseShellExecute = $true`,
        `$s.WindowStyle = 'Hidden'`,
        `$s.Arguments = '-NoProfile -NonInteractive -EncodedCommand QQBCAEMA'`,
        expect.stringMatching(
          /^try \{ \$p = \[System\.Diagnostics\.Process\]::Start\(\$s\) \} catch \{.*\}$/,
        ),
        '$p.WaitForExit()',
        'exit $p.ExitCode',
      ]);
    });

    it('is one line — a one-line `-Command` payload', () => {
      expect(elevatedLauncherScript('QQBCAEMA')).not.toContain('\n');
    });
  });

  describe('a declined prompt is an outcome, not an error', () => {
    it('recognises the cancel by the launcher’s exit code', () => {
      expect(isUacDeclined(UAC_DECLINED_EXIT_CODE)).toBe(true);
      expect(UAC_DECLINED_EXIT_CODE).toBe(1223);
    });

    it('does not mistake an ordinary failure for a decline', () => {
      expect(isUacDeclined(1)).toBe(false);
      expect(isUacDeclined(0)).toBe(false);
      expect(isUacDeclined(null)).toBe(false);
      expect(isUacDeclined(undefined)).toBe(false);
    });

    it('counts a move as landed only when its source is gone and its target is there', () => {
      const plan = planElevatedInstall(coresDir, [
        staged('mgba'),
        staged('snes9x', { present: true, replace: true }),
        staged('nestopia'),
      ]);
      const [mgba, snes9x] = plan.moves;
      // mgba moved; snes9x is a Replace whose move failed — its old dll is still
      // in place and its staged source still waiting; nestopia never landed.
      const onDisk = new Set([mgba!.to, snes9x!.to, snes9x!.from, plan.moves[2]!.from]);
      expect(countLandedMoves(plan, (path) => onDisk.has(path))).toBe(1);
    });

    it('says the downloads are kept, so a retry costs no bandwidth', () => {
      expect(elevatedFailureMessage(0, 5)).toContain('kept');
      expect(elevatedFailureMessage(2, 5)).toContain('Only 2 of 5');
      expect(elevatedFailureMessage(2, 5)).toContain('no bandwidth');
    });
  });
});
