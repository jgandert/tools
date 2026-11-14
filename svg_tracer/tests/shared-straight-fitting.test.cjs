'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

// Independent authored artwork: two three-pixel shades terminate around a
// five-pixel body gap on one straight contour. The fitted shared nodes can
// reach that contour inside their existing quarter-pixel allowances. A second
// version puts a real corner inside the gap and must retain it.
function artwork(corner = false) {
    const width = 160, height = 130, grid = 12, angle = .23;
    const cosine = Math.cos(angle), sine = Math.sin(angle), center = { x: 80.5, y: 60.47 };
    const paints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]];
    const local = p => ({
        x: cosine * (p.x - center.x) + sine * (p.y - center.y),
        y: -sine * (p.x - center.x) + cosine * (p.y - center.y),
    });
    const edge = x => corner ? .4 * Math.abs(x) : 0;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const masses = [0, 0, 0];
        for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
            const p = local({ x: x + (sx + .5) / grid, y: y + (sy + .5) / grid });
            const depth = p.y - edge(p.x);
            const paint = depth < 0 ? 0 : depth < 3 && Math.abs(p.x) > 2.5 && Math.abs(p.x) < 45 ? 2 : 1;
            masses[paint]++;
        }
        const at = 4 * (y * width + x);
        for (let channel = 0; channel < 3; channel++) {
            data[at + channel] = Math.round(masses.reduce((sum, mass, paint) => sum + mass * paints[paint][channel], 0) / grid ** 2);
        }
        data[at + 3] = 255;
    }
    return { input: { width, height, data }, local, edge };
}

function transform(shape, name) {
    const { width, height, data } = shape.input;
    const inverse = name === 'horizontal reflection' ? p => ({ x: width - p.x, y: p.y }) :
        name === 'vertical reflection' ? p => ({ x: p.x, y: height - p.y }) :
        name === 'transpose' ? p => ({ x: p.y, y: p.x }) : p => p;
    const w = name === 'transpose' ? height : width, h = name === 'transpose' ? width : height;
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const p = inverse({ x: x + .5, y: y + .5 }), at = 4 * (Math.floor(p.y) * width + Math.floor(p.x));
        out.set(data.subarray(at, at + 4), 4 * (y * w + x));
    }
    return { input: { width: w, height: h, data: out }, local: p => shape.local(inverse(p)), edge: shape.edge };
}

function distance(p, polylines) {
    let best = Infinity;
    for (const points of polylines) for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy));
    }
    return best;
}

const measurements = [];
for (const corner of [false, true]) for (const name of ['original', 'horizontal reflection', 'vertical reflection', 'transpose']) for (const colors of [0, 3]) {
    const shape = transform(artwork(corner), name), context = `${name}, colors=${colors}, corner=${corner}`;
    const result = createTracer().trace(shape.input, { colors, noise: 0, minArea: 0, ...(corner ? { tolerance: .25 } : {}), debug: true });
    assert.deepEqual(result.stats.palette.slice().sort(), ['#2574c9', '#4a91da', '#ffffff'], context);
    assert.equal(result.stats.regions, 4, `${context}: background, body, and two separate shades`);
    assert.match(result.stats.validation, /^passed/, context);
    assert.equal(result.stats.fallbackChains, 0, context);
    assert.equal(result.stats.sampleFallbackChains, 0, context);
    assert.equal(result.stats.minimumTolerance, .25, context);
    const white = result.stats.palette.indexOf('#ffffff'), blue = result.stats.palette.indexOf('#2574c9');
    const shade = result.stats.palette.indexOf('#4a91da');
    const interfaces = (a, b = null) => result.debug.chains.filter(chain => {
        if (chain.left < 0 || chain.right < 0) return false;
        const paints = [chain.left, chain.right].map(id => result.debug.faces[id].color);
        return paints.includes(a) && (b === null || paints.includes(b));
    });
    const outer = interfaces(white), cuts = interfaces(shade, blue).map(chain => chain.flat.map(shape.local));
    const flats = outer.map(chain => chain.flat.map(shape.local));
    let outerError = 0, cutError = 0, widthError = 0;
    for (let i = 0; i <= 120; i++) {
        const x = corner ? -1 + i / 60 : -12 + i / 5;
        outerError = Math.max(outerError, distance({ x, y: shape.edge(x) }, flats));
        // The first half of each termination isolates the shared junction from
        // the separate, raster-softened right-angle corner at depth three.
        for (const x of [-2.5, 2.5]) cutError = Math.max(cutError, distance({ x, y: shape.edge(x) + 1.5 * i / 120 }, cuts));
    }
    assert(outerError < (corner ? .25 : .05), `${context}: straight source contour error ${outerError}`);
    if (!corner) assert(cutError < .25, `${context}: authored shade termination error ${cutError}`);
    const bridge = outer.flatMap(chain => chain.segments).map(segment => ({
        type: segment.type, a: shape.local(segment.a), b: shape.local(segment.b),
    })).find(segment => segment.type === 'L' && Math.min(segment.a.x, segment.b.x) <= -2 &&
        Math.max(segment.a.x, segment.b.x) >= 2 && Math.max(Math.abs(segment.a.y), Math.abs(segment.b.y)) < .05);
    if (corner) {
        assert(!bridge, `${context}: a genuine authored corner must not become one straight bridge`);
        assert(distance({ x: 0, y: 0 }, flats) < .25, `${context}: retain the authored corner vertex`);
    } else assert(bridge, `${context}: the complete short body gap shares the supported straight contour`);
    const shadeBoundaries = interfaces(shade).map(chain => chain.flat.map(shape.local));
    for (const x of [-24, -20, -12, 12, 20, 24]) {
        const hits = [];
        for (const points of shadeBoundaries) for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i];
            if (!(a.x <= x && b.x > x || b.x <= x && a.x > x)) continue;
            hits.push(a.y + (x - a.x) * (b.y - a.y) / (b.x - a.x));
        }
        hits.sort((a, b) => a - b);
        assert.equal(hits.length, 2, `${context}: retain both three-pixel shade boundaries at ${x}`);
        widthError = Math.max(widthError, Math.abs(hits[1] - hits[0] - 3));
    }
    if (!corner) assert(widthError < .1, `${context}: authored shade width error ${widthError}`);
    const endpoints = new Map();
    for (const chain of result.debug.chains) {
        for (let i = 1; i < chain.segments.length; i++) assert.deepEqual(chain.segments[i - 1].b, chain.segments[i].a, context);
        for (const [raw, fit] of [[chain.raw[0], chain.segments[0].a], [chain.raw.at(-1), chain.segments.at(-1).b]]) {
            const key = `${raw.x},${raw.y}`;
            if (endpoints.has(key)) assert.deepEqual(fit, endpoints.get(key), `${context}: one shared junction`);
            else endpoints.set(key, fit);
        }
    }
    measurements.push({ name, colors, corner, outerError, cutError, widthError });
}
console.log(JSON.stringify({ test: 'bounded joint straight fitting preserves shade cuts and true corners', passed: true, cases: measurements.length, measurements }));
