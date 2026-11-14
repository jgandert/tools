/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
import { expect, test } from "bun:test";
import { createRequire } from "node:module";

const { createTracer } = createRequire(import.meta.url)("../tracer.js");
const tracer = createTracer();
const bodyColor = [37, 116, 201];
const capColor = [225, 105, 52];
const sampleGrid = 4;

function makeD({ radius, rotation, offset, split = false, sharpCap = false }) {
    const length = 1.2 * radius;
    const cosine = Math.cos(rotation);
    const sine = Math.sin(rotation);
    const localCenterX = (radius - length) / 2;
    const halfWidth = Math.abs(cosine) * (length + radius) / 2 + Math.abs(sine) * radius;
    const halfHeight = Math.abs(sine) * (length + radius) / 2 + Math.abs(cosine) * radius;
    const width = Math.ceil(2 * halfWidth + 20);
    const height = Math.ceil(2 * halfHeight + 20);
    const center = { x: width / 2 + offset[0], y: height / 2 + offset[1] };
    const localPoint = point => {
        const x = point.x - center.x;
        const y = point.y - center.y;
        return { x: cosine * x + sine * y + localCenterX, y: -sine * x + cosine * y };
    };
    const imagePoint = point => {
        const x = point.x - localCenterX;
        return {
            x: center.x + cosine * x - sine * point.y,
            y: center.y + sine * x + cosine * point.y,
        };
    };
    const contains = point => point.x <= 0
        ? point.x >= -length && Math.abs(point.y) <= radius
        : sharpCap ? point.x + Math.abs(point.y) <= radius : Math.hypot(point.x, point.y) <= radius;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let bodySamples = 0;
            let capSamples = 0;
            for (let sy = 0; sy < sampleGrid; sy++) {
                for (let sx = 0; sx < sampleGrid; sx++) {
                    const point = localPoint({
                        x: x + (sx + .5) / sampleGrid,
                        y: y + (sy + .5) / sampleGrid,
                    });
                    if (!contains(point)) continue;
                    if (split && point.x > 0) capSamples++;
                    else bodySamples++;
                }
            }
            const covered = bodySamples + capSamples;
            if (!covered) continue;
            const offsetAt = (y * width + x) * 4;
            for (let channel = 0; channel < 3; channel++) {
                data[offsetAt + channel] = Math.round(
                    (bodySamples * bodyColor[channel] + capSamples * capColor[channel]) / covered,
                );
            }
            data[offsetAt + 3] = Math.round(255 * covered / sampleGrid ** 2);
        }
    }

    return { input: { width, height, data }, length, radius, sharpCap, localPoint, imagePoint };
}

function pointSegmentDistance(point, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const denominator = dx * dx + dy * dy;
    const t = denominator ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / denominator)) : 0;
    return Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy);
}

function distanceToD(point, shape) {
    const { length, radius } = shape;
    const top = pointSegmentDistance(point, { x: -length, y: -radius }, { x: 0, y: -radius });
    const bottom = pointSegmentDistance(point, { x: -length, y: radius }, { x: 0, y: radius });
    const left = pointSegmentDistance(point, { x: -length, y: -radius }, { x: -length, y: radius });
    const cap = shape.sharpCap
        ? Math.min(
            pointSegmentDistance(point, { x: 0, y: -radius }, { x: radius, y: 0 }),
            pointSegmentDistance(point, { x: radius, y: 0 }, { x: 0, y: radius }),
        )
        : point.x >= 0
        ? Math.abs(Math.hypot(point.x, point.y) - radius)
        : Math.min(Math.hypot(point.x, point.y + radius), Math.hypot(point.x, point.y - radius));
    return Math.min(top, bottom, left, cap);
}

function sourceBoundary(shape) {
    const { length, radius } = shape;
    const points = [];
    const straightSamples = Math.ceil(length / .5);
    const arcSamples = Math.ceil(Math.PI * radius / .5);
    for (let i = 0; i <= straightSamples; i++) points.push({ x: -length + length * i / straightSamples, y: -radius });
    for (let i = 1; i <= arcSamples; i++) {
        if (shape.sharpCap) {
            const t = 2 * i / arcSamples;
            points.push({ x: radius * (t <= 1 ? t : 2 - t), y: radius * (t - 1) });
        } else {
            const angle = -Math.PI / 2 + Math.PI * i / arcSamples;
            points.push({ x: radius * Math.cos(angle), y: radius * Math.sin(angle) });
        }
    }
    for (let i = 1; i <= straightSamples; i++) points.push({ x: -length * i / straightSamples, y: radius });
    for (let i = 1; i < Math.ceil(2 * radius / .5); i++) {
        points.push({ x: -length, y: radius - 2 * radius * i / Math.ceil(2 * radius / .5) });
    }
    return points;
}

function samplePolyline(points) {
    const samples = [];
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const count = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / .5));
        for (let step = 0; step <= count; step++) {
            const t = step / count;
            samples.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
        }
    }
    return samples;
}

function distanceToPolylines(point, polylines) {
    let best = Infinity;
    for (const points of polylines) {
        for (let i = 1; i < points.length; i++) {
            best = Math.min(best, pointSegmentDistance(point, points[i - 1], points[i]));
        }
    }
    return best;
}

function contourError(polylines, shape) {
    const output = polylines.flatMap(samplePolyline);
    const source = sourceBoundary(shape);
    const outputError = Math.max(...output.map(point => distanceToD(point, shape)));
    const sourceError = Math.max(...source.map(point => distanceToPolylines(point, polylines)));
    return Math.max(outputError, sourceError);
}

function expectContourClose(polylines, shape, context) {
    // Allow a rasterization margin beyond the default 1.25px fit tolerance.
    // Both distance directions use samples at most half a pixel apart.
    expect(contourError(polylines, shape), context).toBeLessThan(1.6);
}

function tangent(segment, start) {
    let x;
    let y;
    if (segment.type === "L") {
        x = segment.b.x - segment.a.x;
        y = segment.b.y - segment.a.y;
    } else if (segment.type === "C") {
        x = start ? segment.c1.x - segment.a.x : segment.b.x - segment.c2.x;
        y = start ? segment.c1.y - segment.a.y : segment.b.y - segment.c2.y;
    } else {
        const angle = segment.start + (start ? 0 : segment.delta);
        const cosine = Math.cos(segment.angle);
        const sine = Math.sin(segment.angle);
        const direction = Math.sign(segment.delta);
        x = direction * (-segment.rx * Math.sin(angle) * cosine - segment.ry * Math.cos(angle) * sine);
        y = direction * (-segment.rx * Math.sin(angle) * sine + segment.ry * Math.cos(angle) * cosine);
    }
    const length = Math.hypot(x, y) || 1;
    return { x: x / length, y: y / length };
}

function angleDegrees(a, b) {
    return Math.acos(Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y))) * 180 / Math.PI;
}

function capJoinAngles(chains, shape) {
    const angles = [];
    for (const chain of chains) {
        const segments = chain.segments;
        const closed = Math.hypot(
            segments[0].a.x - segments.at(-1).b.x,
            segments[0].a.y - segments.at(-1).b.y,
        ) < 1e-6;
        for (let i = closed ? 0 : 1; i < segments.length; i++) {
            const point = shape.localPoint(segments[i].a);
            const onArc = point.x >= -2 && Math.abs(Math.hypot(point.x, point.y) - shape.radius) <= 2.5;
            if (!onArc) continue;
            angles.push(angleDegrees(
                tangent(segments[(i + segments.length - 1) % segments.length], false),
                tangent(segments[i], true),
            ));
        }
    }
    return angles;
}

function faceAtLocal(result, shape, point) {
    const image = shape.imagePoint(point);
    return result.debug.componentIds[Math.floor(image.y) * shape.input.width + Math.floor(image.x)];
}

function externalChains(result, face, outside) {
    return result.debug.chains.filter(chain =>
        (chain.left === face && chain.right === outside) || (chain.right === face && chain.left === outside),
    );
}

function localFlats(chains, shape) {
    return chains.map(chain => chain.flat.map(shape.localPoint));
}

function sideOffsets(polylines, shape, sign) {
    const offsets = [];
    for (let i = 0; i < 15; i++) {
        const origin = { x: -shape.length * (.8 - .6 * i / 14), y: sign * shape.radius };
        const hits = [];
        for (const points of polylines) {
            for (let j = 1; j < points.length; j++) {
                const a = points[j - 1];
                const b = points[j];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const determinant = -dx;
                if (Math.abs(determinant) < 1e-10) continue;
                const ax = a.x - origin.x;
                const ay = a.y - origin.y;
                const t = (ax * dy - ay * dx) / determinant;
                const u = ax / determinant;
                if (u >= -1e-8 && u <= 1 + 1e-8 && Math.abs(t) < 3) hits.push(t);
            }
        }
        expect(hits.length, JSON.stringify({ origin, sign })).toBeGreaterThan(0);
        offsets.push(hits.reduce((best, hit) => Math.abs(hit) < Math.abs(best) ? hit : best));
    }
    return offsets;
}

function traceD(config) {
    const shape = makeD(config);
    const result = tracer.trace(shape.input, config.split ? { colors: 2, debug: true } : { debug: true });
    const outside = faceAtLocal(result, shape, { x: shape.radius + 6, y: 0 });
    const rectangle = faceAtLocal(result, shape, { x: -shape.length / 2, y: 0 });
    const cap = config.split ? faceAtLocal(result, shape, { x: shape.radius / 2, y: 0 }) : rectangle;
    const context = JSON.stringify({ config, stats: result.stats });
    expect(result.stats.validation, context).toStartWith("passed");
    expect(result.stats.colors, context).toBe(config.split ? 2 : 1);
    expect(result.stats.visibleRegions, context).toBe(config.split ? 2 : 1);
    expect(result.stats.fallbackChains, context).toBe(0);
    expect(result.stats.sampleFallbackChains, context).toBe(0);
    expect(rectangle, context).not.toBe(outside);
    expect(cap, context).not.toBe(outside);
    if (config.split) expect(cap, context).not.toBe(rectangle);
    const rectangleChains = externalChains(result, rectangle, outside);
    const capChains = config.split ? externalChains(result, cap, outside) : [];
    const contourChains = config.split ? [...rectangleChains, ...capChains] : rectangleChains;
    expect(contourChains.length, context).toBeGreaterThan(0);
    return { shape, result, rectangleChains, capChains, contourChains, context };
}

function expectStraightSides(polylines, shape, context) {
    // Samples avoid corners; allow the default fitting budget while rejecting a
    // one-pixel bow that is much larger than the 4x coverage uncertainty.
    for (const sign of [-1, 1]) {
        const offsets = sideOffsets(polylines, shape, sign);
        expect(Math.max(...offsets) - Math.min(...offsets), context).toBeLessThan(1);
        expect(Math.max(...offsets.map(Math.abs)), context).toBeLessThan(1.5);
    }
}

function expectSmoothCap(chains, shape, context) {
    const angles = capJoinAngles(chains, shape);

    // Contour distance alone can accept a faceted arc. Also require actual
    // curves and bound tangent changes at every interior cap join.
    expect(chains.some(chain => chain.segments.some(segment => segment.type !== "L")), context).toBe(true);
    expect(Math.max(0, ...angles), context).toBeLessThan(15);
}

const freeLoop = { radius: 24, rotation: .37, offset: [.23, -.17] };

test("a free-loop D keeps its analytic semicircle and straight sides", () => {
    const traced = traceD(freeLoop);
    const polylines = localFlats(traced.contourChains, traced.shape);
    expectContourClose(polylines, traced.shape, traced.context);
    expectStraightSides(polylines, traced.shape, traced.context);
    expectSmoothCap(traced.contourChains, traced.shape, traced.context);
});

const splitD = { radius: 40, rotation: .83, offset: [-.31, .27], split: true };

function exteriorJunctionEnds(traced, sign) {
    const { shape, contourChains } = traced;
    const atJunction = [];
    for (const chain of contourChains) {
        for (const start of [true, false]) {
            const segment = start ? chain.segments[0] : chain.segments.at(-1);
            const point = start ? segment.a : segment.b;
            const local = shape.localPoint(point);
            if (Math.hypot(local.x, local.y - sign * shape.radius) > 2) continue;
            const direction = tangent(segment, start);
            atJunction.push({ point, direction: { x: direction.x * (start ? 1 : -1), y: direction.y * (start ? 1 : -1) } });
        }
    }
    return atJunction;
}

function expectSmoothJunctions(traced) {
    const { shape, rectangleChains, capChains, result, context } = traced;
    for (const sign of [-1, 1]) {
        const atJunction = exteriorJunctionEnds(traced, sign);
        expect(atJunction.length, context).toBe(2);
        const [a, b] = atJunction;
        expect(Math.hypot(a.point.x - b.point.x, a.point.y - b.point.y), context).toBeLessThan(1e-8);
        expect(angleDegrees(a.direction, { x: -b.direction.x, y: -b.direction.y }), context).toBeLessThan(5);

        const interfaces = result.debug.chains.filter(chain => !rectangleChains.includes(chain) && !capChains.includes(chain));
        expect(interfaces.some(chain => chain.segments.some(segment =>
            [segment.a, segment.b].some(point => Math.hypot(point.x - a.point.x, point.y - a.point.y) < 1e-8),
        )), context).toBe(true);

        for (const chain of [...rectangleChains, ...capChains]) {
            for (let i = 1; i < chain.segments.length; i++) {
                const point = shape.localPoint(chain.segments[i].a);
                if (Math.hypot(point.x, point.y - sign * shape.radius) > 2) continue;
                expect(angleDegrees(tangent(chain.segments[i - 1], false), tangent(chain.segments[i], true)), context).toBeLessThan(5);
            }
        }
    }
}

for (const rotation of [.37, .83, 2.4]) {
    test(`a triangular cap preserves sharp paint junctions at rotation ${rotation}`, () => {
        const traced = traceD({ radius: 40, rotation, offset: [-.31, .27], split: true, sharpCap: true });
        const polylines = localFlats(traced.contourChains, traced.shape);
        expectContourClose(polylines, traced.shape, traced.context);
        expectStraightSides(polylines, traced.shape, traced.context);
        for (const sign of [-1, 1]) {
            const endpoints = exteriorJunctionEnds(traced, sign);
            expect(endpoints.length, traced.context).toBe(2);
            const [a, b] = endpoints;
            expect(Math.hypot(a.point.x - b.point.x, a.point.y - b.point.y), traced.context).toBeLessThan(1e-8);
            const turn = angleDegrees(a.direction, { x: -b.direction.x, y: -b.direction.y });
            expect(turn, traced.context).toBeGreaterThan(40);
            expect(turn, traced.context).toBeLessThan(50);

            const interfaces = traced.result.debug.chains.filter(chain =>
                !traced.rectangleChains.includes(chain) && !traced.capChains.includes(chain));
            expect(interfaces.some(chain => chain.segments.some(segment =>
                [segment.a, segment.b].some(point => Math.hypot(point.x - a.point.x, point.y - a.point.y) < 1e-8),
            )), traced.context).toBe(true);
        }
    });
}

for (const [rotation, offset] of [[.83, [-.31, .27]], [0, [.23, -.17]], [.37, [.11, .39]], [1.57, [-.24, -.31]], [2.4, [.37, -.21]], [3.7, [-.19, .13]], [4.71, [.41, .29]], [5.6, [-.33, -.27]]]) {
    test(`split-D junction tangents remain smooth at rotation ${rotation}`, () => {
        const traced = traceD({ radius: 40, rotation, offset, split: true });
        const polylines = localFlats(traced.contourChains, traced.shape);
        expectContourClose(polylines, traced.shape, traced.context);
        expectStraightSides(polylines, traced.shape, traced.context);
        expectSmoothCap(traced.capChains, traced.shape, traced.context);
        expectSmoothJunctions(traced);
    });
}

test("a D split across paints retains its curved cap and outline geometry", () => {
    const traced = traceD(splitD);
    const rectangle = localFlats(traced.rectangleChains, traced.shape);
    const cap = localFlats(traced.capChains, traced.shape);
    const boundary = [...rectangle, ...cap];
    const context = traced.context;

    expectContourClose(boundary, traced.shape, context);
    expectStraightSides(rectangle, traced.shape, context);
    expectSmoothCap(traced.capChains, traced.shape, context);
    expect(traced.result.stats.guideCount, context).toBeGreaterThan(0);

    expectSmoothJunctions(traced);
});
