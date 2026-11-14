/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
import { expect, test } from "bun:test";
import { measureShadedHexagon } from "./shaded-polygons.js";

const placements = [0, .49, 1.13].flatMap(rotation => [-3, 0, 3].map(junction => ({ rotation, junction })));

function expectValidHole(metric, context) {
    expect(metric.stats.validation, context).toStartWith("passed");
    expect(metric.stats.fallbackChains, context).toBe(0);
    expect(metric.stats.sampleFallbackChains, context).toBe(0);
    expect(metric.ringCount, context).toBe(1);
    expect(metric.holePaint, context).toBe("#ffffff");
    expect(metric.connectionError, context).toBeLessThan(1e-6);
}

test.each(placements)("a real three-pixel shade survives: rotation $rotation, junction $junction", config => {
    for (const colors of [0, 3]) {
        const metric = measureShadedHexagon(config, { colors });
        const context = JSON.stringify(metric);
        expectValidHole(metric, context);
        expect(metric.stats.colors, context).toBe(3);
        expect(metric.stats.palette.slice().sort(), context).toEqual(["#2574c9", "#4a91da", "#ffffff"]);
        expect(metric.stats.visibleRegions, context).toBe(4);
        expect(metric.holeChains, context).toBe(2);
        expect(metric.sourceError, context).toBeLessThan(1.4);
        expect(metric.outputError, context).toBeLessThan(1.4);
        let widthSamples = 0;
        for (const side of metric.sides) {
            expect(side.samples, context).toBe(25);
            expect(side.bow, context).toBeLessThan(.8);
            expect(side.offset, context).toBeLessThan(1.4);
            expect(side.widthSamples, context).toBe(side.widthProbes);
            if (side.widthProbes) {
                expect(side.widthError, context).toBeLessThan(.35);
                widthSamples += side.widthSamples;
            }
        }
        expect(widthSamples, context).toBe(50);
    }
});

// This control deliberately requests too few paints. A simpler hole is useful
// evidence about segmentation, but cannot demonstrate preservation of the shade.
test.each(placements)("the two-paint control retains a straight hole: rotation $rotation, junction $junction", config => {
    const metric = measureShadedHexagon(config, { colors: 2 });
    const context = JSON.stringify(metric);
    expectValidHole(metric, context);
    expect(metric.stats.colors, context).toBe(2);
    expect(metric.stats.palette.slice().sort(), context).toEqual(["#2574c9", "#ffffff"]);
    expect(metric.types.join(""), context).toBe("LLLLLL");
    expect(metric.sourceError, context).toBeLessThan(.3);
    expect(metric.outputError, context).toBeLessThan(.3);
    for (const side of metric.sides) {
        expect(side.samples, context).toBe(25);
        expect(side.bow, context).toBeLessThan(.1);
        expect(side.offset, context).toBeLessThan(.3);
    }
});
