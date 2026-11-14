/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { decodePNG } = require('./helpers/png.cjs');
const { staircaseRun } = require('./helpers/staircases.cjs');
const { sourceProbes } = require('./helpers/d-logo-probes.cjs');
const { createTracer } = require(path.resolve(process.argv[2] || path.join(__dirname, '..', 'tracer.js')));

// The D-logo fixtures are included with permission. The 1400px PNG stores a
// Sharp 0.35.5 resize (fit: inside, withoutEnlargement: true) in sRGB.
// Keep the full sheet: cropping removes paints used to decode the teal fringe.
const image = decodePNG(fs.readFileSync(path.join(__dirname, 'fixtures', 'd-logo-sheet-sharp-1400.png')));
assert.equal(image.width, 1400);
assert.equal(image.height, 1400);
const original = decodePNG(fs.readFileSync(path.join(__dirname, 'fixtures', 'd-logo-sheet.png')));
const probes = sourceProbes(original);
assert.equal(probes.holes.length, 57, 'Independent source counters');
assert.equal(new Set(probes.interiors.map(p => `${Math.floor(p.x * 8)},${Math.floor(p.y * 8)}`)).size, 64, 'All source logos have interior probes');
const inWindow = p => p.x >= 830 && p.x <= 850 && p.y >= 1024 && p.y <= 1045;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function segmentDistance(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const denominator = dx * dx + dy * dy;
    const t = denominator ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / denominator)) : 0;
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
for (const colors of [0, 32]) {
    const { debug, stats } = createTracer().trace(image, {
        colors, removeBackground: true, tolerance: .5, minArea: 1, noise: 5, debug: true,
        outputWidth: 2508, outputHeight: 2508,
    });
    const context = `colors=${colors}`;
    const background = debug.faces.find(face => face.omit)?.id;
    assert.notEqual(background, undefined, `${context}: removed background`);
    const exterior = debug.chains.filter(chain => chain.left === background || chain.right === background);
    const source = exterior.flatMap(chain => chain.raw.filter(inWindow));
    const fitted = exterior.flatMap(chain => chain.flat.slice(1).map((p, i) => [chain.flat[i], p]));
    const selected = exterior.flatMap(chain => chain.segments).filter(segment => inWindow({
        x: (segment.a.x + segment.b.x) / 2, y: (segment.a.y + segment.b.y) / 2,
    }));
    const steps = selected.filter(segment => segment.type === 'L' && distance(segment.a, segment.b) <= 1.001 &&
        (segment.a.x === segment.b.x || segment.a.y === segment.b.y)).length;
    const length = selected.reduce((sum, segment) => sum + distance(segment.a, segment.b), 0);
    // This oblique source edge has no authored pixel steps. Keep real coverage
    // of the window so erasing the boundary cannot satisfy the staircase check.
    assert(source.length >= 30, `${context}: nonempty source edge`);
    assert(length > 20, `${context}: retained fitted edge`);
    assert(steps <= 2, `${context}: ${steps} pixel steps on the diagonal`);
    for (const p of source) {
        let nearest = Infinity;
        for (const [a, b] of fitted) nearest = Math.min(nearest, segmentDistance(p, a, b));
        assert(nearest <= stats.tolerance + Math.SQRT2 + .02, `${context}: displaced source edge`);
    }
    const paintAt = (x, y) => stats.palette[debug.labels[y * image.width + x]];
    assert.equal(paintAt(845, 1040), '#ffffff', `${context}: exterior stays empty`);
    assert.notEqual(paintAt(830, 1030), '#ffffff', `${context}: teal interior retained`);
    let rings = 0, worstStaircase = 0;
    for (const face of debug.faces) for (const ring of debug.loops[face.id]) {
        const segments = ring.flatMap(halfEdge => {
            const chain = debug.chains[halfEdge >> 1];
            return halfEdge & 1 ? chain.segments.slice().reverse().map(segment => ({ ...segment, a: segment.b, b: segment.a })) : chain.segments;
        });
        assert(segments.length > 0, `${context}: retained face boundary`);
        const run = staircaseRun(segments);
        worstStaircase = Math.max(worstStaircase, run.turns);
        assert(run.turns < 3, `${context}: staircase on face ${face.id}: ${JSON.stringify(run)}`);
        rings++;
    }
    const at = p => Math.floor(p.y * image.height) * image.width + Math.floor(p.x * image.width);
    const holeFaces = new Set(), enclosedHoles = new Set();
    const backgroundColor = debug.faces[background].color;
    for (const p of probes.holes) {
        const face = debug.faces[debug.componentIds[at(p)]];
        assert.equal(face.color, backgroundColor, `${context}: source counter stays white`);
        if (!face.omit) enclosedHoles.add(face.id);
        holeFaces.add(face.id);
    }
    assert.equal(holeFaces.size, probes.holes.length, `${context}: separate source counter probes`);
    // The leaf cut of row 3, column 1 has a narrow white contact with the
    // exterior. Its bright source pixels still supply a white centroid probe.

    assert.equal(enclosedHoles.size, 56, `${context}: retain enclosed source counters`);
    for (const p of probes.interiors) {
        const label = debug.labels[at(p)];
        assert(label >= 0 && label !== backgroundColor, `${context}: source paint retained at ${JSON.stringify(p)}`);
    }
    assert.match(stats.validation, /^passed/, context);
    assert.equal(stats.fallbackChains, 0, context);
    assert.equal(stats.sampleFallbackChains, 0, context);
    console.log(`PASS full logo sheet ${context}: ${rings} rings, no staircases (maximum ${worstStaircase} alternating legs), ${holeFaces.size} white counter probes (${enclosedHoles.size} enclosed), ${probes.interiors.length} interior probes; close-up has ${steps} pixel steps`);
}
