'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const source = fs.readFileSync(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'), 'utf8');
function replaceOnce(text, site, replacement) {
    assert.equal(text.split(site).length, 2, 'Expected one instrumentation site for ' + site);
    return text.replace(site, () => replacement);
}
function instrument({forceFull = false, before = (previous, current) => {}} = {}) {
    const counts = {assemblies: 0, checks: 0}, checked = new WeakMap();
    const continuity = 'out.every((segment,i)=>!i||same(out[i-1].b,segment.a))';
    const distance = 'bidirectionalError(p,flatten(out,.0125),tol)';
    let text = replaceOnce(source, 'return {trace};', 'return {trace,fitSpan,canReuseSupportDistance};');
    text = replaceOnce(text, continuity, '(assemble(verified,out),' + continuity + ')');
    text = replaceOnce(text, distance, 'record(out,' + distance + ')');
    if (forceFull) text = replaceOnce(text, '!canReuseSupportDistance(verified,out)&&', '');
    const api = new Function('assemble', 'record', text + '\nreturn createTracer();')(
        (previous, current) => { counts.assemblies++; before(previous, current); },
        (current, result) => { counts.checks++; checked.set(current, Boolean(result)); return result; });
    return {api, counts, checked};
}

const observed = instrument(), forced = instrument({forceFull: true});
const reuse = observed.api.canReuseSupportDistance;
const a = {x: 0, y: 1}, b = {x: 1, y: 0}, line = {type: 'L', a, b};
assert(!reuse(null, [line]));
assert(!reuse([line], []));
assert(reuse([line], [{...line, a: {...a}, b: {...b}, smoothStart: false}]));
assert(!reuse([line], [{...line, a: {...a, x: -0}}]));
assert(!reuse([line], [{...line, b: {...b, y: -0}}]));
for (const curve of [{type: 'C', a, b, c1: a, c2: b},
    {type: 'A', a, b, cx: 0, cy: 0, rx: 1, ry: 1, angle: 0, start: Math.PI / 2, delta: -Math.PI / 2}]) {
    assert(reuse([curve], [curve]));
    assert(!reuse([curve], [{...curve}]), 'A rebuilt curve requires a fresh distance check');
}

// Two gray paints meet along a triangular wave. Each column samples the
// edge at its center and stores the fractional coverage of its boundary pixel.
const width = 279, height = 32, data = new Uint8ClampedArray(width * height * 4);
for (let x = 0; x < width; x++) {
    const edge = 10.33 + .32 * Math.abs(25 - x % 50 - .5);
    for (let y = 0; y < height; y++) {
        const gray = Math.round(45 + 200 * Math.max(0, Math.min(1, edge - y)));
        data.set([gray, gray, gray, 255], 4 * (y * width + x));
    }
}
function trace(engine) {
    const result = engine.trace({width, height, data}, {colors: 2, noise: 0, minArea: 0, tolerance: .35, debug: true});
    delete result.stats.ms;
    return result;
}
assert.deepEqual(trace(observed.api), trace(forced.api));
const publicChecks = {withReuse: observed.counts.checks, forcedFull: forced.counts.checks};
assert.equal(forced.counts.checks, forced.counts.assemblies);
assert.equal(observed.counts.assemblies, forced.counts.assemblies, 'Check current continuity on every retry');
assert(observed.counts.checks > 0 && observed.counts.checks < forced.counts.checks / 2);

// Seed 4 of a family of alternating, jittered straight supports. One retry
// rebuilds matching lines while another moves an interior projected endpoint.
function jitteredSpan() {
    let state = 4 + 13;
    function random() {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 2 ** 32;
    }
    const legs = 3 + Math.floor(random() * 5), jitter = .008 + random() * .16, tol = .135 + random() * .3;
    const points = [];
    let x = .13, y = 12 + random();
    for (let leg = 0; leg < legs; leg++) {
        const slope = (.08 + random() * .62) * (leg % 2 ? 1 : -1), length = 13 + Math.floor(random() * 20);
        for (let j = 0; j < length; j++) {
            points.push({x, y: y + jitter * (random() - .5) * (j === 0 || j === length - 1 ? 1.8 : 1)});
            x++; y += slope;
        }
    }
    return {points, tol};
}
const {points, tol} = jitteredSpan();
const fit = engine => engine.fitSpan(points, tol, null, null, true, true);
const moved = [];
const natural = instrument({before(previous, current) {
    if (previous?.length === current.length && current.some((s, i) =>
        s.b.x !== previous[i].b.x || s.b.y !== previous[i].b.y)) moved.push(current);
}});
assert.deepEqual(fit(natural.api), fit(forced.api));
assert(moved.length > 0 && moved.every(commands => natural.checked.get(commands) === true),
    'Real equal-length retries with changed coordinates pass a fresh whole-span check');

// Move an interior join on an otherwise reusable retry. Moving both ends
// leaves it continuous but far from the source. Moving only the next start
// disconnects the two lines at an endpoint the flattening would omit.
for (const connected of [true, false]) {
    let injected;
    const fault = instrument({before(previous, current) {
        if (injected || !previous || current.length < 2 || !isDeepStrictEqual(previous, current)) return;
        injected = current;
        const join = {...current[1].a, y: current[1].a.y + 12};
        current[1] = {...current[1], a: join};
        if (connected) current[0] = {...current[0], b: join};
    }});
    fit(fault.api);
    assert(injected, 'Exercise a previously verified retry');
    assert.equal(fault.checked.get(injected), connected ? false : undefined,
        'Reject the altered assembly at its first failing gate');
}
console.log(JSON.stringify({test: 'support retry distance validation', passed: true, publicChecks, changedLineRetries: moved.length}));
