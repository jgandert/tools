const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");

let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function near(actual, expected, label) {
    assert.ok(Number.isFinite(actual) && (expected === 0 || actual !== 0)
        && Math.abs(actual - expected) <= Math.abs(expected) * 1e-14,
        `${label}: expected ${expected}, got ${actual}`);
    passed++;
}
function rect(id, x, y, w, h) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }
function check(rule, room, targets, scope) {
    const modules = { A: { id: "A", rules: [rule] } };
    const cost = sa.calculateTopologicalPenalties([room], modules, scope, {}, 1, 1, null, targets);
    const entry = sa.calculateRuleScores([room], modules, scope, {}, cost, cost, targets).rules[0];
    equal(entry.penalty, cost, "ordinary evaluator and final rule price agree");
    if (entry.farPenaltyDecomposition) {
        const { irreduciblePenalty, reduciblePenalty } = entry.farPenaltyDecomposition;
        equal(irreduciblePenalty >= 0 && reduciblePenalty >= 0, true, "both far components are nonnegative");
        equal(irreduciblePenalty + reduciblePenalty, cost, "far components reconstruct the exact price");
    }
    return entry;
}
function required(type, any = false, weight = 1) { return { type, target: "T", required: true, any, weight }; }

const unit = { w: 1, h: 1 }, A = rect("A", 0, 0, 1, 1);
for (const size of [1, 1e154, 1e-200]) {
    const scope = { w: size, h: size };
    const room = rect("A", 0, 0, size, size), outside = rect("T", 2 * size, 0, size, size);
    for (const [type, expected] of [["connect", 105e6], ["close", 100e6], ["far", 50e6 / (1 + Math.SQRT2)]]) {
        const all = check(required(type), room, [outside], scope);
        const any = check(required(type, true), room, [outside], scope);
        near(all.penalty, expected, "rescaling the coordinates preserves the relation price");
        equal(any.penalty, all.penalty, "a resolved singleton minimum equals its universal price");
        if (type === "far") near(all.farPenaltyDecomposition.irreduciblePenalty, 50e6 / (1 + Math.hypot(2.5, 0.5) / Math.SQRT2),
            "fixed-target floor survives the same scale change");
    }
}
const big = 1e154;
near(check({ ...required("connect"), cwl: 1.5 * big }, rect("A", 0, 0, big, big),
    [rect("T", big, 0, big, big)], { w: big, h: big }).penalty, .5 / Math.SQRT2 * 50e6,
"short-wall cost uses a representable diagonal although its square overflows");
near(check(required("far"), A, [rect("T", 1e200, 0, 1, 1)], unit).penalty, Math.SQRT2 / 1e200 * 50e6,
    "distant required far retains a small positive inverse-distance price");
near(check(required("close", false, 1e298), rect("A", 0, 0, 1e-200, 1e-200),
    [rect("T", 1e-200, 0, 1e-200, 1e-200)], unit).penalty, 2.5e-95, "weight restores an underflowing square");
const multiplierRoom = rect("A", 0, 0, 10, 10), adjoining = rect("T", 10, 0, 10, 10);
const shortModule = { A: { id: "A", rules: [{ ...required("connect", false, 1e-300), cwl: 11 }] } };
near(sa.calculateTopologicalPenalties([multiplierRoom], shortModule, { w: 1e170, h: 1 }, {}, 1e308, 1, null, [adjoining]),
    5e-155, "a public multiplier restores a weighted short-wall charge lost before the final product");
const min = Number.MIN_VALUE;
near(check(required("close"), rect("A", 0, 0, min, min), [rect("T", min, 0, min, min)], { w: min, h: min }).penalty, 25e6,
    "a subnormal diagonal retains the normalized center ratio");
const shifted = rect("T", 1e-10, 0, 1, 1);
near(check(required("close", false, 1e308), A, [shifted], unit).penalty,
    (A.centerX - shifted.centerX) ** 2 / 2 * 1e308 * 50 * 1e6, "finite close charge despite an overflowing boosted weight");
const weakFar = check(required("far", false, 1e308), A, [rect("T", 1e24, 0, 1, 1)], unit);
near(weakFar.penalty, Math.SQRT2 / 1e24 * 1e308 * 50 * 1e6, "finite inverse-distance charge despite an overflowing boost");
near(weakFar.farPenaltyDecomposition.irreduciblePenalty, weakFar.penalty, "external floor survives an overflowing boost");

const S = 2 ** 1023;
const east = rect("A", S / 2, 0, S / 2, 1), west = rect("T", -1.75 * S, 0, S / 2, 1);
equal(east.centerX - west.centerX, Infinity, "the center subtraction overflows before scaling");
for (const [type, expected] of [["connect", 258125000], ["close", 253125000], ["far", 50e6 / 3.25]]) {
    near(check(required(type), east, [west], { w: S, h: 1 }).penalty, expected, "opposite finite centers retain their normalized separation");
}

const distant = rect("T", 2, 0, 1, 1);
for (const any of [false, true]) {
    equal(check(required("far", any, 1e308), A, [distant], unit).penalty, Infinity, "a genuine infinite resolved minimum remains infinite");
    equal(check(required("far", any), A, [], unit).penalty, 0, "an unresolved target has no continuous charge");
    equal(Number.isNaN(check(required("far", any), A, [{ id: "T", centerX: NaN, centerY: 0 }], unit).penalty), true,
        "an unpriceable resolved point cannot masquerade as zero");
}
const incomplete = { id: "Bad", centerX: NaN, centerY: 0 };
for (const order of [["Bad", "T"], ["T", "Bad"]]) {
    near(check({ ...required("close", true), target: order }, A, [incomplete, distant], unit).penalty, 100e6,
        "an unpriceable alternative cannot hide a valid minimum");
}

const plain = Object.freeze({ id: "T", x: 20, y: 0, w: 10, h: 10 });
const ten = rect("A", 0, 0, 10, 10), tenScope = { w: 10, h: 10 };
for (const type of ["connect", "close", "far"]) {
    equal(check(required(type), ten, [plain], tenScope), check(required(type), ten, [rect("T", 20, 0, 10, 10)], tenScope),
        "a bounds-only fixed rectangle has the same price, report and verdict as its explicit center");
}
equal(check(required("close"), ten, [{ ...plain, centerX: 20, centerY: Infinity }], tenScope).penalty, 56250000,
    "center fallback preserves the other explicitly supplied component");
equal(Object.hasOwn(plain, "centerX"), false, "the source rectangle stays untouched");
near(check(required("close"), ten, [{ id: "T", centerX: 25, centerY: 5 }], tenScope).penalty, 100e6, "a fixed point remains priceable");

for (const weight of [0.3, 1e18]) {
    const entry = check(required("far", false, weight), A, [rect("T", 4e15, 0, 100000, 1)], unit);
    equal(entry.farPenaltyDecomposition.reduciblePenalty >= 0, true, "a rounded endpoint price retains its certified decomposition");
}
const pair = [A, rect("T", 1, 0, 1, 1)];
const localModules = { A: { id: "A", rules: [required("far", false, 5e300)] }, T: { id: "T" } };
const local = sa.calculateRuleScores(pair, localModules, { w: 2, h: 1 }).rules[0];
near(local.farPenaltyDecomposition.irreduciblePenalty, 1.25e308, "finite local floor survives overflow of the full penalty scale");
equal(local.farPenaltyDecomposition.irreduciblePenalty + local.farPenaltyDecomposition.reduciblePenalty,
    local.penalty, "the large local split is exactly additive");

// These expected results use the exact binary64 operands and ties-to-even
// rounding. A relative or one-subnormal tolerance would hide a zero-price error.
function pointPrice(type, dx, dy, w, h, weight, cwm = 1, hard = false) {
    const subject = rect("A", -1, -1, 2, 2);
    const rule = { type, target: "T", weight, required: hard };
    return sa.calculateTopologicalPenalties([subject], { A: { id: "A", rules: [rule] } }, { w, h },
        {}, cwm, 1, null, [{ id: "T", centerX: dx, centerY: dy }]);
}
function shortPrice(w, h, cwl, weight, cwm) {
    const rule = { type: "connect", target: "T", cwl, weight };
    return sa.calculateTopologicalPenalties([rect("A", 0, 0, 1, 1)], { A: { id: "A", rules: [rule] } }, { w, h },
        {}, cwm, 1, null, [rect("T", 1, 0, 1, 1)]);
}
const d = 2 ** -537, huge = 2 ** 512;
equal(pointPrice("close", d, 0, 1, 1, 1.0000000000000002e-6), min, "the first price above the half-minimum threshold rounds up");
equal(pointPrice("close", d, 0, 1, 1, 1e-6), 0, "the lower advisory weight has a true zero price");
equal(pointPrice("close", d, 0, 1, 2 ** -40, 1e-8, 1, true), min, "the original required weight and exact boost decide a boundary");
equal(pointPrice("connect", 0, 0, 1, 1, 6.25e-8, min), 0, "the disconnected floor can have a true zero weighted price");
equal(pointPrice("connect", 0, 0, 1, 1, 6.250000000000001e-8, min), min, "the disconnected floor retains a positive minimum price");
for (const type of ["close", "connect"]) {
    equal(pointPrice(type, huge, huge, 1, 2 ** -50, 4.999999999999999e-7), 1.7976931348623155e308,
        "an overflowing absolute square can still yield the penultimate finite price");
    equal(pointPrice(type, huge, huge, 1, 2 ** -50, 5e-7), Infinity, "the adjacent larger weight genuinely overflows");
}
equal(pointPrice("far", 499999994.99999994, 0, 3, 4, min, 1, true), min, "the price immediately above the far half-minimum rounds up");
equal(pointPrice("far", 499999995, 0, 3, 4, min, 1, true), 0, "an exact far half-minimum tie rounds to zero");
equal(pointPrice("far", 5, 0, 3, 4, 7.190772539449263e300, 1, true), Number.MAX_VALUE, "largest finite far penalty");
equal(pointPrice("far", 5, 0, 3, 4, 7.190772539449264e300, 1, true), Infinity, "the adjacent larger required far weight overflows");
equal(shortPrice(5, 12, 10, min, 7.222222222222222e-7), min, "a genuine nonzero short-wall minimum survives");
equal(shortPrice(3, 4, 4, min, 8.333333333333333e-7), 0, "an exact sub-threshold short-wall charge rounds to zero");
equal(shortPrice(3, 4, 4, 1, 2.996155224770526e302), Number.MAX_VALUE, "largest finite short-wall penalty");
equal(shortPrice(3, 4, 4, 1, 2.9961552247705265e302), Infinity, "the adjacent larger short-wall multiplier overflows");
equal(shortPrice(5, 12, 10, min, -7.222222222222222e-7), -min, "the exceptional price retains the public multiplier's sign");
const cutoffScale = 2 ** 600, cx = 3 * cutoffScale, cy = 4 * cutoffScale;
equal(pointPrice("far", cx, 3.999999999999999 * cutoffScale, cx, cy, 1), 7.105427357601002e-11,
    "a positive far price survives an exceptionally scaled, near-cutoff center distance");
near(pointPrice("far", cx, 3.999999999999999 * cutoffScale, cx, cy, 1, 1e200), 7.105427357601002e189,
    "a large public multiplier preserves the near-cutoff price");
equal(pointPrice("far", cx, cy, cx, cy, 1, 1e200), 0, "a true cutoff remains zero");
const tinyAxis = 2 ** -540;
equal(pointPrice("far", 1, 0, 1, tinyAxis, 1), 3906 * min,
    "one underflowing canvas-axis square still determines a positive cutoff charge");
equal(pointPrice("far", 1, 0, 1, 2 ** -525, 1), 1e6 * 2 ** -1052,
    "a nonzero subnormal square also survives addition to an ordinary axis square");
equal(pointPrice("far", 1, 0, 1, tinyAxis, 1, 1e300), 1.9299439290673693e-20,
    "a large multiplier restores the cutoff difference to a normal price");
equal(pointPrice("far", 1, tinyAxis, 1, 2 * tinyAxis, 1), 11719 * min,
    "both tiny displacement and canvas axes contribute to a positive difference");
equal(pointPrice("far", 1, tinyAxis, 1, tinyAxis, 1, 1e300), 0, "equal tiny axes still have exactly zero cutoff charge");
equal(pointPrice("far", 1, 2 * tinyAxis, 1, tinyAxis, 1, 1e300), 0, "a tiny displacement can put the target beyond the cutoff");

// A single final report is sufficient to exercise the engine's argument-count limit.
const repeated = Array(160000).fill("T");
const many = sa.calculateRuleScores([A], { A: { id: "A", rules: [{ ...required("far", true), target: repeated }] } },
    unit, {}, 0, 0, [distant]).rules[0];
equal(many.farPenaltyDecomposition.resolvedTargetCount, repeated.length, "all authored repetitions retain their detail terms");
equal(many.farPenaltyDecomposition.irreduciblePenalty, check(required("far"), A, [distant], unit).farPenaltyDecomposition.irreduciblePenalty,
    "a large target minimum has the same bound as one witness");

(async () => {
    const modules = [{ id: "A", w: 10, h: 10, rules: [required("close")] }];
    const config = { canvasW: 10, canvasH: 10, seed: 42, initial_t: 1, min_t: 1, requiredMaxRetries: 0 };
    const result = await sa.wongLiuSimulatedAnnealing(modules, config, undefined, [plain]);
    near(result.breakdown.topologicalPenalty, 100e6, "bounds-only phantoms reach the root solver's normalized objective");
    if (typeof Worker === "function") {
        const native = await sa.wongLiuSimulatedAnnealing(modules, { ...config, forceWorkers: true }, undefined, [plain]);
        equal(native, result, "native workers produce the same price and report for a bounds-only fixed target");
    }
    function visibleRectangle(kind) {
        const bounds = { x: 20, y: 0, w: 10, h: 10 };
        if (kind === "hidden-center") {
            return Object.defineProperty({ id: "T", ...bounds }, "centerX", { value: 35 });
        }
        if (kind === "inherited-center") return Object.assign(Object.create({ centerX: 35 }), { id: "T", ...bounds });
        return Object.assign(Object.create(bounds), { id: "T" });
    }
    for (const kind of ["hidden-center", "inherited-center", "inherited-bounds"]) {
        const visible = visibleRectangle(kind);
        const serial = await sa.wongLiuSimulatedAnnealing(modules, config, undefined, [visible]);
        const expected = kind === "inherited-bounds" ? 100e6 : 225e6;
        equal([serial.breakdown.topologicalPenalty, serial.ruleScores.rules[0].penalty], [expected, expected], "the visible geometry sets both prices");
        if (typeof Worker === "function") {
            equal(await sa.wongLiuSimulatedAnnealing(modules, { ...config, forceWorkers: true }, undefined, [visible]), serial,
                "worker delivery and reporting capture the same nonenumerable or inherited geometry");
        }
    }
    for (const parallel of typeof Worker === "function" ? [false, true] : [false]) {
        class ExternalTargets extends Array {}
        for (const source of [[], new ExternalTargets(), {}]) {
            let reads = 0;
            Object.defineProperty(source, Symbol.iterator, { value: function* () { reads++; yield plain; } });
            const iterated = await sa.wongLiuSimulatedAnnealing(modules, { ...config, forceWorkers: parallel }, undefined, /** @type {any} */ (source));
            equal([iterated.breakdown.topologicalPenalty, iterated.ruleScores.rules[0].penalty, reads], [100e6, 100e6, 1],
                "every supplied phantom iterable is consumed once, including zero-length arrays with custom iteration");
        }
        const initiallyEmpty = [];
        const pending = sa.wongLiuSimulatedAnnealing(modules, { ...config, forceWorkers: parallel }, undefined, initiallyEmpty);
        initiallyEmpty.push(plain);
        const originalScope = await pending;
        equal([originalScope.breakdown.topologicalPenalty, originalScope.ruleScores.rules[0].penalty,
            originalScope.ruleScores.unreportedTopologicalPenalty], [0, 0, 0], "search and report share the original empty target scope");
        const values = { id: "T", x: 20, y: 0, w: 10, h: 10, centerX: 35, centerY: undefined };
        const counts = {}, target = {};
        for (const [field, value] of Object.entries(values)) {
            counts[field] = 0;
            Object.defineProperty(target, field, { get() { counts[field]++; return value; } });
        }
        Object.defineProperty(target, "unused", { enumerable: true, get() { throw new Error("unrelated field read"); } });
        const shadowed = id => ({ id, get x() { throw new Error("shadowed geometry read"); } });
        const observed = await sa.wongLiuSimulatedAnnealing(modules, { ...config, forceWorkers: parallel }, undefined,
            [target, shadowed("T"), shadowed("A")]);
        equal(Object.values(counts), Array(7).fill(1), "one solve observes each visible source geometry field once");
        equal(observed.breakdown.topologicalPenalty, 225e6, "nearest visible binding is retained across dispatch");
    }
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
})().catch(error => { console.error(error); process.exitCode = 1; });
