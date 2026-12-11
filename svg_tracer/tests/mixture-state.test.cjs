'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const corePath = path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'));
const { trace } = require(corePath).createTracer();
const source = fs.readFileSync(corePath, 'utf8');
const exposed = source.replace('return {trace};', 'return {prepare,lab,cd,resolveMixtures,foldSourceAliases};');
assert(exposed !== source, 'Expose the production decoder stages for coverage and seed assertions');
const { prepare, lab, cd, resolveMixtures, foldSourceAliases } = new Function(`${exposed}\nreturn createTracer();`)();

function raster(width, height, paintAt) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        data.set([...paintAt(x, y), 255], 4 * (y * width + x));
    }
    return { width, height, data };
}

function nearestLabels(rgb, opaque, paints) {
    const colors = paints.map(paint => lab(...paint));
    return Int16Array.from(opaque, (visible, p) => {
        if (!visible) return -1;
        const sample = lab(...rgb.subarray(3 * p, 3 * p + 3));
        const distances = colors.map(color => cd(sample, color));
        return distances.indexOf(Math.min(...distances));
    });
}

function assertSeedOwners(mixtures, labels) {
    for (const [p, mixture] of mixtures) for (const paint of mixture.paints) {
        assert.equal(labels[paint.seed], paint.color, `Mixture at ${p} refers to a seed that owns its paint`);
    }
}

// Folding paint 2 into 0 makes pixel 2 the nearer seed of their combined paint.
{
    const palette = [[0, 0, 0], [200, 200, 200], [20, 20, 0], [0, 180, 90]].map(rgb => ({ rgb }));
    const rgb = Uint8Array.from([
        ...palette.slice(0, 3).map(paint => paint.rgb), [86, 86, 80], [105, 105, 100],
        [155, 155, 150], [11, 11, 0], [0, 0, 0], palette[3].rgb, [36, 54, 45],
    ].flat());
    const labels = Int16Array.from([0, 1, 2, 1, 1, 1, 2, -1, 3, 0]);
    const seeds = [0, 1, 2, 8];
    const fit = weights => ({
        paints: weights.map((weight, color) => ({ color, weight, seed: seeds[color] })).filter(item => item.weight > 0),
        residual: 0,
    });
    // The usual barycentric complement can give a sum one ulp above 1.
    const unaffected = fit([1 - .18 - .1, .18, 0, .1]);
    const correction = { relabeledPixels: 0, mixtures: new Map([
        [3, fit([.3, .4, .3])], [4, fit([.25, .5, .25])],
        [5, fit([0, .75, .25])], [6, fit([.45, 0, .55])], [9, unaffected],
    ]) };
    const result = foldSourceAliases(rgb, labels, palette, correction, [{ index: 2, target: 0 }], labels.length);
    assert.deepEqual(result, { palette: [palette[0], palette[1], palette[3]], removed: 1 });
    assert.equal(labels[3], 0, 'Combined coverage wins over the previous plurality');
    assert.equal(labels[4], 1, 'An exact tie keeps the previous owner');
    assert.deepEqual(correction.mixtures.get(3), {
        paints: [{ color: 0, weight: .6, seed: 2 }, { color: 1, weight: .4, seed: 1 }], residual: 72,
    });
    assert.equal(correction.mixtures.get(5).residual, 50, 'A replaced endpoint changes the fit even without coalescence');
    assert.equal(labels[6], 0);
    assert(!correction.mixtures.has(6), 'A pair folded to one paint needs no mixture');
    assert.equal(labels[7], -1, 'Transparency survives palette compaction');
    assert.deepEqual(correction.mixtures.get(9).paints.map(item => [item.color, item.weight]),
        [[0, 1 - .18 - .1], [1, .18], [2, .1]], 'Unaffected weights survive reindexing at full precision');
    assert.equal(correction.relabeledPixels, 0, 'Palette folding is outside the decoder reassignment count');
    assertSeedOwners(correction.mixtures, labels);
}

// The two plateaus are local endpoints of global black and white paints. Their
// midpoint fits exactly. Removing an unused red shade shifts both paint IDs.
{
    const { width, height, data } = raster(29, 15, x =>
        x < 14 ? [100, 94, 82] : x === 14 ? [168, 162, 150] : [236, 230, 218]);
    for (let y = 0; y < height; y++) for (const [x, alpha] of [[0, 0], [1, 127], [2, 128]]) {
        data[4 * (y * width + x) + 3] = alpha;
    }
    const { rgb, opaque } = prepare(data, width, height, 0);
    const paints = [[255, 0, 0], [245, 0, 0], [0, 0, 0], [255, 255, 255]];
    const palette = paints.map(rgb => ({ rgb }));
    const initial = nearestLabels(rgb, opaque, paints), labels = initial.slice();
    const correction = resolveMixtures(rgb, opaque, labels, palette, width, height, 0);
    const changed = labels.reduce((sum, label, p) => sum + (label !== initial[p]), 0);
    assert(changed > 0, 'Local seeds correct perceptual owners');
    assert.equal(correction.relabeledPixels, changed, 'Surviving seed corrections count once');
    const p = 7 * width + 14;
    const original = correction.mixtures.get(p);
    assert.deepEqual(original.paints.map(item => [item.color, item.weight]), [[2, .5], [3, .5]]);
    assert.equal(original.residual, 0);
    const expected = original.paints.map(item => ({ ...item, color: item.color - 1 }));
    foldSourceAliases(rgb, labels, palette, correction, [{ index: 1, target: 0 }], width);
    assert.deepEqual(correction.mixtures.get(p), { paints: expected, residual: 0 },
        'An unrelated alias preserves the calibrated residual, weights and seeds through reindexing');
    for (let i = 0; i < labels.length; i++) assert.equal(labels[i] >= 0, Boolean(opaque[i]), `Alpha ownership at ${i}`);
    assertSeedOwners(correction.mixtures, labels);
}

function checkRelabels(image, options, expectedChanges) {
    const { stats, debug } = trace(image, { ...options, minArea: 0, debug: true });
    const { rgb, opaque } = prepare(image.data, image.width, image.height, options.noise);
    const paints = stats.palette.map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
    const initial = nearestLabels(rgb, opaque, paints);
    const changes = debug.labels.reduce((sum, label, p) => sum + (label !== initial[p]), 0);
    const context = `colors=${options.colors}, noise=${options.noise}`;
    assert.equal(changes, expectedChanges, `${context}: final decoder owners`);
    assert.equal(stats.relabeledPixels, changes, `${context}: count only committed decoder changes`);
    assert.match(stats.validation, /^passed/);
}

// The boundary column initially prefers one remote paint in Oklab and another
// in RGB. Decoding gives it to the neighboring yellow region.
const fourPaints = raster(96, 64, (x, y) => {
    if (x >= 8 && x < 26 && y >= 8 && y < 26) return [200, 212, 0];
    if (x >= 67 && x < 85 && y >= 36 && y < 54) return [200, 200, 65];
    if (x === 48) return [200, 200, 0];
    return x < 48 ? [85, 85, 0] : [255, 255, 0];
});
for (const noise of [0, 3, 7, 10]) checkRelabels(fourPaints, { colors: 4, noise }, 64);

// Here the demoted seed returns to its initial perceptual owner.
const threePaints = raster(64, 48, (x, y) => {
    if (x >= 5 && x <= 19 && y >= 10 && y <= 27) return [48, 157, 220];
    if (x === 31 && y >= 8 && y <= 39) return [48, 166, 224];
    return x < 32 ? [251, 137, 217] : [0, 173, 226];
});
checkRelabels(threePaints, { colors: 3, noise: 0, preserveDetails: false }, 0);

async function checkPublicFold() {
    const { resampledSlit } = await import('./campaign-paints.js');
    const image = resampledSlit();
    const patch = (x0, x1, y0, y1, rgb) => {
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            image.data.set(rgb, 4 * (y * image.width + x));
        }
    };
    patch(63, 77, 15, 29, [5, 240, 5]);
    patch(66, 68, 18, 26, [253, 252, 246]);
    patch(72, 73, 18, 26, [228, 230, 228]);
    patch(70, 70, 22, 22, [143, 240, 141]);
    const { stats, debug } = trace(image, { colors: 0, noise: 40, minArea: 0, debug: true });
    assert.equal(stats.palette[debug.labels[22 * image.width + 70]], '#fdfcf6', 'Folded background outweighs green at the mixed pixel');
    assert.equal(stats.palette[debug.labels[22 * image.width + 64]], '#05f005', 'Green still owns its interior');
    assert.match(stats.validation, /^passed/);
}
checkPublicFold().then(() => console.log('PASS mixture ownership, calibrated residuals, seed validity and reassignment counts'))
    .catch(error => { console.error(error); process.exitCode = 1; });
