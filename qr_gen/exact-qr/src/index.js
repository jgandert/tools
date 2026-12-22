// Public, DOM-independent Model 2 encoder. ISO/IEC 18004 §7.4 defines the bit stream;
// selecting among equally valid versions, ECC levels and segmentations is API policy.
import { optimizeText, optimizePrefixes, kanjiValue, countIndicatorBits, ALPHANUMERIC_CHARS } from './segments.js';
import { dataCodewords, buildMatrix } from './matrix.js';
import {
  renderSvg as renderPlainSvg, renderCanvas as renderPlainCanvas,
  renderPng as renderPlainPng, renderPngAsync as renderPlainPngAsync
} from './render.js';
import { renderStyledSvg, renderStyledCanvas, renderStyledPng, renderStyledPngAsync } from './styled.js';
import { loadLogo } from './logo.js';
export { loadLogo };

export class QRError extends Error {
  constructor(message, code) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}
export class QRInputError extends QRError {
  constructor(message, code = 'INVALID_INPUT') { super(message, code); }
}
export class QRSegmentError extends QRInputError {
  constructor(index, message) {
    super('Segment ' + index + ': ' + message, 'INVALID_SEGMENT');
    this.segmentIndex = index;
  }
}
export class QREncodingError extends QRInputError {
  constructor(message) { super(message, 'UNREPRESENTABLE_TEXT'); }
}
export class QROptionError extends QRError {
  constructor(message) { super(message, 'INVALID_OPTION'); }
}
export class QRCapacityError extends QRError {
  constructor(message, details) {
    super(message, 'CAPACITY_EXCEEDED');
    Object.assign(this, details);
  }
}

const LEVELS = ['L', 'M', 'Q', 'H'];
const MODE_INDICATOR = Object.freeze({ numeric: 1, alphanumeric: 2, byte: 4, eci: 7, kanji: 8 });
const ENCODING_NAMES = ['latin1', 'utf8', 'shift-jis'];
const BASE_OPTIONS = ['version', 'minVersion', 'maxVersion', 'ecc', 'minEcc', 'boostEcc', 'mask'];
const TEXT_OPTIONS = [...BASE_OPTIONS, 'encodings', 'utf8WithoutEci'];
const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype);
const VIEW_TAG = Object.getOwnPropertyDescriptor(TYPED_ARRAY, Symbol.toStringTag).get;
const VIEW_LENGTH = Object.getOwnPropertyDescriptor(TYPED_ARRAY, 'length').get;
const OWN = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function isRecord(o) {
  if (o === null || typeof o !== 'object' || Array.isArray(o) || ArrayBuffer.isView(o)) return false;
  const proto = Object.getPrototypeOf(o);
  // Accept ordinary objects from another realm, and dictionaries without
  // prototypes; do not silently treat an array, Date, or typed view as {}.
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function versionNumber(n, label) {
  if (!Number.isInteger(n) || n < 1 || n > 40) throw new QROptionError(label + ' must be an integer from 1 to 40.');
  return n;
}

function levelName(ecc, label) {
  if (!LEVELS.includes(ecc)) throw new QROptionError(label + ' must be L, M, Q or H.');
  return ecc;
}

function optionsFor(input, text) {
  if (input === undefined) input = {};
  if (!isRecord(input)) throw new QROptionError('Options must be an object.');
  const allowed = text ? TEXT_OPTIONS : BASE_OPTIONS;
  const opt = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (!allowed.includes(key)) throw new QROptionError('Unknown option: ' + String(key));
    opt[key] = input[key];
  }
  // An explicitly undefined option has the same meaning as omission; null does not,
  // except that null denotes automatic mask selection.
  let lo = opt.minVersion === undefined ? 1 : versionNumber(opt.minVersion, 'minVersion');
  let hi = opt.maxVersion === undefined ? 40 : versionNumber(opt.maxVersion, 'maxVersion');
  if (lo > hi) throw new QROptionError('minVersion must not exceed maxVersion.');
  if (opt.version !== undefined) {
    const fixed = versionNumber(opt.version, 'version');
    if (fixed < lo || fixed > hi) throw new QROptionError('version falls outside the requested version range.');
    lo = hi = fixed;
  }
  let floor = opt.minEcc === undefined ? 'L' : levelName(opt.minEcc, 'minEcc');
  let fixedEcc = false;
  if (opt.ecc !== undefined) {
    const exact = levelName(opt.ecc, 'ecc');
    if (LEVELS.indexOf(exact) < LEVELS.indexOf(floor)) throw new QROptionError('ecc is weaker than minEcc.');
    floor = exact;
    fixedEcc = true;
  }
  if (opt.boostEcc !== undefined && typeof opt.boostEcc !== 'boolean') throw new QROptionError('boostEcc must be a boolean.');
  if (fixedEcc && opt.boostEcc === true) throw new QROptionError('Exact ecc conflicts with boostEcc: true. Use minEcc to allow promotion.');
  const boost = !fixedEcc && opt.boostEcc !== false;
  const mask = opt.mask === undefined || opt.mask === null || opt.mask === 'auto' ? null : opt.mask;
  if (mask !== null && (!Number.isInteger(mask) || mask < 0 || mask > 7)) throw new QROptionError('mask must be an integer from 0 to 7, null, or "auto".');
  const optimizer = {};
  if (opt.utf8WithoutEci !== undefined) {
    if (typeof opt.utf8WithoutEci !== 'boolean') throw new QROptionError('utf8WithoutEci must be a boolean.');
    optimizer.utf8WithoutEci = opt.utf8WithoutEci;
  }
  if (opt.encodings !== undefined) {
    if (!Array.isArray(opt.encodings) || opt.encodings.length === 0 || opt.encodings.length > ENCODING_NAMES.length)
      throw new QROptionError('encodings must be a nonempty array of unique byte-encoding names.');
    const encodings = Array.from(opt.encodings);
    if (encodings.some(e => !ENCODING_NAMES.includes(e)) || new Set(encodings).size !== encodings.length)
      throw new QROptionError('encodings accepts each of latin1, utf8 and shift-jis at most once.');
    if (opt.utf8WithoutEci && (encodings.length !== 1 || encodings[0] !== 'utf8'))
      throw new QROptionError('utf8WithoutEci is compatible only with UTF-8 byte encoding.');
    optimizer.encodings = encodings;
  }
  return { lo, hi, floor, boost, mask, optimizer };
}

// Validate the WHOLE string without replacing lone surrogates. For prefix lookup,
// retain only the scalar boundaries that can physically occur in the result.
function scanScalars(text, label, offsets, limit = 0) {
  if (typeof text !== 'string') throw new QRInputError(label + ' must be a string.');
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const start = i;
    const c = text.charCodeAt(i++);
    if (c >= 0xD800 && c <= 0xDFFF) {
      const d = text.charCodeAt(i);
      if (c >= 0xDC00 || !(d >= 0xDC00 && d <= 0xDFFF)) {
        const error = new QRInputError(label + ' contains an unpaired UTF-16 surrogate at offset ' + start + '.', 'MALFORMED_UTF16');
        error.utf16Offset = start;
        throw error;
      }
      i++;
    }
    count++;
    if (offsets && count <= limit) offsets.push(i);
  }
  return count;
}

function isByteArray(value) {
  if (!ArrayBuffer.isView(value) || VIEW_TAG.call(value) !== 'Uint8Array') return false;
  // The intrinsic validates the view without copying bytes or invoking a
  // subclass constructor. Detached or out-of-bounds views are not empty data.
  try { Uint8Array.prototype.values.call(value); } catch { return false; }
  return true;
}

function normalizeSegments(input) {
  if (!Array.isArray(input)) throw new QRInputError('Segments must be an array.');
  const normalized = [];
  for (let i = 0; i < input.length; i++) {
    const s = input[i];
    const mode = isRecord(s) && OWN(s, 'mode') ? s.mode : undefined;
    if (typeof mode !== 'string' || !OWN(MODE_INDICATOR, mode))
      throw new QRSegmentError(i, 'expected a numeric, alphanumeric, byte, kanji or eci segment.');
    const keys = mode === 'eci' ? ['mode', 'assignment'] : mode === 'byte' ? ['mode', 'bytes', 'encoding'] : ['mode', 'text'];
    for (const key of Reflect.ownKeys(s)) if (!keys.includes(key)) throw new QRSegmentError(i, 'unexpected field ' + String(key) + '.');
    if (!OWN(s, keys[1])) throw new QRSegmentError(i, 'missing field ' + keys[1] + '.');
    if (mode === 'eci') {
      const assignment = s.assignment;
      if (!Number.isInteger(assignment) || assignment < 0 || assignment > 999999) throw new QRSegmentError(i, 'ECI assignment must be an integer from 0 to 999999.');
      if (i === input.length - 1) throw new QRSegmentError(i, 'an ECI designator must precede data.');
      normalized.push({ mode, assignment });
    } else if (mode === 'byte') {
      const bytes = s.bytes;
      if (!isByteArray(bytes)) throw new QRSegmentError(i, 'bytes must be a non-detached Uint8Array.');
      const encoding = OWN(s, 'encoding') ? s.encoding : undefined;
      if (encoding === undefined) normalized.push({ mode, bytes });
      else {
        if (typeof encoding !== 'string' || !encoding.length) throw new QRSegmentError(i, 'encoding is an optional nonempty metadata string, not a transcoding request.');
        scanScalars(encoding, 'Segment ' + i + ' encoding label');
        normalized.push({ mode, bytes, encoding });
      }
    } else {
      const text = s.text;
      if (typeof text !== 'string') throw new QRSegmentError(i, 'text must be a string.');
      scanScalars(text, 'Segment ' + i + ' text');
      if (mode === 'numeric' && /[^0-9]/.test(text)) throw new QRSegmentError(i, 'numeric data may contain only ASCII digits 0-9.');
      if (mode === 'alphanumeric') {
        for (const ch of text) if (!ALPHANUMERIC_CHARS.includes(ch)) throw new QRSegmentError(i, 'character ' + JSON.stringify(ch) + ' is outside the 45-character QR alphanumeric alphabet.');
      }
      if (mode === 'kanji') {
        for (const ch of text) if (kanjiValue(ch) < 0) throw new QRSegmentError(i, 'character ' + JSON.stringify(ch) + ' is not eligible for QR Kanji mode.');
      }
      normalized.push({ mode, text });
    }
  }
  return normalized;
}

function countUnits(segment) {
  if (segment.mode === 'byte') return VIEW_LENGTH.call(segment.bytes);
  // QR Kanji is defined on two-byte Shift-JIS/JIS X 0208 characters. Count
  // characters, not JavaScript UTF-16 code units, even if a mapping changes.
  return segment.mode === 'kanji' ? scanScalars(segment.text, 'Kanji segment') : segment.text.length;
}

function payloadBits(mode, n) {
  // ceil(10*n/3) matches 10 bits for triples plus 4/7 for a 1/2-digit tail.
  if (mode === 'numeric') return Math.ceil(10 * n / 3);
  if (mode === 'alphanumeric') return Math.ceil(11 * n / 2);
  if (mode === 'byte') return 8 * n;
  return 13 * n; // kanji
}

function eciWidth(n) { return n < 128 ? 8 : n < 16384 ? 16 : 24; }

function measure(segments, version) {
  let bits = 0;
  const segmentBits = [];
  let firstTooLong = -1;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    let b;
    if (s.mode === 'eci') b = 4 + eciWidth(s.assignment);
    else {
      const width = countIndicatorBits(s.mode, version);
      const n = countUnits(s);
      if (n >= 2 ** width && firstTooLong < 0) firstTooLong = i;
      b = 4 + width + payloadBits(s.mode, n);
    }
    segmentBits.push(b);
    bits += b;
  }
  return { segments, segmentBits, bits, firstTooLong };
}

/** Maximum units of one data segment, with no ECI or other segment. Byte units are bytes. */
export function capacity(version, ecc, mode) {
  versionNumber(version, 'version');
  levelName(ecc, 'ecc');
  if (mode !== 'numeric' && mode !== 'alphanumeric' && mode !== 'byte' && mode !== 'kanji')
    throw new QROptionError('capacity mode must be numeric, alphanumeric, byte or kanji. ECI is a designator, not a data mode.');
  const width = countIndicatorBits(mode, version);
  const limit = dataCodewords(version, ecc) * 8 - 4 - width;
  let lo = 0, hi = 2 ** width - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (payloadBits(mode, mid) <= limit) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function capacityError(config, plan, extra = {}) {
  const capacityBits = 8 * dataCodewords(config.hi, config.floor);
  const requiredBits = plan && plan.firstTooLong < 0 ? plan.bits : null;
  let why = '';
  if (plan && plan.firstTooLong >= 0) {
    extra.segmentIndex = plan.firstTooLong;
    why = ' The character count of segment ' + plan.firstTooLong + ' does not fit its count field.';
  } else if (requiredBits !== null) why = ' It needs ' + requiredBits + ' data bits.';
  else if (extra.codePoints !== undefined) {
    const upper = capacity(config.hi, config.floor, 'numeric');
    why = ' Input has ' + extra.codePoints + ' Unicode code points; even all digits could fit at most ' + upper + '.';
  }
  return new QRCapacityError('Input does not fit version ' + (config.lo === config.hi ? config.hi : config.lo + '-' + config.hi) +
    ' at ' + config.floor + ' (' + capacityBits + ' data bits available in version ' + config.hi + ').' + why, {
    minVersion: config.lo, maxVersion: config.hi, ecc: config.floor, capacityBits, requiredBits, ...extra
  });
}

function widthGroupEnd(v) { return v <= 9 ? 9 : v <= 26 ? 26 : 40; }

function selectPlan(config, make, scalarCount = null) {
  let last = null;
  for (let start = config.lo; start <= config.hi; ) {
    const end = Math.min(config.hi, widthGroupEnd(start));
    // Numeric mode is the densest representation of one Unicode scalar. Even
    // a hypothetical all-digit string of this length could not fit this group.
    if (scalarCount === null || scalarCount <= capacity(end, config.floor, 'numeric')) {
      last = make(start);
      if (last.firstTooLong < 0) for (let version = start; version <= end; version++) {
        if (last.bits > dataCodewords(version, config.floor) * 8) continue;
        let ecc = config.floor;
        if (config.boost) {
          for (let r = LEVELS.indexOf(config.floor) + 1; r < LEVELS.length; r++) {
            if (last.bits <= dataCodewords(version, LEVELS[r]) * 8) ecc = LEVELS[r];
          }
        }
        const capacityBits = dataCodewords(version, ecc) * 8;
        const usedBits = last.bits;
        const terminatorBits = Math.min(4, capacityBits - usedBits);
        const alignmentBits = (8 - (usedBits + terminatorBits) % 8) % 8;
        const padCodewords = (capacityBits - usedBits - terminatorBits - alignmentBits) / 8;
        // Never expose the caller's mutable byte views. Don't copy inputs which
        // cannot fit; this also bounds the memory spent on a large binary input.
        const segments = last.segments.map(s => s.mode === 'byte' ? { ...s, bytes: new Uint8Array(s.bytes) } : { ...s });
        return {
          version, size: 17 + 4 * version, ecc, mask: config.mask, usedBits, capacityBits,
          segments, segmentBits: last.segmentBits, terminatorBits, alignmentBits, padCodewords
        };
      }
    }
    start = end + 1;
  }
  throw capacityError(config, last, scalarCount === null ? {} : { codePoints: scalarCount });
}

function analyzeValidatedText(text, config, n) {
  return selectPlan(config, version => {
    let optimized;
    try { optimized = optimizeText(text, version, config.optimizer); }
    catch (error) {
      if (error && error.code === 'QR_TEXT_UNREPRESENTABLE') throw new QREncodingError(error.message);
      throw error;
    }
    const plan = measure(optimized.segments, version);
    if (plan.bits !== optimized.bits || plan.firstTooLong >= 0) throw new Error('Internal QR optimizer/serializer cost mismatch.');
    return plan;
  }, n);
}

export function analyzeText(text, options) {
  const config = optionsFor(options, true);
  return analyzeValidatedText(text, config, scanScalars(text, 'Text'));
}

export function analyzeBinary(bytes, options) {
  const config = optionsFor(options, false);
  if (!isByteArray(bytes)) throw new QRInputError('Binary input must be a non-detached Uint8Array.');
  const segments = VIEW_LENGTH.call(bytes) ? [{ mode: 'byte', bytes }] : [];
  return selectPlan(config, version => measure(segments, version));
}

export function analyzeSegments(input, options) {
  const config = optionsFor(options, false);
  const segments = normalizeSegments(input);
  return selectPlan(config, version => measure(segments, version));
}

function canFit(analyze, value, options) {
  try { analyze(value, options); return true; }
  catch (error) {
    if (error instanceof QRCapacityError || error instanceof QREncodingError) return false;
    throw error;
  }
}
export function fitsText(text, options) { return canFit(analyzeText, text, options); }
export function fitsBinary(bytes, options) { return canFit(analyzeBinary, bytes, options); }
export function fitsSegments(segments, options) { return canFit(analyzeSegments, segments, options); }

export function longestPrefix(text, options) {
  const config = optionsFor(options, true);
  // Compute a safe upper bound across width groups without assuming a version
  // transition is cost-neutral. Within one group only physical capacity changes.
  const ends = [];
  let upper = 0;
  for (let start = config.lo; start <= config.hi; ) {
    const end = Math.min(config.hi, widthGroupEnd(start));
    const bound = capacity(end, config.floor, 'numeric');
    ends.push({ end, bound }); upper = Math.max(upper, bound);
    start = end + 1;
  }
  const offsets = [0];
  const n = scanScalars(text, 'Text', offsets, upper);
  let best = 0;
  for (const { end, bound } of ends) {
    const limit = Math.min(n, bound);
    if (best >= limit) continue;
    const costs = optimizePrefixes(text.slice(0, offsets[limit]), end, config.optimizer);
    const available = dataCodewords(end, config.floor) * 8;
    // Truncating a valid segment stream (and dropping an unused final ECI)
    // cannot increase its cost, so this group's feasible prefixes are initial.
    let lo = 0, hi = limit;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (costs[mid] <= available) lo = mid; else hi = mid - 1;
    }
    best = Math.max(best, lo);
    if (best === n) break;
  }
  const utf16Length = offsets[best];
  return { prefix: text.slice(0, utf16Length), codePoints: best, utf16Length, complete: best === n };
}

// Serialize MSB first. Storage is born zeroed; the bounded terminator and final
// alignment bits therefore require no writes. Pad codewords start only after both.
function writeData(info) {
  const data = new Uint8Array(info.capacityBits / 8);
  let cursor = 0;
  function write(value, width) {
    for (let bit = width - 1; bit >= 0; bit--, cursor++) {
      if ((value >>> bit) & 1) data[cursor >>> 3] |= 0x80 >>> (cursor & 7);
    }
  }
  for (const s of info.segments) {
    write(MODE_INDICATOR[s.mode], 4);
    if (s.mode === 'eci') {
      const width = eciWidth(s.assignment);
      const prefix = width === 8 ? 0 : width === 16 ? 0x8000 : 0xC00000;
      write(prefix + s.assignment, width);
      continue;
    }
    write(countUnits(s), countIndicatorBits(s.mode, info.version));
    if (s.mode === 'byte') {
      for (const b of s.bytes) write(b, 8);
    } else if (s.mode === 'numeric') {
      const text = s.text;
      for (let i = 0; i < text.length; i += 3) {
        const length = Math.min(3, text.length - i);
        let v = 0;
        for (let j = 0; j < length; j++) v = v * 10 + (text.charCodeAt(i + j) - 48);
        write(v, length === 3 ? 10 : length === 2 ? 7 : 4);
      }
    } else if (s.mode === 'alphanumeric') {
      const text = s.text;
      for (let i = 0; i < text.length; i += 2) {
        const first = ALPHANUMERIC_CHARS.indexOf(text[i]);
        if (i + 1 < text.length) write(first * 45 + ALPHANUMERIC_CHARS.indexOf(text[i + 1]), 11);
        else write(first, 6);
      }
    } else {
      for (const ch of s.text) write(kanjiValue(ch), 13);
    }
  }
  if (cursor !== info.usedBits || cursor > info.capacityBits) throw new Error('Internal QR bit-length mismatch.');
  let offset = (cursor + info.terminatorBits + info.alignmentBits) / 8;
  for (let i = 0; i < info.padCodewords; i++) data[offset++] = i % 2 === 0 ? 0xEC : 0x11;
  return data;
}

const encodedSymbols = new WeakSet();

function toSymbol(info) {
  const { mask, modules } = buildMatrix(info.version, info.ecc, writeData(info), info.mask);
  const size = info.size;
  const symbol = Object.freeze({
    ...info, mask,
    getModule(x, y) {
      return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < size && y < size && modules[y * size + x] !== 0;
    },
    get modules() { return modules.slice(); },
    getMatrix() { return modules.slice(); }
  });
  encodedSymbols.add(symbol);
  return symbol;
}

function styledRender(qr, options) {
  // Leave the original renderer and its input validation untouched when styling is off.
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  const { logo, moduleShape, moduleGap } = options;
  const enabled = logo != null ||
    (moduleShape !== undefined && moduleShape !== 'square') ||
    (moduleGap !== undefined && moduleGap !== false);
  if (enabled && !encodedSymbols.has(qr)) {
    throw new TypeError('Styled rendering requires a symbol returned by this ExactQR instance');
  }
  return enabled;
}

export function renderSvg(qr, options) {
  return styledRender(qr, options) ? renderStyledSvg(qr, options) : renderPlainSvg(qr, options);
}
export function renderCanvas(qr, canvas, options) {
  return styledRender(qr, options) ? renderStyledCanvas(qr, canvas, options) : renderPlainCanvas(qr, canvas, options);
}
export function renderPng(qr, options) {
  return styledRender(qr, options) ? renderStyledPng(qr, options) : renderPlainPng(qr, options);
}
export async function renderPngAsync(qr, options) {
  return styledRender(qr, options) ? renderStyledPngAsync(qr, options) : renderPlainPngAsync(qr, options);
}

export function encodeText(text, options) { return toSymbol(analyzeText(text, options)); }
export function encodeBinary(bytes, options) { return toSymbol(analyzeBinary(bytes, options)); }
export function encodeSegments(segments, options) { return toSymbol(analyzeSegments(segments, options)); }

export function getModule(symbol, x, y) {
  if (!symbol || typeof symbol.getModule !== 'function') throw new QRInputError('getModule requires an encoded symbol, not an analysis.');
  return symbol.getModule(x, y);
}

export function getMatrix(symbol) {
  if (!symbol || typeof symbol.getMatrix !== 'function') throw new QRInputError('getMatrix requires an encoded symbol, not an analysis.');
  return symbol.getMatrix();
}
