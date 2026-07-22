import type { SystemInfoSource } from './model';
import type { SystemInfo } from './systeminfo';

/**
 * Fallback system identity for folders whose `systeminfo.txt` is missing or
 * unusable (§2.1). The file always wins; this table only fills gaps.
 *
 * Keys are ES-DE folder names. `scrapePlatform` is omitted when it equals the
 * key, which is the usual case.
 */

export interface FallbackSystem {
  readonly fullName: string;
  readonly extensions: readonly string[];
  readonly scrapePlatform?: string;
}

const ARCHIVES = ['.7z', '.zip'] as const;

const entry = (
  fullName: string,
  extensions: readonly string[],
  scrapePlatform?: string,
): FallbackSystem => ({
  fullName,
  extensions: [...extensions, ...ARCHIVES],
  ...(scrapePlatform === undefined ? {} : { scrapePlatform }),
});

/** Archive-only systems, where the archive *is* the ROM. */
const archiveOnly = (fullName: string, scrapePlatform?: string): FallbackSystem => ({
  fullName,
  extensions: [...ARCHIVES],
  ...(scrapePlatform === undefined ? {} : { scrapePlatform }),
});

export const FALLBACK_SYSTEMS: Readonly<Record<string, FallbackSystem>> = {
  '3do': entry('The 3DO Company 3DO', ['.iso', '.bin', '.cue', '.chd']),
  amiga: entry('Commodore Amiga', ['.adf', '.adz', '.dms', '.ipf', '.lha', '.m3u', '.uae']),
  amiga600: entry('Commodore Amiga 600', ['.adf', '.adz', '.dms', '.ipf', '.lha', '.m3u']),
  amiga1200: entry('Commodore Amiga 1200', ['.adf', '.adz', '.dms', '.ipf', '.lha', '.m3u']),
  amigacd32: entry('Commodore Amiga CD32', ['.iso', '.bin', '.cue', '.chd', '.m3u']),
  amstradcpc: entry('Amstrad CPC', ['.dsk', '.sna', '.tap', '.cdt', '.kcr', '.voc']),
  androidapps: entry('Android Apps', ['.apk', '.app']),
  androidgames: entry('Android Games', ['.apk', '.app']),
  apple2: entry('Apple II', ['.do', '.dsk', '.nib', '.po', '.woz']),
  apple2gs: entry('Apple IIGS', ['.2mg', '.do', '.dsk', '.nib', '.po', '.woz']),
  arcade: entry('Arcade', ['.cmd', '.neo']),
  atari2600: entry('Atari 2600', ['.a26', '.bin']),
  atari5200: entry('Atari 5200', ['.a52', '.bin', '.car']),
  atari7800: entry('Atari 7800 ProSystem', ['.a78', '.bin']),
  atari800: entry('Atari 800', ['.atr', '.xex', '.bin', '.car', '.rom']),
  atarijaguar: entry('Atari Jaguar', ['.j64', '.jag', '.rom', '.abs', '.cof', '.bin', '.prg']),
  atarilynx: entry('Atari Lynx', ['.lnx', '.o']),
  atarist: entry('Atari ST', ['.st', '.msa', '.stx', '.dim', '.ipf', '.m3u']),
  c64: entry('Commodore 64', ['.d64', '.t64', '.prg', '.crt', '.tap', '.g64', '.d81', '.m3u']),
  coco: entry('Tandy Color Computer', ['.cas', '.ccc', '.rom', '.wav']),
  colecovision: entry('Coleco ColecoVision', ['.col', '.bin', '.rom']),
  dos: entry('DOS (PC)', ['.bat', '.com', '.exe', '.conf', '.dosz', '.m3u']),
  dreamcast: entry('Sega Dreamcast', ['.cdi', '.chd', '.gdi', '.m3u']),
  emulators: entry('Emulators', ['.apk', '.app']),
  fbneo: archiveOnly('FinalBurn Neo'),
  gameandwatch: entry('Nintendo Game and Watch', ['.mgw']),
  gamegear: entry('Sega Game Gear', ['.gg', '.bin', '.sms']),
  gb: entry('Nintendo Game Boy', ['.gb', '.gbc', '.dmg']),
  gba: entry('Nintendo Game Boy Advance', ['.gba', '.agb', '.bin', '.cgb']),
  gbc: entry('Nintendo Game Boy Color', ['.gbc', '.gb', '.cgb']),
  gc: entry('Nintendo GameCube', ['.iso', '.gcm', '.gcz', '.rvz', '.ciso', '.m3u']),
  genesis: entry('Sega Genesis', ['.md', '.bin', '.gen', '.smd', '.mdx']),
  intellivision: entry('Mattel Electronics Intellivision', ['.int', '.bin', '.rom']),
  mame: archiveOnly('Multiple Arcade Machine Emulator', 'arcade'),
  mastersystem: entry('Sega Master System', ['.sms', '.bin', '.gg']),
  megacd: entry('Sega Mega-CD', ['.chd', '.cue', '.iso', '.bin', '.m3u']),
  megadrive: entry('Sega Mega Drive', ['.md', '.bin', '.gen', '.smd', '.mdx'], 'genesis'),
  msx: entry('MSX', ['.rom', '.mx1', '.mx2', '.dsk', '.cas', '.m3u']),
  n3ds: entry('Nintendo 3DS', ['.3ds', '.3dsx', '.app', '.axf', '.cci', '.cxi', '.elf']),
  n64: entry('Nintendo 64', ['.n64', '.z64', '.v64', '.ndd']),
  nds: entry('Nintendo DS', ['.nds', '.bin', '.dsi']),
  neogeo: archiveOnly('SNK Neo Geo'),
  neogeocd: entry('SNK Neo Geo CD', ['.chd', '.cue', '.iso', '.m3u']),
  nes: entry('Nintendo Entertainment System', ['.nes', '.unf', '.unif', '.fds']),
  ngp: entry('SNK Neo Geo Pocket', ['.ngp', '.ngc']),
  ngpc: entry('SNK Neo Geo Pocket Color', ['.ngc', '.ngp']),
  odyssey2: entry('Magnavox Odyssey2', ['.bin', '.rom']),
  pcengine: entry('NEC PC Engine', ['.pce', '.bin', '.chd', '.cue', '.iso', '.m3u']),
  pico8: entry('PICO-8 Fantasy Console', ['.p8', '.png']),
  ports: entry('Ports', ['.sh', '.bat', '.desktop']),
  ps2: entry('Sony PlayStation 2', ['.iso', '.bin', '.chd', '.cso', '.mdf', '.img', '.m3u']),
  ps3: entry('Sony PlayStation 3', ['.desktop', '.ps3', '.ps3dir']),
  psp: entry('Sony PlayStation Portable', ['.iso', '.cso', '.chd', '.pbp', '.elf', '.m3u']),
  psvita: entry('Sony PlayStation Vita', ['.psvita']),
  psx: entry('Sony PlayStation', ['.chd', '.cue', '.bin', '.iso', '.img', '.pbp', '.ecm', '.m3u']),
  saturn: entry('Sega Saturn', ['.chd', '.cue', '.iso', '.bin', '.mds', '.m3u']),
  scummvm: entry('ScummVM Game Engine', ['.scummvm', '.svm']),
  sega32x: entry('Sega Mega Drive 32X', ['.32x', '.bin', '.md', '.smd']),
  segacd: entry('Sega CD', ['.chd', '.cue', '.iso', '.bin', '.m3u'], 'megacd'),
  'sg-1000': entry('Sega SG-1000', ['.sg', '.bin']),
  snes: entry('Nintendo SNES (Super Nintendo)', ['.smc', '.sfc', '.fig', '.swc', '.bs', '.st']),
  switch: entry('Nintendo Switch', ['.nsp', '.xci', '.nca', '.nro']),
  tg16: entry('NEC TurboGrafx-16', ['.pce', '.bin', '.chd', '.cue', '.iso', '.m3u'], 'pcengine'),
  tic80: entry('TIC-80 Fantasy Computer', ['.tic']),
  vectrex: entry('GCE Vectrex', ['.vec', '.gam', '.bin']),
  videopac: entry('Philips Videopac G7000', ['.bin', '.rom'], 'odyssey2'),
  virtualboy: entry('Nintendo Virtual Boy', ['.vb', '.vboy', '.bin']),
  wii: entry('Nintendo Wii', ['.iso', '.wbfs', '.rvz', '.wad', '.ciso', '.gcz', '.m3u']),
  wiiu: entry('Nintendo Wii U', ['.wua', '.wud', '.wux', '.rpx', '.elf']),
  wonderswan: entry('Bandai WonderSwan', ['.ws']),
  wonderswancolor: entry('Bandai WonderSwan Color', ['.wsc', '.ws']),
  zxspectrum: entry('Sinclair ZX Spectrum', ['.tzx', '.tap', '.z80', '.sna', '.szx', '.dsk']),
};

/**
 * Last resort for a folder that is in neither the file nor the table. Broad
 * enough to find most ROMs, narrow enough not to list save states and text
 * files as games — and a system that matches nothing raises a scan warning.
 */
export const DEFAULT_ROM_EXTENSIONS: readonly string[] = [
  '.zip',
  '.7z',
  '.rar',
  '.chd',
  '.iso',
  '.cue',
  '.bin',
  '.img',
  '.m3u',
  '.rom',
  '.cso',
  '.pbp',
  '.a26',
  '.a52',
  '.a78',
  '.col',
  '.gb',
  '.gba',
  '.gbc',
  '.gg',
  '.int',
  '.lnx',
  '.md',
  '.nds',
  '.nes',
  '.n64',
  '.pce',
  '.sfc',
  '.smc',
  '.sms',
  '.v64',
  '.vb',
  '.ws',
  '.wsc',
  '.z64',
];

/** Never a ROM, whatever the extension list allows. */
export const NON_ROM_FILE_NAMES: ReadonlySet<string> = new Set([
  'systeminfo.txt',
  'gamelist.xml',
  '.nomedia',
  'desktop.ini',
  'thumbs.db',
  '.ds_store',
]);

export interface SystemDescriptor {
  readonly displayName: string;
  readonly extensions: readonly string[];
  readonly scrapePlatform: string;
  readonly source: SystemInfoSource;
}

/**
 * Resolves a system's identity: `systeminfo.txt` first, the built-in table
 * next, a derived guess last. Fields fall back independently — a file with a
 * name but no extension list still contributes its name.
 */
export function describeSystem(key: string, info?: SystemInfo): SystemDescriptor {
  const fallback = FALLBACK_SYSTEMS[key.toLowerCase()];
  const hasFileExtensions = info !== undefined && info.extensions.length > 0;

  return {
    displayName: info?.fullName ?? fallback?.fullName ?? prettifyKey(key),
    extensions: hasFileExtensions
      ? info.extensions
      : (fallback?.extensions ?? DEFAULT_ROM_EXTENSIONS),
    scrapePlatform: info?.scrapePlatform ?? fallback?.scrapePlatform ?? key.toLowerCase(),
    source: hasFileExtensions ? 'systeminfo' : fallback !== undefined ? 'table' : 'default',
  };
}

/** `megadrive` → `Megadrive`, `psx` → `PSX`, `sg-1000` → `Sg-1000`. */
function prettifyKey(key: string): string {
  if (key.length <= 4 && !/\d/.test(key)) {
    return key.toUpperCase();
  }
  return key.charAt(0).toUpperCase() + key.slice(1);
}
