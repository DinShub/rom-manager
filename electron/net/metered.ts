import { execFile } from 'node:child_process';

import {
  METERED_PROBE_TIMEOUT_MS,
  METERED_PROBE_TTL_MS,
  meteredFromProbe,
  meteredProbeArgs,
} from '../../src/shared/net/network-cost';
import type { MeteredProbeResult } from '../../src/shared/net/network-cost';
import type { Logger } from '../logger';

/**
 * Is this machine on a metered connection? (§22.1, task 22.7)
 *
 * Thin by construction, like `seven-zip.ts`: it spawns the PowerShell the pure
 * `network-cost.ts` wrote, hands whatever came back to `meteredFromProbe`, and
 * caches the verdict. It decides nothing — which failure modes mean "not
 * metered" is stated once, there, and tested there.
 *
 * Electron exposes no metered-network API, which is what left this question open
 * (Q27). Windows answers it through WinRT, and the app already spawns
 * subprocesses (`7z.exe`, `tar.exe`), so this needs no native module and no
 * dependency — which is the only reason the gate is worth having at all.
 */

interface CachedVerdict {
  readonly at: number;
  readonly metered: boolean;
}

let cached: CachedVerdict | undefined;

export interface MeteredOptions {
  readonly logger?: Logger;
  /** How long the child gets before it is killed; the pure default otherwise. */
  readonly timeoutMs?: number;
  /** How long an answer is reused; the pure default otherwise. */
  readonly ttlMs?: number;
  /** Injectable clock and probe, so the smoke can drive every branch. */
  readonly now?: () => number;
  readonly probe?: () => Promise<MeteredProbeResult>;
}

/**
 * The verdict, from cache when it is fresh. Never rejects: a probe that blows up
 * in a way not even `execFile` reported is still just "not metered" (§22.1).
 */
export async function isMetered(options: MeteredOptions = {}): Promise<boolean> {
  const now = options.now ?? (() => Date.now());
  const ttl = options.ttlMs ?? METERED_PROBE_TTL_MS;
  const at = now();
  if (cached !== undefined && at - cached.at >= 0 && at - cached.at < ttl) {
    return cached.metered;
  }
  let result: MeteredProbeResult;
  try {
    result = await (options.probe ?? (() => runProbe(options.timeoutMs)))();
  } catch (cause) {
    // The probe is written not to throw; if it found a way to, that is still a
    // connection we know nothing about, which is not a metered one.
    options.logger?.debug('Metered probe threw', { cause: String(cause) });
    result = { spawnFailed: true };
  }
  const metered = meteredFromProbe(result);
  cached = { at, metered };
  options.logger?.debug('Metered connection probe', {
    metered,
    code: result.code ?? null,
    timedOut: result.timedOut === true,
    spawnFailed: result.spawnFailed === true,
  });
  return metered;
}

/** Forgets the cached verdict — the settings toggle and the smoke both want this. */
export function resetMeteredCache(): void {
  cached = undefined;
}

/**
 * One `powershell.exe` run, resolved (never rejected) into the facts the pure
 * policy reads. `windowsHide` keeps a console window from flashing on a machine
 * whose only sign of an update check should be the status line.
 */
function runProbe(timeoutMs = METERED_PROBE_TIMEOUT_MS): Promise<MeteredProbeResult> {
  if (process.platform !== 'win32') {
    // §22.1: the question is Windows-only, as the whole build is.
    return Promise.resolve({ unsupportedPlatform: true });
  }
  return new Promise((resolve) => {
    const child = execFile(
      'powershell.exe',
      [...meteredProbeArgs()],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error === null) {
          resolve({ stdout, code: 0 });
          return;
        }
        // `execFile` reports a timeout as a kill (`killed`/`SIGTERM`) and a
        // missing executable as an `ENOENT`-shaped error with no code.
        const failure = error as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
        };
        const killed = failure.killed === true || child.killed;
        resolve({
          stdout,
          ...(typeof failure.code === 'number' ? { code: failure.code } : { code: null }),
          ...(killed ? { timedOut: true } : {}),
          ...(typeof failure.code === 'string' ? { spawnFailed: true } : {}),
        });
      },
    );
  });
}
