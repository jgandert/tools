import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import {
    contourError,
    interfaceChains,
    junctionEndpoint,
    junctionSource,
    paintHex,
    sourceDistance,
} from "./junction-source-support.js";

const { createTracer } = createRequire(import.meta.url)("../tracer.js");
const options = { colors: 3, noise: 0, minArea: 0, debug: true };

function expectValid(result, shape, regions) {
    expect(result.stats.palette.slice().sort()).toEqual(shape.paints.map(paintHex).sort());
    expect(result.stats.regions).toBe(regions);
    expect(result.stats.validation).toStartWith("passed");
    expect(result.stats.fallbackChains).toBe(0);
    expect(result.stats.sampleFallbackChains).toBe(0);
}

test("independent source rays recover a sharp shared junction", () => {
    const shape = junctionSource();
    const result = createTracer().trace(shape.input, options);
    expectValid(result, shape, 4);
    const endpoint = junctionEndpoint(result, shape);
    expect(Math.hypot(endpoint.x, endpoint.y)).toBeLessThan(.05);
    expect(contourError(result, shape)).toBeLessThan(.05);

    const shared = result.debug.chains.flatMap(chain => {
        const ends = [[chain.raw[0], chain.segments[0].a], [chain.raw.at(-1), chain.segments.at(-1).b]];
        return ends.filter(([raw]) => {
            const point = shape.local(raw);
            return Math.hypot(point.x, point.y) < 1.5;
        }).map(([, point]) => point);
    });
    expect(shared).toHaveLength(3);
    for (const point of shared) {
        expect(Math.hypot(point.x - shared[0].x, point.y - shared[0].y)).toBeLessThan(1e-8);
    }
});

test("straight outer rays preserve the curved end of a real thin shade", () => {
    const shape = junctionSource({ rotation: .17, slope: 0, cutBend: .25 });
    const result = createTracer().trace(shape.input, options);
    expectValid(result, shape, 4);

    // The authored end is x = y^2/4, 0 <= y <= 3. A straight local wedge
    // previously fit the RGB while shifting this paint end along the outer edge.
    const cuts = interfaceChains(result, shape, 1, 2).map(chain => chain.flat.map(shape.local));
    const error = Math.max(...Array.from({ length: 25 }, (_, i) => {
        const y = shape.shadeWidth * i / 24;
        return sourceDistance({ x: y * y / 4, y }, cuts);
    }));
    expect(error).toBeLessThan(.25);
    const endpoint = junctionEndpoint(result, shape);
    expect(Math.hypot(endpoint.x, endpoint.y)).toBeLessThan(.3);
    expect(contourError(result, shape)).toBeLessThan(.05);
});

test.each([1, 4])("a smooth low-contrast junction retains its authored position (radius %s)", bendRadius => {
    const shape = junctionSource({
        rotation: .17,
        bendRadius,
        paints: [[180, 180, 180], [165, 174, 180], [174, 180, 165]],
    });
    const result = createTracer().trace(shape.input, options);
    expectValid(result, shape, 4);

    // The outer contour is smooth: y = (sqrt(x^2 + radius^2) - radius)/2.
    // Its distant support lines intersect away from the true paint junction.
    // A regularized fit can move the junction toward that intersection while
    // increasing source RGB error; the displacement bound rejects this fit.
    const endpoint = junctionEndpoint(result, shape);
    expect(Math.hypot(endpoint.x, endpoint.y)).toBeLessThan(.3);
    if (bendRadius === 1) expect(contourError(result, shape)).toBeLessThan(.2);
});

test.each([.49, 1.13])("a nearby fourth face is preserved at the junction (rotation %s)", rotation => {
    const island = { x: .5, y: 2.3, radius: .75 };
    const shape = junctionSource({ rotation, island });
    const result = createTracer().trace(shape.input, options);
    expectValid(result, shape, 5);
    const componentAt = point => {
        const p = shape.world(point);
        return result.debug.componentIds[Math.floor(p.y) * shape.input.width + Math.floor(p.x)];
    };
    const islandFace = componentAt(island);
    const backgroundFace = componentAt({ x: 0, y: -4 });
    expect(islandFace).not.toBe(backgroundFace);
    expect(result.stats.palette[result.debug.faces[islandFace].color]).toBe(paintHex(shape.paints[0]));
    expect(result.debug.loops[islandFace]).toHaveLength(1);

    // This is a fourth component of an existing paint, not a fourth RGB color.
    // The three-ray model must not replace local samples in its neighborhood.
    const endpoints = interfaceChains(result, shape, 1, 2).flatMap(chain =>
        [[chain.raw[0], chain.samples[0]], [chain.raw.at(-1), chain.samples.at(-1)]]);
    const [raw, sampled] = endpoints.reduce((best, entry) => {
        const a = shape.local(entry[0]);
        const b = shape.local(best[0]);
        return Math.hypot(a.x, a.y) < Math.hypot(b.x, b.y) ? entry : best;
    });
    const nearbyFaces = new Set();
    for (let y = raw.y - 2; y < raw.y + 2; y++) {
        for (let x = raw.x - 2; x < raw.x + 2; x++) {
            nearbyFaces.add(result.debug.componentIds[y * shape.input.width + x]);
        }
    }
    expect(nearbyFaces.size).toBe(4);
    expect(nearbyFaces.has(islandFace)).toBe(true);
    expect(Math.hypot(sampled.x - raw.x, sampled.y - raw.y)).toBeLessThan(1e-8);
});
