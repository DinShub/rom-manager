import {
  elevatedFailureMessage,
  elevatedLauncherScript,
  elevatedMoveScript,
  isUacDeclined,
  planElevatedInstall,
} from './elevated-install';
import type { StagedCore } from './elevated-install';

describe('installing cores as administrator (§22.3, task 23.4)', () => {
  const coresDir = 'C:\\Program Files\\RetroArch\\cores';
  const staged = (core: string, extra: Partial<StagedCore> = {}): StagedCore => ({
    core,
    stagedPath: `C:\\Users\\Din\\AppData\\Roaming\\rom-manager\\retroarch-staging\\${core}\\${core}_libretro.dll`,
    fileName: `${core}_libretro.dll`,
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
      expect(script.match(/Move-Item/g)).toHaveLength(2);
      // Only the cores folder, only the chosen files — §21.4's guarantees, in
      // the one place they could be widened by accident.
      expect(script).not.toMatch(/Remove-Item|retroarch\.cfg|playlists|saves/i);
      expect(script).toContain('exit 0');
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

    it('asks for one elevation for the whole batch, and returns its exit code', () => {
      // The point of §22.3: one UAC prompt for "5 downloads", not five.
      const launcher = elevatedLauncherScript('QQBCAEMA');
      expect(launcher.match(/Start-Process/g)).toHaveLength(1);
      expect(launcher).toContain('-Verb RunAs');
      expect(launcher).toContain('-Wait');
      expect(launcher).toContain('-EncodedCommand');
      expect(launcher).toContain('QQBCAEMA');
      expect(launcher).toContain('exit $p.ExitCode');
    });

    // Every assertion above passed while the launcher was a **parse error** —
    // the four statements were joined with a space, so PowerShell read
    // `$ErrorActionPreference = 'Stop' $p = Start-Process …` and answered
    // "Unexpected token '$p' in expression or statement". Substrings cannot
    // tell you a script runs; separation between statements is what does, and
    // that is what these pin. `scripts/smoke-s4.mjs` puts the real parser on it.
    it('separates its statements, which is what makes it run at all', () => {
      const launcher = elevatedLauncherScript('QQBCAEMA');

      // Three statements, three of them complete: assignment, call, exit.
      const statements = launcher.split(';').map((part) => part.trim());
      expect(statements).toHaveLength(3);
      expect(statements[0]).toBe(`$ErrorActionPreference = 'Stop'`);
      expect(statements[1]?.startsWith('$p = Start-Process')).toBe(true);
      expect(statements[2]).toBe('exit $p.ExitCode');
    });

    it('keeps -ArgumentList in the same statement as Start-Process', () => {
      // It used to sit on its own line, and a line that continues the previous
      // one is exactly what breaks when the lines are joined by anything else.
      const launcher = elevatedLauncherScript('QQBCAEMA');
      const startProcess = launcher.split(';').find((part) => part.includes('Start-Process'));

      expect(startProcess).toContain('-ArgumentList');
      // No statement may span a newline: this is a one-line `-Command` payload.
      expect(launcher).not.toContain('\n');
    });
  });

  describe('a declined prompt is an outcome, not an error', () => {
    it('recognises the cancel, by number or by sentence', () => {
      expect(isUacDeclined('The operation was canceled by the user')).toBe(true);
      expect(isUacDeclined('The operation was cancelled by the user.')).toBe(true);
      expect(isUacDeclined('Win32 error 1223')).toBe(true);
    });

    it('does not mistake an ordinary failure for a decline', () => {
      expect(isUacDeclined('Access to the path is denied')).toBe(false);
      expect(isUacDeclined('')).toBe(false);
      expect(isUacDeclined(undefined)).toBe(false);
    });

    it('says the downloads are kept, so a retry costs no bandwidth', () => {
      expect(elevatedFailureMessage(0, 5)).toContain('kept');
      expect(elevatedFailureMessage(2, 5)).toContain('Only 2 of 5');
      expect(elevatedFailureMessage(2, 5)).toContain('no bandwidth');
    });
  });
});
