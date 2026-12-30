// Generates the application's icon assets from a single vector-ish description —
// no image libraries, no committed binaries, the same roll-your-own ethos as the
// project's ZIP/PNG/CRC code (`src/shared/zip`). Everything here is pure Node
// built-ins: a tiny software rasterizer paints the mark into an RGBA buffer, a
// from-scratch PNG encoder DEFLATE-compresses it, and a from-scratch ICO encoder
// wraps those PNGs (Vista+ icons may embed PNG-compressed entries).
//
// Outputs (run: `node scripts/make-icons.mjs`):
//   build/icon.png       512x512 — electron-builder derives platform icons from it
//   build/icon.ico       256/64/48/32/16 multi-size app icon
//   public/favicon.ico   48/32/16 multi-size favicon (overwritten)
//
// The mark: a rounded-square tile with a vertical purple gradient (brand 600 ->
// 800), and a centred light-lavender game-cartridge glyph — a rounded body with
// a slot notched out of the top and three purple label bars. Edges are
// anti-aliased by supersampling: every shape is sampled at 4x-8x resolution and
// box-averaged down in premultiplied alpha, so tile corners stay smooth and the
// glyph never fringes against the gradient.

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3) — the polynomial PNG shares with ZIP/gzip. Same reflected
// table the project's `src/shared/zip/crc32.ts` builds; reimplemented here
// because a standalone .mjs build script cannot import the TypeScript sources.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of a whole buffer, as an unsigned 32-bit number. */
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG encoder — 8-bit RGBA (colour type 6), single IDAT, adaptive row filters.
// ---------------------------------------------------------------------------

/** The Paeth predictor (PNG spec 9.4) over the three neighbouring bytes. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** A length-prefixed, CRC-suffixed PNG chunk: `len | type | data | crc`. */
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/**
 * Encodes an RGBA pixel buffer (`width*height*4` bytes) as a PNG. Each scanline
 * is tried against all five filter types and the one with the smallest sum of
 * absolute signed residuals is kept — the standard heuristic, which keeps the
 * gradient-and-flat-colour mark down to a few kilobytes once DEFLATE runs.
 */
function pngEncode(width, height, rgba) {
  const bpp = 4;
  const stride = width * bpp;
  const filtered = Buffer.alloc((stride + 1) * height);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const cand = Array.from({ length: 5 }, () => new Uint8Array(stride));

  for (let y = 0; y < height; y++) {
    for (let i = 0; i < stride; i++) cur[i] = rgba[y * stride + i];

    for (let i = 0; i < stride; i++) {
      const x = cur[i];
      const a = i >= bpp ? cur[i - bpp] : 0; // byte to the left
      const b = prev[i]; // byte above
      const c = i >= bpp ? prev[i - bpp] : 0; // byte up-left
      cand[0][i] = x; // None
      cand[1][i] = (x - a) & 0xff; // Sub
      cand[2][i] = (x - b) & 0xff; // Up
      cand[3][i] = (x - ((a + b) >> 1)) & 0xff; // Average
      cand[4][i] = (x - paeth(a, b, c)) & 0xff; // Paeth
    }

    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      let score = 0;
      const arr = cand[f];
      for (let i = 0; i < stride; i++) {
        const v = arr[i];
        score += v < 128 ? v : 256 - v; // treat the byte as signed
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }

    filtered[y * (stride + 1)] = best;
    filtered.set(cand[best], y * (stride + 1) + 1);
    prev.set(cur);
  }

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: truecolour with alpha (RGBA)
  // ihdr[10..12] already 0: compression, filter, interlace — all baseline.
  const idat = deflateSync(filtered, { level: 9 });

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// ICO encoder — an ICONDIR header, one 16-byte ICONDIRENTRY per image, then the
// image blobs. Each blob is a full PNG (Vista+ supports PNG-compressed entries),
// so one code path covers every size without a separate BMP encoder.
// ---------------------------------------------------------------------------

/** @param images {{ size: number, png: Buffer }[]} sorted however you like. */
function icoEncode(images) {
  const count = images.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(count, 4);

  const dir = Buffer.alloc(count * 16);
  let offset = 6 + count * 16; // image data starts after the directory
  const blobs = [];

  images.forEach((img, i) => {
    const e = i * 16;
    dir[e + 0] = img.size >= 256 ? 0 : img.size; // width  (0 encodes 256)
    dir[e + 1] = img.size >= 256 ? 0 : img.size; // height (0 encodes 256)
    dir[e + 2] = 0; // palette colour count (0 for a true-colour image)
    dir[e + 3] = 0; // reserved
    dir.writeUInt16LE(1, e + 4); // colour planes
    dir.writeUInt16LE(32, e + 6); // bits per pixel
    dir.writeUInt32LE(img.png.length, e + 8); // bytes in the image blob
    dir.writeUInt32LE(offset, e + 12); // offset of the blob from file start
    offset += img.png.length;
    blobs.push(img.png);
  });

  return Buffer.concat([header, dir, ...blobs]);
}

// ---------------------------------------------------------------------------
// Software rasterizer — fills geometric primitives into an RGBA buffer with
// source-over compositing, anti-aliasing by supersampling. The canvas works at
// `ss` samples per pixel per axis; `toRGBA()` box-averages down in premultiplied
// alpha so partially covered edge pixels get the right colour and coverage.
// ---------------------------------------------------------------------------

const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
const round255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
const lerp = (a, b, t) => a + (b - a) * t;

/** Normalises a paint (an `[r,g,b(,a)]` colour or an `(x,y) => colour` fn). */
function toPaintFn(paint) {
  const withAlpha = (p) => (p.length >= 4 ? p : [p[0], p[1], p[2], 255]);
  if (typeof paint === 'function') return (x, y) => withAlpha(paint(x, y));
  const fixed = withAlpha(paint);
  return () => fixed;
}

/**
 * Is `(px, py)` inside the rounded rectangle `[x0,y0]-[x1,y1]` with corner
 * radius `r`? The nearest point on the rectangle inset by `r` is the clamp of
 * the sample into that inner box; the sample is inside when it lies within `r`
 * of that point — one test that covers the flat edges and the four corners.
 */
function insideRoundRect(px, py, x0, y0, x1, y1, r) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const cx = Math.min(Math.max(px, x0 + r), x1 - r);
  const cy = Math.min(Math.max(py, y0 + r), y1 - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

class Canvas {
  constructor(width, height, ss) {
    this.width = width;
    this.height = height;
    this.ss = ss;
    this.W = width * ss;
    this.H = height * ss;
    this.buf = new Uint8Array(this.W * this.H * 4); // straight-alpha, transparent
  }

  /** Source-over composite of one sample at supersample pixel index `i`. */
  #blend(i, r, g, b, a) {
    if (a <= 0) return;
    const j = i * 4;
    const sa = a / 255;
    const da = this.buf[j + 3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0) return;
    const mix = (s, d) => round255((s * sa + d * da * (1 - sa)) / outA);
    this.buf[j] = mix(r, this.buf[j]);
    this.buf[j + 1] = mix(g, this.buf[j + 1]);
    this.buf[j + 2] = mix(b, this.buf[j + 2]);
    this.buf[j + 3] = round255(outA * 255);
  }

  /** Runs `test(tx, ty)` over the supersamples in a target-space bounding box. */
  #fill(x0, y0, x1, y1, paint, test) {
    const p = toPaintFn(paint);
    const ss = this.ss;
    const ix0 = Math.max(0, Math.floor(x0 * ss));
    const iy0 = Math.max(0, Math.floor(y0 * ss));
    const ix1 = Math.min(this.W, Math.ceil(x1 * ss));
    const iy1 = Math.min(this.H, Math.ceil(y1 * ss));
    for (let iy = iy0; iy < iy1; iy++) {
      for (let ix = ix0; ix < ix1; ix++) {
        const tx = (ix + 0.5) / ss;
        const ty = (iy + 0.5) / ss;
        if (!test(tx, ty)) continue;
        const col = p(tx, ty);
        this.#blend(iy * this.W + ix, col[0], col[1], col[2], col[3]);
      }
    }
  }

  fillRect(x, y, w, h, paint) {
    this.#fill(x, y, x + w, y + h, paint, () => true);
  }

  fillRoundRect(x, y, w, h, r, paint) {
    this.#fill(x, y, x + w, y + h, paint, (tx, ty) =>
      insideRoundRect(tx, ty, x, y, x + w, y + h, r),
    );
  }

  fillCircle(cx, cy, r, paint) {
    this.#fill(cx - r, cy - r, cx + r, cy + r, paint, (tx, ty) => {
      const dx = tx - cx;
      const dy = ty - cy;
      return dx * dx + dy * dy <= r * r;
    });
  }

  /** Box-downsamples to `width x height` in premultiplied alpha (no fringing). */
  toRGBA() {
    const { width, height, ss, W, buf } = this;
    const out = new Uint8Array(width * height * 4);
    const n = ss * ss;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let accA = 0;
        let accR = 0;
        let accG = 0;
        let accB = 0;
        for (let sy = 0; sy < ss; sy++) {
          for (let sx = 0; sx < ss; sx++) {
            const si = ((y * ss + sy) * W + (x * ss + sx)) * 4;
            const a = buf[si + 3];
            accA += a;
            accR += buf[si] * a;
            accG += buf[si + 1] * a;
            accB += buf[si + 2] * a;
          }
        }
        const di = (y * width + x) * 4;
        out[di + 3] = Math.round(accA / n);
        if (accA === 0) continue; // fully transparent -> leave RGB at 0
        out[di] = Math.round(accR / accA);
        out[di + 1] = Math.round(accG / accA);
        out[di + 2] = Math.round(accB / accA);
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// The mark. Brand palette from `src/app/theme.ts`.
// ---------------------------------------------------------------------------

const TILE_TOP = [0x93, 0x33, 0xea]; // primary 600 #9333ea
const TILE_BOTTOM = [0x6b, 0x21, 0xa8]; // primary 800 #6b21a8
const BODY = [0xf3, 0xe8, 0xff]; // primary 100 #f3e8ff — light lavender cartridge
const LABEL = [0x7e, 0x22, 0xce]; // primary 700 #7e22ce — label bars

/** Renders the icon at `size x size` and returns its RGBA pixel buffer. */
function drawMark(size) {
  // More samples at small sizes, where every edge lands on few pixels.
  const ss = size >= 256 ? 4 : 8;
  const c = new Canvas(size, size, ss);
  const S = size;

  // Rounded-square tile with a small transparent margin, filled top-to-bottom
  // with the vertical purple gradient.
  const margin = 0.045 * S;
  const tileR = 0.2 * S;
  const gradient = (_x, y) => {
    const t = clamp01((y - margin) / (S - 2 * margin));
    return [
      round255(lerp(TILE_TOP[0], TILE_BOTTOM[0], t)),
      round255(lerp(TILE_TOP[1], TILE_BOTTOM[1], t)),
      round255(lerp(TILE_TOP[2], TILE_BOTTOM[2], t)),
    ];
  };
  c.fillRoundRect(margin, margin, S - 2 * margin, S - 2 * margin, tileR, gradient);

  // Cartridge body — a portrait rounded rectangle, generously padded inside the
  // tile.
  const cw = 0.42 * S;
  const ch = 0.52 * S;
  const bx = (S - cw) / 2;
  const by = (S - ch) / 2;
  c.fillRoundRect(bx, by, cw, ch, 0.075 * S, BODY);

  // Slot notched out of the top centre: repaint that strip with the very same
  // gradient so it reads as a bite taken out of the body, seamless with the tile.
  const nw = 0.2 * S;
  const nh = 0.09 * S;
  c.fillRect((S - nw) / 2, by, nw, nh, gradient);

  // Three horizontal label bars low on the body.
  const lw = 0.24 * S;
  const lh = 0.045 * S;
  const lx = (S - lw) / 2;
  const groupCenter = by + 0.62 * ch;
  const spacing = 0.145 * ch;
  for (const cy of [groupCenter - spacing, groupCenter, groupCenter + spacing]) {
    c.fillRoundRect(lx, cy - lh / 2, lw, lh, lh / 2, LABEL);
  }

  return c.toRGBA();
}

// ---------------------------------------------------------------------------
// Generate, write, and verify.
// ---------------------------------------------------------------------------

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'build');
const publicDir = path.join(root, 'public');

/** Builds a PNG blob for one square size, memoised so the ICOs share renders. */
const pngCache = new Map();
function pngFor(size) {
  let png = pngCache.get(size);
  if (!png) {
    png = pngEncode(size, size, drawMark(size));
    pngCache.set(size, png);
  }
  return png;
}

mkdirSync(buildDir, { recursive: true });

const iconPng = pngFor(512);
writeFileSync(path.join(buildDir, 'icon.png'), iconPng);

const appIco = icoEncode([256, 64, 48, 32, 16].map((size) => ({ size, png: pngFor(size) })));
writeFileSync(path.join(buildDir, 'icon.ico'), appIco);

const favIco = icoEncode([48, 32, 16].map((size) => ({ size, png: pngFor(size) })));
writeFileSync(path.join(publicDir, 'favicon.ico'), favIco);

// --- Verification: headers, sizes, and (for ICOs) every embedded blob. -------

const hex = (buf, n) =>
  [...buf.subarray(0, n)].map((b) => b.toString(16).padStart(2, '0')).join(' ');

let failures = 0;
function check(label, ok) {
  console.log(`  ${ok ? 'OK ' : 'BAD'}  ${label}`);
  if (!ok) failures++;
}

function verifyPng(file) {
  const buf = readFileSync(file);
  console.log(`\n${path.relative(root, file)} — ${buf.length} bytes`);
  console.log(`  head: ${hex(buf, 8)}`);
  check(
    'PNG signature 89 50 4e 47',
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
  );
  check('non-trivial size (> 1 KB)', buf.length > 1024);
}

function verifyIco(file) {
  const buf = readFileSync(file);
  console.log(`\n${path.relative(root, file)} — ${buf.length} bytes`);
  console.log(`  head: ${hex(buf, 8)}`);
  check('ICO header 00 00 01 00', buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0);
  const count = buf.readUInt16LE(4);
  check('has entries', count > 0);
  for (let i = 0; i < count; i++) {
    const e = 6 + i * 16;
    const w = buf[e] || 256;
    const h = buf[e + 1] || 256;
    const size = buf.readUInt32LE(e + 8);
    const off = buf.readUInt32LE(e + 12);
    const s = buf.subarray(off, off + 4);
    const isPng = s[0] === 0x89 && s[1] === 0x50 && s[2] === 0x4e && s[3] === 0x47;
    check(`entry ${w}x${h}: ${size} B @ ${off}, PNG blob`, isPng && off + size <= buf.length);
  }
}

verifyPng(path.join(buildDir, 'icon.png'));
verifyIco(path.join(buildDir, 'icon.ico'));
verifyIco(path.join(publicDir, 'favicon.ico'));

console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All icon assets written and verified.');
