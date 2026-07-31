import {
  baseUrlFor,
  describeFolderProblems,
  emptySyncthingConfig,
  findFolderById,
  findFolderByPath,
  parseSyncthingConfig,
} from './syncthing-config';

/**
 * A real Windows `config.xml` (version 52), trimmed to the elements this app
 * reads and with the secrets replaced. Every shape here — attributes rather than
 * child elements, `<folder>`/`<device>` as direct children of `<configuration>`,
 * a share list of nested `<device>` entries, and a `<versioning>` block with no
 * `<type>` meaning *off* — is copied from the live file rather than the docs.
 */
const REAL_CONFIG = `<configuration version="52">
    <folder id="2wmkx-ego2r" label="ra-saves" path="C:\\RetroArch-Win64\\saves" type="sendreceive" rescanIntervalS="3600" fsWatcherEnabled="true" fsWatcherDelayS="10" ignorePerms="false" autoNormalize="true">
        <filesystemType>basic</filesystemType>
        <device id="AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH" introducedBy="">
            <encryptionPassword></encryptionPassword>
        </device>
        <device id="IIIIIII-JJJJJJJ-KKKKKKK-LLLLLLL-MMMMMMM-NNNNNNN-OOOOOOO-PPPPPPP" introducedBy="">
            <encryptionPassword></encryptionPassword>
        </device>
        <minDiskFree unit="%">1</minDiskFree>
        <versioning>
            <cleanupIntervalS>3600</cleanupIntervalS>
            <fsPath></fsPath>
            <fsType>basic</fsType>
        </versioning>
        <maxConflicts>10</maxConflicts>
        <paused>false</paused>
        <markerName>.stfolder</markerName>
    </folder>
    <folder id="wej6g-dr7sb" label="ra-states" path="C:\\RetroArch-Win64\\states" type="sendonly" rescanIntervalS="3600" fsWatcherEnabled="false">
        <versioning type="simple">
            <param key="keep" val="10"></param>
        </versioning>
        <paused>true</paused>
    </folder>
    <folder id="" label="" path="" type="sendreceive" rescanIntervalS="3600">
    </folder>
    <device id="AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH" name="retroid" compression="metadata" introducer="false">
        <address>dynamic</address>
    </device>
    <device id="IIIIIII-JJJJJJJ-KKKKKKK-LLLLLLL-MMMMMMM-NNNNNNN-OOOOOOO-PPPPPPP" name="Din-PC" compression="metadata" introducer="false">
        <address>dynamic</address>
    </device>
    <gui enabled="true" tls="false" sendBasicAuthPrompt="false">
        <address>127.0.0.1:8384</address>
        <apikey>NOT-A-REAL-KEY</apikey>
        <theme>default</theme>
    </gui>
</configuration>
`;

/** muOS's own, as §23.12 describes it: the GUI bound beyond localhost, port 7070. */
const MUOS_CONFIG = `<configuration version="37">
    <device id="QQQQQQQ-RRRRRRR-SSSSSSS-TTTTTTT-UUUUUUU-VVVVVVV-WWWWWWW-XXXXXXX" name="muos" compression="metadata"></device>
    <gui enabled="true" tls="false">
        <address>0.0.0.0:7070</address>
        <apikey>DEVICE-KEY</apikey>
    </gui>
</configuration>
`;

describe("reading Syncthing's config.xml (§23.10, task 27.4)", () => {
  const config = parseSyncthingConfig(REAL_CONFIG);

  it('finds the front door: the address, the key, and a reachable base URL', () => {
    expect(config.guiAddress).toBe('127.0.0.1:8384');
    expect(config.baseUrl).toBe('http://127.0.0.1:8384');
    expect(config.apiKey).toBe('NOT-A-REAL-KEY');
    expect(config.version).toBe('52');
    expect(config.malformed).toBe(false);
  });

  it('reads folder settings from attributes, as the real file writes them', () => {
    expect(config.folders[0]).toEqual({
      id: '2wmkx-ego2r',
      label: 'ra-saves',
      path: 'C:\\RetroArch-Win64\\saves',
      type: 'sendreceive',
      paused: false,
      fsWatcherEnabled: true,
      deviceIds: [
        'AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH',
        'IIIIIII-JJJJJJJ-KKKKKKK-LLLLLLL-MMMMMMM-NNNNNNN-OOOOOOO-PPPPPPP',
      ],
    });
  });

  it('reads versioning off when the block has no type — the live default', () => {
    // This is exactly what the config on the machine this was written on said,
    // and exactly the state §23.4 calls the most important setting in the phase.
    expect(config.folders[0]?.versioning).toBeUndefined();
    expect(config.folders[1]?.versioning).toBe('simple');
  });

  it('drops the empty template folder rather than treating it as real', () => {
    expect(config.folders.map((folder) => folder.id)).toEqual(['2wmkx-ego2r', 'wej6g-dr7sb']);
  });

  it('lists the top-level devices, not the share-list entries', () => {
    expect(config.devices.map((device) => device.name)).toEqual(['retroid', 'Din-PC']);
  });

  it('finds a folder to adopt by path, case-insensitively as Windows is', () => {
    expect(findFolderByPath(config, 'c:\\retroarch-win64\\saves')?.id).toBe('2wmkx-ego2r');
    expect(findFolderByPath(config, 'D:\\Nothing')).toBeUndefined();
    expect(findFolderById(config, 'WEJ6G-DR7SB')?.label).toBe('ra-states');
  });

  it('says what is wrong with a folder rather than fixing it', () => {
    // `ra-states` is sendonly and paused, but its versioning *is* on.
    const problems = describeFolderProblems(config.folders[1]!);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('one way');
    expect(problems[1]).toContain('paused');

    // `ra-saves` is the live config's real shape: sendreceive, running, and no
    // versioning at all — one problem, and it is the one that loses data.
    const saves = describeFolderProblems(config.folders[0]!);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toContain('versioning is off');
  });
});

describe('the GUI address (§23.10, §23.12)', () => {
  it('turns a wildcard bind into something connectable', () => {
    // `0.0.0.0` means "listening on everything" — it is not an address to
    // connect to, and connecting to it fails on some machines and not others.
    expect(parseSyncthingConfig(MUOS_CONFIG).baseUrl).toBe('http://127.0.0.1:7070');
    expect(baseUrlFor('0.0.0.0:8384')).toBe('http://127.0.0.1:8384');
    expect(baseUrlFor(':8384')).toBe('http://127.0.0.1:8384');
    expect(baseUrlFor('::')).toBe('http://127.0.0.1');
  });

  it('honours the tls attribute', () => {
    expect(baseUrlFor('127.0.0.1:8384', true)).toBe('https://127.0.0.1:8384');
  });

  it('keeps a real host and an IPv6 literal', () => {
    expect(baseUrlFor('192.168.1.9:7070')).toBe('http://192.168.1.9:7070');
    expect(baseUrlFor('[fe80::1]:8384')).toBe('http://[fe80::1]:8384');
  });

  it('accepts an address already written as a URL, for the manual override', () => {
    expect(baseUrlFor('http://192.168.1.9:7070/')).toBe('http://192.168.1.9:7070');
  });

  it('refuses nonsense rather than building a URL out of it', () => {
    expect(baseUrlFor('')).toBeUndefined();
    expect(baseUrlFor('127.0.0.1:notaport')).toBeUndefined();
  });
});

describe('a config that cannot be understood (§6 applied to someone else\'s file)', () => {
  it('recovers what parsed from a file truncated mid-write', () => {
    const truncated = REAL_CONFIG.slice(0, REAL_CONFIG.indexOf('<gui'));
    const config = parseSyncthingConfig(truncated);
    expect(config.malformed).toBe(true);
    expect(config.apiKey).toBeUndefined();
    // The folders that did close are still usable — degrade, never throw.
    expect(config.folders.map((folder) => folder.id)).toContain('2wmkx-ego2r');
  });

  it('treats an unrelated document as unparseable rather than guessing', () => {
    for (const junk of ['', 'not xml at all', '<gameList><game/></gameList>']) {
      const config = parseSyncthingConfig(junk);
      expect(config.folders).toEqual([]);
      expect(config.devices).toEqual([]);
    }
  });

  it('has an empty shape for not-installed, which is a normal answer', () => {
    expect(emptySyncthingConfig()).toEqual({ folders: [], devices: [], malformed: false });
  });
});
