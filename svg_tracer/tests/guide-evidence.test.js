import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'bun:test';

const source = fs.readFileSync(process.env.TRACER_CORE || path.join(import.meta.dirname, '..', 'tracer.js'), 'utf8');
const names = 'trace,closestEllipseAngle,polygonGuideParts,installPolygonGuides,installPrimitiveGuides,guideRingWithinLimit';
const exposed = source.replace('return {trace};', 'return {' + names + '};');
assert.notEqual(exposed, source);
const core = new Function(exposed + '\nreturn createTracer();')();
const tau = 2 * Math.PI;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function toWorld(m, x, y) {
    const c = Math.cos(m.angle), s = Math.sin(m.angle);
    return { x: m.cx + c*x - s*y, y: m.cy + s*x + c*y };
}
const onEllipse = (m, t) => toWorld(m, m.rx * Math.cos(t), m.ry * Math.sin(t));

// Compare squared distances by their difference. The half-angle identities
// retain precision when neighboring trial points are close or the query is far.
function oracle(m, x, y) {
    function closer(left, right) {
        const mid = (left + right)/2, half = (left - right)/2;
        const sx = 2*(m.rx*Math.cos(mid)*Math.cos(half) - x);
        const sy = 2*(m.ry*Math.sin(mid)*Math.cos(half) - y);
        return 2*Math.sin(half)*(-m.rx*Math.sin(mid)*sx + m.ry*Math.cos(mid)*sy) < 0;
    }
    const step = tau/512;
    let best = 0;
    for (let i = 1; i < 512; i++) if (closer(i*step, best)) best = i*step;
    let lo = best - step, hi = best + step;
    for (let i = 0; i < 80; i++) {
        const a = (2*lo + hi)/3, b = (lo + 2*hi)/3;
        if (closer(a, b)) hi = b;
        else lo = a;
    }
    return onEllipse(m, (lo + hi)/2);
}

test('ellipse projection agrees with full-circle distance minimization in every quadrant', () => {
    for (const [rx, ry] of [[80, 6], [6, 80], [20, 19.999], [9, 9]]) {
        for (const angle of [0, .73, -1.11]) {
            const m = { cx: 37, cy: 14, rx, ry, angle };
            for (const [u, v] of [[.9875, 1/120], [.96, .05], [.001, .001], [.45, .8],
                [1.1, .02], [.003, 1.5], [1e6, .7e6]]) {
                for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
                    const x = sx*rx*u, y = sy*ry*v, input = toWorld(m, x, y);
                    const projected = onEllipse(m, core.closestEllipseAngle(m, input));
                    assert(distance(projected, oracle(m, x, y)) < 2e-7, JSON.stringify({m,x,y,projected}));
                }
            }
        }
    }
});

test('axis and center projections choose a nearest point for either ordering of the radii', () => {
    for (const vertical of [false, true]) {
        const a = 80, b = 6, m = { rx: vertical ? b : a, ry: vertical ? a : b, cx: 0, cy: 0, angle: 0 };
        const xy = (u, v) => vertical ? { x: v, y: u } : { x: u, y: v };
        for (const u of [0, 1, 79, a-b*b/a, 80, 100, -40, -80]) {
            const c = Math.min(1, a*Math.abs(u)/(a*a-b*b));
            const expected = xy((u < 0 ? -1 : 1)*a*c, b*Math.sqrt(1-c*c));
            assert(distance(onEllipse(m, core.closestEllipseAngle(m, xy(u, 0))), expected) < 1e-7);
        }
        for (const v of [-30, -1, 1, 30]) {
            assert(distance(onEllipse(m, core.closestEllipseAngle(m, xy(0, v))), xy(0, Math.sign(v)*b)) < 1e-9);
        }
    }
    const circle = { rx: 9, ry: 9, cx: 0, cy: 0, angle: 0 };
    assert.equal(core.closestEllipseAngle(circle, {x: 0, y: 0}), 0);
});

const options = {colors: 3, tolerance: 1.25, noise: 0, minArea: 0, preserveDetails: false, smoothJunctions: true, debug: true};
function paint(width, height, choose) {
    const palette = [[210,45,63], [42,164,91], [44,67,192]], data = new Uint8Array(width*height*4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = 4*(y*width+x);
        data.set(palette[choose(x,y)], i);
        data[i+3] = 255;
    }
    return {width, height, data};
}
test('a one-pixel stripe partitions a disk into short clockwise and counterclockwise arcs', () => {
    for (const axis of ['x', 'y']) {
        const input = paint(54, 54, (x,y) => Math.hypot(x+.5-27,y+.5-27) <= 12 ? 0 : (axis === 'x' ? x : y) === 27 ? 1 : 2);
        const result = core.trace(input, options);
        assert.match(result.stats.validation, /^passed/);
        assert.equal(result.stats.primitiveGuides, 1);
        const short = result.debug.chains.filter(c => c.guideKind === 'circle' && c.samples.length === 2);
        assert.equal(short.length, 2);
        const sweeps = [];
        for (const c of short) {
            assert.equal(c.segments.length, 1);
            const s = c.segments[0], [a,b] = c.samples;
            assert.equal(s.type, 'A');
            assert.equal(s.large, 0);
            assert.equal(s.sweep, Number((a.x-s.cx)*(b.y-s.cy) > (a.y-s.cy)*(b.x-s.cx)));
            sweeps.push(s.sweep);
        }
        assert.deepEqual(sweeps.sort(), [0,1]);
    }
});

test('public tracing projects a shared junction to the nearest side of a thin ellipse', () => {
    const cx = 125.25, cy = 16.1;
    const input = paint(250, 33, (x,y) => ((x+.5-cx)/115)**2+((y+.5-cy)/6.2)**2 <= 1 ? 0 : y+.5 < cy-.05 ? 1 : 2);
    const result = core.trace(input, options);
    assert.match(result.stats.validation, /^passed/);
    assert.equal(result.stats.primitiveGuides, 1);
    const arcs = result.debug.chains.filter(c => c.guideKind === 'ellipse' && c.raw.at(-1).x === 240);
    assert.equal(arcs.length, 2);
    for (const c of arcs) {
        const s = c.segments[0], p = c.raw.at(-1);
        assert.equal(s.type, 'A');
        assert.equal(s.angle, 0);
        const expected = oracle(s, p.x-s.cx, p.y-s.cy);
        assert(distance(s.b, expected) < 1e-7);
        assert(s.b.y < s.cy);
    }
    assert.deepEqual(arcs[0].segments[0].b, arcs[1].segments[0].b);
});

function graphFromSides(sides) {
    const nodes = sides.map((side, id) => {
        const original = side[0];
        return {id, ...original, original, p: original, out: [0,1,2]};
    });
    const chains = sides.map((samples, i) => ({
        id: i, a: nodes[i], b: nodes[(i+1)%nodes.length], raw: samples, samples, left: 1, right: 0
    }));
    return {chains, nodes: new Map(nodes.map(n => [n.id,n])), w: 100, h: 100, loops: [[chains.map(c => 2*c.id)]]};
}
const faces = [{id: 0, size: 400}];
function splitRing(rounded) {
    const points = Array.from({length: 80}, (_, i) => {
        const t = tau*i/80, r = rounded ? 15 : i%2 ? 15 : 10;
        return {x: 50+r*Math.cos(t), y: 50+r*Math.sin(t)};
    });
    points.push(points[0]);
    return graphFromSides([points.slice(0,41), points.slice(40)]);
}
test('reusing a primitive fit preserves guide geometry and rejection', () => {
    for (const rounded of [true, false]) for (const change of ['none','tolerance','ring']) {
        const g = splitRing(rounded), cache = new Map();
        core.installPolygonGuides(g, faces, .5, cache);
        assert.equal(cache.has(g.loops[0][0]), true);
        assert.equal(Boolean(cache.get(g.loops[0][0])), rounded);
        if (change === 'tolerance') g.chains[0].detailTolerance = .4;
        if (change === 'ring') g.loops[0][0] = [...g.loops[0][0]];
        const accepted = core.installPrimitiveGuides(g, faces, .5, cache);
        assert.equal(accepted, Number(rounded));
        const control = splitRing(rounded);
        if (change === 'tolerance') control.chains[0].detailTolerance = .4;
        core.installPolygonGuides(control, faces, .5);
        assert.equal(core.installPrimitiveGuides(control, faces, .5), accepted);
        const state = graph => graph.chains.map(c => [c.guide,c.curveGuide,c.a.p,c.b.p,c.a.locked,c.b.locked]);
        assert.deepEqual(state(g), state(control));
    }
});

test('both ring-size caps include the closing point and reject before sampling', () => {
    for (const [maximum, method] of [[12000,'installPolygonGuides'],[16000,'installPrimitiveGuides']]) {
        for (const diff of [-1,0,1]) for (const first of [0,1]) for (const second of [2,3]) {
            const stop = Error('sampling began');
            const chains = [451, maximum + diff - 450].map(length => ({
                samples: new Proxy({length}, {get(target, key) {
                    if (key === 'length') return target.length;
                    throw stop;
                }}),
                detailTolerance: .5,
            }));
            const ring = [first, second];
            const g = {chains, loops: [[ring]]};
            assert.equal(core.guideRingWithinLimit(ring, chains, maximum), diff <= 0);
            if (diff <= 0) assert.throws(() => core[method](g, faces, .5), err => err === stop);
            else assert.equal(core[method](g, faces, .5), 0);
        }
    }
});

test('straight polygon sides remain eligible unless a locked endpoint would move', () => {
    const corners = [{x:20,y:20},{x:40,y:20},{x:40,y:40},{x:20,y:40}];
    const sides = corners.map((a,i) => {
        const b = corners[(i+1)%4];
        return Array.from({length: 21}, (_,j) => ({x: a.x+(b.x-a.x)*j/20, y: a.y+(b.y-a.y)*j/20}));
    });
    const g = graphFromSides(sides);
    assert.equal(core.installPolygonGuides(g, faces, .5), 1);
    assert(g.chains.every(c => c.guide));
    const locked = graphFromSides(sides);
    locked.chains[0].b.locked = true;
    locked.chains[0].b.p = {x:41,y:20};
    const proposal = {ring: locked.loops[0][0], fit: {points: [...corners,corners[0]]}};
    assert.equal(core.polygonGuideParts(locked, proposal, .5), null);
    assert(locked.chains.every(c => !c.guide));
});
