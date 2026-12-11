/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';
const assert = require('node:assert/strict');
const { staircaseRun } = require('./helpers/staircases.cjs');
const lines = points => points.slice(1).map((b, i) => ({ type: 'L', a: points[i], b }));
const point = (x, y) => ({ x, y });
function assertOpenRun(points, turns, start, end) {
    assert.deepEqual(staircaseRun(lines(points), false), { turns, start: points[start], end: points[end] });
}
const stairs = [point(0, 0), point(1, 0), point(1, 1), point(2, 1), point(2, 2)];
const reversal = [point(0, 0), point(1, 0), point(1, 1), point(0, 1), point(0, 2)];
for (const transform of [p => p, p => point(-p.x, p.y), p => point(p.y, p.x)]) {
    assertOpenRun(stairs.map(transform), 4, 0, 4);
    assertOpenRun(reversal.map(transform), 3, 1, 4);
}
assertOpenRun(reversal.slice().reverse(), 3, 0, 3);
// The two northward commands before the westward reversal form one complete leg.
assertOpenRun([point(0, 0), point(1, 0), point(1, 1), point(1, 2), point(0, 2), point(0, 3)], 3, 1, 5);
// Reversing immediately from north to south starts a fresh leg at the turn.
assertOpenRun([point(0, 0), point(1, 0), point(1, 1), point(1, 0), point(0, 0), point(0, -1)], 3, 2, 5);
// A subdivided ordinary corner first reaches two legs at the first northward endpoint.
assertOpenRun([point(0, 0), point(1, 0), point(2, 0), point(2, 1), point(2, 2)], 2, 0, 3);
assert.equal(staircaseRun(lines(stairs.slice(0, 4)), false).turns, 3);
assert.equal(staircaseRun(lines([point(0, 0), point(3, .01), point(3.01, 1), point(5, 1.01), point(5.01, 2)]), false).turns, 4);
for (const [dx, dy, legs] of [[1, .02, 1], [.02, -1, 1], [1, .020001, 0],
    [.1, 0, 1], [.09999, 0, 0], [.098, .02, 1]]) {
    assert.equal(staircaseRun(lines([point(0, 0), point(dx, dy)]), false).turns, legs);
}
// Each barrier separates two ordinary corners. Skipping it would join their legs.
for (const { type, dx, dy } of [
    { type: 'C', dx: 1, dy: 0 }, { type: 'L', dx: 1, dy: 1 }, { type: 'L', dx: .0625, dy: 0 },
]) {
    const points = [point(0, 0), point(1, 0), point(1, 1),
        point(1 + dx, 1 + dy), point(1 + dx, 2 + dy), point(2 + dx, 2 + dy)];
    const segments = lines(points);
    segments[2].type = type;
    assert.deepEqual(staircaseRun(segments, false), { turns: 2, start: points[0], end: points[2] });
}
assert.equal(staircaseRun(lines([point(0, 0), point(1, 0), point(1, 1), point(0, 1), point(0, 0)])).turns, 2);

const ring = [...reversal, point(-1, -1), reversal[0]];
for (const [points, start, end] of [[ring, reversal[1], reversal[4]], [ring.slice().reverse(), reversal[4], reversal[1]]]) {
    const segments = lines(points);
    for (let seam = 0; seam < segments.length; seam++) {
        assert.deepEqual(staircaseRun(segments.slice(seam).concat(segments.slice(0, seam))), { turns: 3, start, end });
    }
}
const seam = [
    ...lines([point(0, 0), point(1, 0), point(1, 1)]),
    { type: 'C', a: point(1, 1), b: point(-1, -1) },
    ...lines([point(-1, -1), point(0, -1), point(0, 0)]),
];
assert.equal(staircaseRun(seam, false).turns, 2);
assert.equal(staircaseRun(seam).turns, 4);
assert.deepEqual(staircaseRun([]), { turns: 0, start: null, end: null });
console.log('PASS staircase measurements: oblique runs, reflections, near-axis legs, real corners, reversals and closing seams');
