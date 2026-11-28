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
    // The final squeeze: level 9 at memLevel 9 and 8, plus the filtered
    // strategy, which wins outright on photographic rows. Keep the smallest.
    const variants = [
      deflateSync(cand.filtered, { level: 9, memLevel: 9 }),
      deflateSync(cand.filtered, { level: 9, memLevel: 8 }),
      deflateSync(cand.filtered, { level: 9, memLevel: 9, strategy: 1 }),
    ];
    for (const idat of variants) {
      const png = writePng(width, height, cand.form.colourType, cand.form.plte, cand.form.trns, idat);
      if (best === null || png.length < best.length) best = png;
    }
  }
  // The optimal-parse deflate on the screened winner: use it only when it
  // inflates back to exactly the filtered data and beats Node's zlib.
  const top = ranked[0];
  try {
    const custom = deflateOptimal(top.filtered);
    if (custom !== null) {
      const back = inflateSync(custom);
      if (back.length === top.filtered.length && back.equals(top.filtered)) {
        const png = writePng(width, height, top.form.colourType, top.form.plte, top.form.trns, custom);
        if (png.length < best.length) best = png;
      }
    }
  } catch (_) {
    // Verification failed: keep Node's output.
  }
  return best;
}

// ---- Custom optimal-parse deflate (zopfli-lite). ----
// A single dynamic-Huffman block, built by hash-chain LZ77 match finding
// with lazy matching, then two rounds of optimal parsing (dynamic
// programming) against Huffman costs rebuilt from the previous parse.
// Falls back to fixed Huffman when the dynamic lengths would exceed
// 15 bits, and the caller verifies every stream by inflating it again.
// Node's zlib stays the safety net: a custom stream is used only when it
// verifies and beats the level-9 variants.
const LZ_HASH_SIZE = 32768;
const LZ_WINDOW = 32768;
const LZ_MAX_MATCH = 258;
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenCodeOf(len) {
  for (let i = LEN_BASE.length - 1; i >= 0; i--) if (len >= LEN_BASE[i]) return 257 + i;
  return 257;
}
function distCodeOf(dist) {
  for (let i = DIST_BASE.length - 1; i >= 0; i--) if (dist >= DIST_BASE[i]) return i;
  return 0;
}

// Longest match at every position: hash chains of 3-byte sequences,
// newest first, chain walk capped (tighter after a long match, as zlib
// does), early exit on a match of 32 or more.
function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(LZ_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  let prevLen = 0;
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (LZ_HASH_SIZE - 1);
    let cur = head[h];
    const limit = prevLen >= 32 ? 4 : 16;
    let bl = 0, bd = 0;
    let count = 0;
    const maxLen = Math.min(LZ_MAX_MATCH, n - i);
    while (cur !== -1 && count < limit) {
      const dist = i - cur;
      if (dist > LZ_WINDOW) break;
      let len = 0;
      while (len < maxLen && data[cur + len] === data[i + len]) len++;
      if (len > bl) {
        bl = len;
        bd = dist;
        if (len >= 32) break;
      }
      cur = prev[cur];
      count++;
    }
    bestLen[i] = bl;
    bestDist[i] = bd;
    prevLen = bl;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist };
}

// A parse: op codes in `ops` (0-255 literal byte, 256+length for a match
// of that length, distance in `opd`), plus literal/length and distance
// frequencies. Greedy with lazy matching: step over a match unless the
// next position starts a longer one.
function lazyParse(data, bestLen, bestDist) {
  const n = data.length;
  const ops = new Int32Array(n + 1);
  const opd = new Int32Array(n + 1);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let nops = 0;
  let i = 0;
  while (i < n) {
    const L = bestLen[i];
    if (L >= 3 && i + 1 < n && bestLen[i + 1] > L) {
      ops[nops] = data[i];
      opd[nops] = 0;
      litFreq[data[i]]++;
      nops++;
      i++;
    } else if (L >= 3) {
      const d = bestDist[i];
      ops[nops] = 256 + L;
      opd[nops] = d;
      litFreq[lenCodeOf(L)]++;
      distFreq[distCodeOf(d)]++;
      nops++;
      i += L;
    } else {
      ops[nops] = data[i];
      opd[nops] = 0;
      litFreq[data[i]]++;
      nops++;
      i++;
    }
  }
  litFreq[256]++;
  return { ops, opd, nops, litFreq, distFreq };
}

// Optimal parse by dynamic programming against per-symbol bit costs.
// At each position the choice is a literal or the longest match found
// there; the cheapest path wins. Costs come from the previous parse's
// Huffman lengths (unused symbols fall back to fixed-Huffman lengths).
function dpParse(data, bestLen, bestDist, litCost, distCost) {
  const n = data.length;
  const dp = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  const opLen = new Int32Array(n + 1);
  const opDist = new Int32Array(n + 1);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const lit = base + litCost[data[i]];
    if (lit < dp[i + 1]) {
      dp[i + 1] = lit;
      from[i + 1] = i;
      opLen[i + 1] = 1;
      opDist[i + 1] = 0;
    }
    const L = bestLen[i];
    if (L >= 3) {
      const d = bestDist[i];
      const lc = lenCodeOf(L);
      const dc = distCodeOf(d);
      const mc = base + litCost[lc] + LEN_EXTRA[lc - 257] + distCost[dc] + DIST_EXTRA[dc];
      const j = i + L;
      if (mc < dp[j]) {
        dp[j] = mc;
        from[j] = i;
        opLen[j] = L;
        opDist[j] = d;
      }
    }
  }
  const ops = new Int32Array(n + 1);
  const opd = new Int32Array(n + 1);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let nops = 0;
  let j = n;
  const rev = [];
  while (j > 0) {
    rev.push(j);
    j = from[j];
  }
  rev.reverse();
  for (const end of rev) {
    const start = from[end];
    const L = opLen[end];
    if (L === 1) {
      ops[nops] = data[start];
      opd[nops] = 0;
      litFreq[data[start]]++;
    } else {
      const d = opDist[end];
      ops[nops] = 256 + L;
      opd[nops] = d;
      litFreq[lenCodeOf(L)]++;
      distFreq[distCodeOf(d)]++;
    }
    nops++;
  }
  litFreq[256]++;
  return { ops, opd, nops, litFreq, distFreq };
}

// Huffman code lengths by heap construction. Returns null when some
// length would exceed maxBits (the caller then uses fixed Huffman).
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  const nodes = syms.map((s) => ({ freq: freqs[s], sym: s, left: -1, right: -1 }));
  const heap = nodes.map((_, i) => i);
  const cmp = (a, b) => {
    const fa = nodes[a].freq, fb = nodes[b].freq;
    if (fa !== fb) return fa - fb;
    const ka = nodes[a].sym >= 0 ? nodes[a].sym : n + a;
    const kb = nodes[b].sym >= 0 ? nodes[b].sym : n + b;
    return ka - kb;
  };
  const heapDown = (k) => {
    for (;;) {
      const l = 2 * k + 1, r = l + 1;
      let m = k;
      if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
      if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
      if (m === k) break;
      const t = heap[k]; heap[k] = heap[m]; heap[m] = t;
      k = m;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      heapDown(0);
    }
    return top;
  };
  const heapPush = (idx) => {
    heap.push(idx);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (cmp(heap[k], heap[p]) >= 0) break;
      const t = heap[k]; heap[k] = heap[p]; heap[p] = t;
      k = p;
    }
  };
  for (let k = (heap.length >> 1) - 1; k >= 0; k--) heapDown(k);
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nodes.push({ freq: nodes[a].freq + nodes[b].freq, sym: -1, left: a, right: b });
    heapPush(nodes.length - 1);
  }
  const root = heap[0];
  const stack = [[root, 0]];
  let maxDepth = 0;
  while (stack.length > 0) {
    const [idx, d] = stack.pop();
    const node = nodes[idx];
    if (node.sym >= 0) {
      lengths[node.sym] = d;
      if (d > maxDepth) maxDepth = d;
    } else {
      stack.push([node.left, d + 1]);
      stack.push([node.right, d + 1]);
    }
  }
  if (maxDepth > maxBits) return null;
  return lengths;
}

// Deflate packs Huffman codes most-significant-bit first, while the
// header fields and extra bits go least-significant-bit first. The bit
// writer below packs LSB-first, so every Huffman code is bit-reversed
// before it is written.
function reverseBits(code, len) {
  let rev = 0;
  for (let i = 0; i < len; i++) {
    rev = (rev << 1) | ((code >> i) & 1);
  }
  return rev;
}

// Canonical Huffman codes from lengths: codes assigned in symbol order,
// each bit-reversed for LSB-first packing.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let s = 0; s < n; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = reverseBits(nextCode[len]++, len);
  }
  return codes;
}

// Fixed Huffman lengths and codes (RFC 1951 section 3.2.6), bit-reversed
// for LSB-first packing.
function fixedLitLen(sym) {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}
function fixedLitCode(sym) {
  if (sym < 144) return [reverseBits(0x30 + sym, 8), 8];
  if (sym < 256) return [reverseBits(0x190 + (sym - 144), 9), 9];
  if (sym < 280) return [reverseBits(sym - 256, 7), 7];
  return [reverseBits(0xc0 + (sym - 280), 8), 8];
}

// LSB-first bit writer into a preallocated buffer.
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  write(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  flush() {
    if (this.bitCnt > 0) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Emit one dynamic-Huffman block. Returns false when the code-length
// code itself would overflow 7 bits (caller falls back to fixed).
function emitDynamic(bw, parse, litLengths, distLengths) {
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const combined = new Int32Array(hlit + hdist);
  combined.set(litLengths.subarray(0, hlit), 0);
  combined.set(distLengths.subarray(0, hdist), hlit);
  const clFreq = new Uint32Array(19);
  for (let i = 0; i < combined.length; i++) clFreq[combined[i]]++;
  const clLengths = huffmanLengths(clFreq, 7);
  if (clLengths === null) return false;
  const clCodes = canonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(1, 1); // BFINAL
  bw.write(2, 2); // BTYPE dynamic
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLengths[CL_ORDER[i]], 3);
  // RLE the combined lengths with the code-length code.
  let i = 0;
  while (i < combined.length) {
    const len = combined[i];
    let run = 1;
    while (i + run < combined.length && combined[i + run] === len) run++;
    if (len === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        bw.write(clCodes[18], clLengths[18]);
        bw.write(take - 11, 7);
        r -= take;
      }
      if (r >= 3) {
        bw.write(clCodes[17], clLengths[17]);
        bw.write(r - 3, 3);
        r = 0;
      }
      while (r > 0) {
        bw.write(clCodes[0], clLengths[0]);
        r--;
      }
    } else {
      bw.write(clCodes[len], clLengths[len]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        bw.write(clCodes[16], clLengths[16]);
        bw.write(take - 3, 2);
        r -= take;
      }
      while (r > 0) {
        bw.write(clCodes[len], clLengths[len]);
        r--;
      }
    }
    i += run;
  }
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const { ops, opd, nops } = parse;
  for (let k = 0; k < nops; k++) {
    const op = ops[k];
    if (op < 256) {
      bw.write(litCodes[op], litLengths[op]);
    } else {
      const L = op - 256;
      const lc = lenCodeOf(L);
      bw.write(litCodes[lc], litLengths[lc]);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) bw.write(L - LEN_BASE[lc - 257], le);
      const d = opd[k];
      const dc = distCodeOf(d);
      bw.write(distCodes[dc], distLengths[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) bw.write(d - DIST_BASE[dc], de);
    }
  }
  bw.write(litCodes[256], litLengths[256]); // end of block
  return true;
}

function emitFixed(bw, parse) {
  bw.write(1, 1); // BFINAL
  bw.write(1, 2); // BTYPE fixed
  const { ops, opd, nops } = parse;
  for (let k = 0; k < nops; k++) {
    const op = ops[k];
    if (op < 256) {
      const [code, len] = fixedLitCode(op);
      bw.write(code, len);
    } else {
      const L = op - 256;
      const lc = lenCodeOf(L);
      const [code, len] = fixedLitCode(lc);
      bw.write(code, len);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) bw.write(L - LEN_BASE[lc - 257], le);
      const d = opd[k];
      const dc = distCodeOf(d);
      bw.write(reverseBits(dc, 5), 5);
      const de = DIST_EXTRA[dc];
      if (de > 0) bw.write(d - DIST_BASE[dc], de);
    }
  }
  const [code, len] = fixedLitCode(256);
  bw.write(code, len);
}

function adler32(data) {
  let a = 1, b = 0;
  let i = 0;
  while (i < data.length) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// The optimal-parse deflate: lazy parse, then two DP rounds against
// rebuilt Huffman costs; one dynamic block (fixed when the dynamic
// lengths overflow). Returns a zlib stream Buffer, or null on failure.
function deflateOptimal(data) {
  const { bestLen, bestDist } = findMatches(data);
  let parse = lazyParse(data, bestLen, bestDist);
  // No matches at all: a fixed block is the safe shape.
  let hasMatch = false;
  for (let k = 0; k < parse.nops; k++) if (parse.ops[k] >= 256) { hasMatch = true; break; }
  const bw = new BitWriter(data.length + (data.length >> 2) + 4096);
  if (!hasMatch) {
    emitFixed(bw, parse);
    bw.flush();
    return zlibWrap(bw.bytes(), data);
  }
  for (let round = 0; round < 2; round++) {
    const litLen = huffmanLengths(parse.litFreq, 15);
    const distLen = huffmanLengths(parse.distFreq, 15);
    const litCost = new Float64Array(286);
    const distCost = new Float64Array(30);
    for (let s = 0; s < 286; s++) litCost[s] = litLen !== null && litLen[s] > 0 ? litLen[s] : fixedLitLen(s);
    for (let s = 0; s < 30; s++) distCost[s] = distLen !== null && distLen[s] > 0 ? distLen[s] : 5;
    parse = dpParse(data, bestLen, bestDist, litCost, distCost);
  }
  const litLen = huffmanLengths(parse.litFreq, 15);
  const distLen = huffmanLengths(parse.distFreq, 15);
  let ok = false;
  if (litLen !== null && distLen !== null) ok = emitDynamic(bw, parse, litLen, distLen);
  if (!ok) emitFixed(bw, parse);
  bw.flush();
  return zlibWrap(bw.bytes(), data);
}

function zlibWrap(deflateBytes, data) {
  const out = Buffer.alloc(2 + deflateBytes.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  Buffer.from(deflateBytes).copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + deflateBytes.length);
  return out;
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
