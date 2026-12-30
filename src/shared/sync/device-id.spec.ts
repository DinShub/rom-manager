import {
  base32Encode,
  checkDerivedId,
  compactDeviceId,
  derFromPem,
  deviceIdFromHash,
  formatDeviceId,
  isValidDeviceId,
  luhn32,
  luhnify,
  sameDeviceId,
  unluhnify,
} from './device-id';

/**
 * Golden vectors, frozen after the derivation was **confirmed against real
 * Syncthing data** (task 27.8): run over the `cert.pem` in
 * `%LOCALAPPDATA%\Syncthing`, this code produced exactly the device id that
 * installation's own `config.xml` lists for itself. These vectors then protect
 * that verified behaviour from regressing.
 */
const ZERO_HASH = new Uint8Array(32);
const RAMP_HASH = Uint8Array.from({ length: 32 }, (_, index) => index);

const ZERO_ID = 'AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA-AAAAAAA';
const RAMP_ID = 'AAAQEAY-EAUDAOB-CAJBIFQ-YDIOB4B-IBCEQTC-QKRMFYX-YDENBWH-A5DYPQG';

describe('device ids (§23.11, task 27.8)', () => {
  it('derives the id a certificate produces: 8 dashed groups of 7', () => {
    expect(deviceIdFromHash(ZERO_HASH)).toBe(ZERO_ID);
    expect(deviceIdFromHash(RAMP_HASH)).toBe(RAMP_ID);
    expect(deviceIdFromHash(RAMP_HASH)).toHaveLength(63);
  });

  it('refuses a hash that is not a SHA-256', () => {
    expect(deviceIdFromHash(new Uint8Array(16))).toBeUndefined();
    expect(deviceIdFromHash(new Uint8Array(33))).toBeUndefined();
  });

  it('encodes base32 the way RFC 4648 does — 32 bytes to 52 characters', () => {
    expect(base32Encode(ZERO_HASH)).toBe('A'.repeat(52));
    expect(base32Encode(RAMP_HASH)).toHaveLength(52);
    expect(base32Encode(RAMP_HASH).startsWith('AAAQEAYEAUDAO')).toBe(true);
  });

  it('round-trips the Luhn check characters', () => {
    const raw = base32Encode(RAMP_HASH);
    const luhnified = luhnify(raw)!;
    expect(luhnified).toHaveLength(56);
    expect(unluhnify(luhnified)).toBe(raw);
    expect(luhn32('AAAAAAAAAAAAA')).toBe('A');
  });

  it('catches the single-character typo somebody makes reading a handheld screen', () => {
    // This is the whole reason check characters exist here: a bad id is caught
    // at the paste, not as a device that mysteriously never connects.
    expect(isValidDeviceId(RAMP_ID)).toBe(true);
    const typo = RAMP_ID.replace('AAAQEAY', 'AAAQEAZ');
    expect(typo).not.toBe(RAMP_ID);
    expect(isValidDeviceId(typo)).toBe(false);
  });

  it('rejects anything of the wrong length or alphabet', () => {
    for (const bad of [
      '',
      'nope',
      RAMP_ID.slice(0, 40),
      `${RAMP_ID}A`,
      RAMP_ID.replace('A', '1'),
    ]) {
      expect(isValidDeviceId(bad)).toBe(false);
    }
  });

  it('accepts an id however it was pasted, and normalises it', () => {
    const messy = ` ${RAMP_ID.replace(/-/g, '').toLowerCase()} `;
    expect(isValidDeviceId(messy)).toBe(true);
    expect(formatDeviceId(messy)).toBe(RAMP_ID);
    expect(compactDeviceId(RAMP_ID)).toHaveLength(56);
    expect(sameDeviceId(messy, RAMP_ID)).toBe(true);
  });
});

describe('reading a certificate off the card (§23.12)', () => {
  it('extracts the DER bytes from a PEM', () => {
    const pem = `-----BEGIN CERTIFICATE-----\nAAECAwQF\n-----END CERTIFICATE-----\n`;
    expect([...derFromPem(pem)!]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('treats a missing or half-written cert.pem as a normal state, not an error', () => {
    // Falls back to §23.11's paste rather than failing the pairing flow.
    for (const junk of [
      '',
      'not a certificate',
      '-----BEGIN CERTIFICATE-----\n\n-----END CERTIFICATE-----',
    ]) {
      expect(derFromPem(junk)).toBeUndefined();
    }
  });
});

describe('cross-checking a derived id (§23.11)', () => {
  it('confirms it against the one device a fresh config lists — itself', () => {
    expect(checkDerivedId(RAMP_ID, [RAMP_ID])).toEqual({ status: 'confirmed', id: RAMP_ID });
    // However either side wrote it.
    expect(checkDerivedId(RAMP_ID, [RAMP_ID.replace(/-/g, '')]).status).toBe('confirmed');
  });

  it('reports a mismatch rather than writing an id nobody will connect to', () => {
    const check = checkDerivedId(RAMP_ID, [ZERO_ID]);
    expect(check).toEqual({ status: 'mismatch', id: RAMP_ID, configured: ZERO_ID });
  });

  it('says unconfirmed — never mismatch — when there is nothing to compare against', () => {
    expect(checkDerivedId(RAMP_ID, []).status).toBe('unconfirmed');
    // An already-paired card has more than its own entry, so a non-match proves
    // nothing either way.
    expect(checkDerivedId(RAMP_ID, [ZERO_ID, RAMP_ID.replace('Q', 'R')]).status).toBe(
      'unconfirmed',
    );
  });
});
