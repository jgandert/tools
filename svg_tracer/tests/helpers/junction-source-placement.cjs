'use strict';

// Intersect the white SVG exterior with lines of constant authored u.
// The tracer exports absolute M/L/C/A/Z commands and all-line polygons.
const assert = require('node:assert/strict');
const stations = 2001;

function intervals(a, b, at, turns = []) {
    const interior = [...new Set(turns.filter(t => t > 0 && t < 1))].sort((x, y) => x - y);
    const knots = [0, ...interior, 1];
    // Keep emitted endpoints exact so consecutive commands share their vertex.
    const points = [a, ...interior.map(at), b];
    return knots.slice(1).map((end, i) => ({
        start: knots[i], end, a: points[i], b: points[i + 1], at,
    })).filter(p => p.a[0] !== p.b[0] || p.a[1] !== p.b[1]);
}

function line(a, b) {
    return intervals(a, b, t => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
}

function quadraticRoots(a, b, c) {
    if (a === 0) return b === 0 ? [] : [-c / b];
    const discriminant = b * b - 4 * a * c;
    if (discriminant < 0) return [];
    if (discriminant === 0) return [-b / (2 * a)];
    const q = -.5 * (b + (b < 0 ? -1 : 1) * Math.sqrt(discriminant));
    return [q / a, c / q];
}

function cubic(a, b, c, d) {
    const coefficients = k => [-a[k] + 3 * b[k] - 3 * c[k] + d[k],
        3 * (a[k] - 2 * b[k] + c[k]), 3 * (b[k] - a[k]), a[k]];
    const u = coefficients(0), v = coefficients(1);
    const value = (coeff, t) => ((coeff[0] * t + coeff[1]) * t + coeff[2]) * t + coeff[3];
    const turns = [u, v].flatMap(([p, q, r]) => quadraticRoots(3 * p, 2 * q, r));
    return intervals(a, d, t => [value(u, t), value(v, t)], turns);
}

function arc(a, b, rx, ry, degrees, large, sweep, local) {
    if (a[0] === b[0] && a[1] === b[1]) return [];
    if (!rx || !ry) return line(local(a), local(b));
    // SVG endpoint-to-center conversion in the emitted coordinate frame.
    const angle = degrees * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
    const dx = (a[0] - b[0]) / 2, dy = (a[1] - b[1]) / 2;
    const x = cos * dx + sin * dy, y = cos * dy - sin * dx;
    const scale = Math.max(1, Math.hypot(x / rx, y / ry));
    rx *= scale;
    ry *= scale;
    const nx = x / rx, ny = y / ry, norm = nx * nx + ny * ny;
    const offset = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (1 - norm) / norm));
    const ox = offset * ny, oy = -offset * nx;
    const cx = (a[0] + b[0]) / 2 + cos * rx * ox - sin * ry * oy;
    const cy = (a[1] + b[1]) / 2 + sin * rx * ox + cos * ry * oy;
    const start = Math.atan2(ny - oy, nx - ox);
    let extent = Math.atan2(-ny - oy, -nx - ox) - start;
    if (sweep && extent < 0) extent += 2 * Math.PI;
    if (!sweep && extent > 0) extent -= 2 * Math.PI;

    const center = local([cx, cy]);
    const major = local([cx + cos * rx, cy + sin * rx]);
    const minor = local([cx - sin * ry, cy + cos * ry]);
    const cosine = major.map((n, i) => n - center[i]);
    const sine = minor.map((n, i) => n - center[i]);
    const turns = [];
    for (let axis = 0; axis < 2; axis++) {
        const first = Math.atan2(sine[axis], cosine[axis]);
        const lo = Math.ceil((Math.min(start, start + extent) - first) / Math.PI);
        const hi = Math.floor((Math.max(start, start + extent) - first) / Math.PI);
        for (let k = lo; k <= hi; k++) turns.push((first + k * Math.PI - start) / extent);
    }
    return intervals(local(a), local(b), t => {
        const theta = start + t * extent, c = Math.cos(theta), s = Math.sin(theta);
        return [center[0] + cosine[0] * c + sine[0] * s, center[1] + cosine[1] * c + sine[1] * s];
    }, turns);
}

function whiteContour(svg, local) {
    const shapes = [...svg.matchAll(/<(?:path|polygon)\b[^>]*>/g)]
        .map(m => m[0]).filter(tag => /\bfill="#ffffff"/.test(tag));
    assert(shapes.length, 'The SVG must contain the authored white exterior');
    const result = [];
    for (const tag of shapes) {
        if (tag.startsWith('<polygon')) {
            const points = tag.match(/\bpoints="([^"]+)"/)[1].trim().split(/\s+/)
                .map(pair => local(pair.split(',').map(Number)));
            points.forEach((p, i) => result.push(...line(p, points[(i + 1) % points.length])));
            continue;
        }
        const d = tag.match(/\bd="([^"]+)"/)[1];
        const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g);
        let i = 0, here, first;
        const number = () => {
            const n = Number(tokens[i++]);
            assert(Number.isFinite(n), 'Expected a finite SVG coordinate');
            return n;
        };
        const point = () => [number(), number()];
        while (i < tokens.length) {
            const op = tokens[i++];
            if (op === 'M') { here = first = point(); continue; }
            if (op === 'C') {
                const c1 = point(), c2 = point(), end = point();
                result.push(...cubic(local(here), local(c1), local(c2), local(end)));
                here = end;
            } else if (op === 'A') {
                const rx = number(), ry = number(), angle = number(), large = number(), sweep = number();
                const end = point();
                result.push(...arc(here, end, rx, ry, angle, large, sweep, local));
                here = end;
            } else {
                assert(op === 'L' || op === 'Z', `Unsupported exported command ${op}`);
                const end = op === 'Z' ? first : point();
                result.push(...line(local(here), local(end)));
                here = end;
            }
        }
    }
    return result;
}

function measureExterior(svg, local, edge) {
    const pieces = whiteContour(svg, local);
    let peak = 0, peakAt = 0, missing = 0, multiple = 0;
    for (let i = 0; i < stations; i++) {
        const u = -7 + 14 * i / (stations - 1), target = edge(u);
        let hits = 0, error = 0;
        for (const { start, end, a, b, at } of pieces) {
            // Each piece is monotone in both coordinates. A coincident vertical
            // section inside the local two-pixel window has infinitely many hits.
            if (a[0] === b[0]) {
                if (u === a[0] && Math.min(a[1], b[1]) < target + 2 && Math.max(a[1], b[1]) > target - 2) hits += 2;
                continue;
            }
            // Assign shared vertices to the start of the next directed interval.
            let v = a[1];
            if (u !== a[0]) {
                if (u <= Math.min(a[0], b[0]) || u >= Math.max(a[0], b[0])) continue;
                let lo = start, hi = end;
                for (let step = 0; step < 46; step++) {
                    const mid = (lo + hi) / 2;
                    if ((at(mid)[0] < u) === (a[0] < b[0])) lo = mid;
                    else hi = mid;
                }
                v = at((lo + hi) / 2)[1];
            }
            if (Math.abs(v - target) < 2) { hits++; error = Math.abs(v - target); }
        }
        if (hits === 0) missing++;
        else if (hits > 1) multiple++;
        else if (error >= peak) { peak = error; peakAt = u; }
    }
    return { peak, peakAt, missing, multiple };
}

module.exports = { measureExterior, stations };
