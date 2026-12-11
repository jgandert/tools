'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const exposed = source.replace('return {trace};', 'return {trace,arcFit,ellipseArcFit,fitCapsule};');
assert.notEqual(exposed, source);
const engine = new Function(`${exposed}\nreturn createTracer();`)();
const snap = value => Math.round(value * 65536) / 65536;
const point = (x, y) => ({ x, y });
function arcPoints(arc, count = 2000) {
    const co = Math.cos(arc.angle), si = Math.sin(arc.angle);
    return Array.from({ length: count + 1 }, (_, i) => {
        const t = arc.start + arc.delta * i / count, x = arc.rx * Math.cos(t), y = arc.ry * Math.sin(t);
        return point(arc.cx + co * x - si * y, arc.cy + si * x + co * y);
    });
}
function distance(p, polyline) {
    let best = Infinity;
    for (let i = 1; i < polyline.length; i++) {
        const a = polyline[i - 1], b = polyline[i], dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy));
    }
    return best;
}
let cases = 0;

// Radius rounding is ill-conditioned near a diameter: even a sub-byte radius
// increment can visibly move the SVG center reconstructed from fixed endpoints.
{
    const radius = 700 + 1 / 131072, intervals = Math.ceil(Math.PI * radius);
    const points = Array.from({ length: intervals + 1 }, (_, i) => point(
        snap(2 + radius + radius * Math.cos(Math.PI * i / intervals)), snap(2 + radius * Math.sin(Math.PI * i / intervals))));
    for (const input of [points, points.slice().reverse()]) {
        const arc = engine.arcFit(input, .15);
        assert(arc, 'A nearly exact semicircle passes the requested tolerance');
        assert(Math.abs(arc.cy - 2) < .005, 'Full radius precision retains the source center');
        assert.deepEqual(arc.a, input[0]); assert.deepEqual(arc.b, input.at(-1));
        for (const p of arcPoints(arc, 500)) assert(Math.abs(Math.hypot(p.x - 2 - radius, p.y - 2) - radius) < .005);
        cases++;
    }
}

// Fitted radii and rotation are rounded before SVG endpoint construction.
// An exact rotated diameter may therefore need a tiny uniform radius increase.
for (const start of [0, .1]) {
    const angle = .2, co = Math.cos(angle), si = Math.sin(angle);
    const points = Array.from({ length: 121 }, (_, i) => {
        const t = start + Math.PI * i / 120, x = 40 * Math.cos(t), y = 13.6 * Math.sin(t);
        return point(50 + co * x - si * y, 50 + si * x + co * y);
    });
    for (const input of [points, points.slice().reverse()]) {
        const arc = engine.ellipseArcFit(input, .15);
        assert(arc, 'A rotated half ellipse retains one endpoint-constrained arc');
        assert.deepEqual(arc.a, input[0]); assert.deepEqual(arc.b, input.at(-1));
        assert(Math.abs(arc.cx - 50) < .005 && Math.abs(arc.cy - 50) < .005);
        for (const p of arcPoints(arc, 300)) assert(distance(p, input) < .01);
        cases++;
    }
}

// The candidate check uses the same chord precision as the assembled chain.
// The old coarse polygon wrongly rejected this source-supported circular fit.
{
    const points = Array.from({ length: 59 }, (_, i) => {
        const angle = 2.3 * i / 58, radius = i && i < 58 ? 25 + .1425 * Math.sin(2.3 * i) : 25;
        return point(65 + radius * Math.cos(angle), 70 + radius * Math.sin(angle));
    });
    for (const input of [points, points.slice().reverse()]) {
        const arc = engine.arcFit(input, .15);
        assert(arc, 'An acceptable circular fit survives candidate validation');
        const flat = arcPoints(arc);
        for (const p of input) assert(distance(p, flat) < .15);
        for (const p of flat) assert(distance(p, input) < .15);
        cases++;
    }
}

function coverageImage(width, height, inside, paint) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        let count = 0;
        for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) if (inside(x + (i + .5) / 4, y + (j + .5) / 4)) count++;
        if (count) data.set([...paint, Math.round(255 * count / 16)], 4 * (y * width + x));
    }
    return { width, height, data };
}
{
    const input = coverageImage(60, 62, (x, y) => Math.hypot(x + 7.18, y - 30.125) <= 25, [20, 100, 195]);
    const result = engine.trace(input, { colors: 1, noise: 0, minArea: 0, tolerance: .2, preserveDetails: false, smoothJunctions: false, debug: true });
    assert.match(result.stats.validation, /^passed/);
    assert.equal(result.stats.fallbackChains, 0);
    const circle = result.debug.chains.flatMap(chain => chain.segments).find(segment => segment.type === 'A' && segment.rx === segment.ry);
    assert(circle, 'The clipped circular source retains a circular arc');
    cases++;
}

// PCA extents are only an initializer. This real short capsule reaches the
// original final dimensional constraints after geometric refinement.
for (const angle of [.2, .2 + Math.PI / 2]) {
    const radius = 6, length = 6.06, co = Math.cos(angle), si = Math.sin(angle), halfWidth = length / 2 + radius;
    const width = Math.ceil(2 * (Math.abs(co) * halfWidth + Math.abs(si) * radius) + 16);
    const height = Math.ceil(2 * (Math.abs(si) * halfWidth + Math.abs(co) * radius) + 16);
    const cx = width / 2 + .23, cy = height / 2 - .17;
    const local = (x, y) => point((x - cx) * co + (y - cy) * si, -(x - cx) * si + (y - cy) * co);
    const input = coverageImage(width, height, (x, y) => {
        const p = local(x, y);
        return Math.hypot(Math.max(Math.abs(p.x) - length / 2, 0), p.y) <= radius;
    }, [133, 61, 194]);
    const result = engine.trace(input, { colors: 1, noise: 0, minArea: 0, tolerance: .5, debug: true });
    const chains = result.debug.chains.filter(chain => [chain.left, chain.right].some(id => result.debug.faces[id]?.color >= 0));
    assert.equal(chains.length, 1);
    const capsule = engine.fitCapsule(chains[0].samples, .5);
    assert(capsule, 'A positive initial estimate can converge to the required capsule dimensions');
    const segments = capsule.segments;
    assert.equal(segments.filter(segment => segment.type === 'L').length, 2, 'Retain both straight sides');
    assert.equal(segments.filter(segment => segment.type === 'A').length, 2, 'Retain both circular ends');
    assert.equal(result.stats.fallbackChains, 0); assert.match(result.stats.validation, /^passed/);
    // Primitive recognition retains its existing priority. The rotated control
    // may also admit a valid ellipse before the capsule candidate is considered.
    if (angle === .2) assert.deepEqual(chains[0].segments.map(segment => segment.type), ['L', 'A', 'L', 'A']);
    const fitted = segments.flatMap(segment => segment.type === 'A' ? arcPoints(segment, 200) : [segment.a, segment.b]);
    for (const p of fitted) {
        const q = local(p.x, p.y);
        assert(Math.abs(Math.hypot(Math.max(Math.abs(q.x) - length / 2, 0), q.y) - radius) < .2);
    }
    cases++;
}
console.log(JSON.stringify({ test: 'arc precision, antipodal endpoints and capsule convergence', passed: true, cases }));
