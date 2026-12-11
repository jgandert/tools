'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { createTracer } = require(path.resolve(process.env.TRACER_CORE || path.join(__dirname, '../tracer.js')));
const { measureExterior, stations } = require('./helpers/junction-source-placement.cjs');

const size = 84, grid = 64, pixelBudget = .25;
const paints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]];
const palette = ['#2574c9', '#4a91da', '#ffffff'];
const frame69 = { angle: 2.02, cx: 41.169999999999995, cy: 38.36258064516129 };
const parabola = u => .002 * u * u;
const crest = width => u => parabola(u) + (Math.abs(u) < width ? .24 * (1 + Math.cos(Math.PI * u / width)) : 0);
function shoulder(u) {
    const z = (u - 1.8) / 3.8;
    return .0015 * u * u + (Math.abs(z) < 1 ? .22 * 3 * z * (1 - z * z) ** 2 : 0);
}
// Independently supersampled input digests pin the source shared by the raster
// and the measurement. Output paths may change freely within the source budget.
const subjects = [
    { name: 'cosine crest 17', angle: .42, cx: 41.33, cy: 38.62064516129032, edge: crest(4.7),
        rgba: '862e844cdf6944de1ba0c6d40cf50d1032431e8da108f2fa19244b530214f240' },
    { name: 'cosine crest 69', ...frame69, edge: crest(3.3),
        rgba: 'e2ccc67bc70e7475511923fe659f05ca140181796e1eed4f96b2878502d833ef' },
    { name: 'gentle parabola 69', ...frame69, edge: parabola,
        rgba: 'b34536e2c9f75ad249b33bfeaef553543f6a83ece2eecba3e7a65c2ceb6b9396' },
    { name: 'shifted odd shoulder 43', angle: 1.36, cx: 40.27756097560975, cy: 39.11, edge: shoulder,
        rgba: '11239023fb3501a97e88b28b295dc446f88016bab7bf5f214ddac643f6540d38' },
];

function artwork({ angle, cx, cy, edge }) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const local = ([x, y]) => [cos * (x - cx) + sin * (y - cy), cos * (y - cy) - sin * (x - cx)];
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const counts = [0, 0, 0];
        for (let sy = 0; sy < grid; sy++) {
            const dy = y + (sy + .5) / grid - cy;
            for (let sx = 0; sx < grid; sx++) {
                const dx = x + (sx + .5) / grid - cx;
                const u = cos * dx + sin * dy, depth = cos * dy - sin * dx - edge(u);
                const paint = depth < 0 ? 0 : u >= .064 * depth * depth - .19 * depth ? 2 : 1;
                counts[paint]++;
            }
        }
        const offset = 4 * (y * size + x);
        for (let ch = 0; ch < 3; ch++) {
            data[offset + ch] = Math.round(counts.reduce((sum, n, k) => sum + n * paints[k][ch], 0) / (grid * grid));
        }
        data[offset + 3] = 255;
    }
    return { image: { width: size, height: size, data }, local };
}

const transforms = {
    original: p => p, flipX: ([x, y]) => [size - x, y],
    flipY: ([x, y]) => [x, size - y], transpose: ([x, y]) => [y, x],
};
function transformImage(image, map) {
    const data = new Uint8ClampedArray(image.data.length);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const [xx, yy] = map([x + .5, y + .5]), src = 4 * (size * y + x);
        data.set(image.data.subarray(src, src + 4), 4 * (size * Math.floor(yy) + Math.floor(xx)));
    }
    return { ...image, data };
}

function assertPlacement({ peak, peakAt, missing, multiple }, budget, label) {
    assert.equal(missing, 0, `${label} has ${missing} stations without a local exterior crossing`);
    assert.equal(multiple, 0, `${label} has ${multiple} stations with extra local crossings`);
    assert(peak < budget, `${label} has peak error ${peak} px at u=${peakAt} (limit ${budget} px)`);
}

function checkMeasurement() {
    const identity = p => p, horizontal = () => 0;
    const polygon = '<polygon fill="#ffffff" points="-8,-1 8,1 8,-5 -8,-5"/>';
    assertPlacement(measureExterior(polygon, identity, u => u / 8), 1e-9, 'inclined line');
    // Each half-ellipse has identical endpoint u. Its interior reaches |u|=9.
    const ellipse = '<path fill="#ffffff" d="M3 0A9 3 90 0 1 -3 0A9 3 90 0 1 3 0Z"/>';
    assertPlacement(measureExterior(ellipse, ([x, y]) => [y, -x], u => 3 * Math.sqrt(1 - (u / 9) ** 2)),
        1e-9, 'rotated elliptical arcs');

    // The two incident faces traverse one shared cubic in opposite directions.
    // Moving one control ordinate preserves the three-way node and simple tiling.
    // The cubic's x increases strictly and its control hull stays between the rims.
    const tiling = h => `<path fill="#ffffff" d="M-8.4 0C-5.6 ${h} -2.8 0 0 0L9 0L9 -4L-8.4 -4Z"/>
        <path fill="#2574c9" d="M0 0C-2.8 0 -5.6 ${h} -8.4 0L-8.4 4L0 4Z"/>
        <path fill="#4a91da" d="M0 0L9 0L9 4L0 4Z"/>`;
    assertPlacement(measureExterior(tiling(0), identity, horizontal), 1e-9, 'level shared curve');
    const bowed = tiling(1.125);
    const expected = u => {
        const t = (u + 8.4) / 8.4;
        return u < 0 ? 3 * 1.125 * t * (1 - t) ** 2 : 0;
    };
    assertPlacement(measureExterior(bowed, identity, expected), 1e-9, 'authored cubic');
    const perturbed = measureExterior(bowed, identity, horizontal);
    assert(Math.abs(perturbed.peak - .5) < 1e-9 && Math.abs(perturbed.peakAt + 5.6) < 1e-9);
    assert.throws(() => assertPlacement(perturbed, pixelBudget, 'bowed shared curve'), /peak error/);

    // Both ends of this extra cubic lie outside the window, but it doubles
    // back through every station and touches the last one at its maximum u.
    const fold = '<path fill="#ffffff" d="M-8 1C12 1 12 1.5 -8 1.5Z"/>';
    const extra = measureExterior(tiling(0) + fold, identity, horizontal);
    assert.equal(extra.multiple, stations, 'A fold cannot disappear between its endpoints');
    assert.equal(measureExterior(polygon, identity, () => 9).missing, stations, 'Missing crossings must fail');
    return perturbed;
}

const bowedControl = checkMeasurement();
const tracer = createTracer(), records = [];
for (const subject of subjects) {
    const { image, local } = artwork(subject);
    assert.equal(createHash('sha256').update(image.data).digest('hex'), subject.rgba, subject.name);
    for (const [transform, map] of Object.entries(transforms)) {
        const input = transformImage(image, map);
        for (const colors of [0, 3]) {
            const { stats, svg } = tracer.trace(input, { colors, noise: 0, minArea: 0 });
            const label = `${subject.name}, ${transform}, ${colors || 'Auto'}`;
            assert.deepEqual(stats.palette.slice().sort(), palette, label);
            const fills = [...new Set([...svg.matchAll(/\bfill="(#[0-9a-f]+)"/g)].map(match => match[1]))];
            assert.deepEqual(fills.sort(), palette, label);
            assert.equal(stats.regions, 3, label);
            assert.equal(stats.visibleRegions, 3, label);
            assert.match(stats.validation, /^passed\b/, label);
            for (const key of ['repairPasses', 'repairedChains', 'fallbackChains', 'sampleFallbackChains']) {
                assert.equal(stats[key], 0, `${label} ${key}`);
            }
            assert.equal(stats.globalExactFallback, false, label);
            // These four isometries are self-inverse in pixel-boundary coordinates.
            const measured = measureExterior(svg, p => local(map(p)), subject.edge);
            records.push({ label, ...measured });
        }
    }
}
assert.equal(records.length, 32, 'Four authored junctions in four orientations and two palette modes');
console.log(JSON.stringify({ test: 'junction source placement', grid, stations, pixelBudget, bowedControl, cases: records.length, records }));
for (const measurement of records) assertPlacement(measurement, pixelBudget, measurement.label);
