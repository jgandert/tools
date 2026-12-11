'use strict';
// Run with an optional candidate core path or TRACER_CORE.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const fixturePath = require.resolve('./junction-source-support.js');
const corePath = path.resolve(process.env.TRACER_CORE || process.argv[2] || path.join(path.dirname(fixturePath), '../tracer.js'));
const { createTracer } = require(corePath);
const checks = [];
const test = (name, run) => checks.push({ name, run });
const options = { colors: 3, noise: 0, minArea: 0, debug: true };
const orientations = ['original', 'horizontal', 'vertical', 'transpose'];
const bandPaints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]];
const point = (x, y) => ({ x, y });
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const equal = (a, b) => a.x === b.x && a.y === b.y;

function artwork(width, height, grid, angle, center, paints, paintAt) {
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const local = (x, y) => point(cos * (x - center.x) + sin * (y - center.y), -sin * (x - center.x) + cos * (y - center.y));
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const masses = [0, 0, 0], at = 4 * (y * width + x);
        for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) {
            const p = local(x + (i + .5) / grid, y + (j + .5) / grid);
            masses[paintAt(p.x, p.y)]++;
        }
        for (let c = 0; c < 3; c++) data[at + c] = Math.round(masses.reduce((sum, n, k) => sum + n * paints[k][c], 0) / grid ** 2);
        data[at + 3] = 255;
    }
    return { input: { width, height, data }, local };
}

function transform(input, name) {
    const { width, height } = input;
    const map = p => name === 'horizontal' ? point(width - p.x, p.y) :
        name === 'vertical' ? point(p.x, height - p.y) : name === 'transpose' ? point(p.y, p.x) : p;
    if (name === 'original') return { input, map };
    const w = name === 'transpose' ? height : width, h = name === 'transpose' ? width : height;
    const data = new Uint8ClampedArray(input.data.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const p = map(point(x + .5, y + .5)), at = 4 * (Math.floor(p.y) * width + Math.floor(p.x));
        data.set(input.data.subarray(at, at + 4), 4 * (y * w + x));
    }
    return { input: { width: w, height: h, data }, map };
}

function publicTrace(input, regions, paints = bandPaints) {
    const result = createTracer().trace(input, options);
    const hex = rgb => '#' + rgb.map(channel => channel.toString(16).padStart(2, '0')).join('');
    assert.deepEqual(result.stats.palette.slice().sort(), paints.map(hex).sort());
    assert.match(result.stats.validation, /^passed/);
    assert.equal(result.stats.regions, regions);
    assert.equal(result.stats.fallbackChains, 0);
    assert.equal(result.stats.sampleFallbackChains, 0);
    return result;
}

function shared(points) {
    assert.equal(points.length, 3, 'Three incident chains');
    for (const p of points) assert.deepEqual(p, points[0], 'One shared endpoint');
    return points[0];
}

function publicEnds(result, raw) {
    const found = [];
    for (const c of result.debug.chains) for (const i of [0, -1]) {
        if (equal(c.raw.at(i), raw)) found.push({ sample: c.samples.at(i), fit: i === 0 ? c.segments[0].a : c.segments.at(-1).b });
    }
    return { sample: shared(found.map(e => e.sample)), fit: shared(found.map(e => e.fit)) };
}

test('The independent third direction locates a narrow wedge tip', () => {
    const center = point(36.23, 37.17), paints = [[255, 255, 255], [18, 30, 40], [94, 107, 120]];
    const slope = Math.tan(.54);
    for (const angle of [.45, 1.13]) {
        const shape = artwork(84, 80, 8, angle, center, paints, (x, y) =>
            y < 0 ? 0 : x > 0 && x < 24 && y < slope * x ? 2 : 1);
        for (const name of orientations) {
            const view = transform(shape.input, name), result = publicTrace(view.input, 3, paints), target = view.map(center);
            const ends = result.debug.chains.flatMap(c => [c.raw[0], c.raw.at(-1)]);
            const raw = ends.reduce((a, b) => distance(a, target) < distance(b, target) ? a : b);
            const junction = publicEnds(result, raw);
            assert(distance(junction.fit, target) < .05, `${angle}, ${name}: fitted tip error ${distance(junction.fit, target)} px`);
            assert(distance(junction.sample, target) < .05, `${angle}, ${name}: source tip error ${distance(junction.sample, target)} px`);
        }
    }
});

for (const [name, x, y, rgb] of [
    ['Held-out error counts only independent source pixels', 35, 29, [211, 250, 253]],
    ['A near-pure projection rejects an off-axis RGB observation', 38, 33, [37, 100, 230]],
    ['A rounded extrapolation beyond the paint rejects the candidate', 38, 33, [15, 102, 196]],
]) test(name, async () => {
    const { junctionSource } = await import(pathToFileURL(fixturePath).href);
    const shape = junctionSource(), raw = point(48, 41), target = shape.world(point(0, 0));
    const clean = publicEnds(publicTrace(shape.input, 4), raw);
    assert(distance(clean.sample, target) < .05, 'Unmodified RGB supports the authored tip');
    shape.input.data.set(rgb, 4 * (y * shape.input.width + x));
    const rejected = publicEnds(publicTrace(shape.input, 4), raw);
    assert.deepEqual(rejected.sample, raw, 'Inconsistent source RGB keeps the lattice evidence');
    assert.deepEqual(rejected.fit, raw, 'The fitted junction also retains that endpoint');
});

// Change only which node groups are visited. The complete adjacency map stays
// available to every route, even when one endpoint is evaluated in isolation.
// Capture the samples here before any later junction or fitting pass runs.
const source = fs.readFileSync(corePath, 'utf8');
const start = source.indexOf('  function recoverJunctionSamples('), end = source.indexOf('  function boxCoverageDistance(', start);
assert(start >= 0 && end > start);
const original = source.slice(start, end).trimEnd();
const observed = original.replace('for(const entries of incident.values())', 'for(const entries of visit(incident.values()))')
    .replace('e.route=sourceRays(e);', 'e.route=screenRoute(g,e,()=>sourceRays(e));');
assert.notEqual(observed, original, 'Locate source-junction node traversal');
const inspectingTracer = new Function('visit', 'capture', 'screenRoute',
    source.slice(0, start) + observed.slice(0, -1) + 'capture(g);\n  }\n' + source.slice(end) + '\nreturn createTracer();');

function recovery(input, visit = groups => groups, screenRoute = (graph, entry, run) => run()) {
    let chains;
    const tracer = inspectingTracer(visit, g => {
        chains = g.chains.map(c => ({ a: c.a.original, b: c.b.original, samples: c.samples.slice(),
            tangentA: c.junctionTangentA, tangentB: c.junctionTangentB }));
    }, screenRoute);
    tracer.trace(input, options);
    assert(chains, 'The production trace ran source-junction recovery');
    return chains;
}

function bands(grid, angle, cx, halfGap) {
    return artwork(160, 130, grid, angle, point(cx, 60.17), bandPaints, (x, y) =>
        y < 0 ? 0 : y < 3 && Math.abs(x) > halfGap && Math.abs(x) < 45 ? 2 : 1);
}

function sourceEnd(chains, raw) {
    return shared(chains.flatMap(c => equal(c.a, raw) ? [c.samples[0]] : equal(c.b, raw) ? [c.samples.at(-1)] : []));
}

test('Held-out crossing positions cannot also select the source training route', () => {
    const shape = bands(8, .21, 80.23, 8), raw = point(88, 62);
    const before = recovery(shape.input);
    assert(distance(sourceEnd(before, raw), raw) > .04, 'The reference junction has a supported correction');
    let changed = 0;
    const after = recovery(shape.input, groups => groups, (graph, entry, run) => {
        if (!equal(entry.node.original, raw)) return run();
        const restore = [];
        for (const chain of graph.chains) if (chain.samples !== chain.raw) {
            for (let i = 1; i < chain.raw.length; i++) {
                const sample = chain.samples[i], radius = distance(sample, raw);
                if (radius < 16 || radius > 24) continue;
                const a = chain.raw[i - 1], b = chain.raw[i], offset = i % 2 ? .48 : -.48;
                restore.push({ chain, i, sample }); changed++;
                chain.samples[i] = point((a.x + b.x) / 2 + offset * (a.y - b.y), (a.y + b.y) / 2 + offset * (b.x - a.x));
            }
        }
        // Keep source RGB, topology and all subsequent fitting observations fixed.
        // Only the route screening step sees these alternate in-cell crossings.
        try { return run(); }
        finally { for (const { chain, i, sample } of restore) chain.samples[i] = sample; }
    });
    assert(changed > 0);
    assert.deepEqual(after, before, 'Withheld crossing positions do not change the chosen fit or its tangent fields');
});

test('Neighboring junctions read the same source evidence in either order and under reflection', () => {
    const shape = bands(8, 1.42, 80.13, 3.55), raw = point(81, 64);
    const original = sourceEnd(recovery(shape.input), raw);
    for (const orientation of orientations) {
        const view = transform(shape.input, orientation), node = view.map(raw);
        const forward = sourceEnd(recovery(view.input), node);
        const backward = sourceEnd(recovery(view.input, groups => [...groups].reverse()), node);
        assert.deepEqual(backward, forward, `${orientation}: reversing node traversal preserves the endpoint`);
        assert(distance(forward, view.map(original)) < 2 / 65536, `${orientation}: reflection preserves the endpoint within coordinate rounding`);
    }
    assert(distance(original, raw) > .04, 'The junction has a supported subpixel correction');
});

test('Both ends of short shared chains retain their corrections, tangents and conflicting source samples', () => {
    for (const gap of [2, 2.5, 3]) {
        const shape = bands(12, .53, 80.23, gap / 2), before = recovery(shape.input, () => []);
        const bridge = before.findIndex(c => !equal(c.a, c.b) && [c.a, c.b].every(p => {
            const local = shape.local(p.x, p.y);
            return Math.abs(local.x) < gap / 2 + 1 && Math.abs(local.y) < 1;
        }));
        assert(bridge >= 0, `${gap} px: bridge between the two authored bands`);
        const base = before[bridge];
        const single = node => recovery(shape.input, groups => [...groups].filter(e => equal(e[0].node.original, node)))[bridge];
        const left = single(base.a), right = single(base.b), combined = recovery(shape.input)[bridge];
        assert(left.tangentA && right.tangentB, 'Both ends have independent straight support');
        assert.deepEqual(combined.tangentA, left.tangentA);
        assert.deepEqual(combined.tangentB, right.tangentB);
        assert.deepEqual(combined.samples[0], left.samples[0]);
        assert.deepEqual(combined.samples.at(-1), right.samples.at(-1));
        for (const p of [combined.samples[0], combined.samples.at(-1)])
            assert(Math.abs(shape.local(p.x, p.y).y) < .05, 'Both accepted endpoints lie on the authored straight contour');
        for (const c of [left, right, combined]) assert.equal(c.samples.length, base.samples.length);
        let conflicts = 0;
        for (let i = 1; i < base.samples.length - 1; i++) {
            const a = left.samples[i], b = right.samples[i], source = base.samples[i];
            if (equal(a, source) || equal(b, source) || equal(a, b)) continue;
            conflicts++;
            assert.deepEqual(combined.samples[i], source, `${gap} px: retain source sample ${i} when the two projections differ`);
        }
        assert(conflicts > 0, 'The two accepted endpoint models overlap on this chain');
    }
});

async function main() {
    const failures = [];
    for (const { name, run } of checks) {
        try { await run(); }
        catch (error) { failures.push(new Error(name, { cause: error })); }
    }
    if (failures.length) throw new AggregateError(failures, 'Source-junction evidence checks failed');
    console.log(JSON.stringify({ test: 'source-junction evidence', passed: true, checks: checks.length }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
