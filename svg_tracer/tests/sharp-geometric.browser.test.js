/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { launchChromium } from "./helpers/browser.cjs";

const require = createRequire(import.meta.url);
const { createSharpGeometricMetrics, cases, assertTopology, assertCurvedExterior,
    assertSmoothExterior, assertStraightSourceSides } = require("./helpers/sharp-geometric.cjs");
let browser;
let page;
const results = new Map();

beforeAll(async () => {
    browser = await launchChromium();
    page = await browser.newPage();
    const source = readFileSync(new URL("../tracer.js", import.meta.url), "utf8");
    await page.addScriptTag({ content: `${source}\nwindow.sharpGeometricTracer = createTracer();\n` +
        `window.sharpGeometricMetrics = (${createSharpGeometricMetrics.toString()})();` });
    for (const config of cases) results.set(config.name, await measureArtwork(config));
}, 120000);

afterAll(async () => {
    try {
        await page?.close();
    } finally {
        await browser?.close();
    }
});

// Preserve the full fixture, including its blue shading and softened corners.
const png = readFileSync(new URL("./fixtures/sharp_geometric_test.png", import.meta.url)).toString("base64");

async function measureArtwork(config) {
    return page.evaluate(async ({ png, size, options }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        // Match the adapter's complete-image resizing, including its background.
        // Cropping changes palette evidence and no longer reproduces Auto.
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const context = canvas.getContext("2d");
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.drawImage(image, 0, 0, size, size);
        const input = context.getImageData(0, 0, size, size);
        const result = window.sharpGeometricTracer.trace(input, { ...options, debug: true });
        const metric = window.sharpGeometricMetrics.measure(result, size);
        metric.sides = window.sharpGeometricMetrics.straightSides(metric.segments, input);
        return metric;
    }, { png, ...config });
}

test.each(cases)("the supplied geometric artwork retains its enclosed hole: $name", config => {
    assertTopology(config, results.get(config.name));
});

test.each(cases.filter(config => !config.smooth))("the surrounding D retains curves: $name", config => {
    assertCurvedExterior(config, results.get(config.name));
});

test.each(cases.filter(config => config.smooth))("the D retains a smooth curved exterior across shared paint junctions: $name", config => {
    assertSmoothExterior(config, results.get(config.name));
});

test("large Auto recovers all six source-supported long hole sides", () => {
    const config = cases.find(config => config.straightSourceSides);
    assertStraightSourceSides(config, results.get(config.name));
});

test.each(cases.filter(config => !config.options.colors))("Auto treats blue shading as one paint: $name", config => {
    const metric = results.get(config.name);
    expect(metric.stats.colors, JSON.stringify(metric.stats)).toBe(2);
});
