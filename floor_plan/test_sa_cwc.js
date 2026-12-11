const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");

let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function rect(id, x, y, w, h) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }
const bounds = { w: 30, h: 10 };
const base = 1e6;
function price(layout, modules, config = {}, cwm = 1, extra = [], map = null) {
    return sa.calculateTopologicalPenalties(layout, modules, bounds, config, cwm, 1, map, extra);
}
function report(layout, modules, config = {}, total = 0, top = undefined, extra = []) {
    return sa.calculateRuleScores(layout, modules, bounds, config, total, top, extra);
}
{
    const a = rect("A", 0, 0, 10, 10);
    /** @type {[ReturnType<typeof rect>, number][]} */
    const contacts = [
        [rect("B", 10 + 1e-12, 0, 10, 10), 1],
        [rect("B", 10 - 1e-12, 0, 10, 10), 1],
        [rect("B", 10, 10, 10, 10), 0],
        [rect("B", 10, 10.01, 10, 10), 0],
        [rect("B", 10, 9.95, 10, 10), 1],
        [rect("B", 10, 0, 0, 10), 0],
    ];
    for (const [b, neighbors] of contacts) {
        equal(price([a, b], {}, { cwc: 1 }), (1 - neighbors) * 2 * base, "CWC uses tolerant facing edges and strictly positive overlap");
    }
    const sliver = rect("B", 10, 9.95, 10, 10);
    equal(sa.isRuleSatisfied({ type: "connect", target: "B" }, a, { B: sliver }, bounds), false,
        "the same small positive seam falls below a connect rule's contact-length threshold");
    const zeroEdge = rect("A", -1, 0, 1, 1);
    for (const [gap, expected] of [[0.1, base], [0.09999999999999999, 0], [0.10000000000000002, base]]) {
        equal(price([zeroEdge, rect("B", gap, 0, 1, 1)], { A: { cwc: 1 } }), expected, "position tolerance is strict at its endpoint");
    }
    const tiny = rect("A", 0, 0, 0.01, 0.01), alsoTiny = rect("B", 0, 0, 0.01, 0.01);
    equal(price([tiny, alsoTiny], {}, { cwc: 2 }), 2 * base, "two qualifying orientations still represent one neighbor each");
}
{
    const offset = 2 ** 54;
    const a = rect("A", offset, 0, 1, 2), coincident = rect("B", offset, 0, 1, 2);
    equal(price([a], { A: { cwc: 2 } }), 2 * base, "a rounded right endpoint cannot make a room its own neighbor");
    equal(price([a, coincident], {}, { cwc: 1 }), 2 * base, "a rounded endpoint match cannot invent a seam one unit away");
    const first = rect("A", offset, offset, 4, 1), second = rect("B", offset + 4, offset, 4, 1);
    equal(price([first, second], {}, { cwc: 1 }), 0, "a positive span survives its rounded endpoints at a translated origin");
    const x = 8, up = 8 + 2 ** -49;
    const beyond = rect("A", 0, 2 ** -51, 1, up), at = rect("B", 1, up, 1, 1);
    equal(beyond.y + beyond.h, at.y, "the rounded endpoint matches the other start");
    equal(price([beyond, at], {}, { cwc: 1 }), 0, "an exact positive overlap below the rounding step still counts");
    equal(price([rect("A", 0, 0, 1, x), rect("B", 1, x, 1, 1)], {}, { cwc: 1 }), 2 * base,
        "an exactly zero intersection stays a corner");
    const max = Number.MAX_VALUE;
    equal(price([rect("A", 0, max, 1, max), rect("B", 1, max, 1, max)], {}, { cwc: 1 }), 0,
        "overflowing absolute endpoints can retain a finite-coordinate, strictly positive overlap");
}
{
    const a = rect("A", 0, 0, 1, 1), seven = rect(7, 1, 0, 1, 1);
    const alias = { ...seven, id: "7" }, b = { ...seven, id: "B" };
    const one = { A: { cwc: 3 } };
    equal(price([a, seven, alias, seven, b], one), base, "aliases and duplicate occurrences contribute one distinct neighbor");
    const s = Symbol("neighbor"), t = Symbol("neighbor");
    equal(price([a, { ...seven, id: s }, { ...seven, id: t }], { A: { cwc: 2 } }), 0, "distinct symbol IDs remain distinct neighbors");
    equal(price([rect(7, 0, 0, 1, 1), alias], {}, { cwc: 1 }), 2 * base, "records with the same canonical subject ID cannot neighbor one another");
    equal([price([a], { A: { cwc: 1 } }, {}, 1, [seven], { 7: seven }),
        report([a], { A: { cwc: 1 } }, {}, 0, undefined, [seven]).unreportedTopologicalPenalty], [base, base],
        "outer rectangles and supplied coordinate caches do not count as local neighbors");
}
{
    const a = rect("A", 0, 0, 10, 10), b = rect("B", 20, 0, 10, 10);
    const ordinary = { A: { cwc: 1, rules: [{ type: "close", target: "B", required: true }] } };
    const r = report([a, b], ordinary);
    equal([r.reportedPenalty, r.unreportedTopologicalPenalty, r.topologicalPenalty, r.totalCost], [20e6, base, 21e6, 0],
        "an omitted topology total is derived from measured rule and CWC charges");
    const explicit = report([a, b], ordinary, {}, 40e6, 17);
    equal([explicit.topologicalPenalty, explicit.unreportedTopologicalPenalty, explicit.rules[0].percentOfTotal],
        [17, base, 50], "a supplied total and percentage basis are retained independently of CWC attribution");
    for (const weight of [1e16, 1e308]) {
        const heavy = { A: { cwc: 1, rules: [{ type: "far", target: "B", weight, required: true }] } };
        const t = price([a, b], heavy);
        const exact = report([a, b], heavy, {}, t, t);
        equal([exact.reportedPenalty, exact.unreportedTopologicalPenalty, exact.topologicalPenalty],
            [t, base, t], "a much larger or infinite rule price cannot hide the separate CWC component");
    }
    const staggered = [a, b, rect("C", 40, 0, 10, 10)];
    const interleaved = { A: { rules: [{ type: "close", target: "B", required: true, weight: 5e14 }] },
        B: { cwc: 1 }, C: { cwc: 1 } };
    const split = report(staggered, interleaved), single = split.reportedPenalty;
    equal([price(staggered, interleaved), split.topologicalPenalty, split.unreportedTopologicalPenalty],
        [(single + base) + base, single + 2 * base, 2 * base], "hot charges retain their room order and the omitted report total sums its components");
    equal((single + base) + base !== single + 2 * base, true, "the fixture distinguishes the two floating-point addition orders");
    equal(report([a], { A: { cwc: Number.MIN_VALUE } }).unreportedTopologicalPenalty, Number.MIN_VALUE * base,
        "a representable small public CWC component is not rounded to zero");
    const huge = { A: { cwc: 2 ** 1020 } }, multiplier = 2 ** -1020;
    equal([price([a], huge, {}, multiplier), price([a], huge, {}, -multiplier), price([a], huge, {}, 0)],
        [1e6, -1e6, 0], "a small signed multiplier can recover a finite CWC charge from an overflowing unweighted amount");
    let local = 0, global = 0;
    const modules = { A: { get cwc() { return ++local; } } };
    const config = { get cwc() { return ++global; } };
    const first = report([a, b], modules, config), next = report([a, b], modules, config);
    equal([local, global, first.unreportedTopologicalPenalty, next.unreportedTopologicalPenalty], [2, 2, 2e6, 4e6],
        "each invocation observes a source count once and later invocations observe edits");
    equal(report([a], { A: { cwc: 0 } }, { get cwc() { throw new Error("unused global"); } }).unreportedTopologicalPenalty, 0,
        "an explicit local zero leaves the global count unused");
}
{
    const modules = Object.fromEntries([10, 20, 30].map((w, i) => {
        const id = ["A", "B", "C"][i];
        return [id, { id, area: w * 20, curve: [{ w, h: 20 }], cwc: id === "B" ? 2 : 1 }];
    }));
    const candidate = sa.evaluateCost(["A", "B", "V", "C", "V"], modules, { canvasW: 100, canvasH: 10 });
    const layout = sa.assignCoordinates(candidate.rootNode, candidate.bestShape, 0, 0, 100, 10);
    equal([price(layout, modules), report(layout, modules).unreportedTopologicalPenalty], [0, 0],
        "the generated stretched row gives its two end rooms and center room their actual contact counts");
}

// Independent pair reference for ordinary and translated representable inputs.
// The exact integer comparisons operate on binary64 components before addition.
const bits = new DataView(new ArrayBuffer(8));
function units(value) {
    bits.setFloat64(0, Math.abs(value));
    const encoding = bits.getBigUint64(0), exponent = Number(encoding >> 52n);
    const fraction = encoding & ((1n << 52n) - 1n);
    const n = exponent ? ((1n << 52n) | fraction) << BigInt(exponent - 1) : fraction;
    return value < 0 ? -n : n;
}
const tolerance = units(0.1);
function reference(layout, demands) {
    const edges = layout.map(r => ({ x: units(r.x), y: units(r.y), w: units(r.w), h: units(r.h) }));
    let missing = 0;
    for (let i = 0; i < layout.length; i++) {
        const a = edges[i], ids = new Set();
        for (let j = 0; j < layout.length; j++) {
            const b = edges[j];
            if (String(layout[i].id) === String(layout[j].id)) continue;
            const near = delta => delta > -tolerance && delta < tolerance;
            const xContact = near(a.x + a.w - b.x) || near(b.x + b.w - a.x);
            const yContact = near(a.y + a.h - b.y) || near(b.y + b.h - a.y);
            if ((xContact && a.y + a.h > b.y && b.y + b.h > a.y)
                || (yContact && a.x + a.w > b.x && b.x + b.w > a.x)) ids.add(String(layout[j].id));
        }
        missing += Math.max(0, (demands[layout[i].id]?.cwc ?? 0) - ids.size);
    }
    return missing * base;
}
let state = 31081;
const pick = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 6) % n;
for (let seed = 0; seed < 300; seed++) {
    const count = 4 + pick(25), shift = seed % 5 ? 0 : 2 ** 49;
    const layout = [], modules = Object.create(null);
    for (let i = 0; i < count; i++) {
        const id = String(i % (count - (seed % 4 === 0 ? 1 : 0)));
        const x = shift + (pick(12) - 6) / 4, y = shift + (pick(12) - 6) / 4;
        layout.push(rect(id, x, y, (1 + pick(8)) / 8, (1 + pick(8)) / 8));
        modules[id] = { cwc: seed % 2 || i === 0 ? 1 + pick(6) : 0 };
    }
    equal(price(layout, modules), reference(layout, modules), "sparse and dense candidate searches agree with all physical pairs");
}
{
    const shift = 2 ** 48;
    const layout = [rect("A", shift, 0, 0.03, 1), rect("B", shift + 0.125, 0, 1, 1),
        ...Array.from({ length: 30 }, (_, i) => rect(String(i), i * 4, 0, 1, 1))];
    const modules = Object.fromEntries(layout.map(r => [r.id, { cwc: 1 }]));
    equal([price(layout, modules), reference(layout, modules)], [30 * base, 30 * base],
        "the dense sweep admits a translated facing pair whose exact gap falls below tolerance");
}
{
    // Each half is a valid slicing layout. Every global one-axis sweep sees
    // either all vertical strips or all horizontal strips overlap.
    let previousReads = 0;
    for (const m of [128, 256, 512]) {
        let reads = 0;
        const counted = (id, x, y, w, h) => ({ id, get x() { reads++; return x; }, get y() { reads++; return y; }, w, h });
        const layout = [...Array.from({ length: m }, (_, i) => counted(i, i, 0, 1, m)),
            ...Array.from({ length: m }, (_, i) => counted(m + i, m, i, m, 1))];
        equal(price(layout, {}, { cwc: 4 }), (3 * m + 1) * base, "mixed orthogonal strips retain their physical neighbor counts");
        if (previousReads) equal(reads < 3 * previousReads, true, "doubling mixed strips avoids quadratic coordinate visits");
        previousReads = reads;
    }
    for (const n of [64, 128, 256]) {
        const w = 1 / (32 * n);
        const layout = Array.from({ length: n }, (_, i) => rect(i === 1 ? "0" : i, i * w, 0, w, 1));
        equal(price(layout, {}, { cwc: n }), 2 * n * base, "all close strips have n minus two distinct canonical neighbors");
    }
}
{
    // Nearly aligned row cuts all fall inside one tolerance window. Count
    // every indexed band and interval read, including broad-phase rejections.
    let reads = 0, previous = 0;
    const counted = array => new Proxy(array, { get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
    } });
    function trackFaces(face) {
        for (const band of face.bands) band.walls = counted(band.walls);
        face.bands = counted(face.bands);
        face.walls = counted(face.walls);
        return face;
    }
    const source = require("node:fs").readFileSync(require.resolve("./sa_optimized.js"), "utf8");
    const score = require("node:vm").runInNewContext(source + `
        const createFaces = saCwcFaces;
        saCwcFaces = (...args) => trackFaces(createFaces(...args));
        scoreLayoutTopology;`, { trackFaces });
    for (const m of [128, 256, 512]) {
        const layout = Array.from({ length: m }, (_, i) => rect(i, i, 0, 1, m));
        for (let i = 0; i < m; i++) {
            const offset = i / (32 * m);
            layout.push(rect(m + 2 * i, m, i, m + offset, 1), rect(m + 2 * i + 1, 2 * m + offset, i, m - offset, 1));
        }
        reads = 0;
        equal(score(layout, {}, 3 * m, m, { cwc: 6 }, 1, 1, null), (7 * m + 3) * base,
            "staggered interior cuts retain the precise local neighbor counts");
        equal(reads > layout.length && reads < 100 * layout.length, true, "index traversal stays bounded on crowded staggered cuts");
        if (previous) equal(reads < 3 * previous, true, "doubling staggered cuts avoids a quadratic traversal");
        previous = reads;
    }
}
console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
finishTest();
