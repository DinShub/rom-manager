/**
 * The RetroArch override config the app owns (§11.4, task 13.5).
 *
 * Rather than touch the user's `retroarch.cfg`, the app writes a tiny config of
 * its own and passes it with `--appendconfig`, which RetroArch layers on top of
 * its own settings for that one launch. The single load-bearing line is
 * `system_directory`, pointed at the library's `BIOS/` folder (§10.2): the exact
 * files the coverage view validates (§10) are then what the emulator loads —
 * §10 and launching are two ends of one wire. Save-file and save-state folders
 * are set too so a managed launch keeps its saves in a known place (§16.11), and
 * §23.3 adds the sorting flags that make that place match muOS's exactly.
 *
 * Verified against RetroArch itself rather than assumed (task 27.3): run with
 * `--appendconfig`, it logged `[Overrides]: Redirecting save file to
 * ".../probe-saves/mGBA/Advance Wars (USA).srm"` and created the folder. So this
 * file really does decide where a managed launch's saves land — the premise the
 * whole of §23 rests on.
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
  /**
   * §23.3 (task 27.3): pin muOS's sorting layout for this launch, so the PC
   * writes `<dir>/<Core>/<basename>.srm` exactly as the handheld does.
   *
   * Inheriting these is not good enough. They are whatever the user's
   * `retroarch.cfg` happens to say, they differ between installs, and the join
   * the whole feature rests on depends on them — a PC with sorting off syncs a
   * flat tree against the device's nested one, and *nothing ever meets*, with no
   * error to notice. Absent leaves every flag alone, which is Phase 13's exact
   * behaviour for anyone who never turns save sync on.
   */
  readonly sortByCore?: boolean;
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
  if (input.sortByCore === true) {
    // All four, not just the two that are on: `by_content` and `in_content_dir`
    // each *replace* the per-core layout with a different one, so leaving them
    // to chance would break the join just as thoroughly as sorting being off.
    lines.push(
      boolLine('sort_savefiles_enable', true),
      boolLine('sort_savestates_enable', true),
      boolLine('sort_savefiles_by_content_enable', false),
      boolLine('sort_savestates_by_content_enable', false),
      boolLine('savefiles_in_content_dir', false),
      boolLine('savestates_in_content_dir', false),
    );
  }
  return `${lines.join('\n')}\n`;
}

/** RetroArch writes booleans as quoted `"true"`/`"false"`, like every other value. */
function boolLine(key: string, value: boolean): string {
  return `${key} = "${value ? 'true' : 'false'}"`;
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
