'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

async function main() {
    const { junctionSource, interfaceChains, sourceDistance, contourError, paintHex } =
        await import('./junction-source-support.js');
    // Original analytic artwork, evaluated at an orientation withheld from the
    // original curved-cut regression. Its outer edge is straight, while the
    // real three-pixel shade ends at x = y²/4. Better outer-edge agreement must
    // not buy a bowed shade termination. Reflections exercise both chain orders.
    const source = junctionSource({ rotation: 11 * Math.PI / 8, slope: 0, cutBend: .25 });
    const { width, height } = source.input;
    const palette = source.paints.map(paintHex).sort();
    const variants = [
        { name: 'clean' },
        { name: 'edge (31,0) green +1', x: 31, y: 0, rgba: [211, 227, 244, 255], green: 228 },
        { name: 'corner (0,0) green -1', x: 0, y: 0, rgba: [255, 255, 255, 255], green: 254 },
    ];
    const transforms = [
        { name: 'original', map: p => p },
        { name: 'horizontal reflection', map: p => ({ x: width - p.x, y: p.y }) },
        { name: 'vertical reflection', map: p => ({ x: p.x, y: height - p.y }) },
        { name: 'transpose', map: p => ({ x: p.y, y: p.x }) },
    ];
    function measure(result, shape, context) {
        assert.deepEqual(result.stats.palette.slice().sort(), palette, context);
        assert.equal(result.stats.regions, 4, `${context}: background, body, shade, and separate shade swatch`);
        assert.match(result.stats.validation, /^passed/, context);
        assert.equal(result.stats.fallbackChains, 0, context);
        assert.equal(result.stats.sampleFallbackChains, 0, context);

        const cuts = interfaceChains(result, shape, 1, 2).map(chain => chain.flat.map(shape.local));
        let cutError = 0;
        for (let i = 0; i <= 120; i++) {
            const y = shape.shadeWidth * i / 120;
            cutError = Math.max(cutError, sourceDistance({ x: y * y / 4, y }, cuts));
        }
        assert(cutError < .25, `${context}: authored curved shade termination deviates ${cutError} px`);
        const outerError = contourError(result, shape);
        assert(outerError < .05, `${context}: recovered straight outer edge deviates ${outerError} px`);

        const endpoints = result.debug.chains.flatMap(chain => {
            const ends = [[chain.raw[0], chain.segments[0].a], [chain.raw.at(-1), chain.segments.at(-1).b]];
            return ends.filter(([raw]) => {
                const p = shape.local(raw);
                return Math.hypot(p.x, p.y) < 1.5;
            }).map(([, endpoint]) => endpoint);
        });
        assert.equal(endpoints.length, 3, `${context}: three incident paint boundaries`);
        for (const endpoint of endpoints) {
            assert.deepEqual(endpoint, endpoints[0], `${context}: every incident boundary uses one endpoint`);
        }
        return { cutError, outerError };
    }

    const tracer = createTracer();
    const measurements = [];
    for (const variant of variants) {
        // A one-byte change far from the junction leaves its authored cut intact.
        // Change the source pixel before reflecting either the image or its coordinates.
        const raster = source.input.data.slice();
        if (variant.rgba) {
            const { x, y, rgba, green } = variant;
            const at = 4 * (y * width + x);
            assert.deepEqual(Array.from(raster.subarray(at, at + 4)), rgba, variant.name);
            const p = source.local({ x: x + .5, y: y + .5 });
            assert(Math.hypot(p.x, p.y) > 40, `${variant.name} must be distant from the authored junction`);
            raster[at + 1] = green;
        }
        for (const transform of transforms) {
            const data = new Uint8ClampedArray(raster.length);
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                const p = transform.map({ x: x + .5, y: y + .5 });
                const from = 4 * (y * width + x);
                const to = 4 * (Math.floor(p.y) * width + Math.floor(p.x));
                data.set(raster.subarray(from, from + 4), to);
            }
            const shape = {
                ...source,
                input: { width, height, data },
                local: p => source.local(transform.map(p)),
            };
            const originalBytes = data.slice();
            for (const colors of [0, 3]) for (const noise of [0, 10, 30]) {
                const context = `${variant.name}, ${transform.name}, colors=${colors || 'Auto'}, noise=${noise}`;
                const result = tracer.trace(shape.input, { colors, noise, minArea: 0, debug: true });
                assert.deepEqual(shape.input.data, originalBytes, `${context} modified the shared input`);
                const errors = measure(result, shape, context);
                measurements.push({ variant: variant.name, transform: transform.name, colors, noise, ...errors });
            }
        }
    }
    assert.equal(measurements.length, 72);
    console.log(JSON.stringify({ test: 'heldout curved shade cuts', passed: true, cases: measurements.length, measurements }));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
