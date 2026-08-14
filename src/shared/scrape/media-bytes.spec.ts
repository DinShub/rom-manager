import { checkMediaBytes, looksLikeText, sniffMediaBytes } from './media-bytes';

/** Bytes beginning with `signature`, padded so length is never the thing under test. */
function file(signature: readonly number[], size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(signature, 0);
  // Fill the tail with something binary, so `looksLikeText` has NULs to find.
  for (let index = signature.length; index < size; index++) {
    bytes[index] = index % 256;
  }
  return bytes;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('sniffMediaBytes', () => {
  it('recognises the formats a scrape actually receives', () => {
    expect(sniffMediaBytes(file([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('png');
    expect(sniffMediaBytes(file([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(sniffMediaBytes(file([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('gif');
    expect(sniffMediaBytes(file([0x42, 0x4d]))).toBe('bmp');
    expect(sniffMediaBytes(file([0x25, 0x50, 0x44, 0x46]))).toBe('pdf');
  });

  it('recognises webp and mp4, whose signatures are not at the start', () => {
    const webp = file([0x52, 0x49, 0x46, 0x46]);
    webp.set([0x57, 0x45, 0x42, 0x50], 8);
    expect(sniffMediaBytes(webp)).toBe('webp');

    const mp4 = file([0x00, 0x00, 0x00, 0x18]);
    mp4.set([0x66, 0x74, 0x79, 0x70], 4);
    expect(sniffMediaBytes(mp4)).toBe('mp4');
  });

  it('calls an error page what it is', () => {
    expect(sniffMediaBytes(text('<!DOCTYPE html><html><body>Quota exceeded'))).toBe('text');
    expect(sniffMediaBytes(text('<?xml version="1.0"?><error/>'))).toBe('text');
    expect(sniffMediaBytes(text('Erreur : quota journalier dépassé'))).toBe('text');
    // Real ones often start with a blank line or a BOM.
    expect(sniffMediaBytes(text('\n\n  <html>'))).toBe('text');
  });
});

describe('looksLikeText', () => {
  it('does not mistake binary for prose', () => {
    // A PNG's second byte is 'P' — a printable character — so "starts with a
    // letter" alone would be wrong. The NUL check is what settles it.
    expect(looksLikeText(file([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(looksLikeText(file([0xff, 0xd8, 0xff]))).toBe(false);
  });

  it('answers false for an empty body rather than guessing', () => {
    expect(looksLikeText(new Uint8Array(0))).toBe(false);
  });
});

describe('checkMediaBytes', () => {
  const png = file([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('accepts real artwork', () => {
    expect(checkMediaBytes(png)).toMatchObject({ ok: true, kind: 'png' });
  });

  it('refuses the HTML body ScreenScraper sends with a 200', () => {
    // The failure this exists for: written unchecked, it occupies the media slot
    // so fill-gaps never fetches the real cover again.
    const verdict = checkMediaBytes(text('<!DOCTYPE html><html>Daily quota reached</html>'));

    expect(verdict.ok).toBe(false);
    expect(verdict.kind).toBe('text');
    expect(verdict.reason).toMatch(/quota|web page/i);
  });

  it('refuses an empty body', () => {
    expect(checkMediaBytes(new Uint8Array(0)).ok).toBe(false);
  });

  it('accepts bytes it cannot identify, rather than policing formats', () => {
    // Not an image-format registry: a format ScreenScraper adds later must not
    // become a scrape failure the user cannot act on.
    expect(checkMediaBytes(file([0x01, 0x02, 0x03, 0x04])).ok).toBe(true);
  });

  it('refuses unidentifiable bytes that are also labelled as text', () => {
    // Told twice: unrecognised *and* declared `text/html`.
    expect(checkMediaBytes(file([0x01, 0x02, 0x03, 0x04]), 'text/html; charset=utf-8').ok).toBe(
      false,
    );
    // A mislabelled *real* PNG still gets through — the header corroborates, it
    // does not decide.
    expect(checkMediaBytes(png, 'text/html').ok).toBe(true);
  });
});
