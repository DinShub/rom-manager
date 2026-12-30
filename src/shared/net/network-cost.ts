/**
 * What Windows says the current connection costs (§22.1, task 22.7).
 *
 * The pure half of the metered gate: the PowerShell one-liner as a string, the
 * parse of the single word it prints, and — the part that matters — the rule
 * that turns *anything else* into "not metered". `electron/net/metered.ts` owns
 * the spawn and the cache and decides nothing, exactly as `updater.ts` owns
 * `electron-updater` and decides nothing.
 *
 * The direction of every failure is deliberate. This gate only ever suppresses a
 * *convenience* — an automatic check the user can always run by hand — so a
 * missing PowerShell, a timeout, a locked-down execution policy or a machine
 * with no connection profile at all must all read as **not metered**. Failing
 * the other way would leave a machine silently never updating, and it would look
 * exactly like the app working.
 */

/**
 * `Windows.Networking.Connectivity.NetworkCostType`. `unknown` is the enum's own
 * zero value *and* our catch-all for anything unparseable — both mean the same
 * thing here: Windows did not say it costs money.
 */
export type NetworkCost = 'unrestricted' | 'fixed' | 'variable' | 'unknown';

/** Long enough for a cold WinRT projection load, short enough not to be felt. */
export const METERED_PROBE_TIMEOUT_MS = 4_000;

/**
 * How long an answer is reused. Checks are 6 h apart (§20.3), so this exists to
 * stop a burst — a startup check racing a manual one — spawning twice, not to
 * track a connection over time.
 */
export const METERED_PROBE_TTL_MS = 5 * 60 * 1000;

/**
 * The WinRT call from §22.1, hardened so it always prints exactly one word and
 * exits 0: a machine with no internet profile returns `$null`, and calling
 * `GetConnectionCost()` on that would otherwise throw a PowerShell error whose
 * text we would then have to parse. `Unknown` is the honest answer there.
 *
 * Windows PowerShell 5.1 only — the `ContentType=WindowsRuntime` type accelerator
 * is what `powershell.exe` has and `pwsh` does not, which is why the caller spawns
 * the former by name.
 */
export const METERED_PROBE_COMMAND = [
  `$ErrorActionPreference='Stop';`,
  `try {`,
  ` $p = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile();`,
  ` if ($null -eq $p) { 'Unknown' } else { $p.GetConnectionCost().NetworkCostType.ToString() }`,
  `} catch { 'Unknown' }`,
].join('');

/** The argv for the probe — no shell, no quoting, one `-Command` argument. */
export function meteredProbeArgs(): readonly string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    METERED_PROBE_COMMAND,
  ];
}

/**
 * The one word PowerShell printed, as a cost. Accepts the enum's name or its
 * numeric value (a differently-configured host can print either), ignores case
 * and surrounding whitespace, and answers `unknown` for everything else —
 * including an empty string, a stack trace, or several lines of noise.
 */
export function parseNetworkCost(raw: string | undefined | null): NetworkCost {
  if (typeof raw !== 'string') {
    return 'unknown';
  }
  // A last non-empty line, so a warning printed before the value does not win.
  const word = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .pop();
  if (word === undefined) {
    return 'unknown';
  }
  switch (word.toLowerCase()) {
    case 'unrestricted':
    case '1':
      return 'unrestricted';
    case 'fixed':
    case '2':
      return 'fixed';
    case 'variable':
    case '3':
      return 'variable';
    default:
      return 'unknown';
  }
}

/**
 * Only the two costs Windows charges for are metered. `unrestricted` and
 * `unknown` are not — see the note at the top about which way this fails.
 */
export function isCostMetered(cost: NetworkCost): boolean {
  return cost === 'fixed' || cost === 'variable';
}

/** Everything the caller learned from running the probe, however it went. */
export interface MeteredProbeResult {
  /** What the child printed on stdout, if it got that far. */
  readonly stdout?: string;
  /** The child's exit code; `null` when it was killed, `undefined` if never spawned. */
  readonly code?: number | null;
  /** The probe exceeded `METERED_PROBE_TIMEOUT_MS` and was killed. */
  readonly timedOut?: boolean;
  /** The spawn itself failed — no PowerShell, denied, out of handles. */
  readonly spawnFailed?: boolean;
  /** A platform where this question is not asked at all (§22.1: Windows only). */
  readonly unsupportedPlatform?: boolean;
}

/**
 * The whole policy in one place: a probe result becomes a verdict. Every branch
 * that is not "PowerShell exited cleanly and said Fixed or Variable" returns
 * false, which is the §22.1 rule stated as code rather than as a comment.
 */
export function meteredFromProbe(result: MeteredProbeResult): boolean {
  if (
    result.unsupportedPlatform === true ||
    result.spawnFailed === true ||
    result.timedOut === true
  ) {
    return false;
  }
  if (result.code !== 0) {
    return false;
  }
  return isCostMetered(parseNetworkCost(result.stdout));
}
