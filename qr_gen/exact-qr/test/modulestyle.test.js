import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareModuleStyle, connectedCorners } from '../src/modulestyle.js';

test('style opts in independently and leaves the ordinary renderer alone', () => {
  for (const options of [{}, { moduleShape: 'square' }, { moduleGap: false },
    { moduleShape: undefined, moduleGap: undefined }, { moduleShape: 'square', moduleGap: false }]) {
    assert.equal(prepareModuleStyle(1, options), null);
  }
  for (const shape of ['square', 'rounded', 'dots']) {
    assert.equal(prepareModuleStyle(undefined, { moduleShape: shape, moduleGap: true }).scale, 12);
    if (shape !== 'square') {
      assert.equal(prepareModuleStyle(1, { moduleShape: shape }).scale, 4);
      assert.equal(prepareModuleStyle(9, { moduleShape: shape }).scale, 9);
    }
  }
  assert.equal(prepareModuleStyle(15, { moduleGap: true }).scale, 15);
});

test('rejects ambiguous shapes, nonbooleans and impossible scales before tile allocation', () => {
  for (const shape of [null, 0, true, {}, 'circle', 'dot', 'ROUNDED', ' square']) {
    assert.throws(() => prepareModuleStyle(8, { moduleShape: shape }), TypeError);
  }
  for (const gap of [null, 0, 1, 'true', [], {}]) {
    assert.throws(() => prepareModuleStyle(8, { moduleGap: gap }), TypeError);
  }
  for (const scale of [null, '8', true]) {
    assert.throws(() => prepareModuleStyle(scale, { moduleShape: 'dots' }), TypeError);
  }
  for (const scale of [NaN, Infinity, -1, 0, 3.5, 196, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => prepareModuleStyle(scale, { moduleGap: true }), RangeError);
  }
  for (const options of [null, 'dots', []]) {
    assert.throws(() => prepareModuleStyle(8, options), TypeError);
  }
});

// Geometric reference: a rectangle with four equal corner circles. Test each
// subpixel against the nearest point of its central core, independently of
// the production fast interior/exterior classification.
function referencePixel(x, y, tile) {
  const { scale, inset, radius } = tile;
  const min = inset, max = scale - inset;
  let inside = 0;
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    const px = x + (2 * i + 1) / 8, py = y + (2 * j + 1) / 8;
    if (px < min || py < min || px > max || py > max) continue;
    const ax = Math.min(max - radius, Math.max(min + radius, px));
    const ay = Math.min(max - radius, Math.max(min + radius, py));
    if ((px - ax) ** 2 + (py - ay) ** 2 <= radius ** 2) inside++;
  }
  return Math.round(inside * 255 / 16);
}

test('masks are symmetric and match independent rounded-square/circle geometry', () => {
  for (const scale of [4, 5, 8, 12, 17, 20, 33, 39, 141]) for (const shape of ['square', 'rounded', 'dots']) {
    for (const gap of [false, true]) {
      const t = prepareModuleStyle(scale, { moduleShape: shape, moduleGap: gap });
      if (!t) continue;
      const { coverage, scale: s, inset } = t;
      assert.equal(coverage.length, s * s);
      assert.equal(t.radius, (s - 2 * inset) * (shape === 'dots' ? 0.5 : shape === 'rounded' ? 0.25 : 0));
      for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
        const c = coverage[y * s + x];
        assert.equal(c, referencePixel(x, y, t));
        assert.equal(c, coverage[x * s + y]);
        assert.equal(c, coverage[y * s + s - 1 - x]);
      }
    }
  }
});

test('transparent gutters are whole pixels, centered and never more than 20% of pitch', () => {
  for (const scale of [1, 8, 12, 13, 17, 18, 19, 20, 23, 24, 35, 40, 100, 195]) {
    for (const shape of ['square', 'rounded', 'dots']) {
      const { scale: s, coverage, inset } = prepareModuleStyle(scale, { moduleShape: shape, moduleGap: true });
      const center = Math.floor(s / 2);
      assert.ok(inset >= 1 && 2 * inset <= s / 5);
      assert.equal(coverage[center * s + center], 255);
      for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
        if (x < inset || y < inset || x >= s - inset || y >= s - inset) {
          assert.equal(coverage[y * s + x], 0);
        }
      }
      // Full available diameter, not the inscribed square or a tiny center spot.
      assert.ok(coverage[center * s + inset] > 0);
      assert.ok(coverage[center * s + s - 1 - inset] > 0);
    }
  }
});

test('a centered dot is visibly different from rounded corners and retains its scanner core', () => {
  for (const gap of [false, true]) {
    const d = prepareModuleStyle(24, { moduleShape: 'dots', moduleGap: gap });
    const r = prepareModuleStyle(24, { moduleShape: 'rounded', moduleGap: gap });
    const area = t => t.coverage.reduce((a, n) => a + n, 0) / 255;
    assert.ok(Math.abs(area(d) - Math.PI * d.radius ** 2) < 1.5);
    assert.ok(area(d) < area(r) * 0.90);
    for (let y = 8; y < 16; y++) for (let x = 8; x < 16; x++) {
      assert.equal(d.coverage[y * 24 + x], 255);
    }
    assert.ok(d.coverage.some(c => c > 0 && c < 255), 'antialiased edge');
  }
});

test('connected corners round ends and bends without joining diagonals', () => {
  const mask = rows => connectedCorners(Uint8Array.from(rows.join(''), Number), rows.length);
  assert.deepEqual([...mask(['11', '10'])], [1, 10, 12, 1]);
  assert.deepEqual([...mask(['10', '01'])], [15, 0, 0, 15]);
  assert.equal(mask(['111', '101', '111'])[4], 15);
  assert.equal(mask(['010', '111', '010'])[4], 0);
  assert.throws(() => prepareModuleStyle(12, { moduleShape: 'connected', moduleGap: true }), /touching/);
});
