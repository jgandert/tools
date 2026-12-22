import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { analyzeSegments, analyzeText, encodeSegments, encodeText, fitsText, longestPrefix, QRCapacityError } from '../src/index.js';
import { optimizeText } from '../src/segments.js';

const byte = (text, encoding = 'latin1') => ({
  mode: 'byte', bytes: Uint8Array.from(text, c => c.charCodeAt(0)), encoding
});
const asSegment = (mode, text) => mode === 'byte' ? byte(text) : { mode, text };

test('uniform ASCII: public analysis matches the prescribed segment across packing tails and count-width bands', () => {
  const cases = [['numeric', '0918273645'], ['alphanumeric', ' AZ$%*+-./:'], ['byte', 'q\0\n\r~\\\x1c\x7f']];
  for (const [mode, pattern] of cases) for (const version of [1, 9, 10, 26, 27, 40]) {
    const base = { version, ecc: 'L' };
    const profiles = mode === 'byte' ? [{}, { encodings: ['utf8', 'latin1'] }] :
      [{}, { encodings: ['shift-jis'] }, { utf8WithoutEci: true }];
    for (let n = 1; n <= 17; n++) {
      const text = pattern.repeat(17).slice(0, n);
      const expected = analyzeSegments([asSegment(mode, text)], base);
      for (const profile of profiles) assert.deepEqual(analyzeText(text, { ...base, ...profile }), expected);
    }
  }
  for (const [mode, text] of cases) {
    const expected = encodeSegments([asSegment(mode, text)]);
    const actual = encodeText(text);
    assert.deepEqual([actual.version, actual.ecc, actual.mask], [expected.version, expected.ecc, expected.mask]);
    assert.deepEqual(actual.modules, expected.modules);
  }
});

test('mixed classes, newline at the end, and restricted byte profiles retain their exact plans', () => {
  const digits = '12345678901234567890', n = { mode: 'numeric', text: digits };
  const a = { mode: 'alphanumeric', text: 'A' };
  const eci = assignment => ({ mode: 'eci', assignment });
  for (const [text, profile, segments] of [
    ['A' + digits + 'A', {}, [a, n, a]],
    ['abc' + digits + 'def', {}, [byte('abc'), n, byte('def')]],
    [digits + '\n', {}, [n, byte('\n')]],
    ['X\n', {}, [byte('X\n')]],
    ['abc', { encodings: ['shift-jis', 'utf8'] }, [eci(26), byte('abc', 'utf8')]],
    ['abc', { encodings: ['shift-jis'] }, [eci(20), byte('abc', 'shift-jis')]],
    ['abc', { utf8WithoutEci: true }, [byte('abc', 'utf8')]]
  ]) {
    assert.deepEqual(analyzeText(text, profile), analyzeSegments(segments));
  }
  assert.throws(() => analyzeText('~', { encodings: ['shift-jis'] }), { code: 'UNREPRESENTABLE_TEXT' });
  assert.throws(() => analyzeText(digits + '\ud800'), { code: 'MALFORMED_UTF16', utf16Offset: digits.length });
});

test('do not shortcut a count overflow: the optimizer retains its actual legal split and packing ties', () => {
  for (const [v, c, mode, n, sizes] of [
    [9, '4', 'numeric', 1023, [1023]], [9, '4', 'numeric', 1024, [1023, 1]],
    [9, 'Z', 'alphanumeric', 511, [511]], [9, 'Z', 'alphanumeric', 512, [510, 2]],
    [9, 'z', 'byte', 255, [255]], [9, 'z', 'byte', 256, [255, 1]],
    [10, '4', 'numeric', 4096, [4095, 1]], [26, 'Z', 'alphanumeric', 2048, [2046, 2]],
    [27, 'Z', 'alphanumeric', 2048, [2048]], [40, 'Z', 'alphanumeric', 8192, [8190, 2]]
  ]) {
    const actual = optimizeText(c.repeat(n), v);
    assert.deepEqual(actual.segments, sizes.map(size => asSegment(mode, c.repeat(size))));
  }
});

test('public overflow retains known vs unknown requiredBits and exact prefix metadata', () => {
  const opts = { version: 1, ecc: 'L' };
  for (const [char, length, requiredBits, allowed] of [['9', 42, null, 41], ['a', 18, 156, 17], ['Z', 26, 156, 25]]) {
    const text = char.repeat(length);
    for (const fn of [analyzeText, encodeText]) assert.throws(() => fn(text, opts), e => {
      assert.ok(e instanceof QRCapacityError);
      assert.deepEqual({ ...e }, {
        name: 'QRCapacityError', code: 'CAPACITY_EXCEEDED', minVersion: 1, maxVersion: 1,
        ecc: 'L', capacityBits: 152, requiredBits, codePoints: length
      });
      return true;
    });
    assert.equal(fitsText(text, opts), false);
    assert.deepEqual(longestPrefix(text, opts), {
      prefix: char.repeat(allowed), codePoints: allowed, utf16Length: allowed, complete: false
    });
  }
});
