import { resolveLibraryLayout } from './layout';
import { scanLibrary } from './scanner';
import { MemoryFs } from './testing/memory-fs';

const ROOT = '/card';
const OWN = { dataPath: `${ROOT}/Data`, gamelistsPath: `${ROOT}/gamelists` };
const ESDE = {
  dataPath: `${ROOT}/ES-DE/downloaded_media`,
  gamelistsPath: `${ROOT}/ES-DE/gamelists`,
};

const GAMELIST =
  '<?xml version="1.0"?>\n<gameList>\n\t<game>\n\t\t<path>./Zelda.gba</path>\n' +
  '\t\t<name>The Legend of Zelda</name>\n\t</game>\n</gameList>\n';

function exportedCard(): MemoryFs {
  return new MemoryFs()
    .addFile(`${ROOT}/Roms/gba/Zelda.gba`, { size: 4 })
    .addFile(`${ESDE.dataPath}/gba/covers/Zelda.png`, { size: 4 })
    .addFile(`${ESDE.gamelistsPath}/gba/gamelist.xml`, { content: GAMELIST });
}

describe('resolveLibraryLayout', () => {
  it('uses the app’s own folders when there is no ES-DE folder', async () => {
    const fs = new MemoryFs().addDirectory(`${ROOT}/Roms`);
    expect(await resolveLibraryLayout(fs, ROOT)).toMatchObject(OWN);
  });

  it('uses the ES-DE folder of an exported card', async () => {
    expect(await resolveLibraryLayout(exportedCard(), ROOT)).toMatchObject({
      ...ESDE,
      romsPath: `${ROOT}/Roms`,
    });
  });

  it('is not put off by empty Data/ and gamelists/ folders', async () => {
    const fs = exportedCard().addDirectory(OWN.dataPath).addDirectory(OWN.gamelistsPath);
    expect(await resolveLibraryLayout(fs, ROOT)).toMatchObject(ESDE);
  });

  it.each([
    ['media', `${OWN.dataPath}/gba/covers/Zelda.png`],
    ['gamelists', `${OWN.gamelistsPath}/gba/gamelist.xml`],
  ])('never switches a library that has its own %s beside an ES-DE install', async (_, file) => {
    const fs = exportedCard().addFile(file, { content: '' });
    expect(await resolveLibraryLayout(fs, ROOT)).toMatchObject(OWN);
  });

  it('stays on its own folders when they cannot be read', async () => {
    const fs = exportedCard().addDirectory(OWN.dataPath);
    const readDirectory = fs.readDirectory.bind(fs);
    fs.readDirectory = (path) =>
      path === OWN.dataPath ? Promise.reject(new Error('EPERM')) : readDirectory(path);
    expect(await resolveLibraryLayout(fs, ROOT)).toMatchObject(OWN);
  });

  it('gives a scan of an exported card its artwork and metadata', async () => {
    const result = await scanLibrary(exportedCard(), { rootPath: ROOT });
    expect(result.games['gba']?.[0]).toMatchObject({
      media: { covers: `${ESDE.dataPath}/gba/covers/Zelda.png` },
      metadata: { name: 'The Legend of Zelda' },
    });
  });
});
