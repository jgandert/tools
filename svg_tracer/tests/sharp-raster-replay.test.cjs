'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const sharp = require('./helpers/sharp-geometric.cjs');
const verifier = path.join(__dirname, 'verify-sharp-raster.cjs');
const verifierSource = fs.readFileSync(verifier, 'utf8');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const vertices = Array.from({ length: 6 }, (_, index) => {
    const angle = index * Math.PI / 3;
    return { x: 100 * Math.cos(angle), y: 100 * Math.sin(angle) };
});
const segments = vertices.map((a, index) => ({ type: 'L', a, b: vertices[(index + 1) % vertices.length] }));
const sides = vertices.map(() => ({ sourceSamples: 25, sourceBow: 0, supportLength: 100,
    coverage: 1, maximumGap: 0, maximumOffset: 0 }));

function runReplay(directory, { auto1024Paints = 2, failures = [] } = {}) {
    const sizes = [];
    const failAt = stage => {
        if (failures[sizes.length - 1] === stage) throw Error(`controlled ${stage} failure`);
    };
    const createTracer = () => ({ trace(image, options) {
        sizes.push(image.width);
        failAt('trace');
        return { colors: options.colors || (image.width === 1024 ? auto1024Paints : 2) };
    } });
    const createSharpGeometricMetrics = () => ({
        measure({ colors }) {
            failAt('measure');
            return {
                stats: { colors, validation: 'passed', fallbackChains: 0, sampleFallbackChains: 0, tolerance: 1.25 },
                hole: 1, outside: 0, holePaint: '#ffffff', ringCount: 1, segments,
                holeConnectionError: 0, chainGap: 0, ringGap: 0, sharedEndpointGap: 0, curvedExterior: true,
                exteriorSource: { sourceLength: 200, curvedLength: 100, maximumDistance: 0,
                    fitToSource: { status: 'certified', maximumObservedDistance: 0, chordLimit: 1.25 + Math.SQRT2 } },
                exteriorJoinTurnSum: 0,
            };
        },
        straightSides() {
            failAt('straightSides');
            return sides;
        },
    });
    // Keep the verifier control flow and all gate assertions real. The manifest
    // reader has separate PNG tests, so these captures only encode their size.
    const corePath = path.join(directory, 'core.cjs');
    const stubs = new Map([
        [corePath, { createTracer }],
        ['./helpers/sharp-geometric.cjs', { ...sharp, createSharpGeometricMetrics }],
        ['./helpers/png.cjs', { decodePNG: data => ({ width: Number(data), height: Number(data), data }) }],
    ]);
    const localRequire = name => stubs.get(name) || require(name);
    localRequire.resolve = () => corePath;
    const module = { exports: {} };
    let report;
    vm.runInNewContext(verifierSource, {
        module, require: localRequire, process, __dirname,
        console: { log: output => { report = JSON.parse(output); } },
    }, { filename: verifier });
    const status = module.exports.main([directory]);
    assert.deepEqual(sizes, [1024, 2000, 2000, 2000]);
    assert.deepEqual(report.records.map(record => record.config.name), sharp.cases.map(config => config.name));
    assert.equal(status, 1);
    assert.equal(report.passed, false);
    return report.records;
}

const directory = fs.mkdtempSync(path.join(__dirname, '.sharp-replay-test-'));
try {
    const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'sharp_geometric_test.png'));
    const manifest = {
        schemaVersion: 1, source: 'sharp_geometric_test.png', sourceSHA256: hash(source),
        sourceWidth: source.readUInt32BE(16), sourceHeight: source.readUInt32BE(20),
        browserName: 'chromium', chromium: '1.0.0.0', userAgent: 'Synthetic replay test Chrome/1.0.0.0',
        platform: 'synthetic-platform', architecture: 'synthetic-architecture',
        captureMethod: 'canvas.drawImage', completeImage: true, imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
        records: [1024, 2000].map(size => {
            const data = Buffer.from(String(size)), filename = `sharp-${size}-chromium.png`;
            fs.writeFileSync(path.join(directory, filename), data);
            return { filename, width: size, height: size, pngSHA256: hash(data), rgbaSHA256: hash(data) };
        }),
    };
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(directory, 'core.cjs'), '/* Synthetic replay core. */');
    const paints = runReplay(directory, { auto1024Paints: 3 });
    assert.deepEqual(paints.map(record => record.gates.filter(gate => !gate.passed).map(gate => gate.name)),
        [['Auto paint count'], [], [], []]);
    assert(paints[1].gates.some(gate => gate.name === 'Auto paint count' && gate.passed));
    assert(paints.slice(2).every(record => record.gates.every(gate => gate.name !== 'Auto paint count')));

    const failures = ['trace', 'measure', 'straightSides'];
    const records = runReplay(directory, { failures });
    for (const [index, stage] of failures.entries()) {
        assert.deepEqual(records[index].gates, [{ name: 'trace and measurement', passed: false, reason: `controlled ${stage} failure` }]);
    }
    assert(records[3].gates.length > 0 && records[3].gates.every(gate => gate.passed));
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
console.log('Sharp raster replay controls passed for Auto paint counts and independent case failures.');
