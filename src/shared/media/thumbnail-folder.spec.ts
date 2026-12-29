import {
  THUMBNAIL_FOLDER_MARKER,
  isThumbnailEntryName,
  thumbnailFolderOwnership,
} from './thumbnail-folder';

/**
 * **Clear cache** deleted `<chosen folder>/thumbnails` whoever had made it. The
 * cache now only clears, trims or writes into a folder it can show is its own.
 */
describe('thumbnailFolderOwnership', () => {
  const entries = ['0123456789abcdef.png', 'fedcba9876543210.jpg'];

  it('owns a marked folder, whatever else is in it', () => {
    expect(thumbnailFolderOwnership([THUMBNAIL_FOLDER_MARKER, ...entries])).toBe('ours');
    expect(thumbnailFolderOwnership([THUMBNAIL_FOLDER_MARKER])).toBe('ours');
  });

  it('adopts an empty folder', () => {
    expect(thumbnailFolderOwnership([])).toBe('empty');
  });

  it('recognises a cache from before the marker by its contents alone', () => {
    // Existing caches must keep working — and be clearable — after the update.
    expect(thumbnailFolderOwnership(entries)).toBe('legacy');
    // A crash between write and rename leaves a temp sibling; still ours.
    expect(thumbnailFolderOwnership([...entries, '.0123456789abcdef.png.4120-7.tmp'])).toBe(
      'legacy',
    );
  });

  it('adopts a folder whose marker was cut off while being written', () => {
    expect(thumbnailFolderOwnership(['..rom-manager-thumbnails.4242-0.tmp'])).toBe('legacy');
  });

  it("refuses somebody else's folder — one stranger is enough", () => {
    expect(thumbnailFolderOwnership(['IMG_0001.jpg'])).toBe('foreign');
    expect(thumbnailFolderOwnership([...entries, 'holiday.png'])).toBe('foreign');
    expect(thumbnailFolderOwnership([...entries, 'Thumbs.db'])).toBe('foreign');
    expect(thumbnailFolderOwnership(['subfolder'])).toBe('foreign');
  });
});

describe('isThumbnailEntryName', () => {
  it('matches exactly what the cache writes', () => {
    expect(isThumbnailEntryName('0123456789abcdef.png')).toBe(true);
    expect(isThumbnailEntryName('0123456789abcdef.jpg')).toBe(true);
    expect(isThumbnailEntryName(THUMBNAIL_FOLDER_MARKER)).toBe(false);
    expect(isThumbnailEntryName('0123456789ABCDEF.png')).toBe(false);
    expect(isThumbnailEntryName('0123456789abcdef.png.bak')).toBe(false);
    expect(isThumbnailEntryName('cover.png')).toBe(false);
  });
});
