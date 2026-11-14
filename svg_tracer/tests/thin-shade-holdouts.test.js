import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { thinRectangle, rectangleWidths } from "./thin-shade-controls.js";

const { createTracer } = createRequire(import.meta.url)("../tracer.js");
const basePaints = [[241, 236, 216], [39, 119, 71], [78, 148, 84]];
const hex = rgb => "#" + rgb.map(value => value.toString(16).padStart(2, "0")).join("");
const palettes = [0, 1, 2].map(shift => basePaints.map(rgb => rgb.map((_, c) => rgb[(c + shift) % 3])));
const cases = palettes.flatMap((paints, hue) => [.17, .61, 1.29].flatMap(rotation =>
    [0, 5, 20].flatMap(noise => [0, 3].map(colors => ({ paints, hue, rotation, noise, colors })))));

function expectWidth(shape, result, context) {
    expect(result.stats.palette.slice().sort(), context).toEqual(shape.paints.map(hex).sort());
    expect(result.stats.visibleRegions, context).toBe(3);
    expect(result.stats.fallbackChains, context).toBe(0);
    expect(result.stats.sampleFallbackChains, context).toBe(0);
    const widths = rectangleWidths(shape, result);
    expect(widths, context).toHaveLength(68);
    expect(widths.every(width => width !== null), context).toBe(true);
    expect(Math.max(...widths.map(width => Math.abs(width - shape.shadeWidth))), context).toBeLessThan(.35);
}

test.each(cases)(
    "a new thin border keeps its four source widths (hue=$hue rotation=$rotation noise=$noise colors=$colors)",
    config => {
        const shape = thinRectangle({ ...config, offset: [.37, -.41] });
        const result = createTracer().trace(shape.input, { noise: config.noise, colors: config.colors, debug: true });
        expectWidth(shape, result, JSON.stringify(config));
    },
);

test.each([[0, 1, 2], [2, 0, 1], [1, 2, 0]].flatMap(order => [0, 3].map(colors => ({ order, colors }))))(
    "changing which paint occupies the narrow border preserves source width (order=$order colors=$colors)",
    ({ order, colors }) => {
        const shape = thinRectangle({ paints: order.map(i => basePaints[i]), rotation: .61, offset: [-.39, .27] });
        const result = createTracer().trace(shape.input, { colors, debug: true });
        expectWidth(shape, result, JSON.stringify({ order, colors }));
    },
);

test.each([0, 3].map(colors => ({ colors })))(
    "intentional gaps remain between two authored shade components (colors=$colors)",
    ({ colors }) => {
        const shape = thinRectangle({ paints: basePaints, interrupted: true });
        const result = createTracer().trace(shape.input, { colors, debug: true });
        const shade = result.stats.palette.indexOf(hex(basePaints[2]));
        expect(result.debug.faces.filter(face => face.color === shade)).toHaveLength(2);
        expect(result.stats.visibleRegions).toBe(4);
        for (const side of [-1, 1]) {
            const p = shape.world({ x: side * (shape.radius.x + .75), y: 0 });
            const pixel = Math.floor(p.y) * shape.input.width + Math.floor(p.x);
            expect(result.stats.palette[result.debug.labels[pixel]]).toBe(hex(basePaints[1]));
        }
        expect(result.stats.fallbackChains).toBe(0);
    },
);

test.each([0, 4].map(colors => ({ colors })))(
    "a fourth small paint inside the RGB triangle survives (colors=$colors)",
    ({ colors }) => {
        const paints = [...basePaints, [140, 178, 144]];
        const shape = thinRectangle({ paints, fourth: 6, shadeWidth: 3 });
        const result = createTracer().trace(shape.input, { colors, noise: 0, debug: true });
        expect(result.stats.palette.slice().sort()).toEqual(paints.map(hex).sort());
        expect(result.stats.visibleRegions).toBe(4);
        expect(result.stats.palette[result.debug.labels[6 * shape.input.width + 6]]).toBe(hex(paints[3]));
        expect(result.stats.fallbackChains).toBe(0);
    },
);

test("a verified flat fourth paint is not reinterpreted as antialiasing when three paints are requested", () => {
    const paints = [...basePaints, [140, 178, 144]];
    const shape = thinRectangle({ paints, fourth: 6 });
    const result = createTracer().trace(shape.input, { colors: 3, debug: true });
    expect(result.stats.colors).toBe(3);
    expect(result.stats.palette[result.debug.labels[6 * shape.input.width + 6]]).toBe(hex(paints[3]));
});

test.each([0, 3].map(colors => ({ colors })))(
    "a four-pixel flat accent survives inside the coverage triangle (colors=$colors)",
    ({ colors }) => {
        // This fourth paint is the rounded 25% inner/75% background mixture,
        // so its color alone cannot distinguish a flat accent from antialiasing.
        // Its 2x2 source core supplies that evidence even below the 16-pixel
        // candidate threshold, before Auto has recovered a fourth paint.
        const paints = [...basePaints, [90, 148, 107]];
        const shape = thinRectangle({ paints, fourth: 2, shadeWidth: 3 });
        const original = new Uint8ClampedArray(shape.input.data);
        const result = createTracer().trace(shape.input, { colors, noise: 0, minArea: 0, debug: true });
        const componentAt = (x, y) => result.debug.componentIds[y * shape.input.width + x];
        const accent = componentAt(4, 4);
        for (const [x, y] of [[4, 4], [5, 4], [4, 5], [5, 5]]) {
            expect(componentAt(x, y)).toBe(accent);
        }
        for (const [x, y] of [[3, 4], [6, 4], [4, 3], [4, 6]]) {
            expect(componentAt(x, y)).not.toBe(accent);
        }
        expect(result.stats.visibleRegions).toBe(4);
        if (colors) expect(result.stats.colors).toBe(colors);
        expect(result.stats.validation).toStartWith("passed");
        expect(result.stats.fallbackChains).toBe(0);
        expect(result.stats.sampleFallbackChains).toBe(0);
        expect(shape.input.data).toEqual(original);
    },
);

test.each([false, true].flatMap(vertical => [8, 24].flatMap(length =>
    [0, 10, 20].flatMap(noise => [0, 3].map(colors => ({ vertical, length, noise, colors }))))))(
    "an isolated one-pixel mark survives inside the coverage triangle (vertical=$vertical length=$length noise=$noise colors=$colors)",
    ({ vertical, length, noise, colors }) => {
        const shape = thinRectangle({ paints: basePaints, shadeWidth: 3 });
        const mark = [90, 148, 107];
        const position = step => ({ x: 4 + (vertical ? 0 : step), y: 4 + (vertical ? step : 0) });
        for (let step = 0; step < length; step++) {
            const { x, y } = position(step);
            shape.input.data.set([...mark, 255], (y * shape.input.width + x) * 4);
        }
        const original = new Uint8ClampedArray(shape.input.data);
        const result = createTracer().trace(shape.input, { colors, noise, debug: true });
        const componentAt = (x, y) => result.debug.componentIds[y * shape.input.width + x];
        const middle = position(Math.floor(length / 2));
        const accent = componentAt(middle.x, middle.y);
        for (let step = Math.floor(length / 4); step < Math.ceil(length * 3 / 4); step++) {
            const { x, y } = position(step);
            expect(componentAt(x, y)).toBe(accent);
            expect(componentAt(x + (vertical ? 1 : 0), y + (vertical ? 0 : 1))).not.toBe(accent);
            expect(componentAt(x - (vertical ? 1 : 0), y - (vertical ? 0 : 1))).not.toBe(accent);
        }
        if (colors) expect(result.stats.colors).toBe(colors);
        expect(result.stats.validation).toStartWith("passed");
        expect(result.stats.fallbackChains).toBe(0);
        expect(result.stats.sampleFallbackChains).toBe(0);
        expect(shape.input.data).toEqual(original);
    },
);

test.each([0, 5, 20].map(noise => ({ noise })))(
    "a two-paint antialias ramp does not become a third paint (noise=$noise)",
    ({ noise }) => {
        const shape = thinRectangle({ paints: [basePaints[0], basePaints[1], basePaints[1]], rotation: .43 });
        const result = createTracer().trace(shape.input, { noise, debug: true });
        expect(result.stats.palette.slice().sort()).toEqual(basePaints.slice(0, 2).map(hex).sort());
        expect(result.stats.visibleRegions).toBe(2);
        expect(result.stats.fallbackChains).toBe(0);
    },
);

test("three collinear source paints remain distinct with an explicit count", () => {
    const width = 60;
    const height = 32;
    const paints = [[30, 30, 30], [130, 130, 130], [230, 230, 230]];
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        data.set([...paints[Math.floor(x / 20)], 255], (y * width + x) * 4);
    }
    const result = createTracer().trace({ width, height, data }, { colors: 3, debug: true });
    expect(result.stats.palette.slice().sort()).toEqual(paints.map(hex).sort());
    expect(result.stats.visibleRegions).toBe(3);
    expect(result.stats.threePaintPixels).toBe(0);
    expect(result.stats.fallbackChains).toBe(0);
    expect(result.svg).not.toMatch(/NaN|Infinity/);
    for (let color = 0; color < 3; color++) {
        expect(result.stats.palette[result.debug.labels[16 * width + 10 + color * 20]]).toBe(hex(paints[color]));
    }
});

test("partial alpha keeps its cutoff and three genuine opaque paints", () => {
    const width = 60;
    const height = 32;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        data.set([...basePaints[Math.floor(x / 20)], x < 8 ? 64 : 255], (y * width + x) * 4);
    }
    const original = new Uint8ClampedArray(data);
    const result = createTracer().trace({ width, height, data }, { colors: 3, debug: true });
    expect(result.stats.palette.slice().sort()).toEqual(basePaints.map(hex).sort());
    expect(result.stats.visibleRegions).toBe(3);
    expect(result.stats.regions).toBe(4);
    expect(result.debug.labels[16 * width + 4]).toBe(-1);
    for (let color = 0; color < 3; color++) {
        expect(result.stats.palette[result.debug.labels[16 * width + 12 + color * 20]]).toBe(hex(basePaints[color]));
    }
    expect(result.stats.alphaBoundarySamples).toBeGreaterThan(0);
    expect(result.stats.fallbackChains).toBe(0);
    expect(data).toEqual(original);
});
