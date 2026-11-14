'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

// Original opaque artwork: an asymmetric panel has a long straight left side,
// quadratic transitions, and a sinusoidal right side. There is no whole-polygon
// model and neither paint is thin. Area coverage is sampled independently of
// the tracer. A bowed variant verifies that the same path still retains curves.
function artwork(rotation, bow = 0) {
    const width = 200, height = 200, grid = 16, blue = [43, 104, 197];
    const data = new Uint8ClampedArray(width * height * 4);
    const co = Math.cos(rotation), si = Math.sin(rotation);
    const local = p => ({
        x: co * (p.x - 100.23) + si * (p.y - 99.83) + 100,
        y: -si * (p.x - 100.23) + co * (p.y - 99.83) + 100,
    });
    const edge = y => 35.27 + .03 * Math.max(0, 45 - y) ** 2 + .04 * Math.max(0, y - 135) ** 2
        + bow * Math.sin(Math.PI * (y - 45) / 90);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let mass = 0;
        for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
            const p = local({ x: x + (sx + .5) / grid, y: y + (sy + .5) / grid });
            if (p.y >= 20 && p.y <= 160 && p.x >= edge(p.y)
                && p.x <= 150.3 + 10 * Math.sin(Math.PI * (p.y - 20) / 140)) mass++;
        }
        const at = 4 * (y * width + x);
        for (let channel = 0; channel < 3; channel++) {
            data[at + channel] = Math.round(255 + (blue[channel] - 255) * mass / grid ** 2);
        }
        data[at + 3] = 255;
    }
    return { input: { width, height, data }, local, edge };
}

function measure(result, shape) {
    const chains = result.debug.chains.filter(chain => chain.left >= 0 && chain.right >= 0);
    const segments = chains.flatMap(chain => chain.segments).map(segment => ({
        ...segment, a: shape.local(segment.a), b: shape.local(segment.b),
    }));
    const flats = chains.map(chain => chain.flat.map(shape.local));
    const hit = y => {
        const xs = flats.flatMap(points => points.slice(1).flatMap((b, i) => {
            const a = points[i];
            if ((a.y - y) * (b.y - y) > 0 || a.y === b.y) return [];
            const x = a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y);
            return x < 100 ? [x] : [];
        }));
        assert(xs.length, `The panel must cross its authored left-side probe at y=${y}`);
        return xs.reduce((best, x) => Math.abs(x - shape.edge(y)) < Math.abs(best - shape.edge(y)) ? x : best);
    };
    let maximumError = 0;
    for (let y = 55; y <= 125; y += .25) maximumError = Math.max(maximumError, Math.abs(hit(y) - shape.edge(y)));
    const intervals = segments.filter(segment => segment.type === 'L'
        && Math.abs(segment.a.x - 35.27) < .2 && Math.abs(segment.b.x - 35.27) < .2)
        .map(segment => [Math.max(55, Math.min(segment.a.y, segment.b.y)), Math.min(125, Math.max(segment.a.y, segment.b.y))])
        .filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
    let cursor = 55, covered = 0;
    for (const [a, b] of intervals) {
        covered += Math.max(0, b - Math.max(cursor, a));
        cursor = Math.max(cursor, b);
    }
    return { coverage: covered / 70, maximumError, sag: hit(90) - (hit(55) + hit(125)) / 2 };
}

const measurements = [];
for (const rotation of [0, .39, 1.11]) for (const bow of [0, 3]) {
    const shape = artwork(rotation, bow);
    const result = createTracer().trace(shape.input, { colors: 2, noise: 0, minArea: 0, debug: true });
    const context = `rotation=${rotation}, bow=${bow}`;
    assert.deepEqual(result.stats.palette.slice().sort(), ['#2b68c5', '#ffffff'], context);
    assert.equal(result.stats.regions, 2, context);
    assert.equal(result.stats.fallbackChains, 0, context);
    assert.equal(result.stats.sampleFallbackChains, 0, context);
    assert.match(result.stats.validation, /^passed/, context);
    for (const chain of result.debug.chains) for (let i = 1; i < chain.segments.length; i++) {
        assert.deepEqual(chain.segments[i - 1].b, chain.segments[i].a, `${context}: continuous shared geometry`);
    }
    const metric = measure(result, shape);
    if (bow) {
        assert(metric.maximumError <= 1.25, `${context}: curved-source error ${metric.maximumError}`);
        assert(metric.sag > 1.3, `${context}: retain the authored curved side, sag=${metric.sag}`);
    } else {
        assert(metric.coverage >= .99, `${context}: straight source coverage ${metric.coverage}`);
        assert(metric.maximumError < .1, `${context}: straight-source error ${metric.maximumError}`);
    }
    measurements.push({ rotation, bow, ...metric });
}
console.log(JSON.stringify({ test: 'independent antialiased straight supports', passed: true, cases: measurements.length, measurements }));
