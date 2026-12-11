#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decodePNG } = require('./helpers/png.cjs');
const { createSharpGeometricMetrics, cases, assertTopology, assertCurvedExterior,
    assertSmoothExterior, assertStraightSourceSides, assertAutoPaints } = require('./helpers/sharp-geometric.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Verify both records before tracing. Metadata records provenance; it does not
// authenticate an arbitrary manifest as a trustworthy browser capture.
function loadCapture(directory) {
    const root = fs.realpathSync(directory);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.schemaVersion, 1, 'Use the current capture-sharp-raster.mjs manifest schema');
    assert.equal(manifest.source, 'sharp_geometric_test.png', 'Complete supplied source filename');
    const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'sharp_geometric_test.png'));
    assert.equal(manifest.sourceSHA256, hash(source), 'Source PNG SHA-256');
    // This is the trusted bundled PNG, already matched byte-for-byte above;
    // only its IHDR dimensions are needed, not a second 25 MB RGBA image.
    const original = { width: source.readUInt32BE(16), height: source.readUInt32BE(20) };
    assert.equal(manifest.sourceWidth, original.width, 'Original source width');
    assert.equal(manifest.sourceHeight, original.height, 'Original source height');
    assert.equal(manifest.browserName, 'chromium', 'Recorded browser must be Chromium');
    assert.match(manifest.chromium, /^\d+\.\d+\.\d+\.\d+$/, 'Recorded Chromium version');
    assert.match(manifest.userAgent, /(?:HeadlessChrome|Chrome)\/\d+\./, 'Recorded Chromium user agent');
    assert(typeof manifest.platform === 'string' && manifest.platform.trim(), 'Recorded platform');
    assert(typeof manifest.architecture === 'string' && manifest.architecture.trim(), 'Recorded architecture');
    assert.equal(manifest.captureMethod, 'canvas.drawImage', 'Adapter canvas resizing');
    assert.equal(manifest.completeImage, true, 'Complete, uncropped source');
    assert.equal(manifest.imageSmoothingEnabled, true, 'Canvas smoothing');
    assert.equal(manifest.imageSmoothingQuality, 'high', 'Canvas smoothing quality');
    assert(Array.isArray(manifest.records) && manifest.records.length === 2, 'Exactly two working raster records');
    assert.deepEqual(manifest.records.map(record => record.width).sort((a, b) => a - b), [1024, 2000], 'Both working dimensions exactly once');
    const images = new Map();
    for (const record of manifest.records) {
        assert.equal(record.height, record.width, 'Square full-image working dimensions');
        assert.match(record.pngSHA256, /^[0-9a-f]{64}$/, 'Lowercase hexadecimal PNG SHA-256');
        const stem = `sharp-${record.width}-chromium`;
        assert(record.filename === `${stem}.png` || record.filename === `${stem}-${record.pngSHA256}.png`,
            'Capture filename must match its width and PNG digest');
        const filename = fs.realpathSync(path.join(root, record.filename));
        assert.equal(path.dirname(filename), root, 'Raster file must remain in its capture directory');
        const bytes = fs.readFileSync(filename);
        assert.equal(record.pngSHA256, hash(bytes), `PNG SHA-256: ${record.filename}`);
        const image = decodePNG(bytes, record);
        assert.equal(record.rgbaSHA256, hash(image.data), `Decoded RGBA SHA-256: ${record.filename}`);
        images.set(record.width, image);
    }
    return { manifest, images };
}

function main(argv) {
    if (argv.length !== 1) throw Error('Usage: node tests/verify-sharp-raster.cjs <capture-directory>');
    const { manifest, images } = loadCapture(path.resolve(argv[0]));
    const corePath = require.resolve(process.env.TRACER_CORE || '../tracer.js');
    const { createTracer } = require(corePath), metrics = createSharpGeometricMetrics(), records = [];
    for (const config of cases) {
        const image = images.get(config.size);
        let metric;
        try {
            const result = createTracer().trace(image, { ...config.options, debug: true });
            metric = metrics.measure(result, config.size);
            metric.sides = metrics.straightSides(metric.segments, image);
        } catch (error) {
            records.push({ config, gates: [{ name: 'trace and measurement', passed: false, reason: error?.message ?? String(error) }] });
            continue;
        }
        const checks = [['topology and existing polygon controls', assertTopology], ['curved D', assertCurvedExterior]];
        if (config.smooth) checks.push(['smooth D including shared endpoints', assertSmoothExterior]);
        if (config.straightSourceSides) checks.push(['six source-supported long sides', assertStraightSourceSides]);
        if (!config.options.colors) checks.push(['Auto paint count', assertAutoPaints]);
        const gates = checks.map(([name, check]) => {
            try { check(config, metric); return { name, passed: true }; }
            catch (error) { return { name, passed: false, reason: error.message }; }
        });
        const { segments, ...summary } = metric;
        records.push({ config, ...summary, holeSegments: segments.length,
            holeSegmentTypes: segments.map(segment => segment.type).join(''), gates });
    }
    const passed = records.every(record => record.gates.every(gate => gate.passed));
    console.log(JSON.stringify({ passed, runtime: process.version, coreSHA256: hash(fs.readFileSync(corePath)),
        capture: manifest, records }, null, 2));
    return passed ? 0 : 1;
}

if (require.main === module) {
    try { process.exitCode = main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { loadCapture, main };
