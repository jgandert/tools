/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
import { expect, test } from "bun:test";
import { createRequire } from "node:module";

const { createTracer } = createRequire(import.meta.url)("../tracer.js");
const tracer = createTracer();
const apothemRatio = Math.cos(Math.PI / 6);
function distanceToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function distanceToRing(p, ring) {
    return Math.min(...ring.map((a, i) => distanceToSegment(p, a, ring[(i + 1) % ring.length])));
}

const unit = (x, y) => {
    const length = Math.hypot(x, y);
    return { x: x / length, y: y / length };
};

function segmentTangent(segment, start) {
    if (segment.type === "L") return unit(segment.b.x - segment.a.x, segment.b.y - segment.a.y);
    if (segment.type === "C") {
        return start
            ? unit(segment.c1.x - segment.a.x, segment.c1.y - segment.a.y)
            : unit(segment.b.x - segment.c2.x, segment.b.y - segment.c2.y);
    }
    const angle = segment.start + (start ? 0 : segment.delta);
    const co = Math.cos(segment.angle);
    const si = Math.sin(segment.angle);
    const sign = Math.sign(segment.delta);
    return unit(
        sign * (-segment.rx * Math.sin(angle) * co - segment.ry * Math.cos(angle) * si),
        sign * (-segment.rx * Math.sin(angle) * si + segment.ry * Math.cos(angle) * co),
    );
}

function joinTurn(segments, predicate = () => true) {
    let maximum = 0;
    for (let i = 0; i < segments.length; i++) {
        if (!predicate(segments[i].a)) continue;
        const a = segmentTangent(segments[(i + segments.length - 1) % segments.length], false);
        const b = segmentTangent(segments[i], true);
        maximum = Math.max(maximum, Math.acos(Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y))));
    }
    return maximum;
}

// A regular hexagon offset by a disk has known straight sides and circular
// corners. Coverage comes from point containment, independently of the fitter.
function hexagon({ radius, round = 0, rotation = 0, offset = [.23, -.17], samples = 4 }) {
    const width = Math.ceil(radius * 2 + 16);
    const height = width;
    const cx = width / 2 + offset[0];
    const cy = height / 2 + offset[1];
    const co = Math.cos(rotation);
    const si = Math.sin(rotation);
    const local = p => ({ x: (p.x - cx) * co + (p.y - cy) * si, y: -(p.x - cx) * si + (p.y - cy) * co });
    const innerRadius = radius - round / apothemRatio;
    const vertices = Array.from({ length: 6 }, (_, i) => ({
        x: innerRadius * Math.cos(i * Math.PI / 3),
        y: innerRadius * Math.sin(i * Math.PI / 3),
    }));
    const normals = Array.from({ length: 6 }, (_, i) => ({ x: Math.cos((i + .5) * Math.PI / 3), y: Math.sin((i + .5) * Math.PI / 3) }));
    const inside = p => {
        if (normals.every(n => p.x * n.x + p.y * n.y <= innerRadius * apothemRatio)) return true;
        if (!round) return false;
        return distanceToRing(p, vertices) <= round;
    };
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let coverage = 0;
            for (let sy = 0; sy < samples; sy++) {
                for (let sx = 0; sx < samples; sx++) {
                    if (inside(local({ x: x + (sx + .5) / samples, y: y + (sy + .5) / samples }))) coverage++;
                }
            }
            if (coverage) data.set([37, 116, 201, Math.round(255 * coverage / samples ** 2)], (y * width + x) * 4);
        }
    }
    return { input: { width, height, data }, local, vertices, normals };
}

function contour(config) {
    const shape = hexagon(config);
    const result = tracer.trace(shape.input, { debug: true });
    const chains = result.debug.chains.filter(chain => chain.left >= 0 && chain.right >= 0);
    const context = JSON.stringify({ config, stats: result.stats });
    expect(result.stats.validation, context).toStartWith("passed");
    expect(result.stats.colors, context).toBe(1);
    expect(result.stats.visibleRegions, context).toBe(1);
    expect(result.stats.fallbackChains, context).toBe(0);
    expect(result.stats.sampleFallbackChains, context).toBe(0);
    expect(chains.length, context).toBe(1);
    return { ...shape, chain: chains[0], context };
}

function sideOffsets(flat, normal, apothem, extent) {
    const tangent = { x: -normal.y, y: normal.x };
    return Array.from({ length: 25 }, (_, i) => {
        const along = extent * (-.6 + 1.2 * i / 24);
        const origin = { x: normal.x * apothem + tangent.x * along, y: normal.y * apothem + tangent.y * along };
        const hits = [];
        for (let j = 1; j < flat.length; j++) {
            const a = flat[j - 1];
            const b = flat[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const den = normal.x * dy - normal.y * dx;
            if (Math.abs(den) < 1e-10) continue;
            const t = ((a.x - origin.x) * dy - (a.y - origin.y) * dx) / den;
            const u = ((a.x - origin.x) * normal.y - (a.y - origin.y) * normal.x) / den;
            if (u >= 0 && u <= 1 && Math.abs(t) < 2) hits.push(t);
        }
        expect(hits.length).toBeGreaterThan(0);
        return hits.reduce((a, b) => Math.abs(a) < Math.abs(b) ? a : b);
    });
}

const configurations = [
    { radius: 24, rotation: 0, offset: [0, 0] },
    { radius: 36, rotation: .17 },
    { radius: 64, rotation: .49, offset: [-.31, .27] },
    { radius: 96, rotation: 1.13 },
    { radius: 48, rotation: .73, samples: 1 },
];

test.each(configurations)("sharp hexagon sides stay straight: radius $radius, rotation $rotation", config => {
    const { chain, local, normals, vertices, context } = contour(config);
    const flat = chain.flat.map(local);
    for (const n of normals) {
        const offsets = sideOffsets(flat, n, config.radius * apothemRatio, config.radius / 2);
        const bow = Math.max(...offsets) - Math.min(...offsets);
        expect(bow, context).toBeLessThan(.25);
        expect(Math.max(...offsets.map(Math.abs)), context).toBeLessThan(.4);
    }
    expect(chain.segments.length, context).toBeLessThanOrEqual(8);
    for (const vertex of vertices) {
        expect(distanceToRing(vertex, flat), context).toBeLessThan(.65);
        const nearVertex = p => {
            const q = local(p);
            return Math.hypot(q.x - vertex.x, q.y - vertex.y) < .65;
        };
        expect(joinTurn(chain.segments, nearVertex), context).toBeGreaterThan(.8);
    }
});

test.each(configurations)("rounded hexagon corners stay smooth: radius $radius, rotation $rotation", config => {
    const round = config.radius * .3;
    const { chain, local, normals, vertices, context } = contour({ ...config, round });
    const flat = chain.flat.map(local);
    for (const n of normals) {
        const offsets = sideOffsets(flat, n, config.radius * apothemRatio, (config.radius - round / apothemRatio) / 2);
        // Existing mixed fits and small circle hypotheses can spend part of
        // the distance budget on side bow. Keep a bound alongside smoothness.
        expect(Math.max(...offsets) - Math.min(...offsets), context).toBeLessThan(1.25);
    }
    expect(Math.max(...flat.map(p => Math.abs(distanceToRing(p, vertices) - round))), context).toBeLessThan(1.3);
    expect(joinTurn(chain.segments), context).toBeLessThan(.2);
});
