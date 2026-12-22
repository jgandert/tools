import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { analyzeText, analyzeBinary, analyzeSegments, encodeText, encodeBinary, encodeSegments, fitsText, fitsBinary, fitsSegments, longestPrefix, capacity, getModule, getMatrix, QRError, QRInputError, QRSegmentError, QREncodingError, QROptionError, QRCapacityError } from '../src/index.js';
import { buildMatrix, dataCodewords } from '../src/matrix.js';
import { optimizeText } from '../src/segments.js';

const sample = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
const levels = ['L', 'M', 'Q', 'H'];
const modes = ['numeric', 'alphanumeric', 'byte', 'kanji'];
const part = (mode, n) => mode === 'byte' ? { mode, bytes: new Uint8Array(n) }
  : { mode, text: ({ numeric: '7', alphanumeric: 'A', kanji: '点' })[mode].repeat(n) };

// Independent, small string oracle. Construct expected data codewords from given
// bit literals rather than the public writer; compare their matrix at a fixed mask.
function expectedBytes(bitLiteral, count) {
  let bits = bitLiteral.replace(/\s/g, '');
  assert.match(bits, /^[01]*$/);
  assert.ok(bits.length <= 8 * count);
  bits += '0'.repeat(Math.min(4, 8 * count - bits.length));
  bits += '0'.repeat((8 - bits.length % 8) % 8);
  const out = [...bits.matchAll(/.{8}/g)].map(m => parseInt(m[0], 2));
  let next = 0xec;
  while (out.length < count) { out.push(next); next = next === 0xec ? 0x11 : 0xec; }
  return Uint8Array.from(out);
}
function assertWire(segments, expectedBits, version = 1, ecc = 'L') {
  const mask = 3;
  const actual = encodeSegments(segments, { version, ecc, mask });
  assert.equal(actual.usedBits, expectedBits.replace(/\s/g, '').length);
  const words = expectedBytes(expectedBits, dataCodewords(version, ecc));
  assert.deepEqual(actual.modules, buildMatrix(version, ecc, words, mask).modules);
}

test('regression: exact original case, smallest V4-Q, 380/384 data bits', () => {
  for (const opts of [{ minEcc: 'Q' }, { ecc: 'Q' }, { version: 4, minEcc: 'Q' }]) {
    const qr = encodeText(sample, opts);
    assert.deepEqual([qr.version, qr.ecc, qr.size, qr.usedBits, qr.capacityBits], [4, 'Q', 33, 380, 384]);
    assert.deepEqual(qr.segmentBits, [288, 92]);
    assert.deepEqual(qr.segments.map(s => s.mode), ['alphanumeric', 'byte']);
    assert.equal(qr.segments[0].text, sample.slice(0, 50));
    assert.equal(String.fromCharCode(...qr.segments[1].bytes), sample.slice(50));
    assert.equal(fitsText(sample, { maxVersion: 3, minEcc: 'Q' }), false);
    const rebuilt = encodeSegments(qr.segments, { version: qr.version, ecc: qr.ecc, mask: qr.mask });
    assert.deepEqual(rebuilt.modules, qr.modules);
  }
  assert.throws(() => analyzeText(sample, { version: 3, ecc: 'Q' }), e =>
    e instanceof QRCapacityError && e.requiredBits === 380 && e.capacityBits === 272 && e.maxVersion === 3);
});

test('choose the smallest allowed version first; boost only inside that version', () => {
  assert.deepEqual([analyzeText('').version, analyzeText('').ecc], [1, 'H']);
  const eight = new Uint8Array(8);
  assert.deepEqual([analyzeBinary(eight).version, analyzeBinary(eight).ecc], [1, 'Q']);
  assert.equal(analyzeBinary(eight, { minEcc: 'M', boostEcc: false }).ecc, 'M');
  assert.equal(analyzeBinary(eight, { ecc: 'L' }).ecc, 'L');
  assert.deepEqual([analyzeBinary(eight, { minEcc: 'H' }).version, analyzeBinary(eight, { minEcc: 'H' }).ecc], [2, 'H']);
  assert.equal(analyzeBinary(eight, { version: 8, minVersion: 3, maxVersion: 9, minEcc: 'M' }).ecc, 'H');
  assert.equal(analyzeBinary(eight, { minVersion: 11, maxVersion: 20 }).version, 11);
  assert.equal(analyzeBinary(eight, { ecc: 'H', minEcc: 'M' }).ecc, 'H');
  assert.equal(analyzeText('X', { mask: 'auto' }).mask, null);
  assert.equal(analyzeText('X', { mask: 6 }).mask, 6);
  assert.equal(encodeText('X', { mask: 0 }).mask, 0);
});

test('ranged mixed-text selection matches an independent scan of all candidate dimensions and levels', () => {
  // The optimizer itself has a separate exhaustive oracle. Here only its bit
  // result is an input: scan raw codeword capacities without using facade
  // analysis, fits, pure-mode upper bounds or its version selection procedure.
  const corpus = [
    ['Ab0123456789漢🙂'.repeat(13), 1, 15, 'M'],
    ['12a'.repeat(87) + '☆X🙂', 7, 11, 'L'],
    ['1'.repeat(148) + 'é'.repeat(29) + '↕', 2, 14, 'Q'],
    ['\r\nNUL\0🦀98765'.repeat(86), 23, 30, 'M'],
    ['a'.repeat(460) + '1234567890'.repeat(180), 18, 40, 'Q'],
    ['é🦀'.repeat(700), 20, 40, 'L']
  ];
  for (const [s, minVersion, maxVersion, minEcc] of corpus) {
    let winner = null;
    const costs = new Map();
    for (let v = minVersion; v <= maxVersion; v++) {
      const band = v < 10 ? 1 : v < 27 ? 10 : 27;
      if (!costs.has(band)) costs.set(band, optimizeText(s, v).bits);
      const bits = costs.get(band);
      // Strongest to weakest: the first match in the first fitting version wins.
      for (let k = 3; k >= levels.indexOf(minEcc); k--) if (bits <= 8 * dataCodewords(v, levels[k])) {
        winner = [v, levels[k], bits];
        break;
      }
      if (winner) break;
    }
    const options = { minVersion, maxVersion, minEcc };
    if (winner) {
      const actual = analyzeText(s, options);
      assert.deepEqual([actual.version, actual.ecc, actual.usedBits], winner);
    } else assert.throws(() => analyzeText(s, options), QRCapacityError);
  }
});

test('one-segment capacities agree with published Version 1 / 40 endpoints', () => {
  const expected = {
    1: [[41,25,17,10], [34,20,14,8], [27,16,11,7], [17,10,7,4]],
    40: [[7089,4296,2953,1817], [5596,3391,2331,1435], [3993,2420,1663,1024], [3057,1852,1273,784]]
  };
  for (const [v, rows] of Object.entries(expected)) for (const [i, ecc] of levels.entries()) {
    assert.deepEqual(modes.map(m => capacity(+v, ecc, m)), rows[i]);
  }
});

test('capacity and first-overflow for every version, level and pure data mode, no matrix', () => {
  for (let version = 1; version <= 40; version++) for (const ecc of levels) for (const mode of modes) {
    const n = capacity(version, ecc, mode);
    const ok = analyzeSegments([part(mode, n)], { version, ecc });
    assert.ok(ok.usedBits <= ok.capacityBits);
    assert.equal('modules' in ok, false);
    assert.equal(fitsSegments([part(mode, n + 1)], { version, ecc }), false, [version, ecc, mode].join('/'));
  }
  assert.equal(analyzeText('7'.repeat(7089), { ecc: 'L' }).version, 40);
  assert.equal(fitsText('7'.repeat(7090), { ecc: 'L' }), false);
  assert.equal(analyzeBinary(new Uint8Array(2953), { ecc: 'L' }).version, 40);
  assert.equal(fitsBinary(new Uint8Array(2954), { ecc: 'L' }), false);
});

test('count widths change in the right version bands; promotion never truncates an explicit count', () => {
  const expected = {
    9: [18,19,20,25], 10: [20,21,28,27],
    26: [20,21,28,27], 27: [22,23,28,29]
  };
  for (const [v, costs] of Object.entries(expected)) {
    assert.deepEqual(analyzeSegments(modes.map(m => part(m, 1)), { version: +v, ecc: 'L' }).segmentBits, costs);
  }
  for (const [before, after] of [[9,10],[26,27]]) {
    for (const ecc of levels) {
      const n = capacity(before, ecc, 'byte') + 1;
      assert.equal(analyzeBinary(new Uint8Array(n), { minVersion: before, ecc }).version, after);
    }
  }
  assert.throws(() => analyzeSegments([part('byte', 256)], { version: 9, ecc: 'L' }), QRCapacityError);
  assert.deepEqual(analyzeSegments([part('byte', 256)], { version: 10, ecc: 'L' }).segmentBits, [2068]);
});

test('wire vectors: grouped numeric, full alphanumeric tails, both Kanji ranges, byte zero/high octets', () => {
  assertWire([{ mode: 'numeric', text: '01234567' }],
    '0001 0000001000 0000001100 0101011001 1000011');
  assertWire([{ mode: 'numeric', text: '0001' }], '0001 0000000100 0000000000 0001');
  assertWire([{ mode: 'alphanumeric', text: 'AC-42' }],
    '0010 000000101 00111001110 11100111001 000010');
  assertWire([{ mode: 'kanji', text: '点茗' }], '1000 00000010 0110110011111 1101010101010');
  assertWire([{ mode: 'byte', bytes: Uint8Array.of(0,255,1,128) }],
    '0100 00000100 00000000 11111111 00000001 10000000');
  assertWire([], '');
});

test('ECI shortest wire forms and metadata-only byte labels, across 8/16/24-bit boundaries', () => {
  const cases = [
    [0, '00000000'], [127, '01111111'], [128, '10000000 10000000'],
    [16383, '10111111 11111111'], [16384, '11000000 01000000 00000000'],
    [999999, '11001111 01000010 00111111']
  ];
  for (const [assignment, bits] of cases) assertWire([
    { mode: 'eci', assignment }, { mode: 'byte', bytes: Uint8Array.of(0x61), encoding: 'opaque application label' }
  ], '0111 ' + bits + ' 0100 00000001 01100001');
});

test('near-full symbols use 0, 1, 2, 3 or 4 terminator bits as space permits', () => {
  const v1l = { version: 1, ecc: 'L' };
  for (const [remaining, parts] of [
    [0, [['numeric',1],['numeric',36]]],
    [1, [['numeric',4],['alphanumeric',20]]],
    [2, [['numeric',1],['byte',15]]],
    [3, [['numeric',1],['numeric',35]]],
    [4, [['numeric',3],['numeric',33]]],
    [5, [['numeric',1],['alphanumeric',21]]]
  ]) {
    const qr = encodeSegments(parts.map(([m, n]) => part(m, n)), v1l);
    assert.equal(qr.capacityBits - qr.usedBits, remaining);
    assert.equal(qr.terminatorBits, Math.min(4, remaining));
    assert.equal(qr.alignmentBits, remaining - qr.terminatorBits);
    assert.equal(qr.padCodewords, 0);
  }
  assert.equal(fitsSegments([part('numeric',2),part('byte',15)], v1l), false);
});

test('preserves arbitrary raw bytes, embedded nulls, casing, CR/LF and decomposed scalars', () => {
  for (const text of ['A\0b\r\nC\rD\n', 'Café', 'Cafe\u0301', 'A👩‍🚀🚩漢é', 'e\u0301\ufeff\0', '\\x00', 'ＡＢＣ１２３', '\r\n\n\r']) {
    const info = analyzeText(text);
    const decoded = info.segments.map(s => {
      if (s.mode === 'eci') return '';
      if (s.mode !== 'byte') return s.text;
      if (s.encoding === 'latin1') return String.fromCharCode(...s.bytes);
      return new TextDecoder(s.encoding === 'utf8' ? 'utf-8' : 'shift_jis', { fatal: true, ignoreBOM: true }).decode(s.bytes);
    }).join('');
    assert.equal(decoded, text);
  }
  const full = Uint8Array.from({ length: 256 }, (_, i) => i);
  const all = analyzeBinary(full.subarray(1, 255));
  assert.deepEqual(all.segments[0].bytes, full.subarray(1, 255));
  assert.equal(all.segments.some(s => s.mode === 'eci'), false);
  full.fill(42);
  assert.equal(all.segments[0].bytes[0], 1);
  assert.deepEqual(analyzeText('').segments, []);
  assert.deepEqual(analyzeBinary(new Uint8Array(0)).segments, []);
  assert.equal(analyzeSegments([]).usedBits, 0);
  assert.equal(analyzeSegments([{ mode: 'byte', bytes: new Uint8Array() }]).usedBits, 12);
});

test('declared UTF-8 vs explicitly chosen no-ECI compatibility; restricted encodings never replace data', () => {
  assert.deepEqual(analyzeText('🦀', { encodings: ['utf8'] }).segments.map(s => s.mode), ['eci','byte']);
  const compat = analyzeText('🦀', { utf8WithoutEci: true });
  assert.deepEqual(compat.segments.map(s => s.mode), ['byte']);
  assert.deepEqual([...compat.segments[0].bytes], [0xf0,0x9f,0xa6,0x80]);
  assert.equal(compat.usedBits, 44);
  assert.throws(() => analyzeText('🦀', { encodings: ['latin1'] }), QREncodingError);
  assert.equal(fitsText('🦀', { encodings: ['latin1'] }), false);
});

test('prefix is exact for each constraint, does not split a scalar, and rejects malformed tails', () => {
  const cases = [
    ['👩a🇩🇪🦀12'.repeat(8), { version: 1, ecc: 'M' }],
    ['123456789012345678901234567890123456789012345', { version: 1, ecc: 'L' }],
    ['A\0e\u0301\r\n'.repeat(9), { maxVersion: 2, minEcc: 'H' }],
    ['A🦀Z', { encodings: ['latin1'] }],
    ['🦀Z', { encodings: ['latin1'] }],
    ['🦀', { version: 40, ecc: 'H' }],
    ['', {}]
  ];
  for (const [s, options] of cases) {
    const scalars = Array.from(s);
    let best = 0;
    for (let i = 1; i <= scalars.length; i++) if (fitsText(scalars.slice(0, i).join(''), options)) best = i;
    const prefix = scalars.slice(0, best).join('');
    assert.deepEqual(longestPrefix(s, options), { prefix, codePoints: best, utf16Length: prefix.length, complete: best === scalars.length });
  }
  assert.throws(() => longestPrefix('1'.repeat(50000) + '\udc00', { version: 1 }), e => e.code === 'MALFORMED_UTF16' && e.utf16Offset === 50000);
  assert.equal(longestPrefix('1'.repeat(300000), { version: 1, ecc: 'H' }).codePoints, 17);
  for (const [lo, hi] of [[9,10],[26,27]]) {
    const byteCap = capacity(hi, 'M', 'byte');
    const p = longestPrefix('a'.repeat(byteCap + 2), { minVersion: lo, maxVersion: hi, ecc: 'M' });
    assert.equal(p.codePoints, byteCap);
    assert.equal(p.complete, false);
  }
  assert.equal(fitsText('🦀'.repeat(30000)), false);
});

test('matrix snapshots are row-major defensive copies; every invalid coordinate is light', () => {
  const qr = encodeText('xY');
  const a = qr.modules;
  const b = getMatrix(qr);
  assert.deepEqual(a, b);
  assert.equal(a.length, qr.size ** 2);
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) assert.equal(getModule(qr, x, y), Boolean(b[y * qr.size + x]));
  a.fill(0); b.fill(255);
  assert.equal(qr.getModule(0, 0), true);
  assert.notDeepEqual(qr.getMatrix(), a);
  assert.notDeepEqual(qr.getMatrix(), b);
  for (const [x, y] of [[-1,2],[2,-1],[qr.size,2],[2,qr.size],[NaN,0],[0,Infinity],[0.2,0],[0,null],['0',0]]) {
    assert.equal(qr.getModule(x, y), false);
  }
  assert.throws(() => getMatrix(analyzeText('x')), QRInputError);
});

test('distinguishable errors; malformed input/options are not mistaken for an ordinary non-fit', () => {
  for (const options of [null, [], new Date(), { version: '4' }, { minVersion: 0 }, { maxVersion: 41 },
    { minVersion: 10, maxVersion: 9 }, { version: 2, minVersion: 3 }, { version: 2, maxVersion: 1 },
    { ecc: 'L', minEcc: 'H' }, { ecc: 'M', boostEcc: true }, { ecc: 'q' }, { boostEcc: 1 },
    { mask: -1 }, { mask: 8 }, { mask: NaN }, { eec: 'M' }, { encodings: null },
    { encodings: ['UTF-8'] }, { encodings: ['utf8', 'utf8'] }, { encodings: [] },
    { utf8WithoutEci: 'yes' }, { utf8WithoutEci: true, encodings: ['utf8','latin1'] }]) {
    assert.throws(() => fitsText('ok', options), e => e instanceof QROptionError && e instanceof QRError);
    assert.throws(() => longestPrefix('', options), QROptionError);
  }
  assert.throws(() => analyzeBinary(Uint8Array.of(1), { encodings: ['latin1'] }), QROptionError);
  assert.throws(() => capacity(1, 'M', 'eci'), QROptionError);
  assert.throws(() => capacity(1, 'Z', 'byte'), QROptionError);
  for (const input of [null, 123, new String('x')]) assert.throws(() => fitsText(input), QRInputError);
  for (const s of ['\ud800','a\udc00','\ud800a','a\udc00\ud800']) for (const fn of [analyzeText, fitsText, longestPrefix]) {
    assert.throws(() => fn(s), e => e instanceof QRInputError && e.code === 'MALFORMED_UTF16');
  }
  for (const invalid of [[], new Uint16Array(2), new Uint8ClampedArray(2), new DataView(new ArrayBuffer(8)), {}, null]) {
    assert.throws(() => fitsBinary(invalid), QRInputError);
  }
  const detached = Uint8Array.of(1);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  assert.throws(() => analyzeBinary(detached), QRInputError);
  const otherRealm = runInNewContext('new Uint8Array([0,8,255])');
  assert.deepEqual([...analyzeBinary(otherRealm).segments[0].bytes], [0,8,255]);
  for (const seg of [{ mode: 'auto', text: '' }, { mode: 'numeric', text: '12\n' },
    { mode: 'alphanumeric', text: 'a' }, { mode: 'numeric', text: '１' }, { mode: 'kanji', text: 'A💡' },
    { mode: 'eci', assignment: -1 }, { mode: 'eci', assignment: 1e6 }, { mode: 'eci', assignment: 1.5 },
    { mode: 'byte', bytes: [0] }, { mode: 'byte', text: 'x' }, { mode: 'byte', bytes: new Uint8Array(), encoding: 3 },
    { mode: 'numeric', text: '1', bytes: new Uint8Array() }, null]) {
    assert.throws(() => fitsSegments([seg, { mode: 'numeric', text: '0' }]), e => e instanceof QRSegmentError && e.segmentIndex === 0);
  }
  assert.throws(() => analyzeSegments([{ mode: 'eci', assignment: 26 }]), QRSegmentError);
  assert.throws(() => encodeSegments([{ mode: 'alphanumeric', text: '\ud800' }]), e => e.code === 'MALFORMED_UTF16');
  assert.throws(() => fitsSegments(null), QRInputError);
});
