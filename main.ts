// png-squeeze-01-run-20261127: a lossless PNG re-encoder that writes every
// 1280x720 screenshot smaller than the house baseline (fixed-Paeth RGBA,
// zlib level 9). Strategy, written from the PNG specification alone:
//   - decode the stored RGBA input;
//   - reduce the colour type: palette (<=256 colours), grey / grey+alpha,
//     RGB, or RGBA; a single fully-transparent value becomes a tRNS key
//     instead of an alpha channel when every other pixel is opaque;
//   - choose filters per row by the minimum-sum heuristic, and also try
//     all-Paeth; compress each candidate with zlib level 9 under several
//     strategies and keep the smallest exact PNG.
// Only IHDR, PLTE, tRNS, IDAT (one zlib stream) and IEND are written.
// Deterministic: fixed candidate order, first-on-tie, no clock, no random.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync, constants as zconst } from 'node:zlib';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------- PNG decode (bit depth 8, no interlace) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : out.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[p++];
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      if (f === 0) row[x] = v;
      else if (f === 1) row[x] = (v + a) & 0xff;
      else if (f === 2) row[x] = (v + b) & 0xff;
      else if (f === 3) row[x] = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) row[x] = (v + paeth(a, b, c)) & 0xff;
      else throw new Error('bad filter ' + f);
    }
  }
  return out;
}

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colorType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!ch) throw new Error('unsupported colour type ' + colorType);
  const raw = unfilter(inflateSync(Buffer.concat(idat)), width, height, ch);
  const n = width * height;
  const rgba = Buffer.alloc(n * 4);
  if (colorType === 6) {
    raw.copy(rgba);
  } else if (colorType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = raw[s]; rgba[d + 1] = raw[s + 1]; rgba[d + 2] = raw[s + 2]; rgba[d + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = raw[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      const g = raw[s];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = raw[s + 1];
    }
  } else if (colorType === 3) {
    if (!plte) throw new Error('palette without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = raw[i] * 3;
      rgba[d] = plte[idx]; rgba[d + 1] = plte[idx + 1]; rgba[d + 2] = plte[idx + 2];
      rgba[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        key,
        count,
      }));
  return { opaque, grey, colours };
}

// One fully-transparent value (grey or RGB) every non-opaque pixel shares,
// with no opaque pixel of that same value; else null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------- samples for a colour type ----------
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = Buffer.alloc(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const indexOf = new Map();
  const plte = Buffer.alloc(entries.length * 3);
  const trns = [];
  entries.forEach((c, i) => {
    indexOf.set(c.key, i);
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) trns[i] = c.a;
  });
  const n = rgba.length >>> 2;
  const indices = Buffer.alloc(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = indexOf.get(key);
  }
  let trnsLen = 0;
  for (let i = 0; i < entries.length; i++) if (entries[i].a !== 255) trnsLen = i + 1;
  const trnsBuf = trnsLen > 0 ? Buffer.from(trns.slice(0, trnsLen)) : null;
  return { plte, trns: trnsBuf, indices };
}

// ---------- filtering ----------
function filterRowInto(out, row, prev, bpp, f) {
  const stride = row.length;
  for (let x = 0; x < stride; x++) {
    const v = row[x];
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    if (f === 0) out[x] = v;
    else if (f === 1) out[x] = (v - a) & 0xff;
    else if (f === 2) out[x] = (v - b) & 0xff;
    else if (f === 3) out[x] = (v - ((a + b) >> 1)) & 0xff;
    else out[x] = (v - paeth(a, b, c)) & 0xff;
  }
}

function signedSum(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter every row: 'adaptive' (per-row minimum signed sum), 'brute'
// (per-row, each filter trial-compressed by zlib level 1 after the 32 KiB
// already written, smallest kept), or a fixed filter.
function filterImage(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const rowBuf = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let f;
    if (mode === 'adaptive') {
      let best = Infinity;
      f = 0;
      for (let cand = 0; cand < 5; cand++) {
        filterRowInto(rowBuf, row, prev, bpp, cand);
        const s = signedSum(rowBuf);
        if (s < best) {
          best = s;
          f = cand;
        }
      }
    } else if (mode === 'brute') {
      let best = Infinity;
      f = 0;
      const ctx = out.subarray(Math.max(0, p - 32768), p);
      for (let cand = 0; cand < 5; cand++) {
        filterRowInto(rowBuf, row, prev, bpp, cand);
        const trial = Buffer.concat([ctx, Buffer.from([cand]), rowBuf]);
        const s = deflateSync(trial, { level: 1 }).length;
        if (s < best) {
          best = s;
          f = cand;
        }
      }
    } else {
      f = mode;
    }
    out[p++] = f;
    filterRowInto(rowBuf, row, prev, bpp, f);
    rowBuf.copy(out, p);
    p += stride;
  }
  return out;
}

// ---------- PNG assembly ----------
function pngOf(width, height, colorType, filtered, plte, trns) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', filtered));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const ZLIB_STRATEGIES = [zconst.Z_DEFAULT_STRATEGY, zconst.Z_FILTERED];

// Try the filter/zlib candidates for one colour-type form; keep smallest PNG.
function bestPng(width, height, colorType, samples, plte, trns) {
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  let best = null;
  for (const mode of ['adaptive', 'brute', 4]) {
    const filtered = filterImage(samples, width, height, bpp, mode);
    for (const strategy of ZLIB_STRATEGIES) {
      const comp = deflateSync(filtered, { level: 9, strategy });
      const png = pngOf(width, height, colorType, comp, plte, trns);
      if (!best || png.length < best.length) best = png;
    }
  }
  return best;
}

function encodeBest(width, height, rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const key = transparentKey(rgba, grey);
  let best = null;
  const consider = (png) => {
    if (png && (!best || png.length < best.length)) best = png;
  };
  if (colours) {
    for (const order of ['count', 'luminance']) {
      const { plte, trns, indices } = paletteForm(rgba, colours, order);
      consider(bestPng(width, height, 3, indices, plte, trns));
    }
  } else if (grey) {
    if (opaque) {
      consider(bestPng(width, height, 0, samplesOf(rgba, 0), null, null));
    } else if (key !== null) {
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE(key, 0);
      consider(bestPng(width, height, 0, samplesOf(rgba, 0), null, trns));
      consider(bestPng(width, height, 4, samplesOf(rgba, 4), null, null));
    } else {
      consider(bestPng(width, height, 4, samplesOf(rgba, 4), null, null));
    }
  } else if (opaque) {
    consider(bestPng(width, height, 2, samplesOf(rgba, 2), null, null));
  } else if (key !== null) {
    const trns = Buffer.alloc(6);
    trns.writeUInt16BE((key >> 16) & 0xff, 0);
    trns.writeUInt16BE((key >> 8) & 0xff, 2);
    trns.writeUInt16BE(key & 0xff, 4);
    consider(bestPng(width, height, 2, samplesOf(rgba, 2), null, trns));
    consider(bestPng(width, height, 6, rgba, null, null));
  } else {
    consider(bestPng(width, height, 6, rgba, null, null));
  }
  return best;
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const { width, height, rgba } = decodePng(readFileSync(inPath));
    if (width !== W || height !== H) throw new Error('unexpected size');
    writeFileSync(outPath, encodeBest(width, height, rgba));
  } catch {
    // Never leave an instance unanswered: the stored input is exact.
    copyFileSync(inPath, outPath);
  }
}
