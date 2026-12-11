'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const exposed = source.replace('return {trace};', 'return {trace,tangentAt,segmentTangent,constrainedCubic};');
assert.notEqual(exposed, source);
const engine = new Function(`${exposed}\nreturn createTracer();`)();

// These source alpha samples form a small clockwise loop. A tangent window
// larger than half its perimeter must still follow the contour direction.
const data = new Uint8ClampedArray(12 * 12 * 4);
for (let p = 0; p < 144; p++) data.set([40, 75, 135, 0], 4 * p);
for (const [x, y, alpha] of [[5, 4, 12], [4, 5, 20], [5, 5, 247], [6, 5, 20], [5, 6, 12]]) data[4 * (y * 12 + x) + 3] = alpha;
const result = engine.trace({ width: 12, height: 12, data }, { colors: 2, noise: 0, minArea: 0, tolerance: .25, debug: true });
const loop = result.debug.chains.find(chain => chain.raw.length === 5 && chain.raw[0].x === 5 && chain.raw[0].y === 5);
assert(loop);
assert(engine.tangentAt(loop.samples, 0, 8, true).x > .99, 'A small clockwise loop starts rightward at its top');
assert(engine.tangentAt(loop.samples.slice().reverse(), 0, 8, true).x < -.99, 'Reversing the loop reverses its tangent');
assert.equal(loop.segments.filter(segment => segment.type === 'C').length, 2, 'Retain the two smooth halves of the small loop');
assert.equal(result.stats.sampleFallbackChains, 0);
assert.match(result.stats.validation, /^passed/);

// A stationary endpoint still has the limiting direction of the first
// nonzero derivative. Cover both ends, coordinate axes and two repeated handles.
let derivativeCases = 0;
for (const direction of [{ x: 0, y: 1 }, { x: 0, y: -1 }, { x: -1, y: 0 }, { x: Math.SQRT1_2, y: Math.SQRT1_2 }]) {
    const at = distance => ({ x: 10 + distance * direction.x, y: 20 + distance * direction.y });
    for (const controls of [[0, 1], [0, 0], [1, 2], [2, 2]]) {
        const segment = { type: 'C', a: at(0), c1: at(controls[0]), c2: at(controls[1]), b: at(2) };
        for (const start of [true, false]) {
            const tangent = engine.segmentTangent(segment, start);
            assert(Math.hypot(tangent.x - direction.x, tangent.y - direction.y) < 1e-12);
            derivativeCases++;
        }
    }
}
const constant = { x: 7, y: 9 };
assert.deepEqual(engine.segmentTangent({ type: 'C', a: constant, c1: constant, c2: constant, b: constant }), { x: 1, y: 0 });

// Repeated samples at either endpoint or in the interior still permit a straight fit.
for (const x of [[0, 1, 1, 1, 1], [0, 0, 0, 0, 1], [0, 0, .5, .5, 1, 1]]) {
    const points = x.map(x => ({ x, y: 1 }));
    assert(engine.constrainedCubic(points, { x: 1, y: 0 }, { x: 1, y: 0 }, .25)?.ok);
}
console.log(JSON.stringify({ test: 'cubic fitting and tangent invariants', passed: true, derivativeCases }));
