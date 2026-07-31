import {
  METERED_PROBE_COMMAND,
  isCostMetered,
  meteredFromProbe,
  meteredProbeArgs,
  parseNetworkCost,
} from './network-cost';
import type { MeteredProbeResult, NetworkCost } from './network-cost';

describe('metered-connection probe policy (§22.1, task 22.7)', () => {
  describe('parseNetworkCost — the one word PowerShell prints', () => {
    it('reads the four enum names, whatever the case or padding', () => {
      expect(parseNetworkCost('Unrestricted')).toBe('unrestricted');
      expect(parseNetworkCost('  fixed \r\n')).toBe('fixed');
      expect(parseNetworkCost('VARIABLE')).toBe('variable');
      expect(parseNetworkCost('Unknown')).toBe('unknown');
    });

    it('reads the numeric enum values too', () => {
      expect(parseNetworkCost('1')).toBe('unrestricted');
      expect(parseNetworkCost('2')).toBe('fixed');
      expect(parseNetworkCost('3')).toBe('variable');
      expect(parseNetworkCost('0')).toBe('unknown');
    });

    it('takes the last non-empty line, so a warning before the value loses', () => {
      expect(parseNetworkCost('WARNING: something\r\nFixed\r\n')).toBe('fixed');
    });

    it('answers unknown for everything it cannot read', () => {
      const junk = ['', '   ', '\r\n\r\n', 'Exception calling "GetConnectionCost"', 'true', '42'];
      for (const value of junk) {
        expect(parseNetworkCost(value)).toBe('unknown');
      }
      expect(parseNetworkCost(undefined)).toBe('unknown');
      expect(parseNetworkCost(null)).toBe('unknown');
      expect(parseNetworkCost(7 as unknown as string)).toBe('unknown');
    });
  });

  describe('isCostMetered — only what Windows charges for', () => {
    it('is true for the two costed types and false for the other two', () => {
      const expected: Record<NetworkCost, boolean> = {
        fixed: true,
        variable: true,
        unrestricted: false,
        unknown: false,
      };
      for (const [cost, metered] of Object.entries(expected)) {
        expect(isCostMetered(cost as NetworkCost)).toBe(metered);
      }
    });
  });

  describe('meteredFromProbe — every failure mode reads as "not metered"', () => {
    it('is metered only when a clean exit reported Fixed or Variable', () => {
      expect(meteredFromProbe({ stdout: 'Fixed\r\n', code: 0 })).toBe(true);
      expect(meteredFromProbe({ stdout: 'Variable', code: 0 })).toBe(true);
      expect(meteredFromProbe({ stdout: 'Unrestricted', code: 0 })).toBe(false);
      expect(meteredFromProbe({ stdout: 'Unknown', code: 0 })).toBe(false);
    });

    it('fails toward checking on every other outcome', () => {
      // This list is the whole point of the gate being safe: none of these may
      // leave a machine that quietly stops looking for updates for good.
      const failures: readonly (readonly [string, MeteredProbeResult])[] = [
        ['no PowerShell on PATH', { spawnFailed: true }],
        ['killed after the timeout', { timedOut: true, code: null }],
        ['killed mid-word', { stdout: 'Fix', timedOut: true, code: null }],
        ['a non-zero exit', { stdout: 'Fixed', code: 1 }],
        ['a signal, so no exit code', { stdout: 'Fixed', code: null }],
        ['an execution-policy refusal', { stdout: '', code: 1 }],
        ['never spawned at all', {}],
        ['not Windows', { unsupportedPlatform: true }],
        ['an error printed to stdout', { stdout: 'Cannot find type [Windows…]', code: 0 }],
      ];
      for (const [label, result] of failures) {
        expect(meteredFromProbe(result), label).toBe(false);
      }
    });

    it('does not trust a metered word that came with a broken exit', () => {
      // A truncated or crashed probe can still have printed something; the exit
      // code is what says the answer is complete.
      expect(meteredFromProbe({ stdout: 'Variable', code: 2 })).toBe(false);
      expect(meteredFromProbe({ stdout: 'Variable', spawnFailed: true, code: 0 })).toBe(false);
      expect(meteredFromProbe({ stdout: 'Variable', timedOut: true, code: 0 })).toBe(false);
    });
  });

  describe('the command itself', () => {
    it('asks WinRT the §22.1 question and swallows its own errors', () => {
      expect(METERED_PROBE_COMMAND).toContain('NetworkInformation');
      expect(METERED_PROBE_COMMAND).toContain('ContentType=WindowsRuntime');
      expect(METERED_PROBE_COMMAND).toContain('GetConnectionCost');
      // A machine with no internet profile returns $null; guarding it is what
      // keeps the probe printing one word instead of a PowerShell error.
      expect(METERED_PROBE_COMMAND).toContain('$null -eq $p');
      expect(METERED_PROBE_COMMAND).toContain(`catch { 'Unknown' }`);
      expect(METERED_PROBE_COMMAND.includes('\n')).toBe(false);
    });

    it('passes the command as one argument, with no profile and no prompt', () => {
      const args = meteredProbeArgs();
      expect(args).toContain('-NoProfile');
      expect(args).toContain('-NonInteractive');
      expect(args[args.length - 1]).toBe(METERED_PROBE_COMMAND);
      expect(args[args.length - 2]).toBe('-Command');
    });
  });
});
