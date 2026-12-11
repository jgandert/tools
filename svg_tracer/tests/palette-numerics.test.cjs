/* Numerical boundaries must not erase supported paints or change ownership. */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { createTracer } = require(path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js')));
const tracer = createTracer();
const hex = rgb => '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');

for (const width of [1, 2]) for (const noise of [0, Number.MIN_VALUE, 1e-200, 1e-170, 1e-162]) {
    const data = new Uint8Array(width * 4);
    for (let x = 0; x < width; x++) data.set([190, 42, 110, 255], x * 4);
    const result = tracer.trace({ width, height: 1, data }, { colors: 1, noise, minArea: 0 });
    assert.deepEqual(result.stats.palette, ['#be2a6e'], `width=${width}, noise=${noise}: finite filter weights`);
}

// Small within-bin differences must survive subtracting the common bright
// offset, independent of accumulation order or the detail-recovery heuristic.
for (const reflected of [false, true]) for (const preserveDetails of [false, true]) {
    const width = 4096, height = 32, data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const color = x === 24 && y === 27 ? [241, 240, 240] : y < 28 ? [240, 240, 240] : [38, 60, 90];
        const targetY = reflected ? height - 1 - y : y;
        data.set([...color, 255], (targetY * width + x) * 4);
    }
    const result = tracer.trace({ width, height, data }, { colors: 3, noise: 0, minArea: 0, preserveDetails, debug: true });
    const context = `reflected=${reflected}, details=${preserveDetails}`;
    assert.deepEqual(result.stats.palette.slice().sort(), ['#263c5a', '#f0f0f0', '#f1f0f0'], `${context}: all explicit paints`);
    const accent = (reflected ? height - 1 - 27 : 27) * width + 24;
    assert.equal(result.stats.palette[result.debug.labels[accent]], '#f1f0f0', `${context}: exact accent ownership`);
    assert.equal(result.stats.visibleRegions, 3, `${context}: accent remains a region`);
    assert.match(result.stats.validation, /^passed/);
}

// Nonzero local means still cancel if raw moments are subtracted. This valid
// large raster mixes millions of full/edge weights while keeping the edge
// count within the production budget, and the accent lies below the mean.
{
    const width = 2000, height = 1382, data = new Uint8Array(width * height * 4);
    const bright = new Uint8Array(width * 4), dark = new Uint8Array(width * 4);
    for (let x = 0; x < width; x++) {
        bright.set([246, 246, 246, 255], x * 4);
        dark.set([38, 60, 90, 255], x * 4);
    }
    for (let y = 0; y < height; y++) {
        const row = y < 1002 || y < 1380 && (y - 1002) % 6 >= 2 ? bright : dark;
        data.set(row, y * width * 4);
    }
    data[(1379 * width + 24) * 4] = 245;
    const result = tracer.trace({ width, height, data }, { colors: 3, noise: 0, minArea: 0, preserveDetails: false });
    assert.deepEqual(result.stats.palette.slice().sort(), ['#263c5a', '#f5f6f6', '#f6f6f6'], 'Nonzero local-mean accent survives full/edge weight accumulation');
    assert.match(result.svg, /fill="#f5f6f6"/, 'The large-raster accent is actually exported');
    assert.match(result.stats.validation, /^passed/);
}

// Inferred endpoint snapping must happen before choosing a palette owner.
// The same-bin pairs separately protect explicitly separated nearby paints.
for (const [first, second, modes] of [
    [[3, 3, 3], [16, 16, 16], [0, 2]],
    [[3, 3, 3], [8, 8, 8], [0, 2]],
    [[3, 3, 3], [7, 7, 7], [2]],
    [[252, 252, 252], [247, 247, 247], [2]],
]) for (const colors of modes) for (const transposed of [false, true]) {
    const width = 40, height = 40, data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const color = (transposed ? y : x) < 30 ? first : second;
        data.set([...color, 255], (y * width + x) * 4);
    }
    const result = tracer.trace({ width, height, data }, { colors, noise: 0, minArea: 0, debug: true });
    const endpoint = first[0] <= 3 ? '#000000' : '#ffffff';
    const context = `${hex(first)}/${hex(second)}, colors=${colors}, transposed=${transposed}`;
    assert.deepEqual(result.stats.palette.slice().sort(), [endpoint, hex(second)].sort(), `${context}: unique palette`);
    assert.equal(result.stats.visibleRegions, 2, `${context}: both supported paints survive`);
    assert.equal(result.stats.palette[result.debug.labels[5 * width + 5]], endpoint, `${context}: dominant paint`);
    const other = transposed ? 35 * width + 5 : 5 * width + 35;
    assert.equal(result.stats.palette[result.debug.labels[other]], hex(second), `${context}: distinct dark/light paint`);
}

// Verified source-triangle vertices are original RGB observations, not inferred
// endpoint colors, and retain their exact bytes even when near black.
const paints = [[3, 3, 3], [40, 200, 80], [220, 30, 40]];
const width = 30, height = 12, data = new Uint8Array(width * height * 4);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([...paints[Math.floor(x / 10)], 255], (y * width + x) * 4);
const result = tracer.trace({ width, height, data }, { colors: 3, noise: 0, minArea: 0, debug: true });
assert.deepEqual(result.stats.palette.slice().sort(), paints.map(hex).sort(), 'Exact coverage vertices are not normalized');
for (let color = 0; color < 3; color++) assert.equal(result.stats.palette[result.debug.labels[5 * width + color * 10 + 5]], hex(paints[color]));
console.log('PASS palette numerics: underflow, reflection-stable explicit accents, endpoint modes, exact source vertices');
