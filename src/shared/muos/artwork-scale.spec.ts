import {
  MUOS_ARTWORK_TARGETS,
  MUOS_PANEL_TARGETS,
  artworkTargetsFor,
  describeArtworkSaving,
  planArtworkResize,
  planImageResize,
} from './artwork-scale';

describe('downscaling artwork for a handheld (§22.9, task 26.1)', () => {
  it('shrinks a big scan to its target on the longest edge', () => {
    // A 1200×1600 box scan on a 480px target: the height is the longest edge.
    expect(planImageResize(1200, 1600, 480)).toEqual({ width: 360, height: 480 });
    expect(planImageResize(1600, 1200, 480)).toEqual({ width: 480, height: 360 });
  });

  it('never upscales — an already-smaller image is left alone', () => {
    // The whole negative rule: §18.3 promises a byte-for-byte copy, and this is
    // allowed to shrink an image, never to invent pixels.
    expect(planImageResize(320, 240, 480)).toBeUndefined();
    expect(planImageResize(100, 100, 480)).toBeUndefined();
  });

  it('leaves an image exactly at its target untouched', () => {
    expect(planImageResize(480, 320, 480)).toBeUndefined();
    expect(planImageResize(320, 480, 480)).toBeUndefined();
  });

  it('keeps the aspect ratio, and never lets an edge reach zero', () => {
    const wide = planImageResize(2000, 3, 480);
    expect(wide).toEqual({ width: 480, height: 1 });
    const tall = planImageResize(3, 2000, 480);
    expect(tall).toEqual({ width: 1, height: 480 });
  });

  it('answers undefined for dimensions it cannot read', () => {
    // A corrupt header decodes to 0×0; guessing there is worse than copying.
    for (const [width, height] of [
      [0, 0],
      [0, 500],
      [500, 0],
      [-10, 10],
      [Number.NaN, 100],
      [Number.POSITIVE_INFINITY, 100],
    ]) {
      expect(planImageResize(width!, height!, 480), `${width}×${height}`).toBeUndefined();
    }
  });

  it('treats a target of zero as "do not touch this"', () => {
    // Video's target is zero: it is never re-encoded here.
    expect(planImageResize(1920, 1080, 0)).toBeUndefined();
    expect(planArtworkResize('video', { width: 1920, height: 1080 })).toBeUndefined();
  });

  it('uses a per-kind target', () => {
    expect(MUOS_ARTWORK_TARGETS.box).toBeLessThan(MUOS_ARTWORK_TARGETS.splash);
    expect(planArtworkResize('box', { width: 1000, height: 1000 })).toEqual({
      width: MUOS_ARTWORK_TARGETS.box,
      height: MUOS_ARTWORK_TARGETS.box,
    });
    expect(planArtworkResize('splash', { width: 1000, height: 1000 })).toEqual({
      width: MUOS_ARTWORK_TARGETS.splash,
      height: MUOS_ARTWORK_TARGETS.splash,
    });
  });

  it('never targets more pixels than the panel that shows the image', () => {
    // The whole point of the option: artwork that overflows the device screen.
    // Every target must fit the panel's own longest edge.
    for (const [panel, longestEdge] of [
      ['sd', 640],
      ['hd', 1280],
    ] as const) {
      for (const [kind, target] of Object.entries(artworkTargetsFor(panel))) {
        expect(target, `${panel}/${kind}`).toBeLessThanOrEqual(longestEdge);
      }
    }
  });

  it('gives a bigger panel bigger targets, kind for kind', () => {
    const sd = artworkTargetsFor('sd');
    const hd = artworkTargetsFor('hd');
    for (const kind of ['box', 'preview', 'splash', 'grid'] as const) {
      expect(hd[kind], kind).toBeGreaterThan(sd[kind]);
    }
    // Video is never re-encoded, whatever the panel.
    expect(sd.video).toBe(0);
    expect(hd.video).toBe(0);
  });

  it('defaults to the smaller panel — too small beats overflowing the screen', () => {
    expect(artworkTargetsFor()).toEqual(MUOS_PANEL_TARGETS.sd);
    expect(MUOS_ARTWORK_TARGETS).toEqual(MUOS_PANEL_TARGETS.sd);
    // An unknown value from an older payload falls back rather than throwing.
    expect(artworkTargetsFor('720p' as never)).toEqual(MUOS_PANEL_TARGETS.sd);
  });

  it('resizes against the chosen panel, not a fixed table', () => {
    const size = { width: 1200, height: 1600 };
    const sd = planArtworkResize('box', size, artworkTargetsFor('sd'));
    const hd = planArtworkResize('box', size, artworkTargetsFor('hd'));
    expect(sd?.height).toBe(MUOS_PANEL_TARGETS.sd.box);
    expect(hd?.height).toBe(MUOS_PANEL_TARGETS.hd.box);
  });

  it('reports a saving only when there was one', () => {
    expect(describeArtworkSaving(0, 1000)).toBeUndefined();
    expect(describeArtworkSaving(10, 0)).toBeUndefined();
    expect(describeArtworkSaving(1, 512 * 1024)).toBe('512 KB smaller across 1 image');
    expect(describeArtworkSaving(318, 4.2 * 1024 * 1024)).toBe(
      '4.2 MB smaller across 318 images',
    );
  });
});
