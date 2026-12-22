// QR Code Model 2: block coding, placement and data-mask selection.
// Input starts AFTER mode encoding and padding; output excludes the quiet zone.
// Numerical parameters: ISO/IEC 18004:2024, Tables 1, 9, 10, 12 and Annexes C-E.
// Each row holds T, then (block count, parity bytes per block) for L, M, Q, H.
const MATRIX_RS = [
  null,
  [  26,  1,  7,  1, 10,  1, 13,  1, 17], // 1
  [  44,  1, 10,  1, 16,  1, 22,  1, 28], // 2
  [  70,  1, 15,  1, 26,  2, 18,  2, 22], // 3
  [ 100,  1, 20,  2, 18,  2, 26,  4, 16], // 4
  [ 134,  1, 26,  2, 24,  4, 18,  4, 22], // 5
  [ 172,  2, 18,  4, 16,  4, 24,  4, 28], // 6
  [ 196,  2, 20,  4, 18,  6, 18,  5, 26], // 7
  [ 242,  2, 24,  4, 22,  6, 22,  6, 26], // 8
  [ 292,  2, 30,  5, 22,  8, 20,  8, 24], // 9
  [ 346,  4, 18,  5, 26,  8, 24,  8, 28], // 10
  [ 404,  4, 20,  5, 30,  8, 28, 11, 24], // 11
  [ 466,  4, 24,  8, 22, 10, 26, 11, 28], // 12
  [ 532,  4, 26,  9, 22, 12, 24, 16, 22], // 13
  [ 581,  4, 30,  9, 24, 16, 20, 16, 24], // 14
  [ 655,  6, 22, 10, 24, 12, 30, 18, 24], // 15
  [ 733,  6, 24, 10, 28, 17, 24, 16, 30], // 16
  [ 815,  6, 28, 11, 28, 16, 28, 19, 28], // 17
  [ 901,  6, 30, 13, 26, 18, 28, 21, 28], // 18
  [ 991,  7, 28, 14, 26, 21, 26, 25, 26], // 19
  [1085,  8, 28, 16, 26, 20, 30, 25, 28], // 20
  [1156,  8, 28, 17, 26, 23, 28, 25, 30], // 21
  [1258,  9, 28, 17, 28, 23, 30, 34, 24], // 22
  [1364,  9, 30, 18, 28, 25, 30, 30, 30], // 23
  [1474, 10, 30, 20, 28, 27, 30, 32, 30], // 24
  [1588, 12, 26, 21, 28, 29, 30, 35, 30], // 25
  [1706, 12, 28, 23, 28, 34, 28, 37, 30], // 26
  [1828, 12, 30, 25, 28, 34, 30, 40, 30], // 27
  [1921, 13, 30, 26, 28, 35, 30, 42, 30], // 28
  [2051, 14, 30, 28, 28, 38, 30, 45, 30], // 29
  [2185, 15, 30, 29, 28, 40, 30, 48, 30], // 30
  [2323, 16, 30, 31, 28, 43, 30, 51, 30], // 31
  [2465, 17, 30, 33, 28, 45, 30, 54, 30], // 32
  [2611, 18, 30, 35, 28, 48, 30, 57, 30], // 33
  [2761, 19, 30, 37, 28, 51, 30, 60, 30], // 34
  [2876, 19, 30, 38, 28, 53, 30, 63, 30], // 35
  [3034, 20, 30, 40, 28, 56, 30, 66, 30], // 36
  [3196, 21, 30, 43, 28, 59, 30, 70, 30], // 37
  [3362, 22, 30, 45, 28, 62, 30, 74, 30], // 38
  [3532, 24, 30, 47, 28, 65, 30, 77, 30], // 39
  [3706, 25, 30, 49, 28, 68, 30, 81, 30], // 40
];

const MATRIX_VIEW_PROTO = Object.getPrototypeOf(Uint8Array.prototype);
const MATRIX_VIEW_TYPE = Object.getOwnPropertyDescriptor(MATRIX_VIEW_PROTO, Symbol.toStringTag).get;
const MATRIX_VIEW_LENGTH = Object.getOwnPropertyDescriptor(MATRIX_VIEW_PROTO, 'length').get;

function matrixParameters(version, ecc) {
  if (!Number.isInteger(version) || version < 1 || version > 40) {
    throw new RangeError('QR version must be an integer from 1 to 40');
  }
  const level = typeof ecc === 'string' && ecc.length === 1 ? 'LMQH'.indexOf(ecc) : -1;
  if (level < 0) throw new RangeError('QR error correction level must be L, M, Q, or H');
  const row = MATRIX_RS[version];
  const blocks = row[1 + 2 * level];
  const parity = row[2 + 2 * level];
  return { total: row[0], blocks, parity, capacity: row[0] - blocks * parity, formatLevel: [1, 0, 3, 2][level] };
}

/** Number of message bytes available, including mode/count, terminator and padding. */
export function dataCodewords(version, ecc) {
  return matrixParameters(version, ecc).capacity;
}

// GF(256), primitive element 2, modulus x^8+x^4+x^3+x^2+1. Repeating the
// power table once avoids a remainder operation for multiplication.
const MATRIX_FIELD = (() => {
  const pow = new Uint8Array(510);
  const log = new Uint8Array(256);
  let value = 1;
  for (let k = 0; k < 255; k++) {
    pow[k] = pow[k + 255] = value;
    log[value] = k;
    value <<= 1;
    if (value >= 256) value ^= 0x11d;
  }
  return { pow, log };
})();

function matrixTimes(a, b) {
  if (a === 0 || b === 0) return 0;
  return MATRIX_FIELD.pow[MATRIX_FIELD.log[a] + MATRIX_FIELD.log[b]];
}

const MATRIX_GENERATORS = new Map();

function matrixGenerator(degree) {
  let poly = MATRIX_GENERATORS.get(degree);
  if (poly) return poly;
  // Coefficients in transmission order: highest power first.
  poly = Uint8Array.of(1);
  for (let k = 0; k < degree; k++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= matrixTimes(poly[j], MATRIX_FIELD.pow[k]);
    }
    poly = next;
  }
  MATRIX_GENERATORS.set(degree, poly);
  return poly;
}

function matrixBlockRemainder(message, generator) {
  const scratch = new Uint8Array(message.length + generator.length - 1);
  scratch.set(message);
  for (let i = 0; i < message.length; i++) {
    const leading = scratch[i];
    if (leading !== 0) {
      // The leading term cancels. Its slot is never read again.
      for (let j = 1; j < generator.length; j++) {
        scratch[i + j] ^= matrixTimes(leading, generator[j]);
      }
    }
  }
  return scratch.subarray(message.length);
}

// Single source of interleave order for actual encoding and symbol geometry.
// All full data columns come first, then the extra data byte of long blocks,
// then parity columns from every block, with short blocks first throughout.
function matrixVisitWire(params, visit) {
  const { blocks, parity, capacity } = params;
  const full = Math.floor(capacity / blocks);
  for (let col = 0; col < full; col++) {
    for (let block = 0; block < blocks; block++) visit(block, col, false);
  }
  for (let block = blocks - capacity % blocks; block < blocks; block++) visit(block, full, false);
  for (let col = 0; col < parity; col++) {
    for (let block = 0; block < blocks; block++) visit(block, col, true);
  }
}

function matrixInterleave(data, params) {
  const { blocks, parity, total } = params;
  const shortLength = Math.floor(data.length / blocks);
  const shortCount = blocks - data.length % blocks;
  const generator = matrixGenerator(parity);
  const messages = [];
  const checks = [];
  for (let b = 0, offset = 0; b < blocks; b++) {
    const end = offset + shortLength + Number(b >= shortCount);
    const message = data.subarray(offset, end);
    messages.push(message);
    checks.push(matrixBlockRemainder(message, generator));
    offset = end;
  }
  const wire = new Uint8Array(total);
  let i = 0;
  matrixVisitWire(params, (block, col, isParity) => {
    wire[i++] = (isParity ? checks : messages)[block][col];
  });
  return wire;
}

// Return the systematic binary BCH word. Maximum size here is 18 bits.
function matrixBch(data, shift, polynomial) {
  const prefix = data << shift;
  let remainder = prefix;
  for (let d = 31 - Math.clz32(prefix); d >= shift; d--) {
    if (remainder & (1 << d)) remainder ^= polynomial << (d - shift);
  }
  return prefix | remainder;
}

function matrixAlignmentCenters(version, side) {
  if (version === 1) return [];
  const count = 2 + Math.floor(version / 7);
  const distance = side - 13; // last center minus first center
  // E.1 uses even spacing back from the last center except for the first gap.
  // V32 has 26, not the 28 a uniform rounding rule would produce.
  const step = version === 32 ? 26 : 2 * Math.ceil(distance / (2 * (count - 1)));
  const centers = [6];
  for (let i = count - 2; i >= 0; i--) centers.push(side - 7 - i * step);
  return centers;
}

// One byte holds the eight mask decisions for a position. The joint tile for
// all eight predicates repeats every 12 rows and 6 columns (row is y).
const MATRIX_MASK_TILE = (() => {
  const tile = new Uint8Array(12 * 6);
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 6; x++) {
      const d = x * y % 2 + x * y % 3;
      const masks = [
        (x + y) % 2 === 0,
        y % 2 === 0,
        x % 3 === 0,
        (x + y) % 3 === 0,
        (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
        d === 0,
        d % 2 === 0,
        ((x + y) % 2 + x * y % 3) % 2 === 0,
      ];
      for (let m = 0; m < 8; m++) tile[y * 6 + x] |= Number(masks[m]) << m;
    }
  }
  return tile;
})();

let matrixRecentLayout = null;

function matrixLayout(version) {
  if (matrixRecentLayout && matrixRecentLayout.version === version) return matrixRecentLayout;
  const side = 17 + 4 * version;
  const fixed = new Uint8Array(side * side);
  // 2 = unreserved. 0 is an intentional light function cell, not a free slot.
  fixed.fill(2);
  const put = (x, y, value) => { fixed[y * side + x] = Number(value); };
  // Distinguish finder patterns (1) from alignment patterns (2) for styling.
  const markers = new Uint8Array(side * side);
  function stamp(cx, cy, radius, darkAtRadius) {
    for (let y = Math.max(0, cy - radius); y <= Math.min(side - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(side - 1, cx + radius); x++) {
        markers[y * side + x] = radius === 4 ? 1 : 2;
        put(x, y, darkAtRadius(Math.max(Math.abs(x - cx), Math.abs(y - cy))));
      }
    }
  }
  const finder = r => r === 3 || r <= 1;
  stamp(3, 3, 4, finder);
  stamp(side - 4, 3, 4, finder);
  stamp(3, side - 4, 4, finder);
  for (let p = 8; p < side - 8; p++) {
    put(6, p, p % 2 === 0);
    put(p, 6, p % 2 === 0);
  }
  const centers = matrixAlignmentCenters(version, side);
  for (const cy of centers) {
    for (const cx of centers) {
      if ((cx === 6 && (cy === 6 || cy === side - 7)) || (cy === 6 && cx === side - 7)) continue;
      stamp(cx, cy, 2, r => r !== 1);
    }
  }
  if (version >= 7) {
    const word = matrixBch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const a = side - 11 + i % 3;
      const b = Math.floor(i / 3);
      put(a, b, (word >>> i) & 1);
      put(b, a, (word >>> i) & 1);
    }
  }
  // Format locations in bit-0-first order; they receive their final values
  // separately for each mask. The fixed dark module is NOT a format bit.
  const formatA = [];
  const formatB = [];
  for (let i = 0; i < 15; i++) {
    const ax = i < 8 ? 8 : i === 8 ? 7 : 14 - i;
    const ay = i < 6 ? i : i === 6 ? 7 : 8;
    const bx = i < 8 ? side - 1 - i : 8;
    const by = i < 8 ? 8 : side - 15 + i;
    formatA.push(ay * side + ax);
    formatB.push(by * side + bx);
    put(ax, ay, 0);
    put(bx, by, 0);
  }
  put(8, side - 8, 1);

  const spots = [];
  const flips = [];
  for (let right = side - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--; // skip the unbroken vertical timing column
    for (let r = 0; r < side; r++) {
      const y = up ? side - 1 - r : r;
      for (let x = right; x >= right - 1; x--) {
        const pos = y * side + x;
        if (fixed[pos] !== 2) continue;
        spots.push(pos);
        flips.push(MATRIX_MASK_TILE[y % 12 * 6 + x % 6]);
      }
    }
  }
  const remainder = version === 1 ? 0 : version <= 6 ? 7 : version <= 13 ? 0 : version <= 20 ? 3 : version <= 27 ? 4 : version <= 34 ? 3 : 0;
  if (spots.length !== MATRIX_RS[version][0] * 8 + remainder) {
    throw new Error('Internal QR layout and block capacity disagree');
  }
  // Keep only the most recently used layout. Returned symbols never share it.
  matrixRecentLayout = { version, side, fixed, markers, formatA, formatB, spots: Uint16Array.from(spots), flips: Uint8Array.from(flips) };
  return matrixRecentLayout;
}

export function markerMask(version, findersOnly) {
  return matrixLayout(version).markers.map(marker => Number(marker === 1 || (!findersOnly && marker === 2)));
}

/** Row-major, fresh mask: 1 for every dark OR light function module, 0 elsewhere. */
export function protectedModuleMask(version) {
  matrixParameters(version, 'H'); // validate before the layout/cache lookup
  return matrixLayout(version).fixed.map(value => Number(value !== 2));
}

// Geometry-only snapshots; never retain or expose the encoder's cached arrays.
// A word ID is its 0-based wire ordinal. Function and remainder cells carry no word.
export function matrixCodewordPlacement(version, ecc) {
  const params = matrixParameters(version, ecc);
  const { fixed, spots } = matrixLayout(version);
  const wordAt = new Int16Array(fixed.length).fill(-1);
  for (let bit = 0; bit < params.total * 8; bit++) wordAt[spots[bit]] = bit >>> 3;
  const blockOfWord = new Uint8Array(params.total);
  let i = 0;
  matrixVisitWire(params, block => { blockOfWord[i++] = block; });
  return { wordAt, blockOfWord, blockCount: params.blocks, parity: params.parity };
}

function matrixCandidate(layout, formatLevel, bits, mask) {
  const { fixed, formatA, formatB, spots, flips } = layout;
  const modules = fixed.slice();
  const format = matrixBch(formatLevel * 8 + mask, 10, 0x537) ^ 0x5412;
  for (let i = 0; i < 15; i++) modules[formatA[i]] = modules[formatB[i]] = (format >>> i) & 1;
  for (let i = 0; i < spots.length; i++) modules[spots[i]] = bits[i] ^ ((flips[i] >>> mask) & 1);
  return modules;
}

function matrixScoreLine(values, start, step, side, lengths, score) {
  // Runs start and end with light, even when their in-symbol length is zero.
  let color = 0, length = 0, end = 0;
  for (let p = start, k = 0; k < side; k++, p += step) {
    const value = values[p];
    if (value !== color) {
      lengths[end++] = length;
      if (length >= 5) score.runs += length - 2;
      color = value;
      length = 0;
    }
    length++;
  }
  lengths[end++] = length;
  if (length >= 5) score.runs += length - 2;
  if (color === 1) lengths[end++] = 0;

  // N3 only: the light surroundings beyond the symbol are unbounded here;
  // the largest relevant run is shorter than the side of the symbol.
  lengths[0] += side;
  lengths[end - 1] += side;
  for (let i = 1; i + 5 < end; i += 2) {
    const u = lengths[i];
    if (lengths[i + 1] !== u || lengths[i + 2] !== 3 * u || lengths[i + 3] !== u || lengths[i + 4] !== u) continue;
    const left = lengths[i - 1];
    const right = lengths[i + 5];
    if (left >= 4 * u && right >= u) score.finders += 40;
    if (right >= 4 * u && left >= u) score.finders += 40;
  }
}

// Diagnostic breakdown, also used to test each ISO mask penalty independently.
export function matrixPenaltyParts(modules, side) {
  if (!Number.isInteger(side) || side < 1 || side > 177) throw new RangeError('QR matrix side must be from 1 to 177');
  if (MATRIX_VIEW_TYPE.call(modules) !== 'Uint8Array') throw new TypeError('QR modules must be a Uint8Array');
  if (MATRIX_VIEW_LENGTH.call(modules) !== side * side) throw new RangeError('QR matrix has the wrong number of modules');
  const score = { runs: 0, boxes: 0, finders: 0, balance: 0 };
  const lengths = new Uint16Array(side + 2);
  let dark = 0;
  for (let y = 0; y < side; y++) {
    matrixScoreLine(modules, y * side, 1, side, lengths, score);
    matrixScoreLine(modules, y, side, side, lengths, score);
    for (let x = 0; x < side; x++) {
      const p = y * side + x;
      const v = modules[p];
      if (v !== 0 && v !== 1) throw new RangeError('QR modules must be 0 or 1');
      dark += v;
      if (x && y && v === modules[p - 1] && v === modules[p - side] && v === modules[p - side - 1]) score.boxes += 3;
    }
  }
  const area = side * side;
  // Smallest enclosing band: [45%,55%] costs zero, [40%,60%] costs ten, etc.
  const bands = Math.ceil(10 * Math.abs(2 * dark - area) / area);
  score.balance = Math.max(0, bands - 1) * 10;
  return score;
}

/** Encode padded message bytes. mask 0-7 fixes the mask; null/undefined searches all eight. */
export function buildMatrix(version, ecc, paddedData, mask) {
  const params = matrixParameters(version, ecc);
  if (MATRIX_VIEW_TYPE.call(paddedData) !== 'Uint8Array') {
    throw new TypeError('Padded QR data must be a Uint8Array');
  }
  if (MATRIX_VIEW_LENGTH.call(paddedData) !== params.capacity) throw new RangeError('Padded QR data has the wrong number of codewords');
  if (mask != null && (!Number.isInteger(mask) || mask < 0 || mask > 7)) throw new RangeError('QR mask must be an integer from 0 to 7');
  // This bounded copy also accepts foreign-realm Uint8Arrays and Buffers
  // without invoking a caller's subarray method or retaining their backing store.
  const wire = matrixInterleave(new Uint8Array(paddedData), params);
  const layout = matrixLayout(version);
  const bits = new Uint8Array(layout.spots.length);
  for (let i = 0; i < wire.length; i++) {
    for (let j = 0; j < 8; j++) bits[i * 8 + j] = (wire[i] >>> (7 - j)) & 1;
  }
  // Remainder cells are already zero; matrixCandidate masks them just like data.
  if (mask != null) return { mask, modules: matrixCandidate(layout, params.formatLevel, bits, mask) };
  let bestCost = Infinity, best = null;
  for (let m = 0; m < 8; m++) {
    const modules = matrixCandidate(layout, params.formatLevel, bits, m);
    const p = matrixPenaltyParts(modules, layout.side);
    const cost = p.runs + p.boxes + p.finders + p.balance;
    if (cost < bestCost) {
      bestCost = cost;
      best = { mask: m, modules };
    }
  }
  return best;
}
