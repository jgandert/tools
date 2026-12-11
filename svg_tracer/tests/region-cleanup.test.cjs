'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const corePath = path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'));
const source = fs.readFileSync(corePath, 'utf8');
const instrumented = source
    .replace('function createTracer() {', 'function createTracer() { const auditCounts={floods:0};')
    .replace('function components(labels,w,h,limit=Infinity) {', 'function components(labels,w,h,limit=Infinity) { auditCounts.floods++;')
    .replace('return {trace};', 'return {trace,components,removeSpeckles,graphOf,lab,auditCounts};');
assert.notEqual(instrumented, source);
let mapWrites = 0, mapReads = 0;
class CountingMap extends Map {
    get(key) { mapReads++; return super.get(key); }
    set(key, value) { mapWrites++; return super.set(key, value); }
}
const core = new Function('Map', `${instrumented}\nreturn createTracer();`)(CountingMap);
const palette = [[0, 0, 0], [255, 255, 255]].map(rgb => ({ rgb, lab: core.lab(...rgb) }));
function image(labels, width, height) {
    const data = new Uint8Array(width * height * 4);
    for (let p = 0; p < labels.length; p++) if (labels[p] >= 0) {
        data.set([...palette[labels[p]].rgb, 255], p * 4);
    }
    return { width, height, data };
}
function checkPartition(partition, labels, width, height) {
    if (!partition) return;
    const fresh = core.components(labels, width, height);
    assert.deepEqual(partition, fresh, 'A returned partition describes the current ownership');
}

// Each suffix points to the previous component. Terminal resolution must
// visit each link once, and pixels already wearing that paint do not count.
for (const length of [5, 6, 2048]) {
    const labels = Int16Array.from({ length }, (_, i) => i % 2);
    const initial = labels.slice(), before = mapReads;
    const result = core.removeSpeckles(labels, length, 1, 2, palette, false, new Map());
    assert(labels.every(color => color === 0));
    assert.equal(result.removed, initial.filter(color => color === 1).length);
    assert(mapReads - before > 0 && mapReads - before <= 16 * length, 'Cleanup map reads are linear in the component count');
    checkPartition(result.partition, labels, length, 1);
}
const small = Int16Array.from([0, 1, 0, 1, 0]);
const publicResult = core.trace(image(small, 5, 1), { colors: 2, noise: 0, minArea: 2, debug: true });
assert.equal(publicResult.stats.removedPixels, 2);
assert.deepEqual(publicResult.debug.labels, [0, 0, 0, 0, 0]);

// A stationary transparent recipient has no replacement edge and cannot
// create a cycle. Its scan order must not determine whether cleanup works.
for (const labels of [Int16Array.from([0, -1]), Int16Array.from([-1, 0])]) {
    for (const [width, height] of [[2, 1], [1, 2]]) {
        const input = image(labels, width, height);
        const result = core.trace(input, { colors: 1, noise: 0, minArea: 2, debug: true });
        assert.deepEqual(result.debug.labels, [-1, -1]);
        assert.equal(result.stats.removedPixels, 1);
        assert.equal(result.stats.visibleRegions, 0);
        const disabled = core.trace(input, { colors: 1, noise: 0, minArea: 0 });
        assert.equal(disabled.stats.visibleRegions, 1);
        assert.equal(disabled.stats.removedPixels, 0);
    }
}

// A protected four-pixel run is the stationary anchor for its paint even
// when an equally large movable component of that paint was scanned first.
{
    const width = 10, height = 8, data = new Uint8Array(width * height * 4);
    const put = (x, y, rgb) => data.set([...rgb, 255], 4 * (y * width + x));
    for (let y = 2; y < 4; y++) for (let x = 2; x < 4; x++) put(x, y, [74, 145, 218]);
    for (let x = 4; x < 8; x++) put(x, 4, [74, 145, 218]);
    for (let y = 2; y < 4; y++) for (let x = 4; x < 6; x++) put(x, y, [37, 116, 201]);
    const result = core.trace({ width, height, data }, { colors: 2, noise: 0, minArea: 5, preserveDetails: true, debug: true });
    assert.equal(result.stats.palette[result.debug.labels[2 * width + 4]], '#4a91da');
}

// Cleanup has a bounded pass budget, even when each pass exposes one more
// eligible run. The final partition must be rebuilt after the last change.
const chain = Int16Array.from([-1, -1, -1, ...Array.from({ length: 8 }, () => [0, 0, -1]).flat()]);
const bounded = core.trace(image(chain, chain.length, 1), { colors: 1, noise: 0, minArea: 3, preserveDetails: false, debug: true });
assert.equal(bounded.stats.removedPixels, 6);
assert.equal(bounded.stats.visibleRegions, 5);
assert.equal(bounded.stats.regions, 11);
assert.equal(new Set(bounded.debug.componentIds).size, 11);

// An unchanged partition flows through Auto, cleanup and the final guard.
for (const colors of [0, 2]) {
    const labels = Int16Array.from({ length: 128 * 128 }, (_, p) => p % 128 < 64 ? 0 : 1);
    const before = core.auditCounts.floods;
    const result = core.trace(image(labels, 128, 128), { colors });
    assert.equal(core.auditCounts.floods - before, 1);
    assert.equal(result.stats.regions, 2);
    assert.equal(result.stats.removedPixels, 0);
}

// Counting can continue past the final descriptor cap without truncating
// the reported region total or allocating one object for every rejected face.
const width = 400, height = 320;
const checker = Int16Array.from({ length: width * height }, (_, p) => (p % width + Math.floor(p / width)) % 2);
const capped = core.components(checker, width, height, 20000);
assert.equal(capped.count, width * height);
assert.equal(capped.list.length, 20000);
assert(capped.ids.every((id, p) => id === p));
assert.throws(() => core.trace(image(checker, width, height), { colors: 2, noise: 0, minArea: 0 }),
    /More than 20,000 regions \(128,000 detected\)/);

// This graph has few components but exceeds the independent edge budget.
// Rejection must happen before retaining any lattice node in a Map.
const stripeWidth = 501, stripeHeight = 900;
const stripeIds = Int32Array.from({ length: stripeWidth * stripeHeight }, (_, p) => p % stripeWidth);
mapWrites = 0;
assert.throws(() => core.graphOf(stripeIds, stripeWidth, stripeHeight, []), /Too many boundaries/);
assert.equal(mapWrites, 0, 'Rejected geometry is counted before allocating its graph');
console.log('PASS linear cleanup, stationary recipients, partition reuse and bounded capacity allocation');
