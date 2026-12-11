'use strict';
const assert = require('node:assert/strict');
const { createSharpGeometricMetrics, assertCurvedExterior, assertSmoothExterior } = require('./helpers/sharp-geometric.cjs');
const { size: exteriorSize, point, line, lines, exteriorCubic, exteriorArc, splitCubic, pointOn, facets,
    exteriorFixture, partlyFacetedFixture, addDetachedEllipse } = require('./helpers/sharp-exterior-fixture.cjs');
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
const exteriorConfig = { size: exteriorSize, smooth: true };
const measure = graph => metrics.measure(graph, exteriorSize);
for (const primitive of [exteriorCubic, exteriorArc]) for (const reverse of [false, true]) {
    const measured = measure(exteriorFixture(primitive, [primitive], { reverse }));
    assert.equal(measured.exteriorJoins, 0);
    assert(measured.exteriorSource.sourceLength > 20);
    assert(measured.exteriorSource.curvedLength > 10);
    assert(measured.exteriorSource.maximumDistance < 1);
    assert.equal(measured.exteriorSource.fitToSource.status, 'certified');
    assert.doesNotThrow(() => assertSmoothExterior(exteriorConfig, measured));
}
const curvedParts = splitCubic(exteriorCubic, .5);
for (const reverse of [false, true]) {
    const smooth = measure(exteriorFixture(exteriorCubic, curvedParts, { reverse }));
    assert.equal(smooth.exteriorJoins, 1);
    assert.doesNotThrow(() => assertSmoothExterior(exteriorConfig, smooth));
    const bent = structuredClone(curvedParts); bent[1].c1.x += 2;
    const measured = measure(exteriorFixture(exteriorCubic, bent, { reverse }));
    assert(measured.exteriorSource.maximumDistance < 2, 'The kink still covers the source window');
    assert(measured.exteriorJoinTurnSum > .08, 'The existing tangent bound remains active');
    assert.throws(() => assertSmoothExterior(exteriorConfig, measured));
}
{
    const midpoint = pointOn(exteriorArc, .5), half = exteriorArc.delta / 2;
    const arcParts = [{ ...exteriorArc, b: midpoint, delta: half },
        { ...exteriorArc, a: midpoint, start: exteriorArc.start + half, delta: half }];
    const [lead] = splitCubic(exteriorCubic, .45), [, tail] = splitCubic(exteriorCubic, .55);
    lead.c2.x = tail.a.x = tail.c1.x = lead.b.x;
    const bridge = line(lead.b, tail.a);
    assert(bridge.b.y - bridge.a.y > 12 && bridge.b.y - bridge.a.y < 14);
    for (const reverse of [false, true]) {
        const arcFit = measure(exteriorFixture(exteriorArc, arcParts, { reverse }));
        assert.equal(arcFit.exteriorJoins, 1);
        assert(arcFit.exteriorJoinTurnSum < 1e-10);
        assertSmoothExterior(exteriorConfig, arcFit);
        const bridged = measure(exteriorFixture(exteriorCubic, [lead, bridge, tail], { reverse }));
        assert.equal(bridged.exteriorJoins, 2);
        assert(bridged.exteriorJoinTurnSum < 1e-10, 'The straight bridge meets both curves tangentially');
        assertSmoothExterior(exteriorConfig, bridged);
    }
}
const remote = structuredClone(exteriorCubic);
for (const key of ['a', 'b', 'c1', 'c2']) remote[key].x -= 100;
const fixed = point(600, 935), collapsed = { type: 'C', a: fixed, b: fixed, c1: fixed, c2: fixed };
for (const fitted of [[], [remote], [collapsed]]) {
    const measured = measure(exteriorFixture(exteriorCubic, fitted));
    assert(measured.exteriorSource.maximumDistance > 10, 'Absent, remote and degenerate curves leave source uncovered');
    assert.throws(() => assertSmoothExterior(exteriorConfig, measured));
}
const absentSource = exteriorFixture(exteriorCubic); absentSource.debug.chains[0].raw = [];
assert.throws(() => assertSmoothExterior(exteriorConfig, measure(absentSource)),
    'A missing source window cannot pass vacuously');

// The nearly vertical cubic can flatten to a single chord whose midpoint lies
// outside the window. Its 70 px of interior length survive a split or reversal.
const shallow = { type: 'C', a: { x: 600, y: 700 }, c1: { x: 600.01, y: 790 },
    c2: { x: 600.01, y: 890 }, b: { x: 600, y: 980 } };
for (const reverse of [false, true]) {
    for (const parts of [[shallow], splitCubic(shallow, .75)]) {
        const measured = measure(exteriorFixture(shallow, parts, { reverse }));
        assert(Math.abs(measured.exteriorSource.curvedLength - 70) < .02, JSON.stringify(measured.exteriorSource));
        assert.doesNotThrow(() => assertSmoothExterior(exteriorConfig, measured));
    }
}
{
    const graph = exteriorFixture(shallow);
    const chain = graph.debug.chains[0];
    chain.raw = [shallow.a, shallow.b, ...chain.raw.slice(-3)];
    const spanning = measure(graph);
    assert.equal(spanning.exteriorSource.sourceSamples, 2, 'The ray and clipping work with both raw endpoints outside');
    assert.equal(spanning.exteriorSource.sourceLength, 70);
    assertSmoothExterior(exteriorConfig, spanning);
    chain.raw = chain.raw.flatMap(p => [p, p, p]);
    assert.deepEqual(measure(graph).exteriorSource, spanning.exteriorSource);

    const flat = { ...shallow, c1: point(600, 790), c2: point(600, 890) };
    const straight = measure(exteriorFixture(shallow, [flat]));
    assert.equal(straight.exteriorSource.curvedLength, 0, 'Exactly collinear cubic controls give no curved support');
    assert.equal(straight.exteriorSource.fitToSource.status, 'certified');
    assert.throws(() => assertCurvedExterior(exteriorConfig, straight));
}

// Exact subdivision and winding preserve the jump sum. The historical partial
// D has enough curved length, little source error and no single turn over .08.
{
    const graph = partlyFacetedFixture(), original = measure(graph);
    const commands = graph.debug.chains[0].segments;
    const oldMaximum = metrics.joins(commands, p => p.x > 580 && p.x < 620 && p.y > 900 && p.y < 970).maximumTurn;
    assert(oldMaximum < .08 && original.exteriorJoinTurnSum > 1.6);
    assert(original.exteriorSource.curvedLength > 10 && original.exteriorSource.maximumDistance < 1);
    assertCurvedExterior(exteriorConfig, original);
    assert.throws(() => assertSmoothExterior(exteriorConfig, original));
    let subdivided = commands.slice(0, -3);
    for (let level = 0; level < 3; level++) {
        for (const reverse of [false, true]) {
            const result = measure(exteriorFixture(exteriorCubic, subdivided, { reverse }));
            assert(Math.abs(result.exteriorJoinTurnSum - original.exteriorJoinTurnSum) < 1e-8);
            assert.throws(() => assertSmoothExterior(exteriorConfig, result));
        }
        subdivided = subdivided.flatMap(s => s.type === 'C' ? splitCubic(s, .41) : lines([s.a, pointOn(s, .41), s.b]));
    }
}

// Both windings and both cyclic seams put the same junction inside the D.
// The two half-edges belong to distinct chains and both have a genuine twin.
for (const reverse of [false, true]) for (const rotate of [false, true]) {
    const bent = structuredClone(curvedParts); bent[1].c1.x += 2;
    const graph = exteriorFixture(exteriorCubic, bent, { reverse });
    const { chains, loops } = graph.debug, first = chains[0], id = chains.length;
    chains.push({ ...first, id, raw: first.raw.slice(256), segments: first.segments.slice(1) });
    first.raw = first.raw.slice(0, 257); first.segments = first.segments.slice(0, 1);
    const ring = [0, id * 2];
    if (rotate) ring.reverse();
    const twin = [...ring].reverse().map(h => h ^ 1);
    loops[0][0] = reverse ? twin : ring;
    loops[2][0] = reverse ? ring : twin;
    const result = measure(graph);
    assert.equal(result.exteriorSharedJoins, 1);
    assert.equal(result.exteriorJoins, 1);
    assert(result.exteriorJoinTurnSum > .08);
    assert.throws(() => assertSmoothExterior(exteriorConfig, result));
}
{
    const p = curvedParts[0].b, stationary = { type: 'C', a: p, c1: p, c2: p, b: p };
    const result = measure(exteriorFixture(exteriorCubic, [curvedParts[0], stationary, curvedParts[1]]));
    assert.equal(result.exteriorJoinTurnSum, Infinity, 'A collapsed command on the selected visit has no tangent');
    assertCurvedExterior(exteriorConfig, result);
    assert.throws(() => assertSmoothExterior(exteriorConfig, result));
}

function assertUnavailable(graph, reason) {
    const result = measure(graph);
    assert.match(result.exteriorSource.reason, reason);
    assert.equal(result.exteriorSource.maximumDistance, Infinity);
    assert.equal(result.exteriorSource.curvedLength, 0);
    assert.equal(result.exteriorSource.sourceLength, 0);
    assert.equal(result.exteriorSource.fitToSource.status, 'unavailable');
    assert.throws(() => assertCurvedExterior(exteriorConfig, result));
}
// A raw inward notch stops exactly on the half-open ray. A subpixel cap
// carries the fitted notch across it, nearer than the original D branch.
function fittedNotch(left, right, smoothLegs) {
    const a = point(left, 932.75), b = point(right, 932.75), topA = point(left, 890), topB = point(right, 890);
    const cap = { type: 'A', a, b, cx: (left + right) / 2, cy: a.y, rx: (right - left) / 2,
        ry: .75, angle: 0, start: Math.PI, delta: -Math.PI };
    const down = smoothLegs ? { type: 'C', a: topA, c1: point(left - .04, 906), c2: point(left, 924), b: a } : line(topA, a);
    const up = smoothLegs ? { type: 'C', a: b, c1: point(right, 924), c2: point(right + .04, 906), b: topB } : line(b, topB);
    return [down, cap, up];
}
function latticeAxisLines(segments) {
    const raw = [segments[0].a];
    for (const s of segments) {
        const n = Math.abs(s.b.x - s.a.x) + Math.abs(s.b.y - s.a.y);
        for (let i = 1; i <= n; i++) raw.push(pointOn(s, i / n));
    }
    return raw;
}
const rotate = (array, offset) => array.slice(offset).concat(array.slice(0, offset));
function rotateRaw(raw, offset) {
    const points = rotate(raw.slice(0, -1), offset);
    return [...points, points[0]];
}
for (const reverse of [false, true]) {
    for (const shape of ['line', 'corner', 'shallow curve']) {
        const corner = shape === 'corner', x = corner ? 592 : 600;
        const start = point(x, 890), end = point(x, corner ? 934 : 980);
        const outer = shape === 'shallow curve' ? { type: 'C', a: start, c1: point(x + .01, 920),
            c2: point(x + .01, 950), b: end } : line(start, end);
        const common = [end, ...(corner ? [point(582, 934), point(582, 980)] : []), point(520, 980), point(520, 890)];
        const rawClose = lines([...common, point(x - 2, 890), point(x - 2, 933),
            point(x - 1, 933), point(x - 1, 890), start]);
        const graph = exteriorFixture(outer, [outer], { reverse, closure: rawClose }), chain = graph.debug.chains[0];
        graph.stats.tolerance = .5;
        if (corner) {
            // Reproduce the full unit-lattice source, including its 90° turns.
            chain.raw = latticeAxisLines([outer, ...rawClose]);
        }
        const expected = measure(graph);
        const notch = fittedNotch(x - 1.4, x - .6, corner);
        chain.segments = [outer, ...lines([...common, notch[0].a]), ...notch, line(notch.at(-1).b, start)];
        const check = () => {
            const result = measure(graph);
            assert.deepEqual(result.exteriorSource, expected.exteriorSource, 'An incidentally nearer ray crossing cannot switch visits');
            assert.equal(result.exteriorJoinTurnSum, expected.exteriorJoinTurnSum);
            if (shape === 'shallow curve') assertSmoothExterior(exteriorConfig, result);
            else {
                assert.equal(result.exteriorSource.curvedLength, 0);
                assert.throws(() => assertCurvedExterior(exteriorConfig, result));
                assert.throws(() => assertSmoothExterior(exteriorConfig, result));
            }
            if (corner) assert.equal(result.exteriorJoinTurnSum, Math.PI);
        };
        check();
        if (corner) {
            // Move the closed half-edge seam onto the target's first corner.
            const seam = chain.raw.findIndex(p => p.x === end.x && p.y === end.y);
            chain.raw = rotateRaw(chain.raw, seam);
            chain.segments = [...chain.segments.slice(1), outer];
            check();
        }
    }

    // Both passages enter and leave through the same side of one half-edge.
    // Their order along that half-edge still distinguishes the tracked branch.
    const outer = line(point(640, 890), point(640, 980));
    const top = [outer.b, point(520, 980), point(520, 890)];
    const target = [point(593, 890), point(593, 947), point(596, 947), point(596, 890), outer.a];
    const closure = lines([...top, point(591, 890), point(591, 933), point(592, 933), point(592, 890), ...target]);
    const graph = exteriorFixture(outer, [outer], { reverse, closure }), chain = graph.debug.chains[0];
    const notch = fittedNotch(591.1, 591.9, true);
    chain.segments = [outer, ...lines([...top, notch[0].a]), ...notch, ...lines([notch.at(-1).b, ...target])];
    const result = measure(graph);
    assert.equal(result.exteriorSource.curvedLength, 0);
    assert.equal(result.exteriorJoinTurnSum, Math.PI);
    assert.throws(() => assertCurvedExterior(exteriorConfig, result));
    // Removing a source passage changes the alignment of the two lookalikes.
    chain.raw = [outer.a, outer.b, ...top.slice(1), ...target];
    assertUnavailable(graph, /Ambiguous fitted D visit/);
}
// Closed primitives can choose their own fitted seam. Rotate the source and
// fit independently, including a fitted seam halfway through the measured arc.
for (const reverse of [false, true]) {
    const arc = exteriorArc, right = pointOn(arc, .5);
    const first = { ...arc, b: right, delta: Math.PI / 2 };
    const second = { ...arc, a: right, start: 0, delta: Math.PI / 2 };
    const other = { ...arc, a: arc.b, b: arc.a, start: Math.PI / 2, delta: Math.PI };
    const graph = exteriorFixture(arc, [first, second], { reverse, closure: [other] });
    const chain = graph.debug.chains[0], raw = chain.raw, fit = chain.segments;
    const expected = measure(graph).exteriorSource;
    for (const rawSeam of [0, 256, 512]) for (const fitSeam of [0, 1, 2]) {
        chain.raw = rotateRaw(raw, rawSeam);
        chain.segments = rotate(fit, fitSeam);
        const result = measure(graph);
        assert.deepEqual(result.exteriorSource, expected);
        assertSmoothExterior(exteriorConfig, result);
    }
}
// Two top-to-top visits run nearly alongside one another. Rotating the fitted
// seam across them changes their array ordinals without moving any geometry.
for (const reverse of [false, true]) {
    const outer = line(point(640, 890), point(640, 980));
    const top = [outer.b, point(520, 980), point(520, 890)];
    const target = [point(592, 890), point(592, 934), point(593, 934), point(593, 890), outer.a];
    const closure = lines([...top, point(590, 890), point(590, 933), point(591, 933), point(591, 890), ...target]);
    const graph = exteriorFixture(outer, [outer], { reverse, closure });
    const { chains, loops } = graph.debug, chain = chains[0], raw = latticeAxisLines([outer, ...closure]);
    const notch = fittedNotch(590.7, 591.3, true); notch[1].rx = .3;
    const prefix = [outer, ...lines([...top, notch[0].a]), ...notch];
    const fit = [...prefix, ...lines([notch.at(-1).b, ...target])];
    const rawCorner = raw.findIndex(p => p.x === 592 && p.y === 934);
    for (const rawSeam of [0, rawCorner]) for (const fitSeam of [0, prefix.length - 1, prefix.length, prefix.length + 2]) {
        chain.raw = rotateRaw(raw, rawSeam); chain.segments = rotate(fit, fitSeam);
        graph.stats.tolerance = .5;
        const result = measure(graph);
        assert.equal(result.exteriorSource.fitToSource.status, 'certified');
        assert.equal(result.exteriorSource.curvedLength, 0);
        assert.equal(result.exteriorJoinTurnSum, Math.PI);
        assert.throws(() => assertSmoothExterior(exteriorConfig, result));
        // Both directed event sequences now fit within the allowed distance.
        // An arbitrary seam, or the smaller endpoint error, cannot break this tie.
        graph.stats.tolerance = 1.25;
        assertUnavailable(graph, /Ambiguous fitted D visit/);
    }
    // The same coordinates on open half-edges have a real graph node fixing
    // their start, so only the unshifted order is a valid correspondence.
    const cut = raw.findIndex(p => p.x === outer.b.x && p.y === outer.b.y);
    chains.push({ ...chain, id: 2, raw: raw.slice(cut), segments: fit.slice(1) });
    chain.raw = raw.slice(0, cut + 1); chain.segments = [outer];
    loops[0][0] = reverse ? [5, 1] : [0, 4];
    loops[2][0] = reverse ? [0, 4] : [5, 1];
    const anchored = measure(graph);
    assert.equal(anchored.exteriorSource.fitToSource.status, 'certified');
    assert.equal(anchored.exteriorSource.curvedLength, 0);
    assert.equal(anchored.exteriorJoinTurnSum, Math.PI);
}
// A simultaneous split and merge preserves the number and order of all
// entrances. The unrelated rounded cap must stay with its own deep U.
for (const reverse of [false, true]) {
    const outer = line(point(640, 890), point(640, 980));
    const top = [outer.b, point(520, 980), point(520, 899)];
    const target = [point(592, 900), point(592, 934), point(593, 934), point(593, 900)];
    const tail = [point(600, 900), point(600, 890), outer.a];
    const closure = lines([...top, point(589, 899), point(589, 900), point(590, 900), point(590, 933),
        point(591, 933), point(591, 900), ...target, ...tail]);
    const graph = exteriorFixture(outer, [outer], { reverse, closure }), chain = graph.debug.chains[0];
    chain.raw = latticeAxisLines([outer, ...closure]);
    graph.stats.tolerance = .5;
    const a = point(590.5, 932.1), b = point(591.2, 932.1);
    const cap = { type: 'A', a, b, cx: 590.85, cy: 932.1, rx: .35, ry: .65, angle: 0, start: Math.PI, delta: -Math.PI };
    for (const variant of ['separate', 'shallow replacement', 'duplicate deep traversal']) {
        const entering = [];
        if (variant === 'shallow replacement') entering.push(point(589.4, 899), point(589.8, 900.25));
        if (variant === 'duplicate deep traversal') {
            // Both replacement passages now reach the correct depth. Each
            // fits inside the other's distance tube, but the merged one makes
            // two deep returns during a single source passage.
            entering.push(point(589.4, 899), point(589.7, 900.25), point(589.7, 932.75),
                point(590, 932.75), point(590, 900.25));
        }
        const y = variant === 'separate' ? 899.8 : 900.4;
        chain.segments = [outer, ...lines([...top, ...entering, point(590.15, 899.8), point(590.5, 900.3), a]),
            cap, ...lines([b, point(591.2, y), point(592, y), ...target.slice(1), ...tail])];
        if (variant === 'separate') {
            const result = measure(graph);
            assert.equal(result.exteriorSource.curvedLength, 0);
            assert.equal(result.exteriorSource.fitToSource.status, 'certified');
        } else assertUnavailable(graph, /passages do not certify in traversal order/);
    }
}
// A one-pixel change at the top-left corner of the wider window changes the
// entry side. The two directed passages stay within the same distance budget.
for (const reverse of [false, true]) {
    const a = point(571, 890), b = point(600, 980), outer = line(a, b);
    const graph = exteriorFixture(outer, [outer], { reverse }), chain = graph.debug.chains[0];
    const closure = lines([b, point(520, 980), point(520, 890), a]);
    const raw = [a];
    for (let i = 1; i <= 29; i++) raw.push(point(a.x + i - 1, a.y + i), point(a.x + i, a.y + i));
    chain.raw = [...raw, ...latticeAxisLines([line(raw.at(-1), b), ...closure]).slice(1)];
    const curve = { type: 'C', a: point(600, 921), c1: point(600.01, 940), c2: point(600.01, 960), b };
    chain.segments = [...lines([a, point(571, 892), curve.a]), curve, ...closure];
    graph.stats.tolerance = .5;
    const result = measure(graph);
    assert(result.exteriorSource.curvedLength > 45);
    assertCurvedExterior(exteriorConfig, result);
}
{
    const graph = exteriorFixture(shallow);
    graph.debug.chains[0].segments = [...lines([shallow.a, point(600, 933), point(560, 950), point(560, 980), shallow.b]),
        ...graph.debug.chains[0].segments.slice(-3)];
    // The fit exits a different side far from the source exit.
    assertUnavailable(graph, /Ambiguous fitted D visit/);
}
{
    const graph = addDetachedEllipse(exteriorFixture(exteriorCubic, facets(exteriorCubic, 100)));
    const decoy = measure(graph);
    assert.equal(decoy.exteriorSource.curvedLength, 0, 'A separate six-pixel circle cannot supply curved length');
    assert.equal(decoy.exteriorSource.fitToSource.status, 'certified');
    assert.throws(() => assertCurvedExterior(exteriorConfig, decoy));

    // The first detached ellipse intersects the ray twice. The second just
    // touches the probe, which must be strictly inside the selected contour.
    for (const [cx, rx] of [[602, 5], [582, 25]]) {
        const missing = addDetachedEllipse(exteriorFixture(exteriorCubic), cx, 933, rx, 28);
        missing.debug.loops[0].shift(); missing.debug.loops[2].shift();
        assertUnavailable(missing, /No enclosing source/);
    }

    const coincident = exteriorFixture(exteriorCubic);
    coincident.debug.loops[0].push([0]);
    assertUnavailable(coincident, /Ambiguous source/);
    const folded = exteriorFixture(exteriorCubic), chain = folded.debug.chains[0];
    chain.segments = [...chain.segments, ...chain.segments, ...chain.segments];
    assertUnavailable(folded, /Ambiguous fitted/);
    assertUnavailable(absentSource, /No enclosing source/);
}

// A single raw ring visits the window again above the probe ray. Neither the
// second visit's curved support nor its square corners belong to the D visit.
{
    const entry = lines([exteriorCubic.b, point(520, 980), point(520, 890), point(526, 890),
        point(526, 875), point(609, 875), point(609, 908)]);
    const exit = lines([point(601, 908), point(601, 879), point(534, 879), point(534, 890), exteriorCubic.a]);
    const cap = { type: 'A', a: point(609, 908), b: point(601, 908), cx: 605, cy: 908,
        rx: 4, ry: 4, angle: 0, start: 0, delta: Math.PI };
    const square = lines([cap.a, point(609, 912), point(601, 912), cap.b]);
    for (const reverse of [false, true]) {
        const faceted = measure(exteriorFixture(exteriorCubic, facets(exteriorCubic, 100), {
            reverse, closure: [...entry, cap, ...exit] }));
        assert.equal(faceted.exteriorSource.curvedLength, 0);
        assert.throws(() => assertCurvedExterior(exteriorConfig, faceted));
        const smooth = measure(exteriorFixture(exteriorCubic, [exteriorCubic], {
            reverse, closure: [...entry, ...square, ...exit] }));
        assert.equal(smooth.exteriorJoinTurnSum, 0);
        assertSmoothExterior(exteriorConfig, smooth);
    }
}
{
    // x(t) = 590 + 255*t^2*(1-t). The same command leaves at x=620 and
    // re-enters near its end. Only its first passage from 590 to 610 counts.
    const doubled = { type: 'C', a: point(590, 909), c1: point(590, 929), c2: point(675, 949), b: point(590, 969) };
    let lo = 0, hi = .5;
    for (let i = 0; i < 50; i++) {
        const t = (lo + hi) / 2;
        if (590 + 255 * t * t * (1 - t) < 610) lo = t;
        else hi = t;
    }
    let expected = 0, previous = doubled.a;
    for (let i = 1; i <= 2000; i++) {
        const p = pointOn(doubled, hi * i / 2000);
        expected += Math.hypot(p.x - previous.x, p.y - previous.y); previous = p;
    }
    for (const reverse of [false, true]) for (const parts of [[doubled], splitCubic(doubled, 2 / 3)]) {
        const result = measure(exteriorFixture(doubled, parts, { reverse }));
        assert(Math.abs(result.exteriorSource.curvedLength - expected) < .05, JSON.stringify(result.exteriorSource));
        assertCurvedExterior(exteriorConfig, result);
    }
}

// A smooth and y-monotone bulge stays on the same visit and preserves the
// original one-way measurement. Its fitted tip runs well off the raw contour.
{
    const [before] = splitCubic(exteriorCubic, .28), [, after] = splitCubic(exteriorCubic, .30);
    const a = before.b, b = after.a, tip = point(609, (a.y + b.y) / 2);
    const u = metrics.tangent(before, false), v = metrics.tangent(after, true);
    const bulge = [
        { type: 'C', a, c1: point(a.x + .25 * u.x, a.y + .25 * u.y), c2: point(tip.x, tip.y - .35), b: tip },
        { type: 'C', a: tip, c1: point(tip.x, tip.y + .35), c2: point(b.x - .25 * v.x, b.y - .25 * v.y), b },
    ];
    const result = measure(exteriorFixture(exteriorCubic, [before, ...bulge, after]));
    assert(result.exteriorSource.maximumDistance < 1 && result.exteriorJoinTurnSum < 1e-9);
    assert(result.exteriorSource.curvedLength > 10);
    const reverse = result.exteriorSource.fitToSource;
    assert.equal(reverse.status, 'exceeded');
    assert(reverse.maximumObservedDistance > reverse.chordLimit);
    assert.throws(() => assertCurvedExterior(exteriorConfig, result));
}
{
    // The shallow fit flattens to one vertical chord. Both endpoints of its
    // clipped portion lie on the source, but its interior misses a 9 px peak.
    const graph = exteriorFixture(shallow), chain = graph.debug.chains[0];
    chain.raw = [shallow.a, point(600, 900), point(609, 935), point(600, 970), shallow.b, ...chain.raw.slice(-3)];
    const reverse = measure(graph).exteriorSource.fitToSource;
    assert.equal(reverse.status, 'exceeded');
    assert(reverse.maximumObservedDistance > 8, 'The certificate has to examine the chord interior');
}
{
    // A long parallel chord lies exactly at the limit across many raw
    // segments. Some of their endpoints never land on a dyadic split.
    const inner = { type: 'C', a: point(603, 899), c1: point(602.99, 920), c2: point(602.99, 950), b: point(603, 971) };
    const graph = exteriorFixture(shallow, [line(shallow.a, inner.a), inner, line(inner.b, shallow.b)]);
    graph.stats.tolerance = 3 - Math.SQRT2;
    const result = measure(graph), reverse = result.exteriorSource.fitToSource;
    assert.equal(reverse.chordLimit, 3);
    assert.equal(reverse.maximumObservedDistance, 3);
    assert.equal(reverse.status, 'uncertified', 'Subdivision exhaustion is distinct from an observed overrun');
    assert.throws(() => assertCurvedExterior(exteriorConfig, result));
}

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
console.log('Sharp geometric controls passed for contour visits, curved support, tangent jumps, bidirectional fidelity and straight hole sides.');
