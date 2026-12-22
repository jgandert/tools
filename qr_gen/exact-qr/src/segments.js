// QR Code Model 2: original shortest-path segmenter. Costs are data bits before
// the terminator, trailing zero bits and pad codewords. See ISO/IEC 18004 §7.4.
// Modes compact bytes; character-set ECIs describe how to interpret those bytes.
export const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

const modeNames = ['numeric', 'alphanumeric', 'byte', 'kanji'];
const countWidths = [[10, 9, 8, 8], [12, 11, 16, 10], [14, 13, 16, 12]];
const sets = ['latin1', 'utf8', 'shift-jis'];
const assignments = [3, 26, 20];
const LATIN = 0, UTF8 = 1, SJIS = 2;
const NUM = 0, ALPHA = 1, BYTE = 2, KANJI = 3;
const periods = [3, 2, 1, 1], groupCosts = [10, 11, 8, 13];
const tailCosts = [[0, 4, 7], [0, 6], [0], [0]];
const noCost = Infinity;

// The classes are disjoint: digits, the *non-digit* QR alphabet, and all
// remaining ASCII. A digit inside an alphanumeric run can justify a split.
const asciiMode = new Uint8Array(128).fill(BYTE);
for (const ch of ALPHANUMERIC_CHARS) {
  const c = ch.charCodeAt(0);
  asciiMode[c] = c >= 48 && c <= 57 ? NUM : ALPHA;
}

function versionBand(version) {
  if (!Number.isInteger(version) || version < 1 || version > 40)
    throw new RangeError('QR version must be an integer from 1 to 40');
  return version < 10 ? 0 : version < 27 ? 1 : 2;
}

export function countIndicatorBits(mode, version) {
  const index = modeNames.indexOf(mode);
  if (index < 0) throw new RangeError('Expected a numeric, alphanumeric, byte or kanji data mode');
  return countWidths[versionBand(version)][index];
}

function scalar(char) {
  if (typeof char !== 'string') throw new TypeError('Expected one Unicode scalar as a string');
  const cp = char.codePointAt(0);
  if (cp === undefined || char.length !== (cp > 0xffff ? 2 : 1) || (cp >= 0xd800 && cp <= 0xdfff))
    throw new TypeError('Expected exactly one Unicode scalar; isolated UTF-16 surrogates are invalid');
  return cp;
}

function scalars(text) {
  if (typeof text !== 'string') throw new TypeError('QR text must be a string');
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff)
      throw new TypeError('Isolated UTF-16 surrogate at character index ' + i);
  }
  return chars;
}

// WHATWG uses an expanded Shift_JIS index including CP932 extensions. ECI 20
// is JIS X 0201 + X 0208, not CP932. Invert only the intersecting assigned rows.
// Exclude the well-known divergent byte pairs (W3C Japanese XML Profile, App C)
// and ambiguous singles rather than normalizing or guessing the user's text.
const disputedPairs = new Set([0x815c, 0x815f, 0x8160, 0x8161, 0x817c, 0x8191, 0x8192, 0x81ca]);
let jisDoubleMap;
function getJisDoubleMap() {
  if (jisDoubleMap) return jisDoubleMap;
  let decoder;
  try { decoder = new TextDecoder('shift_jis', { fatal: true, ignoreBOM: true }); }
  catch { throw new Error('Shift_JIS TextDecoder unavailable; choose latin1 and/or utf8 explicitly'); }
  const inverse = new Uint16Array(65536);
  const pair = new Uint8Array(2);
  for (let lead = 0x81; lead <= 0xea; lead++) {
    if ((lead >= 0x85 && lead < 0x88) || (lead > 0x9f && lead < 0xe0)) continue;
    pair[0] = lead;
    const first = lead === 0x88 ? 0x9f : 0x40; // start at JIS row 16, not 15
    const last = lead === 0xea ? 0xa4 : 0xfc; // last assigned cell of row 84
    for (let trail = first; trail <= last; trail++) {
      const code = lead * 256 + trail;
      if (trail === 0x7f || disputedPairs.has(code)) continue;
      pair[1] = trail;
      let char;
      try { char = decoder.decode(pair); } catch { continue; } // unassigned cell
      if (char.length !== 1) continue;
      const cp = char.charCodeAt(0);
      if (cp === 0xfffd || (cp >= 0xd800 && cp <= 0xdfff) ||
          (cp >= 0xe000 && cp <= 0xf8ff)) continue;
      if (!inverse[cp]) inverse[cp] = code;
    }
  }
  jisDoubleMap = inverse;
  return inverse;
}

function jisCode(cp) {
  if (cp < 0x80) {
    // 5C/7E conflict across the Roman and ASCII repertoires. Some ICU-based
    // Shift_JIS decoders also permute SUB, FS and DEL. Use another ECI for them.
    if (cp === 0x5c || cp === 0x7e || cp === 0x1a || cp === 0x1c || cp === 0x7f) return -1;
    return cp;
  }
  if (cp >= 0xff61 && cp <= 0xff9f) return cp - 0xff61 + 0xa1;
  if (cp > 0xffff) return -1;
  return getJisDoubleMap()[cp] || -1;
}

export function shiftJisCode(character) {
  return jisCode(scalar(character));
}

function compactPair(pair) {
  let delta;
  if (pair >= 0x8140 && pair <= 0x9ffc) delta = pair - 0x8140;
  else if (pair >= 0xe040 && pair <= 0xebbf) delta = pair - 0xc140;
  else return -1;
  // The range limits alone are not a membership test; jisCode supplied a
  // reversible, assigned pair, including a legal trail byte.
  return (delta >>> 8) * 0xc0 + (delta & 0xff);
}

export function kanjiValue(character) {
  return compactPair(jisCode(scalar(character)));
}

function utf8Width(cp) {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp <= 0xffff ? 3 : 4;
}

function unrepresentable(message) {
  const error = new RangeError(message);
  error.code = 'QR_TEXT_UNREPRESENTABLE';
  return error;
}

function bytePart(chars, start, end, charset) {
  if (charset === UTF8) return new TextEncoder().encode(chars.slice(start, end).join(''));
  const bytes = [];
  for (let i = start; i < end; i++) {
    const cp = chars[i].codePointAt(0);
    const code = charset === SJIS ? jisCode(cp) : cp <= 0xff ? cp : -1;
    if (code < 0) throw unrepresentable('Cannot encode character ' + i + ' in ' + sets[charset]);
    if (code > 255) bytes.push(code >>> 8);
    bytes.push(code & 255);
  }
  return Uint8Array.from(bytes);
}

export function encodeTextBytes(text, encoding) {
  const charset = sets.indexOf(encoding);
  if (charset < 0) throw new RangeError('Unknown QR text encoding: ' + String(encoding));
  const chars = scalars(text);
  return bytePart(chars, 0, chars.length, charset);
}

function profile(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('QR encoding options must be an object');
  const compat = options.utf8WithoutEci;
  if (compat !== undefined && typeof compat !== 'boolean')
    throw new TypeError('utf8WithoutEci must be a boolean');
  const selected = options.encodings === undefined ? (compat ? ['utf8'] : sets) : options.encodings;
  if (!Array.isArray(selected)) throw new TypeError('encodings must be an array');
  if (!selected.length) throw new RangeError('Select at least one QR text encoding');
  const allowed = [false, false, false];
  for (const name of selected) {
    const id = sets.indexOf(name);
    if (id < 0) throw new RangeError('Unknown QR text encoding: ' + String(name));
    if (allowed[id]) throw new RangeError('Duplicate QR text encoding: ' + name);
    allowed[id] = true;
  }
  if (compat && (!allowed[UTF8] || allowed[LATIN] || allowed[SJIS]))
    throw new RangeError('utf8WithoutEci permits only the utf8 byte encoding');
  const initial = compat ? UTF8 : LATIN;
  return { allowed, initial, states: [LATIN, UTF8, SJIS].filter(s => s === initial || allowed[s]) };
}

// Secondary tie breaks: fewer charset switches, then fewer data segments.
function better(a, x, n, b, y, m) {
  return a < b || (a === b && (x < y || (x === y && n < m)));
}

// A monotone deque of possible starts sharing one packing residue. New starts
// expire later. An equally good or cheaper new tail can dominate an older tail.
class StartDeque {
  constructor() { this.items = []; this.front = 0; }
  clear() { this.items.length = 0; this.front = 0; }
  push(entry) {
    const a = this.items;
    while (a.length > this.front) {
      const e = a[a.length - 1];
      if (better(e.key, e.changes, e.parts, entry.key, entry.changes, entry.parts)) break;
      a.pop();
    }
    if (a.length === this.front) this.clear();
    a.push(entry);
  }
  minimum(low) {
    const a = this.items;
    while (this.front < a.length && a[this.front].units < low) this.front++;
    if (this.front === a.length) { this.clear(); return null; }
    if (this.front >= 64 && this.front * 2 >= a.length) {
      this.items = a.slice(this.front);
      this.front = 0;
    }
    return this.items[this.front];
  }
}

// Each lane is one possible mode at one active charset. Units are characters
// except in Byte mode, where they are octets. On a continuous eligible run the
// cost of length L is h + g*floor(L/p) + tail[L%p]. For a fixed start residue
// the end-dependent part is constant, so keep starts in order of
// priorBits - g*floor(startUnits/p). Only starts within the count-field limit
// survive. Every start enters and leaves one deque at most once.
class ModeLane {
  constructor(state, mode, width) {
    this.state = state; this.mode = mode;
    this.header = 4 + width; this.limit = 2 ** width - 1;
    this.period = periods[mode]; this.group = groupCosts[mode]; this.tail = tailCosts[mode];
    this.queues = Array.from({ length: this.period }, () => new StartDeque());
    this.units = 0;
  }
  step(width, index, seed, from, out) {
    if (width <= 0) {
      if (this.units) for (const q of this.queues) q.clear();
      this.units = 0;
      return;
    }
    const before = this.units, end = before + width, p = this.period, g = this.group;
    this.units = end;
    if (seed.bits !== noCost) {
      this.queues[before % p].push({
        key: seed.bits - g * Math.floor(before / p), units: before, bits: seed.bits,
        changes: seed.changes, parts: seed.parts, index, from
      });
    }
    for (const q of this.queues) {
      const e = q.minimum(end - this.limit);
      if (e === null) continue;
      const length = end - e.units;
      const bits = e.bits + this.header + g * Math.floor(length / p) + this.tail[length % p];
      if (better(bits, e.changes, e.parts + 1, out.bits, out.changes, out.parts)) {
        out.bits = bits; out.changes = e.changes; out.parts = e.parts + 1;
        out.start = e.index; out.from = e.from; out.mode = this.mode;
      }
    }
  }
}

function emptyRows() {
  return sets.map(() => ({ bits: noCost, changes: 0, parts: 0, start: 0, from: 0, mode: 0 }));
}

// On digits, even the one-character payload saving vs. Alpha or Byte exceeds
// any header advantage they have in these bands. On non-digit QR alphabet,
// Numeric is unavailable and Alpha similarly beats Byte. Joining equal-mode
// segments never increases packed payload bits and removes a header. Remaining
// ASCII has only Byte: initial, allowed Latin-1 costs one byte and no ECI.
// Only use this proof when the whole string fits one count field.
function singleModePlan(text, widths, { initial, allowed }) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const n = text.length, mode = asciiMode[text.charCodeAt(0)];
  if (mode === undefined || n >= 2 ** widths[mode] ||
      (mode === BYTE && (initial !== LATIN || !allowed[LATIN]))) return null;
  for (let i = 1; i < n; i++) {
    if (asciiMode[text.charCodeAt(i)] !== mode) return null;
  }
  const p = periods[mode];
  const bits = 4 + widths[mode] + groupCosts[mode] * Math.floor(n / p) + tailCosts[mode][n % p];
  if (mode !== BYTE) return { segments: [{ mode: modeNames[mode], text }], bits };
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = text.charCodeAt(i);
  return { segments: [{ mode: 'byte', bytes, encoding: sets[LATIN] }], bits };
}

function solve(text, version, options, prefixesOnly) {
  const widths = countWidths[versionBand(version)], cfg = profile(options);
  if (!prefixesOnly) {
    const plan = singleModePlan(text, widths, cfg);
    if (plan !== null) return plan;
  }
  const chars = scalars(text), n = chars.length, { states, allowed, initial } = cfg;
  let row = emptyRows(), next = emptyRows();
  const switched = emptyRows();
  const starts = prefixesOnly ? null : new Int32Array((n + 1) * 3);
  const steps = prefixesOnly ? null : new Uint8Array((n + 1) * 3);
  const prefixes = prefixesOnly ? new Float64Array(n + 1) : null;
  row[initial].bits = 0;
  const lanes = [];
  for (const s of states) {
    lanes.push(new ModeLane(s, NUM, widths[NUM]), new ModeLane(s, ALPHA, widths[ALPHA]));
    if (s === SJIS && allowed[s]) lanes.push(new ModeLane(s, KANJI, widths[KANJI]));
    if (allowed[s]) lanes.push(new ModeLane(s, BYTE, widths[BYTE]));
  }
  const byteWidths = [0, 0, 0];
  let endState = initial;
  for (let i = 0; i < n; i++) {
    const char = chars[i], cp = char.codePointAt(0);
    const digit = cp >= 48 && cp <= 57;
    const alpha = cp < 128 && ALPHANUMERIC_CHARS.includes(char);
    const pair = allowed[SJIS] ? jisCode(cp) : -1;
    byteWidths[LATIN] = cp <= 255 ? 1 : 0;
    byteWidths[UTF8] = utf8Width(cp);
    byteWidths[SJIS] = pair < 0 ? 0 : pair < 256 ? 1 : 2;
    for (const s of states) {
      // Neutral ASCII modes never need a gratuitous early ECI. Moving any
      // real switch to the next charset-dependent Byte/Kanji segment is free.
      const seed = switched[s];
      seed.bits = noCost;
      for (const t of states) {
        const old = row[t];
        if (old.bits === noCost) continue;
        const change = s === t ? 0 : 1;
        const bits = old.bits + 12 * change; // assignments 3, 20, 26 cost 4+8
        if (better(bits, old.changes + change, old.parts, seed.bits, seed.changes, seed.parts)) {
          seed.bits = bits; seed.changes = old.changes + change; seed.parts = old.parts; seed.from = t;
        }
      }
      next[s].bits = noCost;
    }
    for (const lane of lanes) {
      const s = lane.state, m = lane.mode;
      const width = m === NUM ? +digit : m === ALPHA ? +alpha :
        m === KANJI ? +(compactPair(pair) >= 0) : byteWidths[s];
      const neutral = m === NUM || m === ALPHA;
      const seed = neutral ? row[s] : switched[s];
      lane.step(width, i, seed, neutral ? s : seed.from, next[s]);
    }
    endState = initial;
    for (const s of states) {
      const v = next[s], best = next[endState];
      if (better(v.bits, v.changes, v.parts, best.bits, best.changes, best.parts)) endState = s;
      if (!prefixesOnly && v.bits !== noCost) {
        const address = (i + 1) * 3 + s;
        starts[address] = v.start;
        steps[address] = 4 * v.from + v.mode;
      }
    }
    if (prefixesOnly) prefixes[i + 1] = next[endState].bits;
    [row, next] = [next, row];
  }
  if (prefixesOnly) return prefixes;
  const bits = row[endState].bits;
  if (bits === noCost) throw unrepresentable('QR text is not representable with the selected encodings');
  const segments = [];
  for (let end = n, state = endState; end > 0;) {
    const address = end * 3 + state, start = starts[address], step = steps[address];
    const from = step >>> 2, m = step & 3;
    if (m === BYTE) {
      segments.push({ mode: 'byte', bytes: bytePart(chars, start, end, state), encoding: sets[state] });
    } else {
      segments.push({ mode: modeNames[m], text: chars.slice(start, end).join('') });
    }
    if (state !== from) segments.push({ mode: 'eci', assignment: assignments[state] });
    state = from; end = start;
  }
  return { segments: segments.reverse(), bits };
}

// Exact for whole-Unicode-scalar text in Numeric, Alphanumeric, Byte and
// genuine Shift_JIS Kanji modes over the selected character sets. Deliberately
// do not split characters or reinterpret arbitrary byte pairs as Kanji. ECI 3
// is initially in effect. UTF-8 without ECI is a separate opt-in convention.
export function optimizeText(text, version, options = {}) {
  return solve(text, version, options, false);
}

// Entry i = best achievable data-bit cost of the first i Unicode scalars.
// Restricted, unrepresentable prefixes are Infinity. Every finite entry can be
// obtained without using future text; truncating a plan proves monotonicity.
export function optimizePrefixes(text, version, options = {}) {
  return solve(text, version, options, true);
}
