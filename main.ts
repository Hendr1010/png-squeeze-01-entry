// png-squeeze-01-run-20261127 entry: squeeze screenshots into the smallest PNG.
// Hybrid DEFLATE over the kit's form/filter screen (palette by count/luminance,
// unfiltered only; grey, RGB/RGBA, tRNS key; filters 0 and brute — 'pairs'
// dropped: it never wins under the optimal parse and zlib6 ranks it above
// 'brute' on rich images while the optimal parse prefers 'brute' by ~1,000
// bytes). Small (flat/grey, <=1.2 MB filtered) images use an own optimal-parse
// DEFLATE (zopfli-style: dual hash chains, backward DP over per-length-symbol
// candidates, length-limited Huffman with a verified complete code); large
// RGB/RGBA images use zlib level 9, which is nearly as good there and ~10x
// faster. The full optimal parse times out on the server's 60 s wall (the
// grading harness changed after v1 and runs ~30% slower than this sandbox),
// so the hybrid is what actually fits.
// Deterministic: no clock, no randomness, no environment-dependent choices.
// Node 22, plain JS in main.ts (erasable TypeScript only).
// The PNG codec and the form/filter screen follow make.fun's own MIT kit code
// (program/generator/subject/png.mjs and scale.mjs); see NOTICE.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// ---------- PNG codec ----------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const fail = (why) => ({ ok: false, why });

// Decode a PNG to RGBA (4 bytes a pixel, rows top to bottom), or why it is not
// one the contest reads. Follows the kit's checker decoder.
function decodePng(bytes, expect = null) {
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('it does not start with the PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail('a chunk is cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('a chunk claims bytes the file does not hold');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('a chunk has no chunk type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNKS.includes(type)) return fail(`it holds a ${type} chunk`);
    if (header === null && type !== 'IHDR') return fail('its first chunk is not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return fail('its width or height is 0');
      if (expect !== null && (header.width !== expect.width || header.height !== expect.height)) return fail('it is not the expected size');
      if (header.depth !== 8) return fail('its bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail('its colour type is not accepted');
      if (header.compression !== 0 || header.filter !== 0) return fail('its compression or filter method is not 0');
      if (header.interlace !== 0) return fail('it is interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (header.colourType !== 3) return fail('it holds PLTE with a colour type other than 3');
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail('its tRNS is the wrong size');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail('it holds tRNS with colour type 4 or 6');
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (header.colourType === 3 && palette === null) return fail('its IDAT comes before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail('its IDAT data is not one whole zlib stream');
  }
  if (raw.length !== expected) return fail('its IDAT data inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail('a pixel names a palette entry past the palette');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---------- Form / filter screen (follows the kit's scale.mjs) ----------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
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

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  // A palette form is tried unfiltered only: under the optimal parse the raw
  // indices' long runs beat any adaptive filter (brute/minsum never win
  // there), and skipping them also removes the one screen inversion seen
  // (zlib6 ranking an adaptive palette filter above filter 0).
  paletteByLuminance: Object.freeze([0]),
  // No 'pairs': it never wins under the optimal deflater (its per-row choice
  // minimises distinct byte pairs, a poor proxy for the optimal parse), and on
  // rich images zlib6 ranks it a hair above 'brute' while the optimal parse
  // prefers 'brute' by ~1,000 bytes (i006). Dropping it removes that inversion.
  // Filters 1, 2, 4 and 'minsum' never win on the practice set (filter 0 or
  // 'brute' does), so only those two are screened. 'brute' must stay: the
  // screen picks the FORM by the screened bytes, and filter 0 alone mis-ranks
  // forms badly (i006 scored 0 with [0] only).
  channels: Object.freeze([0, 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner: its form, filter choice and filtered data, zlib's stream
// of it at SCREEN and its weight; the first on a tie.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Optimal-parse DEFLATE (own, zopfli-style) ----------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM_OF_LEN = new Uint8Array(259);
for (let l = 3; l <= 258; l++) { let s = 0; while (s < 28 && LEN_BASE[s + 1] <= l) s++; LEN_SYM_OF_LEN[l] = s; }
const DIST_SYM_OF_DIST = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) { let s = 0; while (s < 29 && DIST_BASE[s + 1] <= d) s++; DIST_SYM_OF_DIST[d] = s; }

const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

// Balanced complete-tree lengths by frequency: always a valid prefix code
// (Kraft sum exactly 1). Fallback when the Huffman + overflow fix leaves an
// over- or under-subscribed set (zlib's overflow fix does not always land
// exactly on Kraft 1). Max length is ceil(log2 k) <= 9 for k <= 288.
function balancedLengths(freqs) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const k = syms.length;
  const d = Math.floor(Math.log2(k));
  const atD = (1 << (d + 1)) - k;
  const order = syms.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
  for (let i = 0; i < k; i++) lengths[order[i]] = i < atD ? d : d + 1;
  return lengths;
}

// Length-limited Huffman lengths: heap Huffman, then zlib-style overflow fix,
// then reassign lengths by frequency (shortest to most frequent). Verified:
// if the result is not a complete code (Kraft != 1), fall back to balanced
// lengths so the emitted stream is always decodable.
function lengthLimitedLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const nodes = syms.map((s) => ({ f: freqs[s], leaves: [s] }));
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.f - b.f || a.leaves[0] - b.leaves[0]);
    const a = nodes.shift(), b = nodes.shift();
    for (const s of a.leaves) lengths[s]++;
    for (const s of b.leaves) lengths[s]++;
    nodes.push({ f: a.f + b.f, leaves: a.leaves.concat(b.leaves) });
  }
  const blCount = new Array(33).fill(0);
  let overflow = 0;
  for (const s of syms) {
    let l = lengths[s];
    if (l > maxBits) { l = maxBits; overflow++; }
    lengths[s] = l;
    blCount[l]++;
  }
  if (overflow > 0) {
    let over = overflow;
    while (over > 0) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0 || blCount[maxBits] === 0) break;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      over -= 2;
    }
    const order = syms.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
    let idx = 0;
    for (let b = 1; b <= maxBits; b++) {
      for (let k = 0; k < blCount[b]; k++) {
        if (idx < order.length) lengths[order[idx++]] = b;
      }
    }
    while (idx < order.length) lengths[order[idx++]] = maxBits;
  }
  {
    let kraft = 0;
    for (const s of syms) if (lengths[s] > 0) kraft += 1 / (1 << lengths[s]);
    if (Math.abs(kraft - 1) > 1e-9) return balancedLengths(freqs);
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxBits = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  const blCount = new Array(maxBits + 1).fill(0);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) { codes[i] = nextCode[l]; nextCode[l]++; }
  }
  return { codes, maxBits };
}

class BitWriter {
  constructor() { this.bytes = []; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(code, len) {
    if (len === 0) return;
    this.bitbuf |= (code & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.bytes.push(this.bitbuf & 0xff); this.bitbuf >>= 8; this.bitcnt -= 8; }
  }
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  finish() {
    if (this.bitcnt > 0) { this.bytes.push(this.bitbuf & 0xff); this.bitbuf = 0; this.bitcnt = 0; }
    return new Uint8Array(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode the combined lit+dist lengths; returns {seq, clLengths, hlit, hdist, hclen, headerBits}
function buildClCode(litLengths, distLengths) {
  let hlit = 288; while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  for (let i = 0; i < hlit; i++) all[i] = litLengths[i];
  for (let i = 0; i < hdist; i++) all[hlit + i] = distLengths[i];
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push({ sym: 18, extra: take - 11, bits: 7 }); r -= take; }
      if (r >= 3) { seq.push({ sym: 17, extra: r - 3, bits: 3 }); r = 0; }
      while (r > 0) { seq.push({ sym: 0, extra: 0, bits: 0 }); r--; }
    } else {
      let r = run;
      seq.push({ sym: v, extra: 0, bits: 0 });
      r--;
      while (r >= 3) { const take = Math.min(r, 6); seq.push({ sym: 16, extra: take - 3, bits: 2 }); r -= take; }
      while (r > 0) { seq.push({ sym: v, extra: 0, bits: 0 }); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const e of seq) clFreq[e.sym]++;
  const clLengths = lengthLimitedLengths(clFreq, 7);
  let hclen = 19; while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 14 + hclen * 3;
  for (const e of seq) headerBits += clLengths[e.sym] + e.bits;
  return { seq, clLengths, hlit, hdist, hclen, headerBits };
}

// Backward DP optimal parse of one block. At each position it keeps, per
// length symbol, the longest match and the smallest-distance match found by
// the hash chains, and takes the cheapest of literal / those two candidates.
// When record is set, the candidates it evaluates are kept in a cache
// (pool of (length, distance) pairs with a per-position offset/count), so a
// later pass can re-run the DP over the same candidates without re-walking
// the chains: the walk depends only on the data, never on the costs.
function parseBlock(data, start, end, prev3, prev6, litLenBits, distBits, maxChain6, maxChain3, record = false) {
  const n = end - start;
  const costs = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Int32Array(n);
  costs[n] = 0;
  const maxLenSym = new Int32Array(29);
  const maxLenDist = new Int32Array(29);
  const bestDistSym = new Int32Array(29);
  const bestDistLen = new Int32Array(29);
  const touched = [];
  // Scratch for one position's candidates while recording: (length, distance,
  // DP cost). Only candidates within PRUNE_BITS of the position's best are
  // kept, since the cost model only shifts a few bits between iterations.
  const candL = new Int32Array(64);
  const candD = new Int32Array(64);
  const candC = new Float64Array(64);
  const PRUNE_BITS = 16;
  const pool = record ? [] : null;
  const off = record ? new Int32Array(n) : null;
  const cnt = record ? new Uint16Array(n) : null;
  const walkChain = (pos, prevArr, maxChain, lim, longest0) => {
    let cand = prevArr[pos];
    let chain = 0;
    let longest = longest0;
    let effMax = maxChain;
    while (cand >= 0 && chain < effMax) {
      const dist = pos - cand;
      if (dist > 32768) break;
      if (longest < lim && data[cand + longest] !== data[pos + longest]) { cand = prevArr[cand]; chain++; continue; }
      let len = 0;
      while (len < lim && data[cand + len] === data[pos + len]) len++;
      if (len >= 3) {
        const s = LEN_SYM_OF_LEN[len];
        if (maxLenSym[s] === 0) touched.push(s);
        if (len > maxLenSym[s]) { maxLenSym[s] = len; maxLenDist[s] = dist; }
        if (bestDistSym[s] === 0 || dist < bestDistSym[s]) { bestDistSym[s] = dist; bestDistLen[s] = len; }
        if (len > longest) {
          longest = len;
          // Only shorten the walk once a near-maximum match exists: a 250+
          // match can improve by at most 8 bytes.
          if (longest >= 250) effMax = Math.min(effMax, 16);
        }
        if (longest >= lim) break;
      }
      cand = prevArr[cand];
      chain++;
    }
    return longest;
  };
  for (let ip = n - 1; ip >= 0; ip--) {
    const pos = start + ip;
    let bestCost = litLenBits[data[pos]] + costs[ip + 1];
    let bestLen = 0, bestDist = 0;
    const maxLen = Math.min(258, end - pos);
    if (maxLen >= 3 && pos + 2 < data.length) {
      const lim = Math.min(258, end - pos);
      touched.length = 0;
      let longest = 2;
      if (pos + 5 < data.length) longest = walkChain(pos, prev6, maxChain6, lim, longest);
      // The 3-byte chain only matters for length-3..5 matches and smallest-dist
      // refinements; skip it once a decent (>=8) match is already in hand.
      if (longest < 8 && longest < lim) longest = walkChain(pos, prev3, maxChain3, lim, longest);
      if (longest >= 3) {
        let ncand = 0;
        for (let t = 0; t < touched.length; t++) {
          const s = touched[t];
          let l = maxLenSym[s]; let d = maxLenDist[s];
          let ds = DIST_SYM_OF_DIST[d];
          let c = litLenBits[257 + s] + LEN_EXTRA[s] + distBits[ds] + DIST_EXTRA[ds] + costs[ip + l];
          if (c < bestCost) { bestCost = c; bestLen = l; bestDist = d; }
          candL[ncand] = l; candD[ncand] = d; candC[ncand] = c; ncand++;
          const l2 = bestDistLen[s];
          const d2 = bestDistSym[s];
          if (l2 !== l || d2 !== d) {
            const ds2 = DIST_SYM_OF_DIST[d2];
            const c2 = litLenBits[257 + s] + LEN_EXTRA[s] + distBits[ds2] + DIST_EXTRA[ds2] + costs[ip + l2];
            if (c2 < bestCost) { bestCost = c2; bestLen = l2; bestDist = d2; }
            candL[ncand] = l2; candD[ncand] = d2; candC[ncand] = c2; ncand++;
          }
          maxLenSym[s] = 0; bestDistSym[s] = 0;
        }
        if (record) {
          off[ip] = pool.length; cnt[ip] = 0;
          for (let j = 0; j < ncand; j++) {
            if (candC[j] <= bestCost + PRUNE_BITS) { pool.push(candL[j], candD[j]); cnt[ip]++; }
          }
        }
      }
    }
    costs[ip] = bestCost;
    choiceLen[ip] = bestLen;
    choiceDist[ip] = bestDist;
  }
  return { costs, choiceLen, choiceDist, totalCost: costs[0], cache: record ? { pool, off, cnt } : null };
}

// Re-run the backward DP over the candidates an earlier parseBlock recorded
// (same block, same chains): no chain walking, so a further iteration costs
// only the DP evaluation itself. The recorded (length, distance) pairs are
// exactly the ones the first pass evaluated, in the same order, so ties
// break the same way.
function parseBlockCached(data, start, end, cache, litLenBits, distBits) {
  const n = end - start;
  const costs = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Int32Array(n);
  costs[n] = 0;
  const { pool, off, cnt } = cache;
  for (let ip = n - 1; ip >= 0; ip--) {
    const pos = start + ip;
    let bestCost = litLenBits[data[pos]] + costs[ip + 1];
    let bestLen = 0, bestDist = 0;
    const k = cnt[ip];
    const base = off[ip];
    for (let j = 0; j < k; j++) {
      const l = pool[base + 2 * j];
      const d = pool[base + 2 * j + 1];
      const s = LEN_SYM_OF_LEN[l];
      const ds = DIST_SYM_OF_DIST[d];
      const c = litLenBits[257 + s] + LEN_EXTRA[s] + distBits[ds] + DIST_EXTRA[ds] + costs[ip + l];
      if (c < bestCost) { bestCost = c; bestLen = l; bestDist = d; }
    }
    costs[ip] = bestCost;
    choiceLen[ip] = bestLen;
    choiceDist[ip] = bestDist;
  }
  return { costs, choiceLen, choiceDist, totalCost: costs[0], cache };
}

// Longest match at pos through one chain (greedy use): returns [length, dist].
function findLongest(data, pos, prevArr, maxChain, lim) {
  let cand = prevArr[pos];
  let chain = 0;
  let longest = 0, bestDist = 0;
  while (cand >= 0 && chain < maxChain) {
    const dist = pos - cand;
    if (dist > 32768) break;
    if (longest < lim && data[cand + longest] !== data[pos + longest]) { cand = prevArr[cand]; chain++; continue; }
    let len = 0;
    while (len < lim && data[cand + len] === data[pos + len]) len++;
    if (len > longest) { longest = len; bestDist = dist; if (longest >= lim) break; }
    cand = prevArr[cand];
    chain++;
  }
  return [longest, bestDist];
}

// Cheap forward greedy parse of one block, only to price the symbols for the
// optimal parse. Visits token starts only, so it costs a fraction of a DP pass.
function greedyFreqs(data, start, end, prev3, prev6, maxChain6, maxChain3) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let pos = start;
  while (pos < end) {
    const lim = Math.min(258, end - pos);
    let longest = 0, bestDist = 0;
    if (lim >= 3 && pos + 2 < data.length) {
      if (pos + 5 < data.length) [longest, bestDist] = findLongest(data, pos, prev6, maxChain6, lim);
      if (longest < 8 && longest < lim) {
        const [l2, d2] = findLongest(data, pos, prev3, maxChain3, lim);
        if (l2 > longest) { longest = l2; bestDist = d2; }
      }
    }
    if (longest >= 3) { litFreq[257 + LEN_SYM_OF_LEN[longest]]++; distFreq[DIST_SYM_OF_DIST[bestDist]]++; pos += longest; }
    else { litFreq[data[pos]]++; pos++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function deflateOptimal(data, opts = {}) {
  const blockSize = opts.blockSize ?? 300000;
  const maxChain6 = opts.maxChain6 ?? 1024;
  const maxChain3 = opts.maxChain3 ?? 32;
  const iterations = opts.iterations ?? 2;
  const n = data.length;
  const HSIZE3 = 32768;
  const head3 = new Int32Array(HSIZE3).fill(-1);
  const prev3 = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) & (HSIZE3 - 1);
    prev3[i] = head3[h];
    head3[h] = i;
  }
  // Primary chain: 6-byte hash (18 bits). Long matches (>=6) are found through
  // very short chains; the 3-byte chain only covers lengths 3..5.
  const HSIZE6 = 262144;
  const head6 = new Int32Array(HSIZE6).fill(-1);
  const prev6 = new Int32Array(n).fill(-1);
  for (let i = 0; i + 5 < n; i++) {
    let h = data[i];
    h = (h * 31 + data[i + 1]) >>> 0; h = (h * 31 + data[i + 2]) >>> 0;
    h = (h * 31 + data[i + 3]) >>> 0; h = (h * 31 + data[i + 4]) >>> 0;
    h = (h * 31 + data[i + 5]) >>> 0;
    h &= HSIZE6 - 1;
    prev6[i] = head6[h];
    head6[h] = i;
  }
  const bw = new BitWriter();
  const fixedLitBits = new Float64Array(288);
  for (let i = 0; i < 288; i++) fixedLitBits[i] = FIXED_LITLEN[i];
  const fixedDistBits = new Float64Array(30).fill(5);
  for (let bs = 0; bs < n; bs += blockSize) {
    const be = Math.min(n, bs + blockSize);
    const isLast = be === n;
    const blen = be - bs;
    let litBits = fixedLitBits, distBits = fixedDistBits;
    let parsed = null;
    for (let it = 0; it < iterations; it++) {
      let litFreq, distFreq;
      if (it === 0) {
        // Greedy pass for cost estimation (cheap: visits token starts only).
        ({ litFreq, distFreq } = greedyFreqs(data, bs, be, prev3, prev6, Math.min(maxChain6, 128), Math.min(maxChain3, 16)));
      } else if (it === 1) {
        // First DP pass walks the chains and records its candidates (only
        // when a later pass will reuse them).
        parsed = parseBlock(data, bs, be, prev3, prev6, litBits, distBits, maxChain6, maxChain3, iterations > 2);
        litFreq = new Uint32Array(288);
        distFreq = new Uint32Array(30);
        let ip = 0;
        while (ip < blen) {
          const L = parsed.choiceLen[ip];
          if (L === 0) { litFreq[data[bs + ip]]++; ip++; }
          else { litFreq[257 + LEN_SYM_OF_LEN[L]]++; distFreq[DIST_SYM_OF_DIST[parsed.choiceDist[ip]]]++; ip += L; }
        }
      } else {
        // Later DP passes re-run over the recorded candidates (no re-walk),
        // so each further iteration costs only the DP evaluation.
        parsed = parseBlockCached(data, bs, be, parsed.cache, litBits, distBits);
        litFreq = new Uint32Array(288);
        distFreq = new Uint32Array(30);
        let ip = 0;
        while (ip < blen) {
          const L = parsed.choiceLen[ip];
          if (L === 0) { litFreq[data[bs + ip]]++; ip++; }
          else { litFreq[257 + LEN_SYM_OF_LEN[L]]++; distFreq[DIST_SYM_OF_DIST[parsed.choiceDist[ip]]]++; ip += L; }
        }
      }
      litFreq[256] = 1;
      const litLengths = lengthLimitedLengths(litFreq, 15);
      const distLengths = lengthLimitedLengths(distFreq, 15);
      // DP costs for the next iteration: smoothed -log2 costs. An unseen symbol
      // must NOT cost ~0; Laplace smoothing prices it at ~log2(total+alphabet).
      let totL = 0, totD = 0;
      for (let i = 0; i < 288; i++) totL += litFreq[i];
      for (let i = 0; i < 30; i++) totD += distFreq[i];
      litBits = new Float64Array(288);
      distBits = new Float64Array(30);
      for (let i = 0; i < 288; i++) litBits[i] = -Math.log2((litFreq[i] + 1) / (totL + 288));
      for (let i = 0; i < 30; i++) distBits[i] = -Math.log2((distFreq[i] + 1) / (totD + 30));
      if (parsed) { parsed.litLengths = litLengths; parsed.distLengths = distLengths; }
    }
    const { choiceLen, choiceDist, litLengths, distLengths } = parsed;
    const cl = buildClCode(litLengths, distLengths);
    // TRUE dynamic cost of emitting this parse with these lengths (not the DP's
    // stale-cost estimate): sum freq*len + header bits.
    let dynTrue = cl.headerBits;
    {
      let ip = 0;
      while (ip < blen) {
        const L = choiceLen[ip];
        if (L === 0) { dynTrue += litLengths[data[bs + ip]]; ip++; }
        else { const s = LEN_SYM_OF_LEN[L]; dynTrue += litLengths[257 + s] + LEN_EXTRA[s] + distLengths[DIST_SYM_OF_DIST[choiceDist[ip]]] + DIST_EXTRA[DIST_SYM_OF_DIST[choiceDist[ip]]]; ip += L; }
      }
      dynTrue += litLengths[256];
    }
    let fixedCost = 3;
    {
      let ip = 0;
      while (ip < blen) {
        const L = choiceLen[ip];
        if (L === 0) { fixedCost += FIXED_LITLEN[data[bs + ip]]; ip++; }
        else { const s = LEN_SYM_OF_LEN[L]; const d = choiceDist[ip]; fixedCost += FIXED_LITLEN[257 + s] + LEN_EXTRA[s] + 5 + DIST_EXTRA[DIST_SYM_OF_DIST[d]]; ip += L; }
      }
      fixedCost += FIXED_LITLEN[256];
    }
    if (dynTrue <= fixedCost) emitDynamicBlock(bw, data, bs, be, choiceLen, choiceDist, litLengths, distLengths, cl, isLast);
    else emitFixedBlock(bw, data, bs, be, choiceLen, choiceDist, isLast);
  }
  return bw.finish();
}

function emitDynamicBlock(bw, data, bs, be, choiceLen, choiceDist, litLengths, distLengths, cl, isLast) {
  const { codes: clCodes } = canonicalCodes(cl.clLengths);
  const { codes: litCodes } = canonicalCodes(litLengths);
  const { codes: distCodes } = canonicalCodes(distLengths);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(cl.hlit - 257, 5);
  bw.writeBits(cl.hdist - 1, 5);
  bw.writeBits(cl.hclen - 4, 4);
  for (let k = 0; k < cl.hclen; k++) bw.writeBits(cl.clLengths[CL_ORDER[k]], 3);
  for (const e of cl.seq) {
    bw.writeCode(clCodes[e.sym], cl.clLengths[e.sym]);
    if (e.bits) bw.writeBits(e.extra, e.bits);
  }
  const blen = be - bs;
  let ip = 0;
  while (ip < blen) {
    const L = choiceLen[ip];
    if (L === 0) { bw.writeCode(litCodes[data[bs + ip]], litLengths[data[bs + ip]]); ip++; }
    else {
      const s = LEN_SYM_OF_LEN[L];
      bw.writeCode(litCodes[257 + s], litLengths[257 + s]);
      if (LEN_EXTRA[s]) bw.writeBits(L - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SYM_OF_DIST[choiceDist[ip]];
      bw.writeCode(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds]) bw.writeBits(choiceDist[ip] - DIST_BASE[ds], DIST_EXTRA[ds]);
      ip += L;
    }
  }
  bw.writeCode(litCodes[256], litLengths[256]);
}

function emitFixedBlock(bw, data, bs, be, choiceLen, choiceDist, isLast) {
  const { codes: litCodes } = canonicalCodes(FIXED_LITLEN);
  const FIXED_DIST = new Uint8Array(30).fill(5);
  const { codes: distCodes } = canonicalCodes(FIXED_DIST);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2);
  const blen = be - bs;
  let ip = 0;
  while (ip < blen) {
    const L = choiceLen[ip];
    if (L === 0) { bw.writeCode(litCodes[data[bs + ip]], FIXED_LITLEN[data[bs + ip]]); ip++; }
    else {
      const s = LEN_SYM_OF_LEN[L];
      bw.writeCode(litCodes[257 + s], FIXED_LITLEN[257 + s]);
      if (LEN_EXTRA[s]) bw.writeBits(L - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SYM_OF_DIST[choiceDist[ip]];
      bw.writeCode(distCodes[ds], 5);
      if (DIST_EXTRA[ds]) bw.writeBits(choiceDist[ip] - DIST_BASE[ds], DIST_EXTRA[ds]);
      ip += L;
    }
  }
  bw.writeCode(litCodes[256], FIXED_LITLEN[256]);
}

function zlibWrap(rawDeflate, adler) {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(rawDeflate, 2);
  out[2 + rawDeflate.length] = (adler >>> 24) & 0xff;
  out[3 + rawDeflate.length] = (adler >>> 16) & 0xff;
  out[4 + rawDeflate.length] = (adler >>> 8) & 0xff;
  out[5 + rawDeflate.length] = adler & 0xff;
  return out;
}

// ---------- Main ----------

// Chain depth by filtered size: deep chains win the most on small (flat/grey)
// images, where far row-repeat matches dominate; on large RGB/RGBA images a
// shallower chain costs a few points and buys a large time margin under the
// 60 s wall. Deterministic (size-based, never clock-based).
function chain6For(filteredLen) {
  return filteredLen <= 1200000 ? 896 : 192;
}

function sameRgba(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function squeezeOne(inPath, outPath) {
  const bytes = new Uint8Array(readFileSync(inPath));
  const dec = decodePng(bytes, { width: 1280, height: 720 });
  if (!dec.ok) throw new Error('input decode failed: ' + dec.why);
  const { width, height, rgba } = dec;
  const { form, data } = screen(rgba, width, height);
  // Hybrid: the optimal parse wins the most on small (flat/grey) images and
  // is affordable there; on large RGB/RGBA images zlib level 9 is nearly as
  // good and ~10x faster, which is what the server's 60 s wall actually fits
  // (the new harness times out the full optimal parse even at ~44 s local).
  // Note: deflateSync already returns a complete zlib stream, so it must NOT
  // go through zlibWrap (that would double-wrap it and fail the self-check).
  let idat;
  if (data.length <= 1200000) {
    const rawDeflate = deflateOptimal(data, {
      blockSize: 300000,
      maxChain6: chain6For(data.length),
      maxChain3: 8,
      iterations: 2,
    });
    idat = zlibWrap(rawDeflate, adler32(data));
  } else {
    idat = deflateSync(data, { level: 9 });
  }
  let png = pngOfForm(width, height, form, idat);
  // Self-check: the output must decode back to exactly the input pixels
  // (including fully transparent pixels' RGB). If it does not, fall back to
  // zlib level 9 of the same filtered data, then to copying the input.
  const back = decodePng(png, { width, height });
  if (!back.ok || !sameRgba(back.rgba, rgba)) {
    idat = deflateSync(data, { level: 9 });
    png = pngOfForm(width, height, form, idat);
    const back2 = decodePng(png, { width, height });
    if (!back2.ok || !sameRgba(back2.rgba, rgba)) {
      writeFileSync(outPath, bytes);
      return 'copy';
    }
    writeFileSync(outPath, png);
    return 'zlib9-fallback';
  }
  writeFileSync(outPath, png);
  return data.length <= 1200000 ? 'optimal' : 'zlib9';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const outDir = join(O, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const how = squeezeOne(inPath, outPath);
    console.log(id, how);
  } catch (err) {
    // Never leave an instance unanswered: copy the input through.
    try { writeFileSync(outPath, readFileSync(inPath)); } catch {}
    console.log(id, 'copy-on-error', String(err && err.message).split('\n')[0]);
  }
}
