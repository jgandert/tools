'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const exposed = source.replace('return {trace};', 'return {fitChain};');
assert.notEqual(exposed, source);
const { fitChain } = new Function(`${exposed}\nreturn createTracer();`)();

// Original analytic boundary samples: a shallow oscillation along a slanted
// support joins two quadratic bends. Extending the right evidence can make
// previously rejected left evidence pass the same TLS and fidelity gates.
// The source has no privileged traversal direction. A one-pass left/right
// search misses three supported samples only when traversed forward.
const edge = x => .475 * x + .113 * Math.sin(6.14 + .625 * x)
    + .044 * Math.max(0, 8.7 - x) ** 2 + .044 * Math.max(0, x - 46) ** 2;
function pointDistance(q, points) {
    let best = Infinity;
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(q.x - a.x - t * dx, q.y - a.y - t * dy));
    }
    return best;
}
function flatten(segments) {
    const points = [segments[0].a];
    for (const segment of segments) {
        if (segment.type === 'L') { points.push(segment.b); continue; }
        assert.equal(segment.type, 'C', 'The authored bends use ordinary cubic fits');
        for (let i = 1; i <= 512; i++) {
            const t = i / 512, u = 1 - t;
            points.push({
                x: u ** 3 * segment.a.x + 3 * u * u * t * segment.c1.x + 3 * u * t * t * segment.c2.x + t ** 3 * segment.b.x,
                y: u ** 3 * segment.a.y + 3 * u * u * t * segment.c1.y + 3 * u * t * t * segment.c2.y + t ** 3 * segment.b.y,
            });
        }
    }
    return points;
}
const measurements = [];
for (const angle of [0, .37, Math.PI / 2, Math.PI]) {
    const cosine = Math.cos(angle), sine = Math.sin(angle);
    const world = p => ({ x: 20 + cosine * p.x - sine * p.y, y: 25 + sine * p.x + cosine * p.y });
    const local = p => ({ x: cosine * (p.x - 20) + sine * (p.y - 25), y: -sine * (p.x - 20) + cosine * (p.y - 25) });
    const sourcePoints = Array.from({ length: 121 }, (_, i) => world({ x: i / 2, y: edge(i / 2) }));
    const authored = Array.from({ length: 1921 }, (_, i) => ({ x: i / 32, y: edge(i / 32) }));
    const ends = [];
    for (const reverse of [false, true]) {
        const points = reverse ? sourcePoints.slice().reverse() : sourcePoints.slice();
        const snapshot = JSON.stringify(points);
        const chain = { raw: points.map(p => ({ ...p })), samples: points,
            a: { p: points[0] }, b: { p: points.at(-1) }, freeLoop: false, closed: false,
            detailTolerance: .25, preserveStraight: true };
        fitChain(chain, .25);
        const context = `angle=${angle}, reverse=${reverse}`;
        assert.equal(chain.exact, false, context);
        assert.equal(chain.sampleFallback, false, context);
        assert.equal(JSON.stringify(points), snapshot, 'Fitting must retain immutable source samples');
        for (let i = 1; i < chain.segments.length; i++) assert.deepEqual(chain.segments[i - 1].b, chain.segments[i].a, context);
        const lines = chain.segments.filter(segment => segment.type === 'L').map(segment => [local(segment.a), local(segment.b)]
            .sort((a, b) => a.x - b.x));
        const support = lines.find(([a, b]) => a.x <= 7.2 && b.x >= 47.9);
        assert(support, `${context}: retain the full independently supported interval in either traversal direction`);
        let supportSquared = 0, supportMaximum = 0;
        const evidence = Array.from({ length: 83 }, (_, i) => ({ x: 7 + i / 2, y: edge(7 + i / 2) }));
        for (const p of evidence) {
            const error = pointDistance(p, support);
            supportSquared += error * error; supportMaximum = Math.max(supportMaximum, error);
        }
        const supportRMS = Math.sqrt(supportSquared / evidence.length);
        assert(supportRMS <= .07 && supportMaximum <= .2, `${context}: preserve the original straight-support gates`);
        const fitted = flatten(chain.segments).map(local);
        let maximumError = 0;
        for (const p of authored) maximumError = Math.max(maximumError, pointDistance(p, fitted));
        for (const p of fitted) maximumError = Math.max(maximumError, pointDistance(p, authored));
        assert(maximumError <= .25, `${context}: bidirectional authored-contour error ${maximumError}`);
        assert(chain.segments.some(segment => segment.type === 'C'), `${context}: retain the adjoining bends`);
        ends.push(support);
        measurements.push({ angle, reverse, supportRMS, supportMaximum, maximumError });
    }
    for (let i = 0; i < 2; i++) assert(Math.hypot(ends[0][i].x - ends[1][i].x, ends[0][i].y - ends[1][i].y) < .001,
        'The reached support must be stable under reversing the same source evidence');
}
console.log(JSON.stringify({ test: 'straight support extension with revisited evidence', passed: true, cases: measurements.length, measurements }));
