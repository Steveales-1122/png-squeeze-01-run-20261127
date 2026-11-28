// PNG Squeeze — Lossless Optimizer.
// One program, one run over a set of 8 screenshots (1280x720 RGBA): it rewrites
// each as the smallest lossless PNG it can find, deterministically, within the
// wall budget. No clock, no randomness, no network, no files outside /input,
// /output and its own directory.
//
// Method, per image:
//   1. Decode the stored input PNG to raw RGBA (all five PNG filters undone).
//   2. Analyse the pixels: opaque? grey (R=G=B everywhere)? at most 256 distinct
//      colours? one fully-transparent colour key usable as tRNS?
//   3. Build every lossless form that can hold the image exactly:
//        - palette (colour type 3, + tRNS) when <= 256 colours, in two entry
//          orders (by count, by luminance, transparent entries first);
//        - grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6),
//          dropping the alpha channel when every pixel is opaque, or replacing
//          it with a tRNS key when only one fully-transparent colour exists.
//      A palette form is ~1 byte/px and a grey form 1-2 bytes/px, so they beat
//      RGBA by a wide margin wherever they apply.
//   4. For each form, filter every row five ways at once and build four
//      candidate streams: fixed filter 0, fixed filter 4, the per-row
//      minimum-sum choice (PNG spec 12.8), and a brute-force choice (each
//      filter compressed by zlib after the 32 KiB already written).
//   5. Screen every candidate with zlib level 6, re-compress the winning
//      form's best two at level 9 (default and filtered strategies), and keep
//      the smallest total file including PLTE/tRNS overhead.
//   6. Write IHDR (+ PLTE / tRNS) + a single IDAT + IEND, CRCs correct, bit
//      depth 8, not interlaced — exactly what the checker reads.
import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const SCREEN = { level: 6, memLevel: 8 };
const BRUTE_LEVEL = 4;
const BRUTE_CONTEXT = 32768;

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

function paeth(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const total = idat.reduce((s, d) => s + d.length, 0);
  const stream = new Uint8Array(total);
  let o = 0;
  for (const d of idat) { stream.set(d, o); o += d.length; }
  const raw = inflateSync(stream);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = row[x];
      if (f === 0) out[x] = v;
      else if (f === 1) out[x] = (v + left) & 0xff;
      else if (f === 2) out[x] = (v + up) & 0xff;
      else if (f === 3) out[x] = (v + ((left + up) >> 1)) & 0xff;
      else out[x] = (v + paeth(left, up, upLeft)) & 0xff;
    }
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, d += 4) {
    if (colourType === 6) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = samples[s + 3]; s += 4; }
    else if (colourType === 2) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; s += 3; }
    else if (colourType === 0) { const g = samples[s++]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255; }
    else if (colourType === 4) { const g = samples[s++]; rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = samples[s++]; }
    else {
      const idx = samples[s++];
      rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  // A tRNS key on grey/RGB: pixels of exactly that value are transparent.
  if (trns && (colourType === 0 || colourType === 2)) {
    if (colourType === 0) {
      const key = (trns[0] << 8) | trns[1];
      for (let d = 0; d < rgba.length; d += 4) if (rgba[d] === (key & 0xff) && key <= 255) rgba[d + 3] = 0;
    } else {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === (kr & 0xff) && rgba[d + 1] === (kg & 0xff) && rgba[d + 2] === (kb & 0xff)) rgba[d + 3] = 0;
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// One fully-transparent colour (grey value or RGB) that no opaque pixel uses,
// so the alpha channel can be replaced by a tRNS key. Null when there is none.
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
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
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
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) forms.push(paletteForm(rgba, colours, order));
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering

// Filter one row five ways at once, returning the trial rows and their
// signed-sum costs. One pass over the row.
function filterTrials(cur, prev, bpp, trials, sums) {
  const stride = cur.length;
  for (let t = 0; t < 5; t++) sums[t] = 0;
  const t0 = trials[0];
  const t1 = trials[1];
  const t2 = trials[2];
  const t3 = trials[3];
  const t4 = trials[4];
  if (prev === null) {
    for (let x = 0; x < stride; x++) {
      const c = cur[x];
      const left = x >= bpp ? cur[x - bpp] : 0;
      const v0 = c;
      const v1 = (c - left) & 0xff;
      const v3 = (c - (left >> 1)) & 0xff;
      const v4 = (c - left) & 0xff;
      t0[x] = v0; t1[x] = v1; t2[x] = c; t3[x] = v3; t4[x] = v4;
      sums[0] += v0 < 128 ? v0 : 256 - v0;
      sums[1] += v1 < 128 ? v1 : 256 - v1;
      sums[2] += v0 < 128 ? v0 : 256 - v0;
      sums[3] += v3 < 128 ? v3 : 256 - v3;
      sums[4] += v4 < 128 ? v4 : 256 - v4;
    }
    return;
  }
  for (let x = 0; x < stride; x++) {
    const c = cur[x];
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev[x];
    const upLeft = x >= bpp ? prev[x - bpp] : 0;
    const v0 = c;
    const v1 = (c - left) & 0xff;
    const v2 = (c - up) & 0xff;
    const v3 = (c - ((left + up) >> 1)) & 0xff;
    const v4 = (c - paeth(left, up, upLeft)) & 0xff;
    t0[x] = v0; t1[x] = v1; t2[x] = v2; t3[x] = v3; t4[x] = v4;
    sums[0] += v0 < 128 ? v0 : 256 - v0;
    sums[1] += v1 < 128 ? v1 : 256 - v1;
    sums[2] += v2 < 128 ? v2 : 256 - v2;
    sums[3] += v3 < 128 ? v3 : 256 - v3;
    sums[4] += v4 < 128 ? v4 : 256 - v4;
  }
}

// Build the candidate filtered streams of one form and screen them at zlib
// level 6. Candidates: fixed filter 0, fixed filter 4, the per-row
// minimum-sum choice, and a brute-force choice (each filter compressed at a
// low zlib level after the 32 KiB already written, smallest kept). Palette
// forms use a cheap brute level; channel forms the accurate one.
function screenForm(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const size = height * rowLen;
  const variants = Array.from({ length: 4 }, () => new Uint8Array(size));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const scratch = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(rowLen);
    r[0] = t;
    return r;
  });
  const sums = [0, 0, 0, 0, 0];
  const bruteLevel = form.colourType === 3 ? 1 : BRUTE_LEVEL;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterTrials(cur, prev, bpp, trials, sums);
    let minSum = 0;
    for (let t = 1; t < 5; t++) if (sums[t] < sums[minSum]) minSum = t;
    // Brute force: each filter compressed after the 32 KiB of the brute
    // stream already written; the smallest incremental cost wins.
    const at = y * rowLen;
    const before = variants[3].subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let brute = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      scratch[t].set(trials[t], 1);
      const cost = deflateSync(scratch[t], before.length === 0
        ? { level: bruteLevel, memLevel: 9 }
        : { level: bruteLevel, memLevel: 9, dictionary: before }).length;
      if (cost < bestCost) { bestCost = cost; brute = t; }
    }
    const picks = [0, 4, minSum, brute];
    for (let v = 0; v < 4; v++) {
      const t = picks[v];
      variants[v][at] = t;
      variants[v].set(trials[t], at + 1);
    }
  }
  const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
  const scored = variants.map((data) => {
    const zlib = deflateSync(data, SCREEN);
    return { data, zlib, bytes: zlib.length + overhead };
  });
  scored.sort((a, b) => a.bytes - b.bytes);
  return { form, overhead, best: scored.slice(0, 2) };
}

function encodeImage(rgba, width, height) {
  // Screen every form at level 6, then spend the expensive level-9 runs only
  // on the winning form's best two candidates.
  let bestForm = null;
  for (const form of formsOf(rgba)) {
    const screened = screenForm(form, width, height);
    if (bestForm === null || screened.best[0].bytes < bestForm.best[0].bytes) bestForm = screened;
  }
  const { form, overhead } = bestForm;
  let winner = null;
  for (const cand of bestForm.best) {
    const streams = [{ zlib: cand.zlib, bytes: cand.bytes }];
    for (const opts of [
      { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
      { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
      { level: 9, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    ]) {
      const z = deflateSync(cand.data, opts);
      streams.push({ zlib: z, bytes: z.length + overhead });
    }
    for (const s of streams) {
      if (winner === null || s.bytes < winner.bytes) winner = { form, zlib: s.zlib, bytes: s.bytes };
    }
  }
  const chunks = [['IHDR', ihdrOf(width, height, winner.form.colourType)]];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', new Uint8Array(winner.zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}: unexpected size ${width}x${height}`);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), encodeImage(rgba, width, height));
}
