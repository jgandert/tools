'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require(process.env.TRACER_CORE || '../tracer.js');
const { createSharpGeometricMetrics } = require('./helpers/sharp-geometric.cjs');
const { tangent } = createSharpGeometricMetrics();

// The independently authored contour is either a V with a known nonzero turn
// or a smooth curve with zero turn. Nearly straight support arms alone cannot
// distinguish them. Both must preserve the same source-distance budget.
const cases = [
    { rotation: .07, slope: .1 },
    { rotation: .17, slope: .12 },
    { rotation: .49, slope: .15 },
    { rotation: .07, slope: .1, shadeLength: 6 },
    { rotation: .49, slope: .15, shadeLength: 6 },
    { rotation: .49, slope: .15, bendRadius: 4 },
    { rotation: .49, slope: .15, bendRadius: 12 },
    { rotation: .73, slope: .15, bendRadius: 12 },
];

async function main() {
    const { junctionSource, interfaceChains, contourError } = await import('./junction-source-support.js');
    const records = [];
    for (const options of cases) for (const colors of [0, 3]) {
        const shape = junctionSource(options);
        const result = createTracer().trace(shape.input, { colors, noise: 0, minArea: 0, debug: true });
        const context = JSON.stringify({ ...options, colors });
        assert.deepEqual(result.stats.palette.slice().sort(), ['#2574c9', '#4a91da', '#ffffff'], context);
        assert.equal(result.stats.regions, 4, context);
        assert.match(result.stats.validation, /^passed/, context);
        assert.equal(result.stats.fallbackChains, 0, context);
        assert.equal(result.stats.sampleFallbackChains, 0, context);

        const ends = [];
        for (const chain of interfaceChains(result, shape, 0)) for (const start of [true, false]) {
            const segment = chain.segments[start ? 0 : chain.segments.length - 1];
            const p = start ? segment.a : segment.b, q = shape.local(p);
            if (Math.hypot(q.x, q.y) >= 1.5) continue;
            const t = tangent(segment, start), sign = start ? 1 : -1;
            assert(t, `${context}: terminal tangent exists`);
            ends.push({ p, t: { x: t.x * sign, y: t.y * sign } });
        }
        assert.equal(ends.length, 2, `${context}: both outer arms meet at the authored junction`);
        assert.deepEqual(ends[0].p, ends[1].p, `${context}: the endpoint stays shared`);
        const turn = Math.acos(Math.max(-1, Math.min(1,
            -ends[0].t.x * ends[1].t.x - ends[0].t.y * ends[1].t.y)));
        const authoredTurn = options.bendRadius ? 0 : 2 * Math.atan(options.slope);
        const error = contourError(result, shape);
        if (options.bendRadius) {
            assert(turn < .08, `${context}: a smooth source acquired a ${turn}-radian tangent jump`);
        } else {
            assert(turn > authoredTurn * .5,
                `${context}: preserve the real ${authoredTurn}-radian corner, received ${turn}`);
        }
        assert(error < .25, `${context}: source contour error ${error} exceeds .25 pixels`);
        records.push({ ...options, colors, authoredTurn, turn, error });
    }
    console.log(JSON.stringify({ test: 'authored shallow junction turns', passed: true, cases: records.length, records }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
