/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';
const assert = require('node:assert/strict');
const { staircaseRun } = require('./helpers/staircases.cjs');
const lines = points => points.slice(1).map((b, i) => ({ type: 'L', a: points[i], b }));
const point = (x, y) => ({ x, y });
const stairs = [point(0, 0), point(1, 0), point(1, 1), point(2, 1), point(2, 2)];
for (const transform of [p => p, p => point(-p.x, p.y), p => point(p.y, p.x)]) {
    assert.equal(staircaseRun(lines(stairs.map(transform)), false).turns, 4);
}
assert.equal(staircaseRun(lines(stairs.slice(0, 4)), false).turns, 3);
assert.equal(staircaseRun(lines([point(0, 0), point(3, .01), point(3.01, 1), point(5, 1.01), point(5.01, 2)]), false).turns, 4);
assert(staircaseRun(lines([point(0, 0), point(1, 1), point(2, 2)]), false).turns < 4);
assert(staircaseRun(lines([point(0, 0), point(1, 0), point(2, 0), point(2, 1), point(2, 2)]), false).turns < 4);
assert(staircaseRun(lines([point(0, 0), point(1, 0), point(1, 1), point(0, 1), point(0, 0)])).turns < 4);
const seam = [
    ...lines([point(0, 0), point(1, 0), point(1, 1)]),
    { type: 'C', a: point(1, 1), b: point(-1, -1) },
    ...lines([point(-1, -1), point(0, -1), point(0, 0)]),
];
assert(staircaseRun(seam, false).turns < 4);
assert.equal(staircaseRun(seam).turns, 4);
assert.deepEqual(staircaseRun([]), { turns: 0, start: null, end: null });
console.log('PASS staircase measurements: oblique runs, reflections, near-axis legs, real corners, reversals and closing seams');
