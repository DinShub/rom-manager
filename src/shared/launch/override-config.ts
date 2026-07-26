/**
 * The RetroArch override config the app owns (§11.4, task 13.5).
 *
 * Rather than touch the user's `retroarch.cfg`, the app writes a tiny config of
 * its own and passes it with `--appendconfig`, which RetroArch layers on top of
 * its own settings for that one launch. The single load-bearing line is
 * `system_directory`, pointed at the library's `BIOS/` folder (§10.2): the exact
 * files the coverage view validates (§10) are then what the emulator loads —
 * §10 and launching are two ends of one wire. Save-file and save-state folders
 * are set too so a managed launch keeps its saves in a known place (§16.11).
 *
 * Pure: paths in, cfg text out, so the format is unit-tested and only the file
 * write itself lives in the main process. RetroArch reads forward slashes on
 * Windows, so backslashes are normalised to avoid the config file's own escaping.
 */

export interface OverrideConfigInput {
  /** The library BIOS folder — becomes RetroArch's `system_directory` (§11.4). */
  readonly systemDir: string;
  /** Where `.srm` saves land; omitted leaves RetroArch's own default. */
  readonly saveDir?: string;
  /** Where save states land; omitted leaves RetroArch's own default. */
  readonly stateDir?: string;
}

/**
 * The override config's text (§11.4). Emits only the directories given, each as a
 * quoted, forward-slashed path, one `key = "value"` per line with a trailing
 * newline — RetroArch's own config format.
 */
export function buildOverrideConfig(input: OverrideConfigInput): string {
  const lines: string[] = [
    '# Written by ROM Manager for this launch (--appendconfig). Safe to delete.',
    configLine('system_directory', input.systemDir),
  ];
  if (input.saveDir !== undefined && input.saveDir.trim() !== '') {
    lines.push(configLine('savefile_directory', input.saveDir));
  }
  if (input.stateDir !== undefined && input.stateDir.trim() !== '') {
    lines.push(configLine('savestate_directory', input.stateDir));
  }
  return `${lines.join('\n')}\n`;
}

function configLine(key: string, value: string): string {
  return `${key} = "${toConfigPath(value)}"`;
}

/**
 * A path as RetroArch wants it in a config value: forward slashes (so the cfg's
 * backslash-escaping never applies) and no surrounding quotes (the caller adds
 * them). A stray `"` would break the line, so it is dropped — Windows paths
 * cannot contain one anyway.
 */
export function toConfigPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/"/g, '');
}
