'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

// Original authored outline. The right side is a smooth parametric cubic with
// a small sinusoidal perturbation, so it has no exact circle/ellipse model.
// Its shallow curved stretches can pass a short line's distance test; their
// intervening samples must still produce smooth joins. Independent area
// coverage and source probes do not use fitted geometry as their reference.
function artwork(rotation) {
    const width = 200, height = 200, grid = 16, blue = [43, 104, 197];
    const data = new Uint8ClampedArray(width * height * 4);
    const co = Math.cos(rotation), si = Math.sin(rotation);
    const local = p => ({
        x: co * (p.x - 100.23) + si * (p.y - 99.83) + 100,
        y: -si * (p.x - 100.23) + co * (p.y - 99.83) + 100,
    });
    const boundary = Array.from({ length: height * grid + 1 }, (_, i) => {
        const y = i / grid;
        if (y < 30 || y > 170) return 0;
        const target = (y - 30) / 140;
        let lo = 0, hi = 1;
        for (let pass = 0; pass < 24; pass++) {
            const t = (lo + hi) / 2;
            if (t * t * (3 - 2 * t) < target) lo = t;
            else hi = t;
        }
        const t = (lo + hi) / 2;
        return 70 + 300 * t * (1 - t) + 2 * Math.sin(4 * Math.PI * t);
    });
    const edge = y => {
        const index = y * grid, lo = Math.floor(index), t = index - lo;
        return (1 - t) * boundary[lo] + t * boundary[Math.min(boundary.length - 1, lo + 1)];
    };
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let mass = 0;
        for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
            const p = local({ x: x + (sx + .5) / grid, y: y + (sy + .5) / grid });
            if (p.y >= 30 && p.y <= 170 && p.x >= 40 && p.x <= edge(p.y)) mass++;
        }
        const at = 4 * (y * width + x);
        for (let channel = 0; channel < 3; channel++) {
            data[at + channel] = Math.round(255 + (blue[channel] - 255) * mass / grid ** 2);
        }
        data[at + 3] = 255;
    }
    return { input: { width, height, data }, local, edge };
}

function tangent(segment, start) {
    const unit = (x, y) => {
        const length = Math.hypot(x, y);
        assert(length > 1e-9, 'Every inspected segment has a nonzero tangent');
        return { x: x / length, y: y / length };
    };
    if (segment.type === 'L') return unit(segment.b.x - segment.a.x, segment.b.y - segment.a.y);
    if (segment.type === 'C') return start
        ? unit(segment.c1.x - segment.a.x, segment.c1.y - segment.a.y)
        : unit(segment.b.x - segment.c2.x, segment.b.y - segment.c2.y);
    const t = segment.start + (start ? 0 : segment.delta), sign = Math.sign(segment.delta);
    const co = Math.cos(segment.angle), si = Math.sin(segment.angle);
    return unit(sign * (-segment.rx * Math.sin(t) * co - segment.ry * Math.cos(t) * si),
        sign * (-segment.rx * Math.sin(t) * si + segment.ry * Math.cos(t) * co));
}

const measurements = [];
for (const rotation of [0, .39, 1.11]) {
    const shape = artwork(rotation);
    const result = createTracer().trace(shape.input, { colors: 2, noise: 0, minArea: 0, debug: true });
    const context = `rotation=${rotation}`;
    assert.deepEqual(result.stats.palette.slice().sort(), ['#2b68c5', '#ffffff'], context);
    assert.equal(result.stats.regions, 2, context);
    assert.equal(result.stats.fallbackChains, 0, context);
    assert.equal(result.stats.sampleFallbackChains, 0, context);
    assert.match(result.stats.validation, /^passed/, context);
    const chains = result.debug.chains.filter(chain => chain.left >= 0 && chain.right >= 0);
    let maximumTurn = 0, selectedJoins = 0;
    for (const chain of chains) for (let i = 0; i < chain.segments.length; i++) {
        const next = chain.segments[i], previous = chain.segments[(i + chain.segments.length - 1) % chain.segments.length];
        assert.deepEqual(previous.b, next.a, `${context}: closed fitted outline`);
        const p = shape.local(next.a);
        if (p.x <= 90 || p.y <= 40 || p.y >= 160) continue;
        const incoming = tangent(previous, false), outgoing = tangent(next, true);
        maximumTurn = Math.max(maximumTurn, Math.acos(Math.max(-1, Math.min(1,
            incoming.x * outgoing.x + incoming.y * outgoing.y))));
        selectedJoins++;
    }
    // A single smooth primitive may cover the window without any selected
    // joins; source probes establish that its contour is actually present.
    const polylines = chains.map(chain => chain.flat.map(shape.local));
    let maximumSourceError = 0;
    for (let y = 45; y <= 155; y += .5) {
        const hits = polylines.flatMap(points => points.slice(1).flatMap((b, i) => {
            const a = points[i];
            if (a.y === b.y || (a.y - y) * (b.y - y) > 0) return [];
            const x = a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y);
            return x > 90 ? [x] : [];
        }));
        assert(hits.length, `${context}: the right contour crosses source y=${y}`);
        const source = { x: shape.edge(y), y };
        let nearest = Infinity;
        for (const points of polylines) for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y;
            const t = Math.max(0, Math.min(1, ((source.x - a.x) * dx + (source.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
            nearest = Math.min(nearest, Math.hypot(source.x - a.x - t * dx, source.y - a.y - t * dy));
        }
        maximumSourceError = Math.max(maximumSourceError, nearest);
    }
    assert(maximumSourceError < 1.25, `${context}: original-source contour error ${maximumSourceError}`);
    assert(maximumTurn < .08, `${context}: smooth source acquired a ${maximumTurn}-radian join`);
    measurements.push({ rotation, maximumTurn, selectedJoins, maximumSourceError });
}
console.log(JSON.stringify({ test: 'smooth bridges between antialiased straight supports', passed: true, cases: measurements.length, measurements }));
