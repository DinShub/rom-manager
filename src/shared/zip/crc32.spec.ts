import { CRC32_INITIAL, crc32, crc32Final, crc32Hex, crc32Update } from './crc32';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('crc32', () => {
  // The canonical IEEE CRC-32 vectors — the same numbers `cksum`, gzip and any
  // ZIP tool would compute, which is the whole point of matching them exactly.
  it('matches the standard test vectors', () => {
    expect(crc32(bytes(''))).toBe(0x00000000);
    expect(crc32(bytes('123456789'))).toBe(0xcbf43926);
    expect(crc32(bytes('a'))).toBe(0xe8b7be43);
    expect(crc32(bytes('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
  });

  it('renders eight-character lower-case hex, zero-padded', () => {
    expect(crc32Hex(bytes('123456789'))).toBe('cbf43926');
    // A value whose top byte is zero must still be eight characters wide.
    expect(crc32Hex(bytes('')).length).toBe(8);
    expect(crc32Hex(bytes(''))).toBe('00000000');
  });

  it('folds chunk by chunk to the same result as the whole buffer', () => {
    const whole = bytes('The quick brown fox jumps over the lazy dog');
    let running = CRC32_INITIAL;
    for (let index = 0; index < whole.length; index++) {
      running = crc32Update(running, whole.subarray(index, index + 1));
    }
    expect(crc32Final(running)).toBe(crc32(whole));
  });

  it('is stable across an arbitrary chunk boundary', () => {
    const whole = bytes('123456789');
    const split = crc32Final(
      crc32Update(crc32Update(CRC32_INITIAL, whole.subarray(0, 4)), whole.subarray(4)),
    );
    expect(split).toBe(0xcbf43926);
  });
});
