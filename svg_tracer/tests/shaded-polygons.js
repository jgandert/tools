/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
import { createRequire } from "node:module";

const { createTracer } = createRequire(import.meta.url)("../tracer.js");
const paints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]];
const apothemRatio = Math.cos(Math.PI / 6);

// A white regular hexagon is cut out of blue. A lighter blue mitered band
// occupies the outside of its right-hand sides, clipped by a vertical line.
// The optional separate swatch supplies an unambiguous interior for that paint.
export function shadedHexagon({ radius = 48, shadeWidth = 3, rotation = .49, offset = [.23, -.17], junction = 0, swatch = true }) {
    const width = Math.ceil(2 * radius + 24);
    const height = width;
    const center = { x: width / 2 + offset[0], y: height / 2 + offset[1] };
    const cosine = Math.cos(rotation);
    const sine = Math.sin(rotation);
    const local = p => ({
        x: cosine * (p.x - center.x) + sine * (p.y - center.y),
        y: -sine * (p.x - center.x) + cosine * (p.y - center.y),
    });
    const world = p => ({
        x: center.x + cosine * p.x - sine * p.y,
        y: center.y + sine * p.x + cosine * p.y,
    });
    const normals = Array.from({ length: 6 }, (_, i) => ({
        x: Math.cos((i + .5) * Math.PI / 3),
        y: Math.sin((i + .5) * Math.PI / 3),
    }));
    const vertices = Array.from({ length: 6 }, (_, i) => ({
        x: radius * Math.cos(i * Math.PI / 3),
        y: radius * Math.sin(i * Math.PI / 3),
    }));
    const apothem = radius * apothemRatio;
    const cut = radius / 2 + junction;
    const paintAt = p => {
        const depth = Math.max(...normals.map(n => p.x * n.x + p.y * n.y)) - apothem;
        if (depth <= 0) return 0;
        return depth <= shadeWidth && p.x >= cut ? 2 : 1;
    };
    const data = new Uint8ClampedArray(width * height * 4);
    const sampleGrid = 4;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const counts = [0, 0, 0];
            for (let sy = 0; sy < sampleGrid; sy++) {
                for (let sx = 0; sx < sampleGrid; sx++) {
                    const p = { x: x + (sx + .5) / sampleGrid, y: y + (sy + .5) / sampleGrid };
                    const paint = swatch && x >= 2 && x < 14 && y >= 2 && y < 14 ? 2 : paintAt(local(p));
                    counts[paint]++;
                }
            }
            const at = (y * width + x) * 4;
            for (let channel = 0; channel < 3; channel++) {
                data[at + channel] = Math.round(counts.reduce((sum, count, paint) => sum + count * paints[paint][channel], 0) / sampleGrid ** 2);
            }
            data[at + 3] = 255;
        }
    }
    const junctionY = cut <= radius / 2 ? apothem : 2 * apothem - Math.sqrt(3) * cut;
    return {
        input: { width, height, data }, local, world, vertices, normals, apothem, cut, shadeWidth, radius,
        junctions: [{ x: cut, y: junctionY }, { x: cut, y: -junctionY }],
    };
}

function distanceToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function distanceToPolylines(p, polylines) {
    let best = Infinity;
    for (const points of polylines) {
        for (let i = 1; i < points.length; i++) {
            best = Math.min(best, distanceToSegment(p, points[i - 1], points[i]));
        }
    }
    return best;
}

function samplePolyline(points) {
    const samples = [];
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / .5));
        for (let step = 0; step <= steps; step++) {
            const t = step / steps;
            samples.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
        }
    }
    return samples;
}

function normalHit(polylines, origin, normal, expected) {
    let best = null;
    for (const points of polylines) {
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1];
            const b = points[i];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const denominator = normal.x * dy - normal.y * dx;
            if (Math.abs(denominator) < 1e-10) continue;
            const t = ((a.x - origin.x) * dy - (a.y - origin.y) * dx) / denominator;
            const u = ((a.x - origin.x) * normal.y - (a.y - origin.y) * normal.x) / denominator;
            if (u < -1e-8 || u > 1 + 1e-8 || Math.abs(t - expected) > 3) continue;
            if (best === null || Math.abs(t - expected) < Math.abs(best - expected)) best = t;
        }
    }
    return best;
}

export function measureShadedHexagon(config, options = {}, tracer = createTracer()) {
    const shape = shadedHexagon(config);
    const result = tracer.trace(shape.input, { ...options, debug: true });
    const { chains, loops, faces, componentIds } = result.debug;
    const center = shape.world({ x: 0, y: 0 });
    const hole = componentIds[Math.floor(center.y) * shape.input.width + Math.floor(center.x)];
    const ring = loops[hole][0];
    const holeChains = ring.map(he => chains[he >> 1]);
    const holeFlats = holeChains.map(c => c.flat.map(shape.local));
    const sourceRing = [...shape.vertices, shape.vertices[0]];
    const sourceError = Math.max(...samplePolyline(sourceRing).map(p => distanceToPolylines(p, holeFlats)));
    const outputError = Math.max(...holeFlats.flatMap(samplePolyline).map(p => distanceToPolylines(p, [sourceRing])));
    const shadeColor = result.stats.palette.indexOf("#4a91da");
    const bodyColor = result.stats.palette.indexOf("#2574c9");
    const shadeOuter = chains.filter(c => {
        const colors = [faces[c.left]?.color, faces[c.right]?.color];
        return shadeColor >= 0 && colors.includes(shadeColor) && colors.includes(bodyColor);
    }).map(c => c.flat.map(shape.local));
    const sides = shape.normals.map(normal => {
        const offsets = [];
        const widths = [];
        let widthProbes = 0;
        for (let i = 0; i < 25; i++) {
            const along = shape.radius / 2 * (-.6 + 1.2 * i / 24);
            const origin = {
                x: normal.x * shape.apothem - normal.y * along,
                y: normal.y * shape.apothem + normal.x * along,
            };
            const inner = normalHit(holeFlats, origin, normal, 0);
            if (inner !== null) offsets.push(inner);
            if (normal.x < .8 || origin.x <= shape.cut + 1) continue;
            widthProbes++;
            const outer = normalHit(shadeOuter, origin, normal, shape.shadeWidth);
            if (inner !== null && outer !== null) widths.push(outer - inner);
        }
        return {
            samples: offsets.length,
            bow: offsets.length ? Math.max(...offsets) - Math.min(...offsets) : null,
            offset: offsets.length ? Math.max(...offsets.map(Math.abs)) : null,
            widthProbes,
            widthSamples: widths.length,
            widthError: widths.length ? Math.max(...widths.map(width => Math.abs(width - shape.shadeWidth))) : null,
        };
    });
    const ordered = ring.flatMap(he => {
        const c = chains[he >> 1];
        return he & 1 ? c.segments.slice().reverse().map(s => ({ a: s.b, b: s.a })) : c.segments;
    });
    const connectionError = Math.max(...ordered.map((s, i) => {
        const next = ordered[(i + 1) % ordered.length];
        return Math.hypot(s.b.x - next.a.x, s.b.y - next.a.y);
    }));
    const chainEvidence = holeChains.map(c => {
        const distances = c.samples.map(p => distanceToPolylines(shape.local(p), [sourceRing]));
        const interior = distances.slice(4, -4);
        return {
            tolerance: c.fitTolerance,
            endpointDistance: Math.max(distances[0], distances.at(-1)),
            interiorDistance: interior.length ? Math.max(...interior) : null,
        };
    });
    return {
        config, options,
        stats: result.stats,
        ringCount: loops[hole].length,
        holePaint: result.stats.palette[faces[hole].color],
        holeChains: holeChains.length,
        types: holeChains.map(c => c.segments.map(s => s.type).join("")),
        connectionError,
        sourceError, outputError, sides, chainEvidence,
        junctionError: shape.junctions.map(p => Math.min(...holeChains.flatMap(c => [c.segments[0].a, c.segments.at(-1).b]).map(q => {
            const local = shape.local(q);
            return Math.hypot(p.x - local.x, p.y - local.y);
        }))),
    };
}
