'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const expose = 'return {trace,fitSupportGap,fitOpen,fitClosed,rawSegments};';
function replaceOnce(text, before, after) {
    assert.equal(text.split(before).length, 2, 'Expected one instrumentation site for ' + before);
    return text.replace(before, after);
}
const exposed = replaceOnce(source, 'return {trace};', expose);
const engine = new Function(exposed + '\nreturn createTracer();')();
const point = (x, y) => ({x, y});
const newCache = limit => ({entries: new Map(), used: 0, limit});

// Distinct outer constraints on the same source interval must miss, even if
// both numeric answers happen to describe the same straight segment.
{
    const cache = newCache(16);
    const poses = [
        [point(0, 0), point(3, 0), null, null],
        [point(0, -0), point(3, 0), null, null],
        [point(0, -0), point(3, -0), null, null],
        [point(0, -0), point(3, -0), point(1, 0), null],
        [point(0, -0), point(3, -0), point(1, -0), null],
        [point(0, -0), point(3, -0), point(1, -0), point(1, 0)],
        [point(0, -0), point(3, -0), point(1, -0), point(1, -0)],
        [point(0.000000001, -0), point(3, -0), point(1, -0), point(1, -0)],
        [point(0.000000001, -0), point(3.000000001, -0), point(1, -0), point(1, -0)],
    ];
    let previous;
    for (const [a, b, left, right] of poses) {
        const fit = (points, l, r, memo, offset = 37) =>
            engine.fitSupportGap(points, 0, 1, 0.35, l, r, memo, offset);
        const actual = fit([a, b], left, right, cache);
        assert.notStrictEqual(actual, previous);
        assert.deepEqual(actual, fit([a, b], left, right, null));
        assert.strictEqual(actual, fit([{...a}, {...b}], left && {...left}, right && {...right}, cache));
        assert.equal(cache.entries.size, 1);
        assert.equal(cache.used, 1 + actual.length);
        previous = actual;
    }
    const [a, b, left, right] = poses.at(-1);
    const differentInterval = engine.fitSupportGap([a, b], 0, 1, 0.35, left, right, cache, 38);
    assert.notStrictEqual(differentInterval, previous);
    assert.equal(cache.entries.size, 2);
}

// The fixed evidence can produce one or two segments as its initial tangent
// changes. Replacement credits the old vector and retains it on an oversize miss.
{
    const points = Array.from({length: 4}, (_, i) => point(i + 0.1, 0.2));
    const vertical = point(0, 1);
    const solve = (memo, left) => engine.fitSupportGap(points, 0, 3, 0.15, left, null, memo, 5);
    const cache = newCache(3);
    assert.equal(solve(cache, null).length, 1);
    assert.equal(cache.used, 2);
    assert.equal(solve(cache, vertical).length, 2);
    assert.equal(cache.used, 3);
    assert.equal(solve(cache, null).length, 1);
    assert.equal(cache.used, 2);
    assert.equal(cache.entries.size, 1);
    const small = newCache(2), original = solve(small, null);
    assert.deepEqual(solve(small, vertical), solve(null, vertical));
    assert.equal(small.used, 2);
    assert.strictEqual(solve(small, null), original);
}

// Map observations check the total live weight on every write, including
// nested fits that consume capacity before their parent finishes computing.
function instrument(limit = Infinity) {
    const counts = {lookups: 0, hits: 0, writes: 0, peak: 0};
    const caches = [];
    function observe(cache, size) {
        assert.equal(cache.limit, 16 * size);
        cache.limit = Math.min(cache.limit, limit);
        cache.entries = new class extends Map {
            weight = 0;
            get(key) {
                counts.lookups++;
                return super.get(key);
            }
            set(key, value) {
                assert.equal(this.weight, cache.used);
                const old = super.get(key);
                this.weight += 1 + value.segments.length - (old ? 1 + old.segments.length : 0);
                assert(this.weight <= cache.limit);
                counts.peak = Math.max(counts.peak, this.weight);
                counts.writes++;
                return super.set(key, value);
            }
        }();
        caches.push(cache);
        return cache;
    }
    let text = replaceOnce(exposed, 'cache={entries:new Map(),used:0,limit:16*p.length}',
        'cache=observe({entries:new Map(),used:0,limit:16*p.length},p.length)');
    text = replaceOnce(text, '      return previous.segments;', '      counts.hits++; return previous.segments;');
    const tracer = new Function('observe', 'counts', text + '\nreturn createTracer();')(observe, counts);
    function checkWeights() {
        for (const cache of caches) {
            const total = [...cache.entries.values()].reduce((weight, value) => weight + 1 + value.segments.length, 0);
            assert.equal(cache.used, total);
            assert(total <= cache.limit);
        }
    }
    return {tracer, counts, checkWeights};
}

function zigzagPoints(legs) {
    const points = [point(0.13, 0.33)];
    for (let leg = 0; leg < legs; leg++) {
        const slope = leg % 2 ? -0.32 : 0.32;
        for (let j = 0; j < 25; j++) {
            const p = points.at(-1);
            points.push(point(p.x + 1, p.y + (j < 24 ? slope : slope * Math.cos(Math.PI * 0.5))));
        }
    }
    return points;
}

// A tight budget declines fresh entries while keeping the complete fitted
// geometry, including recursively assembled gaps, equal to the uncached run.
{
    const points = zigzagPoints(9), small = instrument(7), uncached = instrument(0);
    const solve = tracer => tracer.fitOpen(points, 0.35, null, null, true);
    assert.deepEqual(solve(small.tracer), solve(uncached.tracer));
    small.checkWeights();
    uncached.checkWeights();
    assert(small.counts.hits > 0);
    assert(small.counts.lookups > small.counts.hits + small.counts.writes);
    assert(small.counts.peak <= 7);
    assert.equal(uncached.counts.peak, 0);
}

// These two paints meet along a shared analytic edge. Sixteen horizontal
// quadrature points per pixel integrate its vertical coverage.
function zigzagImage(legs) {
    const width = 25 * legs + 4, height = 40, data = new Uint8ClampedArray(width * height * 4);
    const above = [245, 245, 245], below = [30, 60, 90];
    function edge(x) {
        const leg = Math.floor((x - 2) / 25), phase = x - 2 - 25 * leg;
        return 10.33 + 0.32 * (leg % 2 ? 25 - phase : phase);
    }
    for (let x = 0; x < width; x++) {
        const edges = Array.from({length: 16}, (_, k) => edge(x + (k + 0.5) / 16));
        for (let y = 0; y < height; y++) {
            let coverage = 0;
            for (const boundary of edges) coverage += Math.max(0, y + 1 - Math.max(y, boundary)) / 16;
            const i = 4 * (y * width + x);
            for (let c = 0; c < 3; c++) data[i + c] = Math.round(above[c] * (1 - coverage) + below[c] * coverage);
            data[i + 3] = 255;
        }
    }
    return {width, height, data};
}
const bounded = instrument(), uncached = instrument(0), raster = zigzagImage(15);
function trace(tracer) {
    const out = tracer.trace(raster, {colors: 2, noise: 0, minArea: 0, tolerance: 0.35, debug: true});
    delete out.stats.ms;
    return out;
}
const result = trace(bounded.tracer);
assert.deepEqual(result, trace(uncached.tracer));
assert.equal(result.stats.regions, 2);
assert.equal(result.stats.fallbackChains, 0);
assert.equal(result.stats.sampleFallbackChains, 0);
assert.equal(result.stats.segments, 37);
bounded.checkWeights();
uncached.checkWeights();
assert(bounded.counts.hits > 1000);
assert(bounded.counts.lookups < uncached.counts.lookups / 8);

function expectLines(points, vertices) {
    const expected = vertices.slice(1).map((b, i) => ({type: 'L', a: vertices[i], b}));
    assert.deepEqual(engine.rawSegments(points), expected);
}
for (const [coordinates, kept] of [
    [[[0, 0], [1, 0], [2, 0], [1, 0], [0, 0]], [0, 2, 4]],
    [[[0, 0], [1, 0], [1, 0], [2, 0], [2, 1], [2, 2]], [0, 3, 5]],
    [[[0, 0], [1, 4e-11], [2, 0]], [0, 2]],
    [[[0, 0], [1, 6e-11], [2, 0]], [0, 1, 2]],
    [[[2, 3], [2, 3]], [0, 1]],
]) {
    const points = coordinates.map(([x, y]) => point(x, y)), vertices = kept.map(i => points[i]);
    expectLines(points, vertices);
    expectLines(points.slice().reverse(), vertices.slice().reverse());
}

// Move the seam both onto a corner and into the interior of a straight
// edge. A fixed seam divides that edge; a free seam starts at its first corner.
const sides = 16, square = [];
for (let i = 0; i < sides; i++) square.push(point(i, 0));
for (let i = 0; i < sides; i++) square.push(point(sides, i));
for (let i = 0; i < sides; i++) square.push(point(sides - i, sides));
for (let i = 0; i < sides; i++) square.push(point(0, sides - i));
for (const ordering of [square, square.slice().reverse()]) for (const seam of [0, 1, 7, 15, 16, 31, 51]) {
    const input = ordering.slice(seam).concat(ordering.slice(0, seam));
    input.push(input[0]);
    const corners = input.slice(0, -1).filter(p => (p.x === 0 || p.x === sides) && (p.y === 0 || p.y === sides));
    for (const free of [true, false]) {
        const vertices = corners.slice();
        if (!free && vertices[0] !== input[0]) vertices.unshift(input[0]);
        vertices.push(vertices[0]);
        const expected = vertices.slice(1).map((b, i) => ({type: 'L', a: vertices[i], b}));
        assert.deepEqual(engine.fitClosed(input, 0.35, free), expected);
    }
}
console.log(JSON.stringify({test: 'bounded recursive support fitting, exact compression and closed seams',
    passed: true, public: {segments: result.stats.segments, bounded: bounded.counts, uncached: uncached.counts}}));
