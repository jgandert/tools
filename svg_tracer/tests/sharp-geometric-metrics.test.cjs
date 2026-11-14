'use strict';
const assert = require('node:assert/strict');
const { createSharpGeometricMetrics, assertSmoothExterior } = require('./helpers/sharp-geometric.cjs');
const metrics = createSharpGeometricMetrics();

// A kink at a shared graph endpoint must be measured even when every individual
// chain contains only one perfectly smooth primitive.
const kink = [
    { type: 'L', a: { x: 0, y: 0 }, b: { x: 10, y: 0 }, chain: 0 },
    { type: 'C', a: { x: 10, y: 0 }, c1: { x: 10, y: 2 }, c2: { x: 8, y: 10 }, b: { x: 0, y: 10 }, chain: 1 },
    { type: 'L', a: { x: 0, y: 10 }, b: { x: 0, y: 0 }, chain: 2 },
];
const join = metrics.joins(kink, p => p.x === 10 && p.y === 0);
assert.equal(join.maximumGap, 0);
assert.equal(join.sharedCount, 1);
assert.equal(join.count, 1);
assert(Math.abs(join.maximumTurn - Math.PI / 2) < 1e-12);

// Reversed cubics and rotated elliptical arcs must retain their true tangent,
// including cubics whose first control point equals the endpoint.
const cubic = { type: 'C', a: { x: 0, y: 0 }, c1: { x: 0, y: 0 }, c2: { x: 4, y: 0 }, b: { x: 4, y: 3 } };
const arc = { type: 'A', a: { x: 3, y: 4 }, b: { x: 9, y: 10 }, rx: 12, ry: 7, angle: .31, start: .7, delta: -.8 };
for (const segment of [cubic, arc]) {
    const original = metrics.tangent(segment, true), reversed = metrics.tangent(metrics.reverseSegment(segment), false);
    assert(original && reversed);
    assert(Math.hypot(original.x + reversed.x, original.y + reversed.y) < 1e-12);
    assert.deepEqual(metrics.reverseSegment(metrics.reverseSegment(segment)).a, segment.a);
}
const degenerate = { type: 'C', a: { x: 1, y: 1 }, b: { x: 1, y: 1 }, c1: { x: 1, y: 1 }, c2: { x: 1, y: 1 }, chain: 4 };
assert.equal(metrics.joins([degenerate]).maximumTurn, Infinity);
const open = kink.map(segment => ({ ...segment }));
open[0] = { ...open[0], a: { x: .03, y: 0 } };
assert.equal(metrics.joins(open).maximumGap, .03, 'The cyclic closing endpoint is checked');

// A single curved primitive can cover the complete D window while both of its
// endpoint joins lie outside it. Requiring a join would reject a simpler,
// equally smooth fit. Coverage comes from the immutable source contour, so
// empty output or an unrelated curve elsewhere cannot use the zero-join case.
const exteriorSize = 1000, exteriorConfig = { size: exteriorSize, smooth: true };
const exteriorCubic = { type: 'C', a: { x: 540, y: 890 }, c1: { x: 630, y: 890 },
    c2: { x: 630, y: 980 }, b: { x: 540, y: 980 } };
const exteriorArc = { type: 'A', a: { x: 550, y: 890 }, b: { x: 550, y: 980 },
    cx: 550, cy: 935, rx: 55, ry: 45, angle: 0, start: -Math.PI / 2, delta: Math.PI };
function exteriorPoint(segment, t) {
    if (segment.type === 'A') {
        const angle = segment.start + segment.delta * t;
        return { x: segment.cx + segment.rx * Math.cos(angle), y: segment.cy + segment.ry * Math.sin(angle) };
    }
    const u = 1 - t;
    return Object.fromEntries(['x', 'y'].map(key => [key,
        u ** 3 * segment.a[key] + 3 * u * u * t * segment.c1[key] +
        3 * u * t * t * segment.c2[key] + t ** 3 * segment.b[key]]));
}
function exteriorFixture(source, fitted = [source], reverse = false) {
    const raw = Array.from({ length: 513 }, (_, index) => {
        const p = exteriorPoint(source, index / 512);
        return { x: Math.round(p.x), y: Math.round(p.y) };
    });
    raw.push(raw[0]);
    const hole = [{ x: 550, y: 925 }, { x: 565, y: 925 }, { x: 565, y: 940 }, { x: 550, y: 940 }];
    const chains = [
        { id: 0, right: 0, left: 2, raw, segments: [...fitted, { type: 'L', a: source.b, b: source.a }] },
        { id: 1, right: 1, left: 2, raw: [...hole, hole[0]], segments: hole.map((a, index) =>
            ({ type: 'L', a, b: hole[(index + 1) % hole.length] })) },
    ];
    const componentIds = new Uint32Array(exteriorSize * exteriorSize).fill(2);
    componentIds[880 * exteriorSize + 557] = 0;
    componentIds[933 * exteriorSize + 557] = 1;
    return { stats: { palette: ['#ffffff', '#174ba0'], tolerance: 1.25 },
        debug: { componentIds, chains, faces: [{ color: 0 }, { color: 0 }, { color: 1 }],
            loops: [[[reverse ? 1 : 0]], [[2]], [[1], [3]]] } };
}
for (const primitive of [exteriorCubic, exteriorArc]) for (const reverse of [false, true]) {
    const measured = metrics.measure(exteriorFixture(primitive, [primitive], reverse), exteriorSize);
    assert.equal(measured.exteriorJoins, 0);
    assert(measured.exteriorSource.sourceLength > 20);
    assert(measured.exteriorSource.curvedLength > 10);
    assert(measured.exteriorSource.maximumDistance < 1);
    assert.doesNotThrow(() => assertSmoothExterior(exteriorConfig, measured));
}
const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const ac = middle(exteriorCubic.a, exteriorCubic.c1), cc = middle(exteriorCubic.c1, exteriorCubic.c2);
const cb = middle(exteriorCubic.c2, exteriorCubic.b), leftControl = middle(ac, cc), rightControl = middle(cc, cb);
const center = middle(leftControl, rightControl);
const curvedParts = [
    { type: 'C', a: exteriorCubic.a, c1: ac, c2: leftControl, b: center },
    { type: 'C', a: center, c1: rightControl, c2: cb, b: exteriorCubic.b },
];
for (const reverse of [false, true]) {
    const smooth = metrics.measure(exteriorFixture(exteriorCubic, curvedParts, reverse), exteriorSize);
    assert.equal(smooth.exteriorJoins, 1);
    assert.doesNotThrow(() => assertSmoothExterior(exteriorConfig, smooth));
    const bent = structuredClone(curvedParts); bent[1].c1.x += 2;
    const measured = metrics.measure(exteriorFixture(exteriorCubic, bent, reverse), exteriorSize);
    assert(measured.exteriorSource.maximumDistance < 2, 'The kink still covers the source window');
    assert(measured.exteriorTurn > .08, 'The existing tangent bound remains active');
    assert.throws(() => assertSmoothExterior(exteriorConfig, measured));
}
const remote = structuredClone(exteriorCubic);
for (const key of ['a', 'b', 'c1', 'c2']) remote[key].x -= 100;
const point = { x: 600, y: 935 }, collapsed = { type: 'C', a: point, b: point, c1: point, c2: point };
for (const fitted of [[], [remote], [collapsed]]) {
    const measured = metrics.measure(exteriorFixture(exteriorCubic, fitted), exteriorSize);
    assert(measured.exteriorSource.maximumDistance > 10, 'Absent, remote and degenerate curves leave source uncovered');
    assert.throws(() => assertSmoothExterior(exteriorConfig, measured));
}
const absentSource = exteriorFixture(exteriorCubic); absentSource.debug.chains[0].raw = [];
assert.throws(() => assertSmoothExterior(exteriorConfig, metrics.measure(absentSource, exteriorSize)),
    'A missing source window cannot pass vacuously');

// Original analytic source, independently supersampled. Splitting or reversing
// a straight side does not reduce its covered support or count it twice.
const vertices = [{ x: 80.2, y: 24.7 }, { x: 128.2, y: 52.7 }, { x: 128.2, y: 108.7 },
    { x: 80.2, y: 136.7 }, { x: 32.2, y: 108.7 }, { x: 32.2, y: 52.7 }];
const image = { width: 160, height: 160, data: new Uint8ClampedArray(160 * 160 * 4) };
for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    let inside = 0;
    for (let sy = 0; sy < 8; sy++) for (let sx = 0; sx < 8; sx++) {
        const px = x + (sx + .5) / 8, py = y + (sy + .5) / 8;
        if (vertices.every((a, i) => {
            const b = vertices[(i + 1) % vertices.length];
            return (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x) >= 0;
        })) inside++;
    }
    const at = 4 * (y * image.width + x);
    for (const [channel, blue] of [30, 70, 170].entries()) image.data[at + channel] = Math.round(blue + (255 - blue) * inside / 64);
    image.data[at + 3] = 255;
}
const sides = vertices.map((a, index) => ({ type: 'L', a, b: vertices[(index + 1) % vertices.length] }));
const split = sides.flatMap((segment, index) => {
    const midpoint = { x: (segment.a.x + segment.b.x) / 2, y: (segment.a.y + segment.b.y) / 2 };
    const pair = [{ ...segment, b: midpoint, chain: 2 * index }, { ...segment, a: midpoint, chain: 2 * index + 1 }];
    return index & 1 ? pair.map(metrics.reverseSegment) : pair;
});
for (const measured of metrics.straightSides([...split, ...split], image, vertices)) {
    assert.equal(measured.sourceSamples, 25);
    assert(measured.sourceBow < .2, JSON.stringify(measured));
    assert.equal(measured.coverage, 1);
    assert.equal(measured.maximumGap, 0);
    assert(measured.maximumOffset < .1, JSON.stringify(measured));
}
const missing = split.map(segment => ({ ...segment, a: { ...segment.a }, b: { ...segment.b } }));
missing[0].b.x -= .6;
missing[0].b.y -= .35;
assert(metrics.straightSides(missing, image, vertices)[0].maximumGap > .6, 'A gap between fragments stays visible');
const bowed = sides.map(segment => ({ type: 'C', a: segment.a, b: segment.b,
    c1: { x: segment.a.x + 4, y: segment.a.y + 4 }, c2: { x: segment.b.x + 4, y: segment.b.y + 4 } }));
assert(metrics.straightSides(bowed, image, vertices).every(side => side.coverage === 0), 'Curves cannot count as recovered straight supports');
const white = { ...image, data: new Uint8ClampedArray(image.data.length).fill(255) };
assert(metrics.straightSides(sides, white, vertices).every(side => side.sourceSamples === 0 && side.coverage === 0),
    'A missing source edge cannot pass vacuously');
console.log('Sharp geometric measurement controls passed: shared joins, reversal, degeneracy, closure, single-primitive exterior coverage, kinks, split support, gaps, curves, missing source.');
