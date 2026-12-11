import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'bun:test';

const source = fs.readFileSync(process.env.TRACER_CORE || path.join(import.meta.dirname, '..', 'tracer.js'), 'utf8');
function load(names, sample = null) {
    assert(source.includes('return {trace};'));
    let code = source.replace('return {trace};', 'return {' + names + '};');
    if (sample) {
        const observed = code.replace(/function ellipsePoint\(m,t\)\s*\{/, '$&observe(m);');
        assert.notEqual(observed, code);
        code = observed;
    }
    return new Function('observe', code + '\nreturn createTracer();')(sample);
}
const core = load('trace,closedPrimitive,ellipseArcFit,fitSpan,nearestPolyline,clearancePreserved,segmentDistance');
const tau = 2 * Math.PI;
function model(rx, ry, degrees, cx = 600, cy = 600) {
    return { rx, ry, angle: degrees * Math.PI / 180, cx, cy };
}
function ellipse(m, t) {
    const x = m.rx * Math.cos(t), y = m.ry * Math.sin(t);
    return { x: m.cx + x * Math.cos(m.angle) - y * Math.sin(m.angle),
        y: m.cy + x * Math.sin(m.angle) + y * Math.cos(m.angle) };
}
function tangent(m, t) {
    const x = -m.rx * Math.sin(t), y = m.ry * Math.cos(t), length = Math.hypot(x, y);
    return { x: (x * Math.cos(m.angle) - y * Math.sin(m.angle)) / length,
        y: (x * Math.sin(m.angle) + y * Math.cos(m.angle)) / length };
}
const openArc = (m, n = 251) => Array.from({ length: n }, (_, i) => ellipse(m, -1.3 + 2.5 * i / (n - 1)));
const closedRing = (m, n) => {
    const points = Array.from({ length: n }, (_, i) => ellipse(m, tau * i / n));
    points.push(points[0]);
    return points;
};
function expectOrientation(fit, m) {
    assert(fit, 'expected a fitted ellipse');
    assert(Math.abs(Math.sin(fit.angle - m.angle)) < 2e-7);
    assert(Math.abs(fit.rx - m.rx) < .001 && Math.abs(fit.ry - m.ry) < .001);
    assert(Math.hypot(fit.cx - m.cx, fit.cy - m.cy) < .002);
}

test('a shallow two-pixel band rejects its million-pixel circle before sampling', () => {
    const width = 8000, height = 16, data = new Uint8ClampedArray(width * height * 4);
    for (let x = 4; x <= 7995; x++) {
        const y = Math.round(2 + 6 * (2 * (x - 4) / 7991 - 1) ** 2);
        data[4 * (width * y + x) + 3] = data[4 * (width * (y + 1) + x) + 3] = 255;
    }
    const observed = load('trace', m => {
        if (!('sweep' in m)) assert(Math.max(m.rx, m.ry) < width, 'sampling an impossible complete ellipse');
    });
    const result = observed.trace({ width, height, data },
        { colors: 1, noise: 0, minArea: 0, tolerance: 2, preserveDetails: false });
    assert.equal(result.stats.visibleRegions, 1);
    assert.match(result.stats.validation, /^passed/);
    assert.match(result.svg, /fill="#000000"/);
});

test('closed-model bounds include the actual sampling sagitta and tolerance', () => {
    const extent = m => Math.hypot(m.rx * Math.cos(m.angle), m.ry * Math.sin(m.angle));
    for (const m of [model(10.1, 10.1, 0, 22, 14), model(10.1, 5.6, 15, 22, 14)]) {
        const raw = [], tolerance = .2;
        for (let i = 0; i < 43; i++) {
            const p = ellipse(m, tau * i / 43), cap = p.x < m.cx - .97 * extent(m);
            if (cap) p.x += .195;
            // Extra observations on the other sides keep the fit close to the authored model.
            for (let j = 0; j < (cap ? 1 : 20); j++) raw.push(p);
        }
        raw.push(raw[0]);
        const fit = core.closedPrimitive(raw, tolerance);
        assert.equal(fit?.type, m.rx === m.ry ? 'circle' : 'ellipse');
        const xMin = Math.min(...raw.map(p => p.x));
        assert(xMin - (fit.model.cx - extent(fit.model)) > tolerance + .01,
            'the measured polygon fits even though the continuous extremum exceeds the tolerance');
    }
});

test('both directions of near-axis rings and open arcs retain a valid fitted orientation', () => {
    for (const degrees of [-.3, .3, 89.7, 89.94, 90.3]) {
        const m = model(500, 55, degrees), ring = closedRing(m, 1440), arc = openArc(m, 800);
        for (const reverse of [false, true]) {
            const points = reverse ? ring.slice().reverse() : ring;
            const fit = core.closedPrimitive(points, .15);
            assert.equal(fit?.type, 'ellipse');
            expectOrientation(fit.model, m);
            assert.equal(fit.segments.length, 2);
            assert(fit.segments.every(s => s.sweep === (reverse ? 0 : 1) && Math.abs(s.delta) === Math.PI));
            const span = reverse ? arc.slice().reverse() : arc, open = core.ellipseArcFit(span, .15);
            expectOrientation(open, m);
            assert.deepEqual([open.a, open.b], [span[0], span.at(-1)]);
            assert.equal(open.sweep, reverse ? 0 : 1);
        }
    }
});

test('axis preference, anchored tangents, and open-arc aspect limits survive axis normalization', () => {
    const fitted = model(50, 10, .3, 100, 100), arc = openArc(fitted);
    assert.equal(core.ellipseArcFit(arc, 1).angle, 0, 'the simple candidate fits without tangent constraints');
    const span = core.fitSpan(arc, 1, tangent(fitted, -1.3), tangent(fitted, 1.2));
    assert.equal(span.length, 1);
    assert.equal(span[0].type, 'A');
    expectOrientation(span[0], fitted);
    for (const degrees of [0, .3, 89.7, 90]) {
        const aligned = core.closedPrimitive(closedRing(model(50, 10, degrees), 300), 1);
        assert.equal(aligned.type, 'ellipse');
        assert.equal(aligned.model.angle, 0);
        const vertical = degrees > 45;
        assert.deepEqual([aligned.model.rx, aligned.model.ry], vertical ? [10, 50] : [50, 10]);
        assert(core.ellipseArcFit(openArc(model(72, 6, degrees)), 1), '12:1 is supported');
        assert.equal(core.ellipseArcFit(openArc(model(84, 6, degrees)), 1), null, '14:1 exceeds the open-arc limit');
    }
});

test('antipodal endpoints produce a single elliptical half arc in either direction', () => {
    const m = model(24, 8, 0, 80, 60);
    const points = Array.from({ length: 101 }, (_, i) => ellipse(m, Math.PI * i / 100));
    for (const span of [points, points.slice().reverse()]) {
        const segments = core.fitSpan(span, .15);
        assert.equal(segments.length, 1);
        const s = segments[0];
        assert.equal(s.type, 'A');
        expectOrientation(s, m);
        assert.deepEqual([s.a, s.b], [span[0], span.at(-1)]);
        assert(Math.abs(Math.abs(s.delta) - Math.PI) < 1e-12);
        assert.equal(s.sweep, span === points ? 1 : 0);
    }
});

test('near-horizontal and near-vertical raster ellipses serialize as closed rotated paths', () => {
    for (const degrees of [.4, 89.6]) {
        const width = degrees < 45 ? 420 : 80, height = degrees < 45 ? 80 : 420;
        const m = model(200, 30, degrees, width / 2 + .2, height / 2 + .3);
        const data = new Uint8ClampedArray(width * height * 4), co = Math.cos(m.angle), si = Math.sin(m.angle);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            let painted = 0;
            for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
                const dx = x + (i + .5) / 4 - m.cx, dy = y + (j + .5) / 4 - m.cy;
                if (((co * dx + si * dy) / m.rx) ** 2 + ((-si * dx + co * dy) / m.ry) ** 2 <= 1) painted++;
            }
            data[4 * (width * y + x) + 3] = Math.round(255 * painted / 16);
        }
        const result = core.trace({ width, height, data }, { colors: 1, noise: 0, minArea: 0,
            tolerance: .35, preserveDetails: false, debug: true });
        assert.equal(result.stats.primitives.ellipse, 1);
        assert.equal(result.stats.elements.arcs, 2);
        assert.equal(result.stats.elements.path, 1);
        assert.equal(result.stats.fallbackChains, 0);
        const arcs = result.debug.chains.flatMap(c => c.segments.filter(s => s.type === 'A'));
        assert(Math.abs(Math.sin(arcs[0].angle - m.angle)) < .002);
        assert.deepEqual([arcs[0].a, arcs[0].b], [arcs[1].b, arcs[1].a]);
        assert.match(result.svg, /<path[^>]*d="M[^"]*A[^"]*A[^"]*Z"/);
    }
});

test('resampling collinear edges preserves the earliest equidistant projection and clearance', () => {
    const anchors = [[-3, 2], [-10, 24], [3, 24], [3, 2]].map(([x, y]) => ({ x: x / 4, y: y / 4 }));
    const points = [anchors[0]], q = { x: 0, y: 0 };
    for (let i = 0; i < 3; i++) {
        const n = [40, 20, 20][i], a = anchors[i], b = anchors[i + 1];
        for (let j = 1; j <= n; j++) points.push({ x: a.x + (b.x - a.x) * j / n, y: a.y + (b.y - a.y) * j / n });
    }
    for (const p of [points, points.filter((_, i) => i !== 4), points.filter((_, i) => i !== 4 && i !== 5)]) {
        const hit = {};
        assert.equal(core.nearestPolyline(q, p, hit), Math.sqrt(13) / 4);
        assert.deepEqual(hit, anchors[0]);
        assert(core.clearancePreserved([p[0], q, ...p.slice(1)], p, 1.25));
    }
});

test('endpoint projections stay inside the cached bounds on non-dyadic segments', () => {
    const q = { x: 1, y: 20 }, a = { x: 100, y: 20 }, b = { x: 1.1, y: 20 };
    const projection = { q: {} };
    assert.equal(core.segmentDistance(q, a, b, projection), b.x - q.x);
    assert.deepEqual(projection, { q: b, t: 1 });
    const competing = { x: 1.099999999999995, y: 20 };
    for (const n of [79, 80, 81]) {
        const points = [a, b, ...Array(n - 17).fill({ x: 1.1, y: 25 }), ...Array(15).fill(competing)];
        const hit = {};
        assert.equal(core.nearestPolyline(q, points, hit), competing.x - q.x);
        assert.deepEqual(hit, competing);
    }
});
