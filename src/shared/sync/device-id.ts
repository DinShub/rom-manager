/**
 * Deriving a Syncthing device id from its certificate (§23.11, task 27.8).
 *
 * Pairing is mutual, and **the direction is not symmetric**: `cluster/pending/
 * devices` only lists devices that already *tried to connect*, which they do
 * only if they already know your id — so an unconfigured handheld never
 * announces itself first. The workable order is **PC first**, and that needs the
 * handheld's id before the handheld has ever spoken to the PC.
 *
 * It is on the card. muOS bind-mounts `syncthing` from `<card>/MUOS/syncthing`
 * (§23.12), so `cert.pem` sits beside `config.xml`, and a device id is nothing
 * more than a formatting of that certificate's SHA-256:
 *
 *   1. SHA-256 of the certificate's **DER** bytes (not the PEM text) → 32 bytes;
 *   2. base32 (RFC 4648, upper case, no padding) → 52 characters;
 *   3. every 13th position gets a **Luhn mod-32 check character** appended,
 *      making 4 groups of 13 → 56, written as 8 dashed groups of 7.
 *
 * Node-free: the hash arrives as bytes, because `crypto` is the main process's
 * business and this file is unit-tested in the renderer's environment. The
 * derivation is **cross-checked against the single `<device>` entry a fresh muOS
 * config carries** (§23.11) — so a wrong answer is caught on the spot rather
 * than shipped as a device that mysteriously never connects.
 */

/** RFC 4648 base32, which is what Syncthing uses for the whole id. */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The unluhnified id is 52 characters; with check characters, 56. */
const RAW_LENGTH = 52;
const GROUP_LENGTH = 13;

/**
 * The dashed form: 8 groups of 7. `formatDeviceId` produces it and
 * `parseDeviceId` accepts it with or without the dashes, in any case.
 */
export function formatDeviceId(id: string): string {
  const compact = compactDeviceId(id);
  if (compact.length !== 56) {
    return compact;
  }
  return (compact.match(/.{7}/g) ?? []).join('-');
}

/** Strips dashes, spaces and case — the form every comparison uses. */
export function compactDeviceId(id: string): string {
  return id.replace(/[\s-]/g, '').toUpperCase();
}

/** Two ids naming the same device, however either was written. */
export function sameDeviceId(a: string, b: string): boolean {
  return compactDeviceId(a) === compactDeviceId(b);
}

/**
 * Whether a string is a well-formed device id — length, alphabet **and** check
 * characters. The check characters are the point: they catch the transcription
 * error somebody makes reading 63 characters off a handheld screen, at the paste
 * rather than as a device that never connects.
 */
export function isValidDeviceId(id: string): boolean {
  const compact = compactDeviceId(id);
  if (compact.length !== 56 || ![...compact].every((char) => BASE32_ALPHABET.includes(char))) {
    return false;
  }
  return unluhnify(compact) !== undefined;
}

/**
 * The 52-character id with its check characters verified and removed, or
 * `undefined` if any group fails. Exported for the tests that prove a
 * single-character typo is caught.
 */
export function unluhnify(compact: string): string | undefined {
  if (compact.length !== 56) {
    return undefined;
  }
  let result = '';
  for (let group = 0; group < 4; group += 1) {
    const chunk = compact.slice(group * 14, group * 14 + 13);
    const check = compact[group * 14 + 13];
    if (check === undefined || luhn32(chunk) !== check) {
      return undefined;
    }
    result += chunk;
  }
  return result;
}

/** The inverse: 52 characters in, 56 with check characters out. */
export function luhnify(raw: string): string | undefined {
  if (raw.length !== RAW_LENGTH) {
    return undefined;
  }
  let result = '';
  for (let group = 0; group < 4; group += 1) {
    const chunk = raw.slice(group * GROUP_LENGTH, (group + 1) * GROUP_LENGTH);
    result += chunk + luhn32(chunk);
  }
  return result;
}

/**
 * Syncthing's Luhn mod-N over the base32 alphabet — the same algorithm as a
 * credit-card check digit, with N = 32.
 */
export function luhn32(value: string): string {
  let factor = 1;
  let sum = 0;
  const n = BASE32_ALPHABET.length;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    const codepoint = BASE32_ALPHABET.indexOf(value[index]!);
    if (codepoint === -1) {
      return '';
    }
    let addend = factor * codepoint;
    factor = factor === 2 ? 1 : 2;
    addend = Math.floor(addend / n) + (addend % n);
    sum += addend;
  }
  const remainder = sum % n;
  return BASE32_ALPHABET[(n - remainder) % n]!;
}

/**
 * The device id for a certificate, given the SHA-256 of its DER bytes.
 *
 * The hash comes in rather than being computed here, which keeps this file
 * Node-free and, more usefully, makes the whole derivation testable from a known
 * digest without a certificate at all.
 */
export function deviceIdFromHash(sha256: Uint8Array): string | undefined {
  if (sha256.length !== 32) {
    return undefined;
  }
  const raw = base32Encode(sha256);
  const luhnified = luhnify(raw);
  return luhnified === undefined ? undefined : formatDeviceId(luhnified);
}

/**
 * The DER bytes inside a PEM certificate.
 *
 * Returns `undefined` for anything that is not one — a card whose `cert.pem` is
 * missing or half-written is a normal state that falls back to §23.11's paste,
 * not an error.
 */
export function derFromPem(pem: string): Uint8Array | undefined {
  const match = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(pem);
  if (match === null) {
    return undefined;
  }
  const body = match[1]!.replace(/[\s]/g, '');
  if (body === '') {
    return undefined;
  }
  try {
    return base64Decode(body);
  } catch {
    return undefined;
  }
}

/** RFC 4648 base32, no padding — 32 bytes in, 52 characters out. */
export function base32Encode(bytes: Uint8Array): string {
  let result = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    result += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return result;
}

/** What a derived id was checked against, so a wrong answer is caught (§23.11). */
export type DerivationCheck =
  | { readonly status: 'confirmed'; readonly id: string }
  | { readonly status: 'unconfirmed'; readonly id: string; readonly reason: string }
  | { readonly status: 'mismatch'; readonly id: string; readonly configured: string };

/**
 * Cross-checks a derived id against the `<device>` entries in the same
 * `config.xml`.
 *
 * A fresh Syncthing config has exactly **one** device — itself — so a derived id
 * has something to be verified against on the spot. `mismatch` is the outcome
 * that matters: it means the derivation is wrong (or the wrong `cert.pem` was
 * read), and the app must fall back to asking rather than write a device id
 * nobody will ever connect to.
 */
export function checkDerivedId(
  derived: string,
  configuredIds: readonly string[],
): DerivationCheck {
  if (configuredIds.some((id) => sameDeviceId(id, derived))) {
    return { status: 'confirmed', id: formatDeviceId(derived) };
  }
  if (configuredIds.length === 0) {
    return {
      status: 'unconfirmed',
      id: formatDeviceId(derived),
      reason: 'the config on the card lists no device to check it against',
    };
  }
  if (configuredIds.length > 1) {
    // Already paired with something: "its own id" is no longer the only entry,
    // so a non-match proves nothing either way.
    return {
      status: 'unconfirmed',
      id: formatDeviceId(derived),
      reason: 'the card is already paired with other devices, so there is no single id to compare',
    };
  }
  return {
    status: 'mismatch',
    id: formatDeviceId(derived),
    configured: formatDeviceId(configuredIds[0]!),
  };
}

/** Base64 → bytes, without Node's `Buffer` or the DOM's `atob`. */
function base64Decode(value: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = value.replace(/=+$/, '');
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index === -1) {
      throw new Error('not base64');
    }
    buffer = (buffer << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(bytes);
}
