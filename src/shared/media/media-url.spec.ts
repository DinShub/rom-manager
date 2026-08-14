import { MEDIA_SCHEME, mediaFileUrl, mediaThumbnailUrl, parseMediaUrl } from './media-url';

describe('media URLs', () => {
  it('round-trips a Windows path through a file URL', () => {
    const path = 'D:\\Emulators Stuff\\Data\\gba\\covers\\Golden Sun.png';
    const parsed = parseMediaUrl(mediaFileUrl(path));

    expect(parsed).toEqual({ kind: 'file', path });
  });

  it('round-trips the characters a URL would otherwise treat as structure', () => {
    // Every one of these is real: `&` and `#` appear in ROM titles constantly,
    // `%` would be read as an escape, and non-Latin-1 defeats a plain `btoa`.
    const paths = [
      'D:\\Roms\\gba\\Pokémon Red & Blue #1 (100%).gba',
      'D:\\Roms\\nes\\ドラゴンクエスト.nes',
      'D:\\Roms\\snes\\Zelda — A Link to the Past ™.sfc',
      '/home/user/roms/game?query=no.zip',
    ];

    for (const path of paths) {
      expect(parseMediaUrl(mediaFileUrl(path))).toEqual({ kind: 'file', path });
    }
  });

  it('carries the requested size on a thumbnail URL', () => {
    const path = 'D:\\Roms\\gba\\cover.png';

    expect(parseMediaUrl(mediaThumbnailUrl(path, 320))).toEqual({
      kind: 'thumb',
      path,
      size: 320,
    });
  });

  it('versions a URL by mtime so a replaced file busts the browser cache (6.5)', () => {
    const path = 'D:\\Roms\\gba\\cover.png';
    const before = mediaFileUrl(path, 1000);
    const after = mediaFileUrl(path, 2000);

    // The URL changes with the file, even though the path did not.
    expect(before).not.toBe(after);
    expect(mediaFileUrl(path)).not.toContain('v=');
    // The version never selects bytes — both resolve to the same file — but it
    // is reported, because a versioned URL is immutable and may be cached
    // forever while an unversioned one may not.
    expect(parseMediaUrl(before)).toEqual({ kind: 'file', path, version: 1000 });
    expect(parseMediaUrl(mediaThumbnailUrl(path, 320, 2000))).toEqual({
      kind: 'thumb',
      path,
      size: 320,
      version: 2000,
    });
    expect(parseMediaUrl(mediaFileUrl(path))?.version).toBeUndefined();
  });

  it('reports no version for a `v=` that is not a number', () => {
    // Hand-typed, or a stale URL from an older build. Caching those forever on
    // the strength of an unreadable value is the one mistake worth avoiding.
    const path = 'D:\\Roms\\gba\\cover.png';

    expect(parseMediaUrl(`${mediaFileUrl(path)}?v=`)?.version).toBeUndefined();
    expect(parseMediaUrl(`${mediaFileUrl(path)}?v=soon`)?.version).toBeUndefined();
  });

  it('clamps a nonsensical size instead of asking the resizer for it', () => {
    const path = 'D:\\Roms\\gba\\cover.png';

    expect(parseMediaUrl(mediaThumbnailUrl(path, 0))?.size).toBe(16);
    expect(parseMediaUrl(mediaThumbnailUrl(path, 99999))?.size).toBe(2048);
    expect(parseMediaUrl(mediaThumbnailUrl(path, 240.6))?.size).toBe(241);
  });

  it('survives the URL parser lower-casing the host', () => {
    // The payload is base64url and case-sensitive, so it must not live in the
    // host — this test is the reason it does not.
    const path = 'D:\\Roms\\GBA\\MixedCase Name.png';
    const url = mediaFileUrl(path);

    expect(url.startsWith(`${MEDIA_SCHEME}://local/file/`)).toBe(true);
    expect(parseMediaUrl(new URL(url).toString())).toEqual({ kind: 'file', path });
  });

  it('rejects anything that is not a media URL', () => {
    expect(parseMediaUrl('https://example.com/file/abcd')).toBeUndefined();
    expect(parseMediaUrl('not a url')).toBeUndefined();
    expect(parseMediaUrl(`${MEDIA_SCHEME}://local/file/`)).toBeUndefined();
    expect(parseMediaUrl(`${MEDIA_SCHEME}://local/other/abcd`)).toBeUndefined();
    expect(parseMediaUrl(`${MEDIA_SCHEME}://local/file/!!!not-base64!!!`)).toBeUndefined();
  });
});
