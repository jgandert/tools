'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');
const { createSharpGeometricMetrics } = require('./helpers/sharp-geometric.cjs');
const { tangent } = createSharpGeometricMetrics();

// Original analytic artwork. A three-pixel shade follows y=.001*x² for six
// pixels and begins at x=depth²/4. Every source pixel averages a fixed 16² grid.
// Geometry is measured against the authored curves, not fitted paths or labels.
// A quadratic outer-contour proposal improved outer and shade raster error but
// worsened this real shade termination beyond its existing quarter-pixel bound.
function artwork() {
    const width = 96, height = 96, grid = 16;
    const rotation = .49, cosine = Math.cos(rotation), sine = Math.sin(rotation);
    const center = { x: 48.23, y: 40.17 };
    const paints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]];
    const edge = x => .001 * x * x;
    const local = point => ({
        x: cosine * (point.x - center.x) + sine * (point.y - center.y),
        y: -sine * (point.x - center.x) + cosine * (point.y - center.y),
    });
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const masses = [0, 0, 0];
        for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
            const point = local({ x: x + (sx + .5) / grid, y: y + (sy + .5) / grid });
            const depth = point.y - edge(point.x);
            const swatch = x >= 2 && x < 10 && y >= 2 && y < 10;
            const paint = swatch ? 2 : depth < 0 ? 0 :
                point.x >= depth * depth / 4 && point.x < 6 && depth < 3 ? 2 : 1;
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

const source = artwork();
const { width, height } = source.input;
const transforms = [
    { name: 'original', map: point => point },
    { name: 'horizontal reflection', map: point => ({ x: width - point.x, y: point.y }) },
    { name: 'vertical reflection', map: point => ({ x: point.x, y: height - point.y }) },
    { name: 'transpose', map: point => ({ x: point.y, y: point.x }) },
];
const hex = rgb => '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');
const measurements = [];
for (const transform of transforms) {
    const data = new Uint8ClampedArray(source.input.data.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const point = transform.map({ x: x + .5, y: y + .5 });
        const from = 4 * (y * width + x);
        const to = 4 * (Math.floor(point.y) * width + Math.floor(point.x));
        data.set(source.input.data.subarray(from, from + 4), to);
    }
    const local = point => source.local(transform.map(point));
    for (const colors of [0, 3]) {
        const result = createTracer().trace({ width, height, data }, {
            colors, noise: 0, minArea: 0, debug: true,
        });
        const context = `${transform.name}, ${colors || 'Auto'} paints`;
        assert.deepEqual(result.stats.palette.slice().sort(), source.paints.map(hex).sort(), context);
        assert.equal(result.stats.regions, 4, `${context}: background, body, shade, and separate swatch`);
        assert.match(result.stats.validation, /^passed/, context);
        assert.equal(result.stats.fallbackChains, 0, context);
        assert.equal(result.stats.sampleFallbackChains, 0, context);
        assert.equal(result.stats.minimumTolerance, .25, `${context}: retain the thin-paint budget`);

        const interfaces = (first, second = null) => {
            const a = result.stats.palette.indexOf(hex(source.paints[first]));
            const b = second === null ? null : result.stats.palette.indexOf(hex(source.paints[second]));
            return result.debug.chains.filter(chain => {
                if (chain.left < 0 || chain.right < 0) return false;
                const paints = [chain.left, chain.right].map(id => result.debug.faces[id].color);
                return paints.includes(a) && (b === null || paints.includes(b));
            });
        };
        const cuts = interfaces(1, 2).map(chain => chain.flat.map(local));
        let cutError = 0;
        for (let i = 0; i <= 120; i++) {
            const depth = 3 * i / 120, x = depth * depth / 4;
            cutError = Math.max(cutError, distance({ x, y: source.edge(x) + depth }, cuts));
        }
        assert(cutError < .25, `${context}: authored curved shade termination deviates ${cutError} px`);

        const outerArms = [];
        for (const chain of interfaces(0)) for (const start of [true, false]) {
            const segment = chain.segments[start ? 0 : chain.segments.length - 1];
            const endpoint = start ? segment.a : segment.b, p = local(endpoint);
            if (Math.hypot(p.x, p.y) >= 1.5) continue;
            const direction = tangent(segment, start), sign = start ? 1 : -1;
            assert(direction, `${context}: the outer terminal has a tangent`);
            outerArms.push({ x: direction.x * sign, y: direction.y * sign });
        }
        assert.equal(outerArms.length, 2, `${context}: both authored outer arms meet at the junction`);
        const turn = Math.acos(Math.max(-1, Math.min(1,
            -outerArms[0].x * outerArms[1].x - outerArms[0].y * outerArms[1].y)));
        assert(turn < .08, `${context}: the analytic parabola acquired a ${turn}-radian tangent jump`);

        const outer = interfaces(0).map(chain => chain.flat.map(local));
        let outerError = 0;
        for (let i = 0; i <= 120; i++) {
            const x = -3 + i / 20;
            outerError = Math.max(outerError, distance({ x, y: source.edge(x) }, outer));
        }
        assert(outerError < .2, `${context}: authored curved outer contour deviates ${outerError} px`);

        // The interval [3,5] lies beyond the curved start (x<=2.25) and before
        // the true end x=6, where both authored shade boundaries are present.
        const shade = interfaces(2).map(chain => chain.flat.map(local));
        let widthError = 0;
        for (let station = 0; station <= 16; station++) {
            const x = 3 + station / 8, hits = [];
            for (const points of shade) for (let i = 1; i < points.length; i++) {
                const a = points[i - 1], b = points[i];
                if (!(a.x <= x && b.x > x || b.x <= x && a.x > x)) continue;
                const y = a.y + (x - a.x) / (b.x - a.x) * (b.y - a.y);
                if (y >= source.edge(x) - 1 && y <= source.edge(x) + 4) hits.push(y);
            }
            hits.sort((a, b) => a - b);
            assert.equal(hits.length, 2, `${context}: both shade boundaries at x=${x}`);
            widthError = Math.max(widthError, Math.abs(hits[1] - hits[0] - 3));
        }
        assert(widthError < .35, `${context}: authored shade width deviates ${widthError} px`);

        const endpoints = result.debug.chains.flatMap(chain =>
            [[chain.raw[0], chain.segments[0].a], [chain.raw.at(-1), chain.segments.at(-1).b]]
                .filter(([raw]) => {
                    const point = local(raw);
                    return Math.hypot(point.x, point.y) < 1.5;
                }).map(([, endpoint]) => endpoint));
        assert.equal(endpoints.length, 3, `${context}: all three paint boundaries share the junction`);
        for (const endpoint of endpoints) assert.deepEqual(endpoint, endpoints[0], context);
        for (const chain of result.debug.chains) for (let i = 1; i < chain.segments.length; i++) {
            assert.deepEqual(chain.segments[i - 1].b, chain.segments[i].a,
                `${context}: chain ${chain.id} keeps an exact endpoint at segment ${i}`);
        }
        measurements.push({ transform: transform.name, colors, turn, cutError, outerError, widthError });
    }
}
console.log(JSON.stringify({ test: 'short curved shade termination', passed: true,
    cases: measurements.length, measurements }));
