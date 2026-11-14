'use strict';
const assert = require('node:assert/strict');
const { createTracer } = require('../tracer.js');

// Independent authored geometry: six straight sides, a real three-pixel shade,
// and a separate swatch. The central 60% of each side is away from its corners
// and shade terminations. A noisy RDP split must not erase this straight support.
async function main() {
    const { shadedHexagon, measureShadedHexagon } = await import('./shaded-polygons.js');
    const config = { radius: 64, shadeWidth: 3, rotation: 1.37, junction: 3, swatch: true };
    const shape = shadedHexagon(config);
    const measurements = [];
    for (const colors of [0, 3]) {
        const result = createTracer().trace(shape.input, { colors, debug: true });
        assert.deepEqual(result.stats.palette.slice().sort(), ['#2574c9', '#4a91da', '#ffffff']);
        assert.equal(result.stats.regions, 4, 'background, hole, connected shade, and separate swatch');
        assert.match(result.stats.validation, /^passed/);
        assert.equal(result.stats.fallbackChains, 0);
        assert.equal(result.stats.sampleFallbackChains, 0);
        assert.equal(result.stats.minimumTolerance, .25, 'retain the existing thin-paint budget');
        const center = shape.world({ x: 0, y: 0 });
        const hole = result.debug.componentIds[Math.floor(center.y) * shape.input.width + Math.floor(center.x)];
        assert.equal(result.debug.loops[hole].length, 1);
        const ring = result.debug.loops[hole][0];
        const lines = ring.flatMap(he => result.debug.chains[he >> 1].segments)
            .filter(segment => segment.type === 'L')
            .map(segment => ({ a: shape.local(segment.a), b: shape.local(segment.b) }));
        const coverage = shape.normals.map(normal => {
            const intervals = [];
            for (const { a, b } of lines) {
                const da = a.x * normal.x + a.y * normal.y - shape.apothem;
                const db = b.x * normal.x + b.y * normal.y - shape.apothem;
                const length = Math.hypot(b.x - a.x, b.y - a.y);
                if (Math.max(Math.abs(da), Math.abs(db)) > .3 || Math.abs(da - db) > length * .01) continue;
                const along = [a, b].map(p => -p.x * normal.y + p.y * normal.x).sort((x, y) => x - y);
                const lo = Math.max(-shape.radius * .3, along[0]);
                const hi = Math.min(shape.radius * .3, along[1]);
                if (hi > lo) intervals.push([lo, hi]);
            }
            intervals.sort((a, b) => a[0] - b[0]);
            let total = 0, end = -Infinity;
            for (const [lo, hi] of intervals) {
                total += Math.max(0, hi - Math.max(lo, end));
                end = Math.max(end, hi);
            }
            return total / (shape.radius * .6);
        });
        for (const [side, fraction] of coverage.entries()) {
            assert(fraction >= .98, `paint count ${colors}, authored side ${side}: straight coverage ${fraction}`);
        }
        const measured = measureShadedHexagon(config, { colors }, { trace: () => result });
        assert(measured.connectionError < 1e-8, 'shared sides form a closed ring');
        const widths = measured.sides.filter(side => side.widthProbes);
        assert.equal(widths.reduce((sum, side) => sum + side.widthSamples, 0), 50);
        for (const side of widths) {
            assert.equal(side.widthSamples, side.widthProbes, 'both shade boundaries remain present');
            assert(side.widthError < .25, `real three-pixel shade width error ${side.widthError}`);
        }
        measurements.push({ colors, straightCoverage: coverage, maximumWidthError: Math.max(...widths.map(side => side.widthError)) });
    }
    console.log(JSON.stringify({ test: 'straight support beside protected shade junctions', passed: true, measurements }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
