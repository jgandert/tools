import { expect, test } from "bun:test";
import { measureShadedHexagon } from "./shaded-polygons.js";

const cases = [false, true].flatMap(swatch => [1.5, 3].flatMap(shadeWidth =>
    [0, .49, 1.13].flatMap(rotation => [-3, 0, 3].flatMap(junction =>
        [0, 2, 3].map(colors => ({ swatch, shadeWidth, rotation, junction, colors }))))));

test.each(cases)(
    "the source shade remains connected (swatch=$swatch width=$shadeWidth rotation=$rotation junction=$junction colors=$colors)",
    ({ colors, ...config }) => {
        const metric = measureShadedHexagon(config, { colors });
        const context = JSON.stringify({ config, colors, metric });
        expect(metric.stats.validation, context).toStartWith("passed");
        expect(metric.stats.fallbackChains, context).toBe(0);
        expect(metric.stats.sampleFallbackChains, context).toBe(0);
        expect(metric.ringCount, context).toBe(1);
        expect(metric.holePaint, context).toBe("#ffffff");
        expect(metric.connectionError, context).toBeLessThan(1e-6);

        if (colors === 2) {
            expect(metric.stats.palette.slice().sort(), context).toEqual(["#2574c9", "#ffffff"]);
            expect(metric.stats.visibleRegions, context).toBe(2);
            expect(metric.sourceError, context).toBeLessThan(.3);
            expect(metric.outputError, context).toBeLessThan(.3);
            return;
        }

        expect(metric.stats.palette.slice().sort(), context).toEqual(["#2574c9", "#4a91da", "#ffffff"]);
        // The authored band is one region; the optional swatch is the only
        // second shade component. A correct palette alone cannot satisfy this.
        expect(metric.stats.visibleRegions, context).toBe(config.swatch ? 4 : 3);
        expect(metric.holeChains, context).toBe(2);
        expect(metric.sourceError, context).toBeLessThan(1.4);
        expect(metric.outputError, context).toBeLessThan(1.4);
        let widthSamples = 0;
        for (const side of metric.sides) {
            expect(side.samples, context).toBe(25);
            expect(side.widthSamples, context).toBe(side.widthProbes);
            if (!side.widthProbes) continue;
            expect(side.widthError, context).toBeLessThan(.35);
            widthSamples += side.widthSamples;
        }
        expect(widthSamples, context).toBe(50);
    },
);
