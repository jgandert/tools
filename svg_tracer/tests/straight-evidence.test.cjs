'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const exposed = source.replace('return {trace};', 'return {trace,straightSpans,fitSpan,segmentTangent};');
assert.notEqual(exposed, source);
const engine = new Function(`${exposed}\nreturn createTracer();`)();

function distanceToSegment(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
function checkResiduals(points, segment, rmsLimit, maxLimit, context) {
    let squared = 0, maximum = 0;
    for (const p of points) {
        const d = distanceToSegment(p, segment.a, segment.b);
        maximum = Math.max(maximum, d);
        squared += d * d;
    }
    const rms = Math.sqrt(squared / points.length);
    assert(rms <= rmsLimit && maximum <= maxLimit, `${context}: RMS ${rms}, maximum ${maximum}`);
    return { rms, maximum };
}
function nearestIndex(points, q) {
    let best = 0, distance = Infinity;
    points.forEach((p, index) => {
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (d < distance) { best = index; distance = d; }
    });
    return best;
}

// A one-sample binary inset must not discard an externally supplied endpoint
// tangent: two remaining samples support only a chord, not a constrained curve.
{
    const points = [{ x: 0, y: 20.88 }];
    for (let x = 1; x <= 60; x++) points.push({ x, y: 20 });
    for (let y = 21; y <= 40; y++) points.push({ x: 60, y });
    const length = Math.hypot(.999762, -.0218163), tangent = { x: .999762 / length, y: -.0218163 / length };
    for (const reversed of [false, true]) {
        const input = reversed ? points.slice().reverse() : points;
        const required = reversed ? { x: -tangent.x, y: -tangent.y } : tangent;
        const segments = engine.fitSpan(input, 1.25, reversed ? null : required, reversed ? required : null, true, true);
        const actual = engine.segmentTangent(reversed ? segments.at(-1) : segments[0], !reversed);
        assert(actual.x * required.x + actual.y * required.y > .99999, 'A constrained binary endpoint retains its tangent');
        assert.deepEqual(segments[0].a, input[0]);
        assert.deepEqual(segments.at(-1).b, input.at(-1));
    }
}

// The line in each two-paint boundary meets the image frame at an integer
// node. Fitting the free line before pinning that node can hide a tilted fit.
const boundaryMeasurements = [];
for (const binary of [false, true]) {
    const width = 73, height = 70, blue = [45, 112, 201];
    const data = new Uint8ClampedArray(width * height * 4);
    const boundary = x => (binary ? 20.35 + .35 * x : 20.78) + .013 * Math.max(0, x - 35) ** 2;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let coverage = 0;
        if (binary) coverage = y + .5 >= boundary(x + .5) ? 1 : 0;
        else for (let sx = 0; sx < 32; sx++) coverage += Math.max(0, Math.min(1, y + 1 - boundary(x + (sx + .5) / 32))) / 32;
        const at = 4 * (y * width + x);
        for (let c = 0; c < 3; c++) data[at + c] = Math.round(255 + (blue[c] - 255) * coverage);
        data[at + 3] = 255;
    }
    const tolerance = binary ? 1.25 : .35;
    const result = engine.trace({ width, height, data }, { colors: 2, noise: 0, minArea: 0, tolerance, debug: true });
    const shared = result.debug.chains.filter(c => c.left >= 0 && c.right >= 0);
    assert.equal(shared.length, 1);
    assert.equal(result.stats.fallbackChains, 0);
    assert.equal(result.stats.sampleFallbackChains, 0);
    assert.match(result.stats.validation, /^passed/);
    const chain = shared[0];
    const lines = chain.segments.filter(s => s.type === 'L' && Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) >= (binary ? 32 : 12));
    assert(chain.segments.some(s => s.type === 'C'), 'Retain the adjoining bend');
    assert(lines.some(s => Math.min(s.a.x, s.b.x) < 5 && Math.max(s.a.x, s.b.x) > 30), 'Retain the straight interior');
    for (const segment of lines) {
        const ends = [nearestIndex(chain.samples, segment.a), nearestIndex(chain.samples, segment.b)].sort((a, b) => a - b);
        const residuals = checkResiduals(chain.samples.slice(ends[0], ends[1] + 1), segment, binary ? .45 : .07, binary ? .85 : .2,
            binary ? 'binary boundary' : 'antialiased boundary');
        boundaryMeasurements.push({ binary, ...residuals });
    }
}

// With both ends fixed, the actual chord differs even from a TLS fit through
// the first endpoint. The fewest-sample trim retains the long supported line.
const fixed = Array.from({ length: 41 }, (_, x) => ({ x, y: 20.25 + (x === 0 || x === 40 ? .11 : 0) }));
for (const points of [fixed, fixed.slice().reverse()]) {
    const span = engine.straightSpans(points, .35, null, null).find(s => s.hi - s.lo >= 39);
    assert(span, 'Recover the supported interval in either traversal direction');
    checkResiduals(points.slice(span.lo, span.hi + 1), span.segment, .07, .2, 'fixed chord');
}
// A collinear backtrack can extend past the projected start of an interior
// RDP interval. Its infinite-line residual is zero even when its finite error is .21.
const horizontal = [-20, -12, -6, 0, -.21, ...Array.from({ length: 40 }, (_, i) => i + 1), 52, 60];
const interior = horizontal.map((x, i) => ({ x, y: i < 3 ? [15, 17, 19][i] : x === 52 ? 22.25 : x === 60 ? 26.25 : 20.25 }));
const span = engine.straightSpans(interior, .35, null, null).find(s => s.hi - s.lo >= 40);
assert(span && span.lo > 0 && span.hi < interior.length - 1, 'Recover the unpinned interior support');
checkResiduals(interior.slice(span.lo, span.hi + 1), span.segment, .07, .2, 'finite interior');

// A short inset is available only after the original proposal passes its
// source evidence, tangent, and tracing tolerance. This horizontal run
// would pass all three if the failed frame sample were discarded first.
const lattice = [
    ...Array.from({ length: 60 }, (_, i) => ({ x: i + 1, y: 20 })),
    ...Array.from({ length: 20 }, (_, i) => ({ x: 60, y: 21 + i })),
];
for (const [y, tolerance, tangent, reason] of [
    [21, 1.25, null, 'free TLS maximum'],
    [20, 1.25, { x: -1, y: 0 }, 'fixed tangent'],
    [20.7, .35, null, 'tracing tolerance'],
]) {
    const points = [{ x: 0, y }, ...lattice];
    assert.equal(engine.straightSpans(points, tolerance, tangent, null).length, 0, `Preserve the original ${reason} gate`);
}

// Paste identical pixels at two integer offsets. A ray through the authored
// round end should hit the same radius after either translation.
const width = 300, height = 280, radius = 30, angle = -.75;
const tip = { x: 82.2, y: 173.6 }, axis = { x: Math.cos(angle), y: Math.sin(angle) };
const elbow = { x: tip.x + 115 * axis.x, y: tip.y + 115 * axis.y };
const tail = { x: elbow.x + 90, y: elbow.y + 120 };
const ribbon = new Uint8ClampedArray(width * height * 4);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const center = { x: x + .5, y: y + .5 };
    if (Math.min(distanceToSegment(center, tip, elbow), distanceToSegment(center, elbow, tail)) <= radius) {
        ribbon.set([110, 38, 170, 255], 4 * (y * width + x));
    }
}
const profiles = [0, 160].map(offset => {
    const canvasWidth = width + 160, data = new Uint8ClampedArray(canvasWidth * height * 4);
    for (let y = 0; y < height; y++) data.set(ribbon.subarray(4 * y * width, 4 * (y + 1) * width), 4 * (y * canvasWidth + offset));
    const result = engine.trace({ width: canvasWidth, height, data }, { debug: true });
    assert.equal(result.stats.visibleRegions, 1);
    assert.equal(result.stats.fallbackChains, 0);
    assert.equal(result.stats.sampleFallbackChains, 0);
    assert.match(result.stats.validation, /^passed/);
    return Array.from({ length: 113 }, (_, i) => {
        const t = -1.4 + i * .025;
        const dx = -axis.x * Math.cos(t) - axis.y * Math.sin(t), dy = -axis.y * Math.cos(t) + axis.x * Math.sin(t);
        let hit = Infinity;
        for (const chain of result.debug.chains) for (let k = 1; k < chain.flat.length; k++) {
            const a = chain.flat[k - 1], b = chain.flat[k], vx = b.x - a.x, vy = b.y - a.y;
            const determinant = dx * vy - dy * vx;
            if (Math.abs(determinant) < 1e-10) continue;
            const x = a.x - tip.x - offset, y = a.y - tip.y;
            const distance = (x * vy - y * vx) / determinant, u = (x * dy - y * dx) / determinant;
            if (distance > 0 && u >= 0 && u <= 1) hit = Math.min(hit, distance);
        }
        assert(Number.isFinite(hit), `Missing terminal at offset ${offset}, angle ${t}`);
        return hit;
    });
});
const capErrors = profiles.map(profile => Math.max(...profile.map(r => Math.abs(r - radius))));
const translationDifference = Math.max(...profiles[0].map((r, i) => Math.abs(r - profiles[1][i])));
assert(capErrors.every(error => error < .3), `Round terminal errors ${capErrors}`);
assert(translationDifference < 1e-4, `Integer translation changed the terminal by ${translationDifference}`);
console.log(JSON.stringify({ test: 'finite straight evidence and translated round cap', passed: true, boundaryMeasurements, capErrors, translationDifference }));
