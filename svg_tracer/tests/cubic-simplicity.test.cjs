'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const source = readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const exposed = source.replace('return {trace};', 'return {cubicSelfIntersects,constrainedCubic,fitSmoothSpan};');
assert.notEqual(exposed, source);
const { cubicSelfIntersects, constrainedCubic, fitSmoothSpan } = new Function(exposed + '\nreturn createTracer();')();
const failures = [];
function test(name, check) {
    try { check(); }
    catch (error) { failures.push(new Error(name, { cause: error })); }
}

function checkBothDirections(points, expected, label) {
    for (const reversed of [false, true]) {
        const [a, c1, c2, b] = (reversed ? points.slice().reverse() : points).map(([x, y]) => ({ x, y }));
        assert.equal(cubicSelfIntersects({ a, c1, c2, b }), expected, label + (reversed ? ' reversed' : ' forward'));
    }
}

test('a cubic crossing exactly at an endpoint and crossings on each side', () => {
    // For the unperturbed curve, the Bernstein numerators at 3/7 are
    // 64, 144, 108, 27. Their weighted control-point sum is (0, 0).
    for (const delta of [-1 / 65536, 0, 1 / 65536]) {
        const points = [[0, 0], [9, 0], [0, 3], [-48, -12 + delta]];
        for (const scale of [1 / 1024, 839 / 65536, 1, 32]) {
            checkBothDirections(points.map(([x, y]) => [80 + scale * x, 65 + scale * y]),
                delta <= 0, `scale ${scale} and endpoint displacement ${delta}`);
        }
        checkBothDirections(points.map(([x, y]) => [(999 * x + y) / 65536, 1001 * y / 65536]),
            delta <= 0, `sheared controls and endpoint displacement ${delta}`);
    }
    // These are the immediate representable neighbors of -12.
    for (const delta of [-(2 ** -49), 2 ** -49]) {
        checkBothDirections([[0, 0], [9, 0], [0, 3], [-48, -12 + delta]], delta < 0, `neighbor ${delta}`);
    }
});

test('constructed cubics intersect only at their two prescribed roots', () => {
    // x(t) = 3(t-u)(t-v) and y(t) = t*x(t). Wherever x is nonzero,
    // y/x recovers the parameter. A repeated root is an ordinary cusp.
    const near = 1 / 65536;
    const roots = [-near, 0, near, .25, .5, 1 - near, 1, 1 + near];
    for (const u of roots) for (const v of roots) {
        if (u > v) continue;
        const product = u * v, sum = u + v, end = 3 * (1 - u) * (1 - v);
        const points = [[3 * product, 0], [3 * product - sum, product],
            [3 * product - 2 * sum + 1, 2 * product - sum], [end, end]];
        const crosses = u >= 0 && u < v && v <= 1 && !(u === 0 && v === 1);
        checkBothDirections(points.map(([x, y]) => [3 * x - 2 * y, x + y]), crosses, `roots ${u} and ${v}`);
    }
});

test('exact contacts survive large snapped controls and unsnapped projected endpoints', () => {
    const e = 2 ** -24;
    const cases = [
        // At t=5/6, 3*c1 + 15*c2 + 25*b = 43*a in both coordinates.
        { points: [[31832205, 73032000], [63045630, 0], [78643195, 78643185], [0, 78429129]]
            .map(pair => pair.map(v => v / 65536)), inward: -1 },
        // At t=1/2, 3*c1 + 3*c2 + b = 7*a. The two handles are integral.
        { points: [[5 - 3 * e, 3 - e], [9, 0], [0, 3], [8 - 21 * e, 12 - 7 * e]], inward: 1 },
    ];
    for (const { points, inward } of cases) {
        const ulp = 2 ** (Math.floor(Math.log2(points[3][1])) - 52);
        for (const step of [-1, 0, 1]) {
            const perturbed = points.map(pair => pair.slice());
            perturbed[3][1] += step * ulp;
            checkBothDirections(perturbed, step * inward >= 0, `endpoint perturbation ${step * ulp}`);
        }
    }
    for (const scale of [Number.MIN_VALUE, 2 ** 1000]) {
        const points = [[0, 0], [9, 0], [0, 3], [-48, -12]].map(([x, y]) => [scale * x, scale * y]);
        checkBothDirections(points, true, `extreme dyadic scale ${scale}`);
    }
});

test('collinear retracing is distinct from stationary monotone motion', () => {
    const step = 1 / 65536;
    for (const [controls, crosses] of [
        [[0, 1, 0, 1], false], [[0, 1, step, 1 + step], false], [[0, 1, -step, 1 - step], true],
        [[0, 0, 1, 1], false], [[2, 2, 2, 2], false], [[0, .5, 1, 0], true], [[0, 0, -1, 0], true],
    ]) {
        for (const [dx, dy] of [[1, 0], [0, -1], [-3, 2]]) {
            checkBothDirections(controls.map(t => [2 + dx * t, 7 + dy * t]), crosses, String(controls));
        }
    }
    checkBothDirections([[0, 0], [1, 1], [-1, 1], [0, 0]], false, 'simple closed curve');
    checkBothDirections([[0, 0], [2, step], [-1, 2 * step], [1, 3 * step]], false, 'increasing y');
    checkBothDirections([[0, 0], [1, 2], [2, 2], [3, 0]], false, 'noncollinear quadratic');
});

test('a short fitted span subdivides a collinear reversal within the error budget', () => {
    const samples = [1, 1 + 1 / 512, 1 + 1 / 256].map(x => ({ x, y: 1 }));
    const start = { x: -1, y: 0 }, end = { x: 1, y: 0 };
    const candidate = constrainedCubic(samples, start, end, .25);
    assert(candidate && !candidate.ok, 'reject the reversing candidate');
    const segments = fitSmoothSpan(samples, .25, start, end);
    let previous = samples[0];
    for (const segment of segments) {
        assert.deepEqual(segment.a, previous);
        for (let i = 1; i <= 64; i++) {
            const t = i / 64, u = 1 - t;
            const coord = k => segment.type === 'L' ? u * segment.a[k] + t * segment.b[k] :
                u ** 3 * segment.a[k] + 3 * u * u * t * segment.c1[k] + 3 * u * t * t * segment.c2[k] + t ** 3 * segment.b[k];
            const next = { x: coord('x'), y: coord('y') };
            assert(next.x >= previous.x && next.x <= samples.at(-1).x && next.y === 1);
            previous = next;
        }
    }
    assert.deepEqual(previous, samples.at(-1));
});

if (failures.length) throw new AggregateError(failures, 'Cubic simplicity regressions');
console.log(JSON.stringify({ test: 'cubic endpoint crossings and collinear retracing', passed: true }));
