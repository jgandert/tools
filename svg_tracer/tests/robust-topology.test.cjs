'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { determinant } = require('./helpers/exact-orientation.cjs');
const argument = process.argv[2] || process.env.TRACER_CORE;
const core = fs.readFileSync(argument || path.join(__dirname, '..', 'tracer.js'), 'utf8');
const api = Function(core.replace('return {trace};', `return {segmentConflict, inside, insideSwept,
    validateIntersections, createIntersectionValidator, orientation: typeof orientationSign === 'function' && orientationSign};`)
    + '\nreturn createTracer();')();
const pt = (x, y) => ({ x, y });

const sign = value => value > 0n ? 1 : value < 0n ? -1 : 0;
function ray(p, a, b) {
    if (a.y === b.y) return false;
    const [lower, upper] = a.y < b.y ? [a, b] : [b, a];
    return p.y >= lower.y && p.y < upper.y && determinant(lower, upper, p) > 0n;
}
function inside(p, poly) {
    let parity = false;
    for (let i = 1; i < poly.length; i++) if (ray(p, poly[i - 1], poly[i])) parity = !parity;
    return parity;
}
function chain(id, flat, closed = false) {
    return { id, flat, closed, a: {}, b: {}, flatTolerance: .0125,
        segments: flat.slice(1).map((b, i) => ({ type: 'L', a: flat[i], b })) };
}
function conflicts(chains, expected, count) {
    const g = { w: 2048, h: 2048, chains };
    const check = result => {
        assert.deepEqual([...result.bad].sort(), expected);
        assert.deepEqual([...result.uncertain], []);
        assert.equal(result.checkedSegments, count);
    };
    check(api.validateIntersections(g));
    // Begin from a known valid accepted graph and replace every chain, so
    // the second check also exercises the candidate-set chord traversal.
    const baseline = chains.map(c => chain(c.id, [pt(0, 100 + c.id), pt(1, 100 + c.id)]));
    check(api.createIntersectionValidator({ ...g, chains: baseline }).validate(new Map(chains.map(c => [c.id, c]))));
}

const q = 1 / 65536, a = pt(2, 4), b = pt(6, 4), c = pt(6, 9), d = pt(2, 9);
for (const step of [q, 2 ** -36]) {
    const horizontal = [pt(10 - step, 12), pt(10 + step, 12)];
    const vertical = [pt(10, 12 - step), pt(10, 12 + step)];
    for (const h of [horizontal, horizontal.slice().reverse()]) for (const v of [vertical, vertical.slice().reverse()]) {
        assert(api.segmentConflict(...h, ...v, false), 'a strict crossing survives at every chord length');
        assert(api.segmentConflict(...v, ...h, true), 'an endpoint exemption cannot admit a proper crossing');
        conflicts([chain(0, h), chain(1, v)], [0, 1], 2);
    }
    const x = pt(10, 12), y = pt(10 + step, 12);
    conflicts([chain(0, [x, y, y, x])], [0], 2);
}
assert(api.segmentConflict(a, b, b, c), 'foreign endpoints conflict');
assert(!api.segmentConflict(a, b, b, c, true), 'a shared endpoint is allowed');
assert(api.segmentConflict(a, b, pt(4, 4), pt(4, 8), true), 'a T contact is not an endpoint of both chords');

// A distinct contact close to a shared graph node remains a contact. Check
// both T contacts and another endpoint that merely lies near the shared node.
{
    const e=2 ** -27, j=pt(2,1), end=pt(2-e,1), shared={};
    const horizontal=[pt(0,1),j], vertical=[end,pt(end.x,17)];
    for(const h of [horizontal,horizontal.slice().reverse()])for(const v of [vertical,vertical.slice().reverse()]) {
        assert(api.segmentConflict(...h,...v,true));
        assert(api.segmentConflict(...v,...h,true));
    }
    const first=chain(0,[j,pt(0,1)]),second=chain(1,[j,pt(10,9),pt(10,17),pt(end.x,17),end]);
    first.a=second.a=shared;conflicts([first,second],[0,1],5);
    const origin=pt(20,20),contact=pt(20-e,20),top=chain(0,[origin,pt(28,28),pt(28,36),pt(contact.x,36),contact]);
    const bottom=chain(1,[origin,pt(28,12),pt(28,4),pt(contact.x,4),contact]);
    top.a=bottom.a=shared;conflicts([top,bottom],[0,1],8);
}

assert(api.segmentConflict(a, b, pt(3, 4 + 1e-10), pt(4, 4 + 1e-10)), 'retain the metric near-contact allowance');
assert(!api.segmentConflict(a, b, pt(3, 4.001), pt(4, 4.001)), 'separated parallel lines');
conflicts([chain(0, [a, a, b, b, b, c, c])], [], 2);
conflicts([chain(0, [a, a, b, b, c, d, a, a, a], true)], [], 4);
conflicts([chain(0, [a, b, b, a])], [0], 2);
conflicts([chain(0, [a, b, c, d, a, a, pt(1, 3)])], [0], 5);
conflicts([chain(0, [a, a, a])], [], 0);

// The two endpoints are integer multiples of the same dyadic vector from p.
// Perturbing the upper endpoint by one ulp changes the true owner of p.
const p = pt(776.5, 561.5), ux = 1755193 / 65536, uy = 2366455 / 65536;
const lower = pt(p.x - 14 * ux, p.y - 14 * uy), upper = pt(p.x + 41 * ux, p.y + 41 * uy);
for (const step of [-1, 0, 1]) {
    const v = pt(upper.x + step * 2 ** -42, upper.y), edge = [lower, v], reverse = [v, lower];
    for (const directed of [edge, reverse]) {
        assert.equal(api.inside(p, directed), step > 0);
        assert.equal(api.insideSwept(p, directed, directed), false, 'identical paths sweep an empty band');
    }
    const left = [lower, v, pt(0, v.y), pt(0, lower.y), lower];
    const right = [v, lower, pt(2048, lower.y), pt(2048, v.y), v];
    assert.deepEqual([api.inside(p, left), api.inside(p, right)], [step > 0, step <= 0]);
    for (const polygon of [left, right]) {
        for (const shifted of [polygon, [...polygon.slice(1), polygon[1]], polygon.slice().reverse()]) {
            assert.equal(api.inside(p, shifted), inside(p, polygon), 'ring parity is invariant to direction and start');
        }
    }
    // Isolate the two endpoint connectors in the swept band and compare to
    // explicit assembly. The repeated endpoints force the tree-sized path too.
    const raw = Array(81).fill(lower), fit = [v, pt(v.x, lower.y)];
    for (const pair of [[raw, fit], [fit, raw]]) {
        const assembled = pair[0].concat(pair[1].slice().reverse(), [pair[0][0]]);
        assert.equal(api.insideSwept(p, ...pair), inside(p, assembled));
    }
}

assert.equal(typeof api.orientation, 'function');
let orientations = 0;
function permutations(a, b, c) {
    const expected = sign(determinant(a, b, c));
    for (const order of [[a, b, c], [b, c, a], [c, a, b]]) {
        assert.equal(api.orientation(...order), expected);
        assert.equal(api.orientation(...order.slice().reverse()), -expected || 0);
        orientations += 2;
    }
}
for (const step of [Number.MIN_VALUE, 2 ** -600, 2 ** -50, q, 1, 2 ** 450, 2 ** 1000]) {
    for (const displacement of [-1, 0, 1]) {
        const end = pt(3 * step, 9 * step), mid = pt(2 * step, 6 * step + displacement * step);
        permutations(pt(0, 0), end, mid);
    }
}
permutations(pt(-Number.MAX_VALUE, Number.MAX_VALUE), pt(Number.MAX_VALUE, -Number.MAX_VALUE), pt(0, Number.MIN_VALUE));
permutations(pt(-0, Number.MIN_VALUE), pt(0, -Number.MIN_VALUE), pt(Number.MIN_VALUE, -0));
for (const movement of [-1, 0, 1]) permutations(lower, pt(upper.x + movement * 2 ** -42, upper.y), p);
let seed = 0x8bd317;
const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0);
const bits = Buffer.alloc(8);
function finite() {
    const high = next(), exponent = next() % 2047;
    bits.writeUInt32LE(next(), 0);
    bits.writeUInt32LE((high & 0x800fffff | exponent << 20) >>> 0, 4);
    return bits.readDoubleLE();
}
for (let i = 0; i < 600; i++) permutations(pt(finite(), finite()), pt(finite(), finite()), pt(finite(), finite()));
console.log(JSON.stringify({ test: 'robust chord topology and witness ownership', passed: true, orientations }));
