'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const corePath = path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'));
const source = fs.readFileSync(corePath, 'utf8');
const exposed = source.replace('return {trace};', 'return {trace,prepare,quantize,components,graphOf,sampleBoundaries};');
assert.notEqual(exposed, source);
const core = new Function(`${exposed}\nreturn createTracer();`)();
function raster(width, height, paintAt) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([...paintAt(x, y), 255], 4 * (y * width + x));
    return { width, height, data };
}
function transpose(image) {
    return raster(image.height, image.width, (x, y) => Array.from(image.data.subarray(4 * (x * image.width + y), 4 * (x * image.width + y) + 3)));
}
function sample(image, changeMixtures = () => {}) {
    const { width, height, data } = image;
    const { rgb, alpha, opaque } = core.prepare(data, width, height, 0);
    const decoded = core.quantize(rgb, opaque, width, height, 3, 0, true, alpha, null);
    changeMixtures(decoded);
    const { ids, list: faces } = core.components(decoded.labels, width, height);
    const graph = core.graphOf(ids, width, height, faces);
    graph.noise = 0; graph.preserveDetails = true; graph.smoothJunctions = true;
    core.sampleBoundaries(graph, decoded.sourceCoverageVerified ? data : rgb, faces, decoded.palette,
        alpha, decoded.mixtures, data, ids, decoded.sourceCoverageVerified ? 4 : 3);
    return { graph, faces, ...decoded };
}
function crossing(graph, y) {
    const points = graph.chains.flatMap(chain => chain.samples);
    const point = points.find(p => Math.abs(p.y - y) < 1e-8 && p.x > 23 && p.x < 24);
    assert(point, `Shared crossing at y=${y}`);
    return point;
}

// Filtering must not invent coverage around independently verified, entirely
// binary source rectangles. The original three source colors remain exact.
const binary = raster(48, 28, (x, y) => y >= 7 && y < 17 && x >= 7 && x < 18 ? [120, 100, 100] :
    y >= 7 && y < 17 && x >= 28 && x < 39 ? [100, 130, 100] : [100, 100, 100]);
for (const image of [binary, transpose(binary)]) for (const noise of [0, 10, 40]) {
    const result = core.trace(image, { colors: 3, noise, minArea: 0, debug: true });
    assert.equal(result.stats.elements.rect, 2, `Both source rectangles survive noise=${noise}`);
    assert.equal(result.stats.elements.arcs, 0);
    assert.equal(result.stats.elements.cubics, 0);
    for (const chain of result.debug.chains) assert.deepEqual(chain.samples, chain.raw, 'Binary source has no subpixel contour evidence');
}

// A zero-residual black/cyan record says nothing about the confidence of a
// black/white projection. Deleting that irrelevant record must change nothing.
const cyan = [0, 255, 255];
const mixedEdge = (thirdOnRight, rgb) => raster(48, 40, (x, y) => {
    if (y >= 11 && y < 29 && x >= (thirdOnRight ? 28 : 14) && x < (thirdOnRight ? 34 : 20)) return cyan;
    if (x === 23 && y >= 12 && y < 28) return rgb;
    return x < 24 ? [0, 0, 0] : [255, 255, 255];
});
const irrelevant = mixedEdge(false, [0, 115, 115]), pixel = 20 * 48 + 23;
const retained = sample(irrelevant, decoded => {
    const record = decoded.mixtures.get(pixel);
    assert(record && record.residual < 1e-8);
    assert.deepEqual(record.paints.map(paint => decoded.palette[paint.color].hex).sort(), ['#000000', '#00ffff']);
});
const removed = sample(irrelevant, decoded => decoded.mixtures.delete(pixel));
assert.deepEqual(crossing(retained.graph, 20.5), crossing(removed.graph, 20.5));
assert(Math.abs(crossing(retained.graph, 20.5).x - 23.78505) < .00002);

// A compatible third contribution still belongs on the side containing its
// supporting component. Moving that component must move the inferred crossing.
const left = sample(mixedEdge(false, [64, 115, 115]));
const right = sample(mixedEdge(true, [64, 115, 115]));
assert.equal(left.mixtures.get(pixel).paints.length, 3);
assert.equal(right.mixtures.get(pixel).paints.length, 3);
assert(Math.abs(crossing(left.graph, 20.5).x - 23.74902) < .00002);
assert(Math.abs(crossing(right.graph, 20.5).x - 23.54903) < .00002);

// A narrow dominant green paint has no nearly pure seed near its mixed column.
// It may reference its own pixel, while the other paints still require seeds.
const narrow = raster(64, 48, (x, y) => {
    if (x >= 5 && x < 12 && y >= 5 && y < 12) return [0, 200, 0];
    if (x === 32) return [50, 110, 0];
    return x < 32 ? [0, 0, 0] : [200, 0, 0];
});
const decoded = sample(narrow), narrowPixel = 25 * 64 + 32;
const fit = decoded.mixtures.get(narrowPixel);
assert(fit && fit.paints.length === 3, 'Keep verified three-paint coverage without a nearby pure owner');
const owner = fit.paints.find(paint => paint.color === decoded.labels[narrowPixel]);
assert.equal(owner.seed, narrowPixel);
for (const paint of fit.paints) {
    assert.equal(decoded.labels[paint.seed], paint.color);
    if (paint !== owner) assert.notEqual(paint.seed, narrowPixel);
}
const publicNarrow = core.trace(narrow, { colors: 3, noise: 0, minArea: 0, tolerance: .15, debug: true });
const crossings = publicNarrow.debug.chains.flatMap(chain => chain.samples)
    .filter(p => Math.abs(p.y - 25.5) < 1e-8 && p.x > 32 && p.x < 33).map(p => p.x).sort((a, b) => a - b);
assert.equal(crossings.length, 2);
assert(Math.abs(crossings[0] - 32.2) < .00002);
assert(Math.abs(crossings[1] - 32.75) < .00002);
assert.match(publicNarrow.stats.validation, /^passed/);
console.log('PASS verified source rectangles, paired coverage confidence, third-paint sides and narrow owner seeds');
