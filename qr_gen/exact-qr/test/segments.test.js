import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { ALPHANUMERIC_CHARS, countIndicatorBits, encodeTextBytes, kanjiValue, optimizePrefixes, optimizeText, shiftJisCode } from '../src/segments.js';

const alpha = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const names = ['latin1', 'shift-jis', 'utf8'];
const ecis = { latin1: 3, 'shift-jis': 20, utf8: 26 };
const modes = ['numeric', 'alphanumeric', 'byte', 'kanji'];
const widths = [[10, 9, 8, 8], [12, 11, 16, 10], [14, 13, 16, 12]];
const widthsAt = v => widths[v <= 9 ? 0 : v <= 26 ? 1 : 2];
const lengthOf = (mode, n) => mode === 'numeric' ? Math.ceil(10 * n / 3) :
  mode === 'alphanumeric' ? Math.ceil(11 * n / 2) : mode === 'kanji' ? 13 * n : 8 * n;

// Independent fixture repertoire for the exhaustive oracle, not the
// optimizer's inverse lookup. Includes overlapping Latin-1/JIS characters.
const fixedJis = new Map(Object.entries({
  '漢': 0x8abf, '字': 0x8e9a, '点': 0x935f, '茗': 0xe4aa, 'Ω': 0x83b6,
  'Δ': 0x83a2, '×': 0x817e, '÷': 0x8180, 'ｱ': 0xb1, '｡': 0xa1, 'ﾟ': 0xdf
}));
function fixtureJis(c) {
  const u = c.codePointAt(0);
  if (u < 128 && ![26, 28, 92, 126, 127].includes(u)) return u;
  return fixedJis.get(c) ?? -1;
}

// Enumerate EVERY allowed substring edge, current encoding and next encoding,
// including the inefficient possibility of switching ECI before neutral data.
// In contrast, the production solver never enumerates substrings and moves
// switches to their first actual use. No shared production sizing helpers.
function brutePrefixes(text, version, options) {
  const chars = Array.from(text), n = chars.length;
  const allowed = options.encodings ?? (options.utf8WithoutEci ? ['utf8'] : names);
  const initial = options.utf8WithoutEci ? 'utf8' : 'latin1';
  const states = [...new Set([initial, ...allowed])];
  const dp = Array.from({ length: n + 1 }, () => Object.fromEntries(states.map(s => [s, Infinity])));
  dp[0][initial] = 0;
  for (let i = 0; i < n; i++) for (const active of states) {
    if (!Number.isFinite(dp[i][active])) continue;
    for (const dest of states) for (const mode of modes) {
      if (mode === 'byte' && !allowed.includes(dest)) continue;
      if (mode === 'kanji' && (dest !== 'shift-jis' || !allowed.includes(dest))) continue;
      const w = widthsAt(version)[modes.indexOf(mode)], cap = 2 ** w - 1;
      const opened = dp[i][active] + (active === dest ? 0 : 12) + 4 + w;
      let units = 0;
      for (let j = i; j < n; j++) {
        const c = chars[j], u = c.codePointAt(0);
        if (mode === 'numeric') {
          if (!/^[0-9]$/.test(c)) break;
          units++;
        } else if (mode === 'alphanumeric') {
          if (!alpha.includes(c)) break;
          units++;
        } else if (mode === 'kanji') {
          if (fixtureJis(c) < 256) break;
          units++;
        } else if (dest === 'latin1') {
          if (u > 255) break;
          units++;
        } else if (dest === 'utf8') {
          units += Buffer.byteLength(c, 'utf8');
        } else {
          const code = fixtureJis(c);
          if (code < 0) break;
          units += code < 256 ? 1 : 2;
        }
        if (units > cap) break;
        dp[j + 1][dest] = Math.min(dp[j + 1][dest], opened + lengthOf(mode, units));
      }
    }
  }
  return dp.map(row => Math.min(...Object.values(row)));
}

// Validate the returned path independently of its reported bit count, including
// every Mode/CCI/ECI, the active interpretation, and its decoded Unicode text.
function verifyPath(text, version, options, result) {
  let state = options.utf8WithoutEci ? 26 : 3, rebuilt = '', bits = 0, pending = false;
  for (const s of result.segments) {
    if (s.mode === 'eci') {
      assert.equal(options.utf8WithoutEci === true, false);
      assert.ok(!pending && [3, 20, 26].includes(s.assignment) && s.assignment !== state);
      state = s.assignment; pending = true; bits += 12;
      continue;
    }
    pending = false;
    const w = widthsAt(version)[modes.indexOf(s.mode)];
    assert.ok(w);
    let size;
    if (s.mode === 'byte') {
      assert.ok(s.bytes instanceof Uint8Array);
      assert.equal(state, ecis[s.encoding]);
      assert.ok(!options.encodings || options.encodings.includes(s.encoding));
      size = s.bytes.length;
      rebuilt += state === 3 ? Array.from(s.bytes, b => String.fromCharCode(b)).join('') :
        new TextDecoder(state === 26 ? 'utf-8' : 'shift_jis', { fatal: true, ignoreBOM: true }).decode(s.bytes);
    } else {
      size = Array.from(s.text).length;
      if (s.mode === 'numeric') assert.match(s.text, /^[0-9]+$/);
      if (s.mode === 'alphanumeric') assert.ok(Array.from(s.text).every(c => alpha.includes(c)));
      if (s.mode === 'kanji') assert.equal(state, 20);
      rebuilt += s.text;
    }
    assert.ok(size > 0 && size < 2 ** w);
    bits += 4 + w + lengthOf(s.mode, size);
  }
  assert.equal(pending, false);
  assert.equal(rebuilt, text);
  assert.equal(bits, result.bits);
}

test('regression: original case-sensitive URL fits exactly at Version 4 Q', () => {
  const text = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
  const r = optimizeText(text, 4);
  assert.deepEqual(r.segments.map(s => s.mode), ['alphanumeric', 'byte']);
  assert.equal(r.segments[0].text, 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/');
  assert.equal(Buffer.from(r.segments[1].bytes).toString('ascii'), 'eventguide');
  assert.equal(r.bits, 380);
  assert.equal(384 - r.bits, 4);
  verifyPath(text, 4, {}, r);
});

test('character-count fields, Kanji examples from ISO, and official compact formulas', () => {
  assert.equal(ALPHANUMERIC_CHARS, alpha);
  for (const v of [1, 9, 10, 26, 27, 40]) {
    assert.deepEqual(modes.map(m => countIndicatorBits(m, v)), widthsAt(v));
  }
  assert.equal(kanjiValue('点'), 3487);
  assert.equal(kanjiValue('茗'), 6826);
  assert.equal(kanjiValue('漢'), 1855);
  assert.equal(kanjiValue('字'), 2586);
  assert.equal(kanjiValue('ｱ'), -1);
  assert.equal(kanjiValue('🙂'), -1);
  for (const [s, bits] of [['', 0], ['1', 18], ['12', 21], ['123', 24],
    ['AB', 24], ['ABC', 30], ['a', 20], ['é', 20], ['😀', 56], ['漢字', 50], ['ｱ', 32]]) {
    const r = optimizeText(s, 1);
    assert.equal(r.bits, bits, s);
    verifyPath(s, 1, {}, r);
  }
});

test('full BMP inverse Shift_JIS table round-trips with no CP932-only or disputed cells', () => {
  const decoder = new TextDecoder('shift_jis', { fatal: true, ignoreBOM: true });
  let one = 0, two = 0;
  for (let cp = 0; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCharCode(cp), code = shiftJisCode(c);
    if (code < 0) continue;
    if (code < 256) one++; else two++;
    const bytes = code < 256 ? Uint8Array.of(code) : Uint8Array.of(code >>> 8, code & 255);
    assert.equal(decoder.decode(bytes), c);
  }
  assert.deepEqual({ one, two }, { one: 186, two: 6871 });
  for (const c of ['~', '\\', '¥', '‾', '①', '㈱', '髙', '〜', '～', '＼', '￢', '―', '—',
    '\u001a', '\u001c', '\u007f', '\ue000', '😀']) assert.equal(shiftJisCode(c), -1, c);
  for (const [c, value] of fixedJis) assert.equal(shiftJisCode(c), value, c);
  const latin1 = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)).join('');
  assert.deepEqual(Array.from(encodeTextBytes(latin1, 'latin1')), Array.from({ length: 256 }, (_, i) => i));
  assert.throws(() => encodeTextBytes('€', 'latin1'), { code: 'QR_TEXT_UNREPRESENTABLE' });
  assert.deepEqual([...encodeTextBytes('ｱ点茗', 'shift-jis')], [0xb1, 0x93, 0x5f, 0xe4, 0xaa]);
  assert.deepEqual([...encodeTextBytes('😀', 'utf8')], [0xf0, 0x9f, 0x98, 0x80]);
});

test('ECI survives neutral modes; subsequent byte segments can switch back to 3', () => {
  const digits = '1234567890'.repeat(3);
  const fixtures = [
    ['😀😀' + digits + 'x😀', [26], ['eci', 'byte', 'numeric', 'byte']],
    ['漢'.repeat(9) + digits + '字'.repeat(9), [20], ['eci', 'kanji', 'numeric', 'kanji']],
    ['😀' + 'ABCDEF'.repeat(7) + '😀', [26], ['eci', 'byte', 'alphanumeric', 'byte']],
    ['漢'.repeat(8) + 'é'.repeat(18) + '😀', [20, 3, 26], ['eci', 'kanji', 'eci', 'byte', 'eci', 'byte']]
  ];
  for (const [text, changes, sequence] of fixtures) {
    const r = optimizeText(text, 1);
    assert.deepEqual(r.segments.map(s => s.mode), sequence);
    assert.deepEqual(r.segments.filter(s => s.mode === 'eci').map(s => s.assignment), changes);
    verifyPath(text, 1, {}, r);
  }
});

test('explicit profiles, Unicode scalar fidelity, and unrepresentable prefixes', () => {
  const options = { utf8WithoutEci: true }, text = 'ä𠮷日ｱ\uFEFFe\u0301\u0000😀';
  const r = optimizeText(text, 1, options);
  verifyPath(text, 1, options, r);
  assert.ok(r.segments.every(s => s.mode === 'byte' && s.encoding === 'utf8'));
  const utf = optimizeText('a', 1, { encodings: ['utf8'] });
  assert.equal(utf.bits, 32);
  assert.deepEqual(utf.segments[0], { mode: 'eci', assignment: 26 });
  assert.deepEqual(optimizeText('a', 1, { encodings: ['utf8'], utf8WithoutEci: true }).segments[0].bytes, Uint8Array.of(97));
  assert.equal(optimizeText('1234', 1, { encodings: ['utf8'] }).segments[0].mode, 'numeric');
  assert.equal(optimizeText('漢', 1, { encodings: ['utf8'] }).segments[1].mode, 'byte');
  assert.equal(optimizeText('漢', 1, { encodings: ['shift-jis'] }).segments[1].mode, 'kanji');
  assert.deepEqual(Array.from(optimizePrefixes('a😀0', 1, { encodings: ['latin1'] })), [0, 20, Infinity, Infinity]);
  for (const s of ['a😀0', '€']) assert.throws(() => optimizeText(s, 1, { encodings: ['latin1'] }), { code: 'QR_TEXT_UNREPRESENTABLE' });
  for (const s of ['\ud800', '\udfff', 'a\ud800z', 'z\udfff0']) {
    assert.throws(() => optimizeText(s, 1), TypeError);
    assert.throws(() => optimizePrefixes(s, 1), TypeError);
    assert.throws(() => encodeTextBytes(s, 'utf8'), TypeError);
  }
  for (const s of ['', 'ab', '\udc00', 42]) assert.throws(() => kanjiValue(s), TypeError);
  for (const v of [0, 41, 3.5, '4', NaN]) assert.throws(() => optimizeText('test', v), RangeError);
  for (const bad of [false, null, [], { encodings: 'utf8' }, { encodings: [] }, { encodings: ['UTF-8'] },
    { encodings: ['utf8', 'utf8'] }, { utf8WithoutEci: 1 }, { utf8WithoutEci: true, encodings: ['latin1'] }])
    assert.throws(() => optimizeText('test', 1, bad));
});

test('count-field windows expire by characters or bytes; no invalid greedy 511+1 alpha split', () => {
  const cases = [
    ['7'.repeat(1024), 1, {}, 3442],
    ['A'.repeat(512), 1, {}, 2842],
    ['z'.repeat(256), 1, {}, 2072],
    ['😀'.repeat(64), 1, { utf8WithoutEci: true }, 2072],
    ['😀'.repeat(64), 1, { encodings: ['utf8'] }, 2084],
    ['漢'.repeat(256), 1, {}, 12 + 2 * 12 + 13 * 256],
    ['A'.repeat(2048), 10, {}, 2 * 15 + 11 * 1024],
    ['A'.repeat(8192), 27, {}, 2 * 17 + 11 * 4096],
    ['0'.repeat(4096), 10, {}, 2 * 16 + Math.ceil(10 * 4096 / 3)],
    ['a'.repeat(65536), 10, {}, 2 * 20 + 8 * 65536]
  ];
  for (const [text, v, opts, bits] of cases) {
    const r = optimizeText(text, v, opts);
    assert.equal(r.bits, bits, `n=${Array.from(text).length}, v=${v}`);
    verifyPath(text, v, opts, r);
  }
});

test('seeded exhaustive substring oracle: all prefix costs and emitted paths across profiles/bands', t => {
  let seed = 0x8a05e2;
  const rand = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const alphabet = Array.from('01237A%Bßa:z/é×÷漢字点茗ΩΔｱ｡ﾟ🙂€éü\\~').concat(['\u0085', '\uFEFF']);
  const versions = [1, 9, 10, 26, 27, 40];
  const configs = [{}, { encodings: ['latin1'] }, { encodings: ['utf8'] },
    { encodings: ['shift-jis'] }, { utf8WithoutEci: true },
    { encodings: ['latin1', 'utf8'] }, { encodings: ['utf8', 'shift-jis'] },
    { encodings: ['latin1', 'shift-jis'] }];
  for (let trial = 0; trial < 540; trial++) {
    const opts = configs[trial % configs.length], v = versions[Math.floor(trial / configs.length) % versions.length];
    let text = '';
    const length = rand(15);
    for (let j = 0; j < length; j++) {
      const c = alphabet[rand(alphabet.length)];
      text += c.repeat(trial % 5 === 0 ? 1 + rand(4) : 1);
    }
    const expected = brutePrefixes(text, v, opts), got = [...optimizePrefixes(text, v, opts)];
    assert.deepEqual(got, expected, JSON.stringify({ trial, text, v, opts }));
    assert.ok(got.every((bits, i) => !i || bits >= got[i - 1]));
    if (expected.at(-1) === Infinity) {
      assert.throws(() => optimizeText(text, v, opts), { code: 'QR_TEXT_UNREPRESENTABLE' });
    } else {
      const actual = optimizeText(text, v, opts);
      assert.equal(actual.bits, expected.at(-1));
      verifyPath(text, v, opts, actual);
    }
  }
  t.diagnostic('540 deterministic all-substring oracle cases, every scalar prefix compared');
});

test('max-size inputs and a long prefix pass complete without quadratic enumeration', { timeout: 30000 }, t => {
  const begin = performance.now();
  for (const [text, expected] of [['7'.repeat(7089), 23648], ['A'.repeat(4296), 23645],
    ['a'.repeat(2953), 23644], ['漢'.repeat(1816), 23636], ['漢'.repeat(1817), 23649]]) {
    const r = optimizeText(text, 40);
    assert.equal(r.bits, expected);
    verifyPath(text, 40, {}, r);
  }
  const n = 16 * 7089;
  const result = optimizePrefixes('7'.repeat(n), 40);
  assert.equal(result.length, n + 1);
  assert.equal(result[7089], 23648);
  assert.equal(result[n], n * 10 / 3 + 7 * 18);
  t.diagnostic('Maximum Model 2 cases + ' + n + '-scalar exact prefix pass: ' +
    Math.round(performance.now() - begin) + ' ms (informational, machine-dependent)');
});
