/* Fixed native browser pixels exercise core topology without browser startup.
 * Run: node tests/frozen-samplers.test.cjs [path/to/tracer.js]
 * These opaque PNGs have no color profile or resizing step; the fixture
 * decoder recovers their RGBA bytes directly. This does not test browser UI,
 * Canvas decoding, or SVG rendering.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { decodePNG } = require('./helpers/png.cjs');
const { createTracer } = require(path.resolve(process.argv[2] || path.join(__dirname, '..', 'tracer.js')));

// Shapes were translated after painting the white background: Firefox 155 on
// Linux x86_64 by (+0.7, +0.7), Chromium by (+0.8, 0). Preserve the frozen pixels.
const fixtures = [
    { name: 'Firefox', file: 'firefox-sampler.png', rings: 3, lineLimit: 40 },
    { name: 'Chromium', file: 'chromium-sampler.png', rings: 4, lineLimit: 100 },
];
const luminance = hex => [.2126, .7152, .0722].reduce((sum, weight, i) =>
    sum + weight * parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16), 0);
for (const fixture of fixtures) {
    const image = decodePNG(fs.readFileSync(path.join(__dirname, 'fixtures', fixture.file)));
    for (let i = 3; i < image.data.length; i += 4) assert.equal(image.data[i], 255, `${fixture.name}: opaque fixture`);
    const { svg, stats } = createTracer().trace(image);
    // Inspect the core's simple serialized path attributes, which contain only
    // a hexadecimal fill and numeric geometry, rather than parsing arbitrary XML.
    const paths = Array.from(svg.matchAll(/<path\b[^>]*>/g), ([tag]) => ({
        fill: tag.match(/\bfill="([^"]+)"/)?.[1],
        d: tag.match(/\bd="([^"]*)"/)?.[1] || '',
    })).filter(item => item.fill);
    const outline = paths.sort((a, b) => luminance(a.fill) - luminance(b.fill))[0];
    const rings = (outline?.d || '').match(/M[^M]+/g) || [];
    const geometry = rings.map(ring => ({
        curves: (ring.match(/[AC]/g) || []).length,
        lines: (ring.match(/L/g) || []).length,
    }));
    assert.equal(stats.colors, 6, `${fixture.name}: paint count`);
    assert.equal(geometry.length, fixture.rings, `${fixture.name}: outline rings`);
    for (const ring of geometry) {
        assert(ring.curves > 0, `${fixture.name}: retain curved outline ${JSON.stringify(ring)}`);
        assert(ring.lines < fixture.lineLimit, `${fixture.name}: avoid staircase outline ${JSON.stringify(ring)}`);
    }
    assert.equal(stats.fallbackChains, 0, `${fixture.name}: no exact-pixel fallback`);
    console.log(`PASS ${fixture.name} frozen sampler: ${JSON.stringify({ geometry, fallbackChains: stats.fallbackChains })}`);
}
