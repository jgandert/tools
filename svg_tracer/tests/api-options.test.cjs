/* Public options are normalized once, before any tracing work begins. */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { createTracer } = require(path.resolve(process.argv[2] || path.join(__dirname, '..', 'tracer.js')));
const tracer = createTracer();
const image = { width: 2, height: 1, data: new Uint8Array([18, 96, 120, 255, 18, 96, 120, 255]) };
const defaults = { colors: 1, tolerance: 1.25, noise: 0, minArea: 0 };
const withoutTime = ({ ms, ...stats }) => stats;
for (const key of Object.keys(defaults)) {
    let conversions = 0;
    const value = { valueOf() { return ++conversions === 1 ? defaults[key] : NaN; } };
    const actual = tracer.trace(image, { ...defaults, [key]: value });
    const expected = tracer.trace(image, defaults);
    assert.equal(conversions, 1, `${key}: converted once`);
    assert.equal(actual.svg, expected.svg, `${key}: tracing uses the checked primitive`);
    assert.deepEqual(withoutTime(actual.stats), withoutTime(expected.stats), `${key}: finite, unchanged statistics`);
    let stages = 0;
    assert.throws(() => tracer.trace(image, { ...defaults, [key]: { valueOf: () => NaN } }, () => stages++), /Invalid/);
    assert.equal(stages, 0, `${key}: invalid conversion rejects before processing`);
}

const width = 48, height = 40, data = new Uint8Array(width * height * 4);
for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    data.set(y === 12 && x >= 8 && x < 28 ? [220, 32, 20, 255] : [240, 240, 240, 255], (y * width + x) * 4);
}
const thinImage = { width, height, data }, options = { noise: 0, minArea: 30, debug: true };
const protectedTrace = tracer.trace(thinImage, options);
assert.equal(protectedTrace.stats.visibleRegions, 2, 'The independently authored thin mark survives');
assert.equal(protectedTrace.stats.removedPixels, 0);
for (const preserveDetails of [undefined, true]) {
    const actual = tracer.trace(thinImage, { ...options, preserveDetails });
    assert.equal(actual.svg, protectedTrace.svg, `${preserveDetails}: consistent detail protection`);
    assert.deepEqual(actual.debug, protectedTrace.debug);
    assert.deepEqual(withoutTime(actual.stats), withoutTime(protectedTrace.stats));
}
for (const preserveDetails of [false, null]) {
    const actual = tracer.trace(thinImage, { ...options, preserveDetails });
    assert.equal(actual.stats.visibleRegions, 1, `${preserveDetails}: explicit falsy protection remains disabled`);
}
console.log('PASS option normalization: one numeric conversion and consistent detail protection');
