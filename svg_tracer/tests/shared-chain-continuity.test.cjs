'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

// Original 16-by-16 square-pixel coverage of a three-pixel band. Its shallow
// changes in slope produce adjacent straight supports with almost equal
// tangents. A separate one-pixel hole makes both adjacent paint faces paths.
function artwork() {
    const width = 1000, height = 40, grid = 16;
    const data = new Uint8ClampedArray(width * height * 4);
    const blue = [37, 116, 201];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let mass = 0;
        for (let sy = 0; sy < grid; sy++) for (let sx = 0; sx < grid; sx++) {
            const px = x + (sx + .5) / grid, py = y + (sy + .5) / grid;
            const top = edge(px);
            const hole = px >= 700 && px < 701 && py >= 12 && py < 13;
            if (px >= 20 && px <= 980 && py >= top && py < top + 3 && !hole) mass++;
        }
        const at = 4 * (y * width + x);
        for (let channel = 0; channel < 3; channel++) {
            data[at + channel] = Math.round(255 + (blue[channel] - 255) * mass / (grid * grid));
        }
        data[at + 3] = 255;
    }
    return { width, height, data };
}

function edge(x) {
    return 10.17 + .004 * Math.max(0, Math.min(300, x - 350));
}

const source = artwork();
const transforms = [
    { name: 'original', forward: p => p, inverse: p => p, width: source.width, height: source.height },
    { name: 'horizontal flip', forward: p => ({ x: source.width - p.x, y: p.y }),
        inverse: p => ({ x: source.width - p.x, y: p.y }), width: source.width, height: source.height },
    { name: 'vertical flip', forward: p => ({ x: p.x, y: source.height - p.y }),
        inverse: p => ({ x: p.x, y: source.height - p.y }), width: source.width, height: source.height },
    { name: 'transpose', forward: p => ({ x: p.y, y: p.x }),
        inverse: p => ({ x: p.y, y: p.x }), width: source.height, height: source.width },
];

function transformedImage(transform) {
    const data = new Uint8ClampedArray(source.data.length);
    for (let y = 0; y < source.height; y++) for (let x = 0; x < source.width; x++) {
        const q = transform.forward({ x: x + .5, y: y + .5 });
        const at = 4 * (Math.floor(q.y) * transform.width + Math.floor(q.x));
        data.set(source.data.subarray(4 * (y * source.width + x), 4 * (y * source.width + x + 1)), at);
    }
    return { width: transform.width, height: transform.height, data };
}

// Parse the actual path commands, including their implicit current points.
// Comparing these commands in both directions catches serialization differences
// that a debug polyline assembled from only segment endpoints can conceal.
function pathRings(svg) {
    const rings = [];
    for (const match of svg.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)) {
        let current = null, start = null, segments = [];
        for (const command of match[1].matchAll(/([MLCAZ])([^MLCAZ]*)/g)) {
            const type = command[1];
            const numbers = command[2].trim() ? command[2].trim().split(/[\s,]+/).map(Number) : [];
            assert(numbers.every(Number.isFinite), 'Finite serialized path coordinates');
            if (type === 'M') {
                assert.equal(numbers.length, 2);
                current = { x: numbers[0], y: numbers[1] }; start = current; segments = [];
            } else if (type === 'Z') {
                assert.deepEqual(current, start, 'The closing path endpoint is explicit and shared');
                rings.push(segments);
            } else {
                const count = type === 'L' ? 2 : type === 'C' ? 6 : 7;
                assert.equal(numbers.length, count);
                const end = { x: numbers.at(-2), y: numbers.at(-1) };
                segments.push({ type, a: current, b: end, values: numbers });
                current = end;
            }
        }
    }
    return rings;
}

function segmentKey(segment) {
    const { type, a, b, values } = segment;
    const start = [a.x, a.y], end = [b.x, b.y];
    let forward, reverse;
    if (type === 'L') {
        forward = [type, ...start, ...end]; reverse = [type, ...end, ...start];
    } else if (type === 'C') {
        forward = [type, ...start, ...values];
        reverse = [type, ...end, ...values.slice(2, 4), ...values.slice(0, 2), ...start];
    } else {
        forward = [type, ...start, ...values];
        reverse = [type, ...end, ...values.slice(0, 4), 1 - values[4], ...start];
    }
    return [JSON.stringify(forward), JSON.stringify(reverse)].sort()[0];
}

function isOuterBand(points) {
    const xs = points.map(p => p.x), ys = points.map(p => p.y);
    return Math.max(...xs) - Math.min(...xs) > 900 && Math.min(...ys) > 9 && Math.max(...ys) < 16;
}

const measurements = [];
for (const transform of transforms) {
    const image = transformedImage(transform);
    const result = createTracer().trace(image, { colors: 2, noise: 0, minArea: 0, debug: true });
    const context = transform.name;
    assert.deepEqual(result.stats.palette.slice().sort(), ['#2574c9', '#ffffff'], context);
    assert.equal(result.stats.regions, 3, context);
    assert.equal(result.stats.fallbackChains, 0, context);
    assert.equal(result.stats.sampleFallbackChains, 0, context);
    assert.match(result.stats.validation, /^passed/, context);
    assert(result.stats.elements.path >= 2, `${context}: both painted sides use paths`);

    for (const chain of result.debug.chains) {
        for (let i = 1; i < chain.segments.length; i++) {
            assert.deepEqual(chain.segments[i - 1].b, chain.segments[i].a,
                `${context}: chain ${chain.id}, join ${i} must have one exact endpoint`);
        }
    }

    const rings = pathRings(result.svg).filter(segments =>
        isOuterBand(segments.flatMap(segment => [segment.a, segment.b]).map(transform.inverse)));
    assert.equal(rings.length, 2, `${context}: two serialized copies of the band contour`);
    assert.deepEqual(rings[0].map(segmentKey).sort(), rings[1].map(segmentKey).sort(),
        `${context}: forward and reversed serialized boundaries must describe the same geometry`);

    const componentAt = basePoint => {
        const p = transform.forward(basePoint);
        return result.debug.componentIds[Math.floor(p.y) * image.width + Math.floor(p.x)];
    };
    const hole = componentAt({ x: 700.5, y: 12.5 });
    const background = componentAt({ x: 5.5, y: 5.5 });
    assert.notEqual(hole, background, `${context}: preserve the enclosed one-pixel hole`);
    assert.equal(result.stats.palette[result.debug.faces[hole].color], '#ffffff', context);

    const outer = result.debug.chains.map(chain => chain.flat.map(transform.inverse)).find(isOuterBand);
    assert(outer, `${context}: find the outer band contour`);
    let widthError = 0, sourceError = 0;
    for (const x of [60, 200, 340, 360, 500, 640, 660, 800, 940]) {
        const hits = [];
        for (let i = 1; i < outer.length; i++) {
            const a = outer[i - 1], b = outer[i], dx = b.x - a.x;
            if (Math.abs(dx) < 1e-10) continue;
            const t = (x - a.x) / dx;
            if (t < 0 || t >= 1) continue;
            hits.push(a.y + t * (b.y - a.y));
        }
        hits.sort((a, b) => a - b);
        assert.equal(hits.length, 2, `${context}: both boundaries at source x=${x}`);
        widthError = Math.max(widthError, Math.abs(hits[1] - hits[0] - 3));
        sourceError = Math.max(sourceError, Math.abs(hits[0] - edge(x)), Math.abs(hits[1] - edge(x) - 3));
    }
    assert(widthError < .35, `${context}: sampled band width error ${widthError}`);
    assert(sourceError < .3, `${context}: sampled source offset ${sourceError}`);
    measurements.push({ transform: context, widthError, sourceError });
}
console.log(JSON.stringify({ test: 'shared chain continuity and serialization', passed: true, cases: transforms.length, measurements }));
