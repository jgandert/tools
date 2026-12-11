'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const corePath = path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'));
const { createTracer } = require(corePath);
const source = fs.readFileSync(corePath, 'utf8');
const exposed = source.replace('return {trace};',
    'return {components,graphOf,sampleBoundaries,recoverShortJunctionSamples,hasSupportedJunctionCorner};');
assert.notEqual(exposed, source);
const internal = new Function(exposed + '\nreturn createTracer();')();

// The half-covered corner of two diagonal blocks produces two nearly
// coincident observations. Transparent frame pixels still leave those
// observations available to tangent repair.
{
    const size = 40, labels = new Int16Array(size * size).fill(-1);
    const data = new Uint8ClampedArray(labels.length * 4), alpha = new Uint8Array(labels.length);
    const paints = [{ rgb: [0, 120, 0] }, { rgb: [220, 0, 0] }];
    for (let y = 8; y < 32; y++) for (let x = 8; x < 32; x++) {
        const color = x < 20 && y < 20 ? 0 : x >= 20 && y >= 20 ? 1 : -1;
        if (color < 0) continue;
        const p = y * size + x;
        labels[p] = color;
        alpha[p] = x === 20 && y === 20 ? 132 : 255;
        data.set([...paints[color].rgb, alpha[p]], 4 * p);
    }
    const { ids, list } = internal.components(labels, size, size);
    const graph = internal.graphOf(ids, size, size, list);
    Object.assign(graph, { noise: 0, preserveDetails: true, smoothJunctions: true });
    internal.sampleBoundaries(graph, data, list, paints, alpha, new Map(), null, null, 4);
    const contact = graph.nodes.get(20 * (size + 1) + 20);
    assert.equal(contact.out.length, 4);
    assert.equal(contact.crowdedCoverage, true, 'Crowded crossings inside a transparent frame');
}

// A connected face occupies opposite sectors, and two short links lead
// to different continuations around that face and the northeast block.
// Analytic observations isolate the choice of contour at their contact.
function checkSector(curvature, thirdArm = -1) {
    const size = 64, center = 32, labels = new Int16Array(size * size);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const dx = x - center, dy = y - center;
        let color = 0;
        if (x === 0 || y === 0 || x === size - 1 || y === size - 1) color = 5;
        else if (dx >= 0 && dx < 21 && dy >= -21 && dy < 0) color = 1;
        else if (dx >= -21 && dx < 0 && dy >= 0 && dy < 21) color = 2;
        else if (dx >= 1 && dx < 9 && dy >= 0 && dy < 8) color = 3;
        else if (dx >= -9 && dx < -1 && dy >= -8 && dy < 0) color = 4;
        labels[y * size + x] = color;
    }
    const { ids, list } = internal.components(labels, size, size);
    const graph = internal.graphOf(ids, size, size, list);
    graph.noise = 0;
    const node = graph.nodes.get(center * (size + 1) + center);
    const model = (x, y) => {
        const dx = x - center, dy = y - center;
        return { x: center + dx + .96 * dy, y: center + .2 * dy + curvature * Math.sin((dx + dy) * .75) };
    };
    for (const chain of graph.chains) {
        chain.samples = [model(chain.a.x, chain.a.y)];
        for (let i = 1; i < chain.raw.length; i++) {
            const a = chain.raw[i - 1], b = chain.raw[i];
            chain.samples.push(model((a.x + b.x) / 2, (a.y + b.y) / 2));
        }
        chain.samples.push(model(chain.b.x, chain.b.y));
    }
    const background = ids[(center - 1) * size + center - 1];
    const northeast = ids[(center - 1) * size + center];
    assert.equal(background, ids[center * size + center]);
    const ring = graph.loops[northeast][0];
    const arm = h => ({ c: graph.chains[h >> 1], start: !(h & 1) });
    const i = ring.findIndex(h => {
        const entry = arm(h);
        return (entry.start ? entry.c.a : entry.c.b) === node;
    });
    assert(i >= 0);
    const arms = [arm(ring[i]), arm(ring[(i + ring.length - 1) % ring.length] ^ 1)];
    assert(arms.some(entry => entry.c.raw.length === 2));
    assert.equal(internal.hasSupportedJunctionCorner(graph, ...arms, node, northeast), !curvature);
    assert.equal(internal.hasSupportedJunctionCorner(graph, ...arms, node, background), false);
    let thirdCrossing = null;
    if (thirdArm >= 0) {
        const first = entry => entry.c.samples[entry.start ? 1 : entry.c.samples.length - 2];
        const a = first(arms[0]), b = first(arms[1]), dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((center - a.x) * dx + (center - a.y) * dy) / (dx * dx + dy * dy)));
        const snap = value => Math.round(value * 65536) / 65536;
        thirdCrossing = { x: snap(a.x + t * dx), y: snap(a.y + t * dy) };
        const others = graph.chains.filter(chain => (chain.a === node || chain.b === node) && !arms.some(entry => entry.c === chain));
        assert.equal(others.length, 2);
        const chain = others[thirdArm];
        chain.samples[chain.a === node ? 1 : chain.samples.length - 2] = thirdCrossing;
    }
    internal.recoverShortJunctionSamples(graph, list);
    if (curvature) assert(node.evidence, 'The smooth control can move');
    else assert.equal(node.evidence, undefined, 'Straight supports on the candidate face protect its corner');
    if (thirdCrossing) assert.notDeepEqual(node.evidence, thirdCrossing, 'A third arm retains its terminal link');
}
checkSector(0);
checkSector(.18);
checkSector(.18, 0);
checkSector(.18, 1);

const fixture = process.argv[2] || path.join(__dirname, 'fixtures', 'outlined.rgba');
const image = { width: 320, height: 240, data: new Uint8ClampedArray(fs.readFileSync(fixture)) };
const result = createTracer().trace(image, { colors: 5, noise: 10, tolerance: 1.25, minArea: 6, debug: true });
assert.match(result.stats.validation, /^passed/);
assert.equal(result.stats.fallbackChains, 0);
for (const chain of result.debug.chains) {
    assert.notDeepEqual(chain.samples[0], chain.samples[1], 'First crossing differs from the shared endpoint');
    assert.notDeepEqual(chain.samples.at(-1), chain.samples.at(-2), 'Last crossing differs from the shared endpoint');
}
console.log('PASS short junction face routes, transparent crowding and nonzero terminal links');
