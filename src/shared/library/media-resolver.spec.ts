import { readMediaCatalog } from './media-resolver';
import { MemoryFs } from './testing/memory-fs';

const MEDIA = 'L:/library/Data/gba';

async function catalogOf(files: Record<string, number>) {
  const fs = new MemoryFs();
  for (const [path, size] of Object.entries(files)) {
    fs.addFile(`${MEDIA}/${path}`, { size, mtimeMs: 1_700_000_000_000 + size });
  }
  return readMediaCatalog(fs, 'gba', MEDIA);
}

describe('media resolution', () => {
  it('resolves a basename across every media type and records mtimes', async () => {
    const catalog = await catalogOf({
      'covers/Golden Sun.png': 1,
      'videos/Golden Sun.mp4': 2,
      'manuals/Golden Sun.pdf': 3,
      '3dboxes/Golden Sun.jpg': 4,
    });

    const { media, mediaMtimeMs } = catalog.claim('Golden Sun');

    expect(media).toEqual({
      covers: `${MEDIA}/covers/Golden Sun.png`,
      videos: `${MEDIA}/videos/Golden Sun.mp4`,
      manuals: `${MEDIA}/manuals/Golden Sun.pdf`,
      '3dboxes': `${MEDIA}/3dboxes/Golden Sun.jpg`,
    });
    expect(mediaMtimeMs['covers']).toBe(1_700_000_000_001);
    expect(catalog.orphans()).toEqual([]);
  });

  it('picks the preferred extension when a basename has several files', async () => {
    const catalog = await catalogOf({
      'covers/Advance Wars.webp': 1,
      'covers/Advance Wars.jpg': 2,
      'covers/Advance Wars.png': 3,
    });

    expect(catalog.claim('Advance Wars').media['covers']).toBe(`${MEDIA}/covers/Advance Wars.png`);
    // The runners-up belong to a real game, so they are duplicates, not orphans.
    expect(catalog.orphans()).toEqual([]);
  });

  it('matches case-insensitively but prefers the exact spelling (§2.2)', async () => {
    const catalog = await catalogOf({
      'covers/golden sun (usa).png': 1,
      'titlescreens/GOLDEN SUN (USA).png': 2,
    });

    const { media } = catalog.claim('Golden Sun (USA)');
    expect(media['covers']).toBe(`${MEDIA}/covers/golden sun (usa).png`);
    expect(media['titlescreens']).toBe(`${MEDIA}/titlescreens/GOLDEN SUN (USA).png`);
  });

  it('prefers an exact-case match over a differently-cased one', async () => {
    const catalog = await catalogOf({
      'covers/golden sun.png': 1,
      'covers/Golden Sun.jpg': 2,
    });

    // `.png` outranks `.jpg`, but exact case outranks both.
    expect(catalog.claim('Golden Sun').media['covers']).toBe(`${MEDIA}/covers/Golden Sun.jpg`);
  });

  it('ignores files whose extension the media type does not accept', async () => {
    const catalog = await catalogOf({
      'covers/Golden Sun.txt': 1,
      'videos/Golden Sun.png': 2,
      'manuals/Golden Sun.png': 3,
    });

    expect(catalog.claim('Golden Sun').media).toEqual({});
    expect(catalog.orphans()).toEqual([]);
    expect(catalog.fileCount).toBe(0);
  });

  it('reports unclaimed media as orphans with their size (§2.3)', async () => {
    const catalog = await catalogOf({
      'covers/Kept.png': 10,
      'covers/Gone.png': 20,
      'videos/Gone.mp4': 30,
    });

    catalog.claim('Kept');

    expect(catalog.orphans()).toEqual([
      {
        system: 'gba',
        type: 'covers',
        basename: 'Gone',
        path: `${MEDIA}/covers/Gone.png`,
        size: 20,
      },
      {
        system: 'gba',
        type: 'videos',
        basename: 'Gone',
        path: `${MEDIA}/videos/Gone.mp4`,
        size: 30,
      },
    ]);
    expect(catalog.fileCount).toBe(3);
    expect(catalog.totalBytes).toBe(60);
  });

  it('treats a missing Data folder as no media, not an error', async () => {
    const catalog = await readMediaCatalog(new MemoryFs(), 'gba', 'L:/library/Data/gba');

    expect(catalog.fileCount).toBe(0);
    expect(catalog.claim('Anything').media).toEqual({});
    expect(catalog.orphans()).toEqual([]);
  });
});
