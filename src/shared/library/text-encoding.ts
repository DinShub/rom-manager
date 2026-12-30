/**
 * Bytes ⇄ text for the library's text files — `gamelist.xml` above all (§6).
 *
 * Node's `readFile(path, 'utf8')` reads everything as UTF-8. A gamelist saved
 * as UTF-16 (Notepad's "Unicode", some Windows scrapers) then decodes to a NUL
 * between every character: no `<gameList>` to be found, and the next write used
 * to start the file over from nothing. So the byte-order mark decides:
 *
 * - `FF FE` / `FE FF` — UTF-16 LE / BE, decoded as such. The mark is kept as a
 *   leading U+FEFF, exactly as Node keeps a UTF-8 one, so the text round-trips.
 * - anything else — UTF-8, a UTF-8 mark kept, invalid bytes replaced (what Node
 *   did before, unchanged).
 *
 * The way back mirrors it: text whose XML declaration says UTF-16 is written as
 * UTF-16 with its mark — BE when it says `UTF-16BE`, LE otherwise — so a file never ends up labelled one encoding and
 * written in another; everything else is UTF-8. Node-free, so it is tested here
 * and used by the main process's filesystem port.
 */

const BYTE_ORDER_MARK = '\ufeff';

/** Decodes a text file's bytes, honouring a UTF-16 byte-order mark. */
export function decodeTextFile(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return BYTE_ORDER_MARK + decodeUtf16(bytes.subarray(2), true);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return BYTE_ORDER_MARK + decodeUtf16(bytes.subarray(2), false);
  }
  // `ignoreBOM` keeps a UTF-8 mark in the text, as `readFile(…, 'utf8')` did.
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

/** Encodes text for writing in the encoding its XML declaration names, else UTF-8. */
export function encodeTextFile(text: string): Uint8Array {
  if (!declaresUtf16(text)) {
    return new TextEncoder().encode(text);
  }
  const body = text.startsWith(BYTE_ORDER_MARK) ? text : BYTE_ORDER_MARK + text;
  const bigEndian = UTF16_DECLARATION.exec(text)?.[1]?.toLowerCase() === 'be';
  const [low, high] = bigEndian ? [1, 0] : [0, 1];
  const bytes = new Uint8Array(body.length * 2);
  for (let index = 0; index < body.length; index++) {
    const unit = body.charCodeAt(index);
    bytes[index * 2 + low] = unit & 0xff;
    bytes[index * 2 + high] = unit >> 8;
  }
  return bytes;
}

const UTF16_DECLARATION = /^\ufeff?\s*<\?xml\b[^>]*\bencoding\s*=\s*["']utf-?16(le|be)?["']/i;

/** True when the text opens with an XML declaration naming UTF-16. */
export function declaresUtf16(text: string): boolean {
  return UTF16_DECLARATION.test(text);
}

function decodeUtf16(bytes: Uint8Array, littleEndian: boolean): string {
  const units = Math.floor(bytes.length / 2);
  const chunks: string[] = [];
  // In slices, so a multi-megabyte gamelist never builds one giant argument list.
  const CHUNK = 8192;
  for (let start = 0; start < units; start += CHUNK) {
    const end = Math.min(units, start + CHUNK);
    const codes = new Array<number>(end - start);
    for (let unit = start; unit < end; unit++) {
      const low = bytes[unit * 2] ?? 0;
      const high = bytes[unit * 2 + 1] ?? 0;
      codes[unit - start] = littleEndian ? low | (high << 8) : (low << 8) | high;
    }
    chunks.push(String.fromCharCode(...codes));
  }
  return chunks.join('');
}
