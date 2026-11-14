'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

// Original analytic artwork, independent of any captured raster. The outer
// boundary is a shallow parabola and the three-pixel shade ends at x=depth²/4.
// A local RGB-profile reconstruction improved the outer contour while moving
// this real paint termination beyond its existing quarter-pixel error bound.
function artwork() {
    const width = 96, height = 96, grid = 16;
    const rotation = .17, cosine = Math.cos(rotation), sine = Math.sin(rotation);
    const center = { x: 48.23, y: 40.17 };
    const paints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]];
    const edge = x => .001 * x * x;
    const local = p => ({
        x: cosine * (p.x - center.x) + sine * (p.y - center.y),
        y: -sine * (p.x - center.x) + cosine * (p.y - center.y),
    });
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const masses = [0, 0, 0];
        for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
            const p = local({ x: x + (sx + .5) / grid, y: y + (sy + .5) / grid });
            const depth = p.y - edge(p.x);
            const swatch = x >= 2 && x < 10 && y >= 2 && y < 10;
            const paint = swatch ? 2 : depth < 0 ? 0 :
                p.x >= depth * depth / 4 && p.x < 32 && depth < 3 ? 2 : 1;
            masses[paint]++;
        }
        const at = 4 * (y * width + x);
        for (let channel = 0; channel < 3; channel++) {
            data[at + channel] = Math.round(masses.reduce((sum, mass, paint) =>
                sum + mass * paints[paint][channel], 0) / (grid * grid));
        }
        data[at + 3] = 255;
    }
    return { input: { width, height, data }, local, edge, paints };
}

function distance(point, polylines) {
    let best = Infinity;
    for (const points of polylines) for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) /
            (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy));
    }
    return best;
}

const shape = artwork();
const result = createTracer().trace(shape.input, { colors: 3, noise: 0, minArea: 0, debug: true });
const hex = rgb => '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');
assert.deepEqual(result.stats.palette.slice().sort(), shape.paints.map(hex).sort());
assert.equal(result.stats.regions, 4, 'Preserve the background, body, shade, and separate shade swatch');
assert.match(result.stats.validation, /^passed/);
assert.equal(result.stats.fallbackChains, 0);
assert.equal(result.stats.sampleFallbackChains, 0);

function interfaces(first, second = null) {
    const a = result.stats.palette.indexOf(hex(shape.paints[first]));
    const b = second === null ? null : result.stats.palette.indexOf(hex(shape.paints[second]));
    return result.debug.chains.filter(chain => {
        if (chain.left < 0 || chain.right < 0) return false;
        const paints = [chain.left, chain.right].map(id => result.debug.faces[id].color);
        return paints.includes(a) && (b === null || paints.includes(b));
    });
}

const cuts = interfaces(1, 2).map(chain => chain.flat.map(shape.local));
let cutError = 0;
for (let i = 0; i <= 120; i++) {
    const depth = 3 * i / 120, x = depth * depth / 4;
    cutError = Math.max(cutError, distance({ x, y: shape.edge(x) + depth }, cuts));
}
assert(cutError < .25, `The authored curved shade termination deviates ${cutError} px`);

const outer = interfaces(0).map(chain => chain.flat.map(shape.local));
let outerError = 0;
for (let i = 0; i <= 120; i++) {
    const x = -3 + i / 20;
    outerError = Math.max(outerError, distance({ x, y: shape.edge(x) }, outer));
}
assert(outerError < .2, `The authored curved outer contour deviates ${outerError} px`);

const shade = interfaces(2).map(chain => chain.flat.map(shape.local));
let widthError = 0;
for (let x = 4; x < 15; x++) {
    const hits = [];
    for (const points of shade) for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        if (!(a.x <= x && b.x > x || b.x <= x && a.x > x)) continue;
        const y = a.y + (x - a.x) / (b.x - a.x) * (b.y - a.y);
        if (y >= shape.edge(x) - 1 && y <= shape.edge(x) + 4) hits.push(y);
    }
    hits.sort((a, b) => a - b);
    assert.equal(hits.length, 2, `Both shade boundaries remain present at source x=${x}`);
    widthError = Math.max(widthError, Math.abs(hits[1] - hits[0] - 3));
}
assert(widthError < .35, `The authored three-pixel shade width deviates ${widthError} px`);

const endpoints = result.debug.chains.flatMap(chain =>
    [[chain.raw[0], chain.segments[0].a], [chain.raw.at(-1), chain.segments.at(-1).b]]
        .filter(([raw]) => {
            const p = shape.local(raw);
            return Math.hypot(p.x, p.y) < 1.5;
        }).map(([, endpoint]) => endpoint));
assert.equal(endpoints.length, 3, 'Three authored paint boundaries share the junction');
for (const endpoint of endpoints) assert.deepEqual(endpoint, endpoints[0]);
for (const chain of result.debug.chains) for (let i = 1; i < chain.segments.length; i++) {
    assert.deepEqual(chain.segments[i - 1].b, chain.segments[i].a,
        `Chain ${chain.id} retains one exact shared endpoint at segment ${i}`);
}

console.log(JSON.stringify({ test: 'source profile curved-cut holdout', passed: true,
    cutError, outerError, widthError }));
