'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');

async function main() {
    const { junctionSource, junctionEndpoint, contourError, interfaceChains, sourceDistance, paintHex } =
        await import('./junction-source-support.js');
    const cases = [
        { name: 'vertical sharp junction', rotation: Math.PI / 2, slope: 1, cutBend: 0 },
        { name: 'oblique junction with curved shade cut', rotation: 5 * Math.PI / 8, slope: .5, cutBend: .25 },
    ];
    const measurements = [];
    for (const config of cases) {
        // Both authored contours have two independent long straight rays. A
        // small physical change of the third direction crosses atan2's ±π
        // seam, which must not prevent their shared endpoint reconstruction.
        const shape = junctionSource(config);
        const result = createTracer().trace(shape.input, { colors: 3, noise: 0, minArea: 0, debug: true });
        const context = config.name;
        assert.deepEqual(result.stats.palette.slice().sort(), shape.paints.map(paintHex).sort(), context);
        assert.equal(result.stats.regions, 4, `${context}: retain all authored connected paints`);
        assert.match(result.stats.validation, /^passed/, context);
        assert.equal(result.stats.fallbackChains, 0, context);
        assert.equal(result.stats.sampleFallbackChains, 0, context);

        const endpoint = junctionEndpoint(result, shape);
        const endpointError = Math.hypot(endpoint.x, endpoint.y);
        assert(endpointError < .05, `${context}: supported shared endpoint deviates ${endpointError} px`);
        const outerError = contourError(result, shape);
        assert(outerError < .05, `${context}: source corner contour deviates ${outerError} px`);

        const cuts = interfaceChains(result, shape, 1, 2).map(chain => chain.flat.map(shape.local));
        let cutError = 0;
        for (let i = 0; i <= 120; i++) {
            const depth = shape.shadeWidth * i / 120;
            const x = config.cutBend * depth * depth;
            cutError = Math.max(cutError, sourceDistance({ x, y: shape.edge(x) + depth }, cuts));
        }
        assert(cutError < .25, `${context}: original shade termination deviates ${cutError} px`);
        measurements.push({ name: context, endpointError, outerError, cutError });
    }
    console.log(JSON.stringify({ test: 'shared junction angle seam', passed: true, cases: cases.length, measurements }));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
