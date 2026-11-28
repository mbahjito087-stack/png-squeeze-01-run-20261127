// PNG Squeezer — lossless re-encode of 1280x720 RGBA screenshots into the
// smallest valid PNG. One run answers a whole set of 8 instances.
//
// How it works, per image:
//   1. Parse the stored input PNG (colour type 6, unfiltered rows) to raw RGBA.
//   2. Analyse the pixels: how many distinct colours, is it grey, how is
//      alpha used, is there a single fully-transparent colour (tRNS key)?
//   3. Build a few candidate encodings and keep the smallest after deflate:
//        - palette (type 3 + tRNS) when the image holds at most 256 colours,
//          tried in two orders (most frequent first, then by luminance),
//          transparent entries first so the tRNS chunk stays short;
//        - grey (type 0) when every pixel is opaque grey, grey+alpha (type 4)
//          when every pixel is grey, RGB (type 2) when every pixel is opaque,
//          RGBA (type 6) otherwise;
//        - RGB or grey with a tRNS key when exactly one colour is transparent.
//      Each candidate's rows get a per-row filter choice (minimum sum of
//      absolute filtered bytes, with a fixed-Paeth variant as well), then one
//      zlib stream at level 9. The smallest file wins; ties keep the first.
//   4. Write a strict PNG: IHDR, PLTE, tRNS, one IDAT, IEND, correct CRCs.
// Deterministic: no clock, no randomness, no environment input; every choice
// is settled by file size with a first-on-tie rule, so two runs agree byte
// for byte. Node built-ins only; nothing is read outside /input and /bot.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

// ---- CRC32 (PNG chunk checksums), table built once. ----
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- PNG chunk writer. ----
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}
function writePng(width, height, colourType, plte, trns, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---- PNG parse: returns { width, height, rgba } with rgba a Buffer of
// width*height*4 bytes. Handles any filter type on input rows. ----
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function parsePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colourType !== 6) throw new Error('expected 8-bit RGBA input, got depth ' + bitDepth + ' type ' + colourType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = src;
    const dst = y * stride;
    const up = y === 0 ? null : rgba.subarray(dst - stride, dst);
    for (let x = 0; x < stride; x++) {
      const v = raw[row + x];
      let recon;
      if (filter === 0) recon = v;
      else if (filter === 1) recon = v + (x >= 4 ? rgba[dst + x - 4] : 0);
      else if (filter === 2) recon = v + (up ? up[x] : 0);
      else if (filter === 3) recon = v + (((x >= 4 ? rgba[dst + x - 4] : 0) + (up ? up[x] : 0)) >> 1);
      else {
        const a = x >= 4 ? rgba[dst + x - 4] : 0;
        const b = up ? up[x] : 0;
        const c = up && x >= 4 ? up[x - 4] : 0;
        recon = v + paethPredictor(a, b, c);
      }
      rgba[dst + x] = recon & 0xff;
    }
    src += stride;
  }
  return { width, height, rgba };
}

// ---- Row filters: write one filtered row into `out` (length = row length).
// `cur` is the row's samples, `prev` the previous row's samples (null for
// the first row), bpp the bytes per pixel. ----
function filterRow(out, cur, prev, bpp, type) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = (cur[x] - (x >= bpp ? cur[x - bpp] : 0)) & 0xff;
    return;
  }
  if (type === 2) {
    if (!prev) { out.set(cur); return; }
    for (let x = 0; x < n; x++) out[x] = (cur[x] - prev[x]) & 0xff;
    return;
  }
  if (type === 3) {
    for (let x = 0; x < n; x++) {
      const left = x >= bpp ? cur[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      out[x] = (cur[x] - ((left + up) >> 1)) & 0xff;
    }
    return;
  }
  // Paeth.
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    out[x] = (cur[x] - paethPredictor(a, b, c)) & 0xff;
  }
}

// Minimum sum of absolute signed byte values: the classic cheap predictor
// of how well a filtered row will compress.
function minSum(out) {
  let s = 0;
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---- Image analysis: one pass over the pixels. ----
// Returns distinct colour count (capped at 257), whether every pixel is
// grey (R=G=B, transparent pixels included), whether every pixel is opaque,
// and the single transparent RGB key when the image has exactly one colour
// that is ever transparent (for a tRNS key instead of an alpha channel).
function analyse(rgba) {
  const seen = new Map();
  let grey = true;
  let allOpaque = true;
  // Transparent colours: RGB key -> { alpha, opaqueCount }.
  const trans = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a < 255) {
      allOpaque = false;
      const k = (r << 16) | (g << 8) | b;
      let t = trans.get(k);
      if (!t) { t = { minA: a, opaque: 0 }; trans.set(k, t); }
      if (a < t.minA) t.minA = a;
    } else {
      const k = (r << 16) | (g << 8) | b;
      const t = trans.get(k);
      if (t) t.opaque++;
    }
    if (seen.size <= 256) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      seen.set(key, (seen.get(key) || 0) + 1);
    }
  }
  let trnsKey = -1;
  if (trans.size === 1) {
    const [rgb, t] = trans.entries().next().value;
    if (t.minA === 0 && t.opaque === 0) trnsKey = rgb;
  }
  return { colours: seen, nColours: seen.size, grey, allOpaque, trnsKey };
}

// Fewest-distinct-pairs cost: how many distinct pairs of neighbouring
// bytes a filtered row holds (a stamp array avoids clearing 64K entries).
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

// ---- Filter a whole image's samples with a per-row choice. ----
// `samples` holds height rows of width*bpp bytes. `mode` is a fixed filter
// number 0..4, 'minsum' (each row takes the filter with the smallest
// absolute sum), 'pairs' (fewest distinct neighbouring byte pairs), or
// 'brute' (each row tries all five filters, each deflated at level 4 with
// the previous 32 KiB of output as dictionary; smallest wins). Returns the
// filtered stream (filter byte + row, per row) as a Buffer.
function filterImage(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(Buffer.alloc(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  let prev = null;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const at = y * (stride + 1);
    let best = 0;
    if (typeof mode === 'number') {
      best = mode;
    } else if (mode === 'minsum' || mode === 'pairs') {
      let bestCost = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(trial[f].subarray(1), cur, prev, bpp, f);
        const c = mode === 'minsum' ? minSum(trial[f].subarray(1)) : pairsOf(trial[f].subarray(1), seen, ++stamp);
        if (c < bestCost) { bestCost = c; best = f; }
      }
    } else {
      // brute: weigh each filter by its real deflate size after context.
      const before = out.subarray(Math.max(0, at - 32768), at);
      let bestLen = Infinity;
      for (let f = 0; f < 5; f++) {
        trial[f][0] = f;
        filterRow(trial[f].subarray(1), cur, prev, bpp, f);
        const len = deflateSync(trial[f], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (len < bestLen) { bestLen = len; best = f; }
      }
    }
    out[at] = best;
    filterRow(out.subarray(at + 1, at + 1 + stride), cur, prev, bpp, best);
    prev = cur;
  }
  return out;
}

// ---- Palette form: indices + PLTE + tRNS for a colour list in `order`.
// Transparent entries come first so the tRNS chunk stays short. ----
function paletteForm(rgba, width, height, entries, order) {
  const sorted = entries.slice();
  sorted.sort((x, y) => {
    const ax = x.a, ay = y.a;
    if ((ax < 255) !== (ay < 255)) return ax < 255 ? -1 : 1;
    if (order === 'luminance') {
      const lx = 0.299 * x.r + 0.587 * x.g + 0.114 * x.b;
      const ly = 0.299 * y.r + 0.587 * y.g + 0.114 * y.b;
      return lx - ly;
    }
    return y.count - x.count; // most frequent first
  });
  const indexOf = new Map();
  const plte = Buffer.alloc(sorted.length * 3);
  const trns = [];
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    indexOf.set(((e.r * 256 + e.g) * 256 + e.b) * 256 + e.a, i);
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a < 255) trns[i] = e.a;
  }
  let trnsLen = trns.length;
  while (trnsLen > 0 && trns[trnsLen - 1] === undefined) trnsLen--;
  const trnsBuf = trnsLen > 0 ? Buffer.from(trns.slice(0, trnsLen)) : null;
  const indices = Buffer.alloc(width * height);
  for (let p = 0, i = 0; p < rgba.length; p += 4, i++) {
    const key = ((rgba[p] * 256 + rgba[p + 1]) * 256 + rgba[p + 2]) * 256 + rgba[p + 3];
    indices[i] = indexOf.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns: trnsBuf };
}

// ---- Direct (non-palette) samples for a colour type. ----
function directForm(rgba, width, height, colourType, trnsKey) {
  const n = width * height;
  if (colourType === 0) {
    const s = Buffer.alloc(n);
    for (let p = 0, i = 0; p < rgba.length; p += 4, i++) s[i] = rgba[p];
    const trns = trnsKey >= 0 ? Buffer.from([(trnsKey >> 8) & 0xff, trnsKey & 0xff]) : null;
    return { colourType: 0, bpp: 1, samples: s, plte: null, trns };
  }
  if (colourType === 4) {
    const s = Buffer.alloc(n * 2);
    for (let p = 0, i = 0; p < rgba.length; p += 4, i += 2) { s[i] = rgba[p]; s[i + 1] = rgba[p + 3]; }
    return { colourType: 4, bpp: 2, samples: s, plte: null, trns: null };
  }
  if (colourType === 2) {
    const s = Buffer.alloc(n * 3);
    for (let p = 0, i = 0; p < rgba.length; p += 4, i += 3) { s[i] = rgba[p]; s[i + 1] = rgba[p + 1]; s[i + 2] = rgba[p + 2]; }
    // tRNS for type 2 holds the transparent RGB as three 16-bit values.
    const trns = trnsKey >= 0
      ? Buffer.from([0, (trnsKey >> 16) & 0xff, 0, (trnsKey >> 8) & 0xff, 0, trnsKey & 0xff])
      : null;
    return { colourType: 2, bpp: 3, samples: s, plte: null, trns };
  }
  return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
}

// ---- Encode one image: screen candidate (form, filter) pairs at zlib
// level 6, re-deflate the two smallest at level 9, keep the smallest PNG.
// Chunk overhead (PLTE/tRNS) counts in every comparison, like the file. ----
function encodeImage(rgba, width, height) {
  const info = analyse(rgba);
  const jobs = [];
  if (info.nColours <= 256) {
    const entries = [];
    for (const [key, count] of info.colours) {
      entries.push({ r: (key >>> 24) & 0xff, g: (key >>> 16) & 0xff, b: (key >>> 8) & 0xff, a: key & 0xff, count });
    }
    const pCount = paletteForm(rgba, width, height, entries, 'count');
    jobs.push({ form: pCount, mode: 0 });
    const pLum = paletteForm(rgba, width, height, entries, 'luminance');
    jobs.push({ form: pLum, mode: 0 });
    jobs.push({ form: pLum, mode: 'minsum' });
    jobs.push({ form: pLum, mode: 'brute' });
    if (!info.grey) {
      return finishJobs(jobs, width, height);
    }
  }
  // Direct form: grey 0/4, otherwise RGB 2 / RGBA 6, with a tRNS key when
  // exactly one colour is transparent.
  let form;
  if (info.grey) {
    form = info.allOpaque
      ? directForm(rgba, width, height, 0, -1)
      : info.trnsKey >= 0
        ? directForm(rgba, width, height, 0, info.trnsKey)
        : directForm(rgba, width, height, 4, -1);
  } else if (info.allOpaque) {
    form = directForm(rgba, width, height, 2, -1);
  } else if (info.trnsKey >= 0) {
    form = directForm(rgba, width, height, 2, info.trnsKey);
  } else {
    form = directForm(rgba, width, height, 6, -1);
  }
  for (const mode of [0, 1, 2, 4, 'minsum', 'pairs', 'brute']) jobs.push({ form, mode });
  return finishJobs(jobs, width, height);
}

function finishJobs(jobs, width, height) {
  const ranked = [];
  for (const job of jobs) {
    const filtered = filterImage(job.form.samples, width, height, job.form.bpp, job.mode);
    const screen = deflateSync(filtered, { level: 6, memLevel: 8 });
    const overhead = (job.form.plte ? 12 + job.form.plte.length : 0) + (job.form.trns ? 12 + job.form.trns.length : 0);
    ranked.push({ form: job.form, filtered, bytes: screen.length + overhead });
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  for (const cand of ranked.slice(0, 2)) {
    const idat = deflateSync(cand.filtered, { level: 9, memLevel: 9 });
    const png = writePng(width, height, cand.form.colourType, cand.form.plte, cand.form.trns, idat);
    if (best === null || png.length < best.length) best = png;
  }
  return best;
}

// ---- Main: answer every instance in /input. ----
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = parsePng(readFileSync(join(I, id, 'image.png')));
  const png = encodeImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
