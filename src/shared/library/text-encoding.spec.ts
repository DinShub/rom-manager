import { parseGamelist } from './gamelist';
import { declaresUtf16, decodeTextFile, encodeTextFile } from './text-encoding';

function utf16(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set(littleEndian ? [0xff, 0xfe] : [0xfe, 0xff], 0);
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    bytes[2 + index * 2] = littleEndian ? unit & 0xff : unit >> 8;
    bytes[3 + index * 2] = littleEndian ? unit >> 8 : unit & 0xff;
  }
  return bytes;
}

const GAMELIST =
  '<?xml version="1.0" encoding="UTF-16"?>\r\n<gameList>\r\n\t<game>\r\n\t\t<path>./Pokémon.gba</path>\r\n\t\t<name>Pokémon</name>\r\n\t</game>\r\n</gameList>\r\n';

describe('decodeTextFile (review M12)', () => {
  it('reads a UTF-16 LE gamelist as text, not as bytes with NULs between them', () => {
    const text = decodeTextFile(utf16(GAMELIST, true));

    expect(text).toBe(`﻿${GAMELIST}`);
    const parsed = parseGamelist(text);
    expect(parsed.malformed).toBe(false);
    expect(parsed.entries[0]?.metadata.name).toBe('Pokémon');
  });

  it('reads UTF-16 BE too', () => {
    expect(decodeTextFile(utf16(GAMELIST, false))).toBe(`﻿${GAMELIST}`);
  });

  it('reads UTF-8 as before, keeping a byte-order mark it finds', () => {
    const plain = new TextEncoder().encode('<gameList/>');
    const marked = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);

    expect(decodeTextFile(plain)).toBe('<gameList/>');
    expect(decodeTextFile(marked)).toBe('﻿<gameList/>');
  });
});

describe('encodeTextFile (review M12)', () => {
  it('writes UTF-8 unless the declaration says otherwise', () => {
    expect(encodeTextFile('<gameList>é</gameList>')).toEqual(
      new TextEncoder().encode('<gameList>é</gameList>'),
    );
  });

  it('writes a file that declares UTF-16 back as UTF-16 LE, byte for byte', () => {
    const original = utf16(GAMELIST, true);

    expect(encodeTextFile(decodeTextFile(original))).toEqual(original);
    // A rewrite that lost the mark (the XML layer drops it) still gets one.
    expect(encodeTextFile(GAMELIST)).toEqual(original);
  });

  it('writes a file that declares UTF-16BE back big-endian', () => {
    const original = utf16(GAMELIST.replace('UTF-16', 'UTF-16BE'), false);
    expect(encodeTextFile(decodeTextFile(original))).toEqual(original);
  });

  it('recognises the usual spellings of the declaration', () => {
    expect(declaresUtf16(`<?xml version='1.0' encoding='utf-16le'?><a/>`)).toBe(true);
    expect(declaresUtf16('﻿<?xml version="1.0" encoding="UTF16"?>')).toBe(true);
    expect(declaresUtf16('<?xml version="1.0" encoding="UTF-8"?>')).toBe(false);
    expect(declaresUtf16('<gameList>encoding="UTF-16"</gameList>')).toBe(false);
  });
});
