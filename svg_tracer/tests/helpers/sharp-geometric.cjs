'use strict';

// Self-contained so the browser and frozen-raster replay use one measurement.
// These source landmarks identify the six side interiors of the supplied hole;
// they do not come from the fitted path or its paint-component fragmentation.
function createSharpGeometricMetrics() {
    const holeVertices = [
        [.5575, .907], [.5795, .9205], [.5795, .9445],
        [.5575, .958], [.5355, .9445], [.5355, .9205],
    ];
    const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
    const unit = (x, y) => {
        const length = Math.hypot(x, y);
        return length > 1e-12 ? { x: x / length, y: y / length } : null;
    };
    function reverseSegment(segment) {
        const reversed = { ...segment, a: segment.b, b: segment.a };
        if (segment.type === 'C') [reversed.c1, reversed.c2] = [segment.c2, segment.c1];
        if (segment.type === 'A') {
            reversed.start = segment.start + segment.delta;
            reversed.delta = -segment.delta;
        }
        return reversed;
    }
    function ringSegments(ring, chains) {
        return ring.flatMap(halfEdge => {
            const chain = chains[halfEdge >> 1];
            const segments = halfEdge & 1
                ? chain.segments.slice().reverse().map(reverseSegment) : chain.segments;
            return segments.map(segment => ({ ...segment, chain: chain.id }));
        });
    }
    function tangent(segment, start) {
        if (segment.type === 'L') return unit(segment.b.x - segment.a.x, segment.b.y - segment.a.y);
        if (segment.type === 'C') {
            const p = start ? segment.a : segment.b;
            const controls = start ? [segment.c1, segment.c2, segment.b] : [segment.c2, segment.c1, segment.a];
            const sign = start ? 1 : -1;
            for (const q of controls) {
                const direction = unit(sign * (q.x - p.x), sign * (q.y - p.y));
                if (direction) return direction;
            }
            return null;
        }
        if (segment.type !== 'A') return null;
        const theta = segment.start + (start ? 0 : segment.delta);
        const co = Math.cos(segment.angle), si = Math.sin(segment.angle), sign = Math.sign(segment.delta);
        return unit(sign * (-segment.rx * Math.sin(theta) * co - segment.ry * Math.cos(theta) * si),
            sign * (-segment.rx * Math.sin(theta) * si + segment.ry * Math.cos(theta) * co));
    }
    function joins(segments, select = () => true) {
        let maximumGap = 0, maximumTurn = 0, count = 0, sharedCount = 0;
        for (let i = 0; i < segments.length; i++) {
            const previous = segments[(i + segments.length - 1) % segments.length], next = segments[i];
            maximumGap = Math.max(maximumGap, distance(previous.b, next.a));
            if (!select(next.a)) continue;
            const a = tangent(previous, false), b = tangent(next, true);
            maximumTurn = Math.max(maximumTurn, a && b
                ? Math.acos(Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y))) : Infinity);
            count++;
            if (previous.chain !== next.chain) sharedCount++;
        }
        return { maximumGap, maximumTurn, count, sharedCount };
    }
    function segmentDistance(p, a, b) {
        const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
        const t = length2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2)) : 0;
        return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
    }
    function flattenSegment(segment) {
        const points = [segment.a], error = .02;
        if (segment.type === 'L') points.push(segment.b);
        else if (segment.type === 'C') {
            const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
            const split = (a, c1, c2, b, depth) => {
                if (depth === 20 || Math.max(segmentDistance(c1, a, b), segmentDistance(c2, a, b)) <= error) {
                    points.push(b); return;
                }
                const ac = midpoint(a, c1), cc = midpoint(c1, c2), cb = midpoint(c2, b);
                const left = midpoint(ac, cc), right = midpoint(cc, cb), center = midpoint(left, right);
                split(a, ac, left, center, depth + 1); split(center, right, cb, b, depth + 1);
            };
            split(segment.a, segment.c1, segment.c2, segment.b, 0);
        } else if (segment.type === 'A') {
            const radius = Math.max(segment.rx, segment.ry);
            const step = 2 * Math.acos(Math.max(-1, 1 - error / Math.max(radius, error)));
            const count = Math.max(1, Math.ceil(Math.abs(segment.delta) / step));
            const co = Math.cos(segment.angle), si = Math.sin(segment.angle);
            for (let i = 1; i < count; i++) {
                const theta = segment.start + segment.delta * i / count;
                const x = segment.rx * Math.cos(theta), y = segment.ry * Math.sin(theta);
                points.push({ x: segment.cx + x * co - y * si, y: segment.cy + x * si + y * co });
            }
            points.push(segment.b);
        }
        return points;
    }
    function exteriorCoverage(rings, sourceChains, size) {
        const selected = p => p.x / size > .59 && p.x / size < .61 && p.y / size > .90 && p.y / size < .97;
        const source = [], edges = [];
        let sourceLength = 0, curvedLength = 0;
        for (const chain of sourceChains) for (let i = 0; i < chain.raw.length; i++) {
            const p = chain.raw[i];
            if (!selected(p)) continue;
            source.push(p);
            if (i && selected(chain.raw[i - 1])) sourceLength += distance(chain.raw[i - 1], p);
        }
        for (const segment of rings.flat()) {
            const points = flattenSegment(segment);
            for (let i = 1; i < points.length; i++) {
                const a = points[i - 1], b = points[i];
                edges.push([a, b]);
                if (segment.type !== 'L' && selected({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })) {
                    curvedLength += distance(a, b);
                }
            }
        }
        let maximumDistance = 0;
        for (const p of source) {
            let nearest = Infinity;
            for (const [a, b] of edges) nearest = Math.min(nearest, segmentDistance(p, a, b));
            maximumDistance = Math.max(maximumDistance, nearest);
        }
        return { sourceSamples: source.length, sourceLength, curvedLength, maximumDistance };
    }
    function measure(result, size) {
        const { faces, componentIds, loops, chains } = result.debug;
        const faceAt = (x, y) => componentIds[Math.floor(y * size) * size + Math.floor(x * size)];
        const hole = faceAt(.557, .933), outside = faceAt(.557, .88);
        const rings = loops[hole], segments = ringSegments(rings[0] || [], chains);
        const exteriorChains = new Set(chains.filter(chain =>
            (chain.left === outside || chain.right === outside) && chain.raw.some(point =>
                point.x / size > .59 && point.x / size < .61 && point.y / size > .90 && point.y / size < .97)
        ).map(chain => chain.id));
        const exterior = (loops[outside] || []).filter(ring => ring.some(h => exteriorChains.has(h >> 1)))
            .map(ring => ringSegments(ring, chains));
        const exteriorJoins = exterior.map(ring => joins(ring, p =>
            p.x / size > .58 && p.x / size < .62 && p.y / size > .90 && p.y / size < .97));
        const exteriorSource = exteriorCoverage(exterior, chains.filter(chain => exteriorChains.has(chain.id)), size);
        let chainGap = 0, ringGap = 0, sharedEndpointGap = 0;
        const endpoints = new Map();
        for (const chain of chains) {
            for (let i = 1; i < chain.segments.length; i++) {
                chainGap = Math.max(chainGap, distance(chain.segments[i - 1].b, chain.segments[i].a));
            }
            if (!chain.segments.length || !chain.raw.length) continue;
            for (const [raw, fitted] of [[chain.raw[0], chain.segments[0].a],
                [chain.raw.at(-1), chain.segments.at(-1).b]]) {
                const key = `${raw.x},${raw.y}`, other = endpoints.get(key);
                if (other) sharedEndpointGap = Math.max(sharedEndpointGap, distance(other, fitted));
                else endpoints.set(key, fitted);
            }
        }
        for (const faceRings of loops) for (const ring of faceRings || []) {
            const fitted = ringSegments(ring, chains);
            for (let i = 0; i < fitted.length; i++) {
                ringGap = Math.max(ringGap, distance(fitted[i].b, fitted[(i + 1) % fitted.length].a));
            }
        }
        return {
            stats: result.stats, hole, outside, holePaint: result.stats.palette[faces[hole].color],
            ringCount: rings.length, segments, holeConnectionError: joins(segments).maximumGap,
            curvedExterior: exteriorSource.curvedLength > 0, exteriorSource,
            exteriorTurn: Math.max(0, ...exteriorJoins.map(join => join.maximumTurn)),
            exteriorJoins: exteriorJoins.reduce((sum, join) => sum + join.count, 0),
            exteriorSharedJoins: exteriorJoins.reduce((sum, join) => sum + join.sharedCount, 0),
            chainGap, ringGap, sharedEndpointGap,
        };
    }
    function pixel(image, x, y) {
        const px = Math.max(0, Math.min(image.width - 1, x - .5));
        const py = Math.max(0, Math.min(image.height - 1, y - .5));
        const ix = Math.floor(px), iy = Math.floor(py), dx = px - ix, dy = py - iy;
        const out = [0, 0, 0];
        for (let row = 0; row <= 1; row++) for (let col = 0; col <= 1; col++) {
            const weight = (col ? dx : 1 - dx) * (row ? dy : 1 - dy);
            const at = 4 * (Math.min(image.height - 1, iy + row) * image.width + Math.min(image.width - 1, ix + col));
            for (let channel = 0; channel < 3; channel++) out[channel] += weight * image.data[at + channel];
        }
        return out;
    }
    function supportLine(points, preferredDirection) {
        const center = points.reduce((sum, p) => ({ x: sum.x + p.x / points.length, y: sum.y + p.y / points.length }), { x: 0, y: 0 });
        let xx = 0, yy = 0, xy = 0;
        for (const p of points) { const x = p.x - center.x, y = p.y - center.y; xx += x * x; yy += y * y; xy += x * y; }
        const angle = .5 * Math.atan2(2 * xy, xx - yy);
        let direction = { x: Math.cos(angle), y: Math.sin(angle) };
        if (direction.x * preferredDirection.x + direction.y * preferredDirection.y < 0) direction = { x: -direction.x, y: -direction.y };
        const normal = { x: -direction.y, y: direction.x };
        const deviations = points.map(p => (p.x - center.x) * normal.x + (p.y - center.y) * normal.y);
        return { center, direction, normal, maximumBow: Math.max(...deviations.map(Math.abs)),
            rms: Math.sqrt(deviations.reduce((sum, n) => sum + n * n, 0) / points.length) };
    }
    function straightSides(segments, image, vertices = holeVertices.map(([x, y]) => ({ x: x * image.width, y: y * image.height }))) {
        const center = vertices.reduce((sum, p) => ({ x: sum.x + p.x / vertices.length, y: sum.y + p.y / vertices.length }), { x: 0, y: 0 });
        return vertices.map((a, index) => {
            const b = vertices[(index + 1) % vertices.length], direction = unit(b.x - a.x, b.y - a.y);
            let normal = { x: -direction.y, y: direction.x };
            if ((center.x - a.x) * normal.x + (center.y - a.y) * normal.y < 0) normal = { x: -normal.x, y: -normal.y };
            const source = [];
            // Interior 18%-82% excludes the supplied bitmap's softened corners.
            // The RGB crossing is measured from original working pixels, without
            // reading inferred paint labels or choosing a reference from output.
            for (let station = 0; station < 25; station++) {
                const t = .18 + .64 * station / 24, p = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
                const blue = pixel(image, p.x - 4 * normal.x, p.y - 4 * normal.y);
                const delta = blue.map(channel => 255 - channel), denominator = delta.reduce((sum, n) => sum + n * n, 0);
                if (denominator < 10000) continue;
                const coverage = offset => pixel(image, p.x + offset * normal.x, p.y + offset * normal.y)
                    .reduce((sum, channel, i) => sum + (channel - blue[i]) * delta[i], 0) / denominator;
                let previous = coverage(-4), crossing = null;
                for (let step = 1; step <= 64; step++) {
                    const offset = -4 + step / 8, current = coverage(offset);
                    if (previous < .5 && current >= .5) {
                        const at = offset - .125 + .125 * (.5 - previous) / (current - previous);
                        if (crossing === null || Math.abs(at) < Math.abs(crossing)) crossing = at;
                    }
                    previous = current;
                }
                if (crossing !== null) source.push({ x: p.x + crossing * normal.x, y: p.y + crossing * normal.y });
            }
            if (source.length !== 25) return { side: index, sourceSamples: source.length, coverage: 0, maximumGap: Infinity };
            const support = supportLine(source, direction), project = p =>
                (p.x - support.center.x) * support.direction.x + (p.y - support.center.y) * support.direction.y;
            const lo = project(source[0]), hi = project(source.at(-1)), intervals = [];
            let maximumOffset = 0;
            for (const segment of segments) {
                if (segment.type !== 'L') continue;
                const d = unit(segment.b.x - segment.a.x, segment.b.y - segment.a.y);
                if (!d || Math.abs(d.x * support.direction.x + d.y * support.direction.y) < Math.cos(.02)) continue;
                const pa = project(segment.a), pb = project(segment.b), left = Math.max(lo, Math.min(pa, pb)), right = Math.min(hi, Math.max(pa, pb));
                if (right <= left) continue;
                const offsetAt = position => {
                    const t = (position - pa) / (pb - pa);
                    return Math.abs((segment.a.x + t * (segment.b.x - segment.a.x) - support.center.x) * support.normal.x +
                        (segment.a.y + t * (segment.b.y - segment.a.y) - support.center.y) * support.normal.y);
                };
                const offset = Math.max(offsetAt(left), offsetAt(right));
                if (offset > .5) continue;
                maximumOffset = Math.max(maximumOffset, offset);
                intervals.push([left, right]);
            }
            intervals.sort((a, b) => a[0] - b[0]);
            let cursor = lo, uncovered = 0, maximumGap = 0;
            for (const [left, right] of intervals) {
                const gap = Math.max(0, left - cursor);
                maximumGap = Math.max(maximumGap, gap); uncovered += gap; cursor = Math.max(cursor, right);
            }
            const tail = Math.max(0, hi - cursor); uncovered += tail; maximumGap = Math.max(maximumGap, tail);
            return { side: index, sourceSamples: source.length, sourceBow: support.maximumBow, sourceRMS: support.rms,
                supportLength: hi - lo, lineSegments: intervals.length, coverage: 1 - uncovered / (hi - lo), maximumGap, maximumOffset };
        });
    }
    return { measure, straightSides, joins, ringSegments, reverseSegment, tangent, exteriorCoverage };
}

const assert = require('node:assert/strict');
const cases = [
    { name: 'default working size and Auto', size: 1024, options: {}, polygon: 'hexagon', smooth: true },
    { name: 'large working size and Auto', size: 2000, options: {}, straightSourceSides: true, smooth: true },
    { name: 'large working size and two paints', size: 2000, options: { colors: 2 }, polygon: 'chamfered hexagon', smooth: true },
    { name: 'large working size with tighter fitting', size: 2000, options: { colors: 2, noise: 5, tolerance: .5 } },
];
function context(config, metric) {
    const { segments, ...summary } = metric;
    return JSON.stringify({ config, ...summary, segments: segments.length, types: segments.map(segment => segment.type).join('') });
}
function assertTopology(config, metric) {
    const detail = context(config, metric);
    assert.match(metric.stats.validation, /^passed/, detail);
    assert.equal(metric.stats.fallbackChains, 0, detail);
    assert.equal(metric.stats.sampleFallbackChains, 0, detail);
    assert.notEqual(metric.hole, metric.outside, detail);
    assert.equal(metric.holePaint, '#ffffff', detail);
    assert.equal(metric.ringCount, 1, detail);
    assert(metric.segments.length > 0, detail);
    for (const gap of [metric.holeConnectionError, metric.chainGap, metric.ringGap, metric.sharedEndpointGap]) {
        assert(gap < 1e-6, detail);
    }
    // Preserve the original command-level controls at 1024 Auto and 2000
    // two paints. Only the larger Auto case needs split-support measurement.
    if (config.polygon) {
        assert(metric.segments.every(segment => segment.type === 'L'), detail);
        assert.equal(metric.segments.filter(segment =>
            Math.hypot(segment.b.x - segment.a.x, segment.b.y - segment.a.y) > config.size * .015).length, 6, detail);
        if (config.polygon === 'hexagon') assert.equal(metric.segments.length, 6, detail);
    }
}
function assertCurvedExterior(config, metric) {
    assert.equal(metric.curvedExterior, true, context(config, metric));
}
function assertSmoothExterior(config, metric) {
    const detail = context(config, metric);
    assertCurvedExterior(config, metric);
    // One smooth primitive can span this complete window with no join inside it.
    // Require actual fitted coverage of the immutable source contour instead of
    // imposing a subdivision. The lattice allowance is separate from the core's
    // finer source-sample fidelity check; remote or absent curves cannot pass.
    assert(metric.exteriorSource.sourceLength > config.size * .02, detail);
    assert(metric.exteriorSource.curvedLength > config.size * .01, detail);
    assert(metric.exteriorSource.maximumDistance <= metric.stats.tolerance + Math.SQRT2 + .02, detail);
    assert(metric.exteriorTurn < .08, detail);
}
function assertStraightSourceSides(config, metric) {
    const detail = context(config, metric);
    assert.equal(metric.sides.length, 6, detail);
    // The supplied artwork has two intended paints. Independent analytic
    // shade controls protect genuine additional paints.
    assert.equal(metric.stats.colors, 2, detail);
    for (const side of metric.sides) {
        assert.equal(side.sourceSamples, 25, detail);
        assert(side.sourceBow < .35, detail);
        assert(side.supportLength > config.size * .015, detail);
        assert(side.coverage >= .98, detail);
        assert(side.maximumGap <= .25, detail);
        assert(side.maximumOffset <= .5, detail);
    }
}
function assertArtwork(config, metric) {
    assertTopology(config, metric);
    assertCurvedExterior(config, metric);
    if (config.smooth) assertSmoothExterior(config, metric);
    if (config.straightSourceSides) assertStraightSourceSides(config, metric);
}

module.exports = { createSharpGeometricMetrics, cases, assertTopology, assertCurvedExterior,
    assertSmoothExterior, assertStraightSourceSides, assertArtwork };
