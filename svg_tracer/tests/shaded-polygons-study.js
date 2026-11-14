/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
import { measureShadedHexagon } from "./shaded-polygons.js";

// Keep a summary on stdout. Individual records can be regenerated from this
// fixed matrix; no source artwork or raw tracing snapshots are required.
const groups = [];
for (const swatch of [false, true]) {
    for (const shadeWidth of [1.5, 3]) {
        for (const colors of [0, 2, 3]) {
            const metrics = [];
            for (const rotation of [0, .49, 1.13]) {
                for (const junction of [-3, 0, 3]) {
                    metrics.push(measureShadedHexagon({ swatch, shadeWidth, rotation, junction }, { colors }));
                }
            }
            const sides = metrics.flatMap(m => m.sides);
            const widths = sides.filter(s => s.widthSamples > 0);
            const maximum = getter => Math.max(...metrics.map(getter));
            groups.push({
                swatch, shadeWidth, colors, cases: metrics.length,
                exactPalette: metrics.filter(m => m.stats.palette.slice().sort().join() === "#2574c9,#4a91da,#ffffff").length,
                regionRange: [Math.min(...metrics.map(m => m.stats.regions)), maximum(m => m.stats.regions)],
                sourceError: maximum(m => m.sourceError),
                outputError: maximum(m => m.outputError),
                missingSideSamples: sides.reduce((sum, s) => sum + 25 - s.samples, 0),
                sideBow: Math.max(...sides.map(s => s.bow)),
                sideOffset: Math.max(...sides.map(s => s.offset)),
                widthProbes: sides.reduce((sum, s) => sum + s.widthProbes, 0),
                widthSamples: sides.reduce((sum, s) => sum + s.widthSamples, 0),
                widthError: widths.length ? Math.max(...widths.map(s => s.widthError)) : null,
                exactFallbacks: maximum(m => m.stats.fallbackChains),
                sampleFallbacks: maximum(m => m.stats.sampleFallbackChains),
                repairPasses: maximum(m => m.stats.repairPasses),
            });
        }
    }
}
const example = measureShadedHexagon({ rotation: .49, junction: 0, shadeWidth: 3, swatch: true }, { colors: 3 });
console.log(JSON.stringify({ groups, example: {
    config: example.config,
    options: example.options,
    types: example.types,
    chainEvidence: example.chainEvidence,
    junctionError: example.junctionError,
} }, null, 2));
