const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { parseDSL } = require("./parser.js");
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmodule.exports = { materializeSaCandidate, evaluateLayoutCost };", context);
const { materializeSaCandidate, evaluateLayoutCost } = context.module.exports;
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
const atNorth = { type: "at", dir: ["north"], required: true, weight: 1e-10 };
function pair(width, firstHeight, secondHeight) {
    const first = { w: width, h: firstHeight }, second = { w: width, h: secondHeight };
    return { w: width, h: firstHeight + secondHeight, leftShape: first, rightShape: second };
}
function tree(shapes) {
    return { type: "H", left: { type: "leaf", id: "B" }, right: { type: "leaf", id: "A" }, curve: shapes };
}
function modules(sideMin = 0) {
    return { A: { id: "A", ratio: 1, sideMin: 0, rules: [atNorth] }, B: { id: "B", ratio: 1, sideMin, rules: [] } };
}
function evaluate(root, map, cached = false) {
    const layout = [{ id: "A" }, { id: "B" }], lookup = { A: layout[0], B: layout[1] };
    return sa.evaluateCost(null, map, {}, 1, { tree: root, positionMap: [] }, 1, true, [],
        cached ? layout : null, cached ? lookup : null);
}
const invalid = pair(2, .2, .8), valid = pair(2, .05, .95);
const root = tree([invalid, valid]), map = modules(.2);
equal(sa.checkBoundariesOnTree(root, true, true, true, true, map), false, "the exported raw helper retains structural exposure semantics");
for (const cached of [false, true]) {
    const result = evaluate(root, map, cached);
    equal([result.bestShape === valid, result.valid], [true, true], "a costlier physically admissible shape cannot be pruned by an invalid incumbent");
    const allInvalid = evaluate(tree([invalid]), map, cached);
    equal([allInvalid.bestShape === invalid, allInvalid.valid], [true, false], "the cheapest invalid fallback remains available for an honest result");
}
const tieFirst = pair(2, .05, .95), tieSecond = pair(2, .06, .94), ties = tree([tieFirst, tieSecond]);
const tieMap = modules();
tieMap.A.rules = [{ ...atNorth, weight: Number.MIN_VALUE }];
const tieResult = evaluate(ties, tieMap);
equal(tieResult.bestShape === tieFirst, true, "equal valid objective values retain source curve order");
const tieDelivered = materializeSaCandidate(["B", "A", "H"], { rootNode: ties, bestShape: tieSecond }, tieMap, {}, {}, 2);
equal(tieDelivered.layout.find(room => room.id === "A").y, .05, "normalized delivery keeps the first valid equal-cost shape");

for (const sample of [
    { shape: pair(1000, .05, .95), config: { canvasW: 10, canvasH: 10, canvasFlexible: true }, sideMin: 0, expectedY: .05, freeValid: true },
    { shape: pair(2, .2, .8), config: { canvasW: .5, canvasH: .25, canvasFlexible: true }, sideMin: .15, expectedY: .05, freeValid: false },
]) {
    const t = tree([sample.shape]), m = modules(sample.sideMin);
    const raw = evaluate(t, m);
    equal(raw.valid, sample.freeValid, "the free shape has its own physical verdict");
    for (const requireBoundary of [false, true]) {
        const delivered = materializeSaCandidate(["B", "A", "H"], raw, m, sample.config, {}, 2, requireBoundary);
        equal(delivered.layout.find(room => room.id === "A").y, sample.expectedY, "free and stretched modes are each admitted by their actual geometry");
        equal(sa.checkRequiredSatisfied(delivered.layout, m).length, 0, "delivered materialization agrees with the public hard check");
        const bounds = delivered.layout.reduce((acc, room) => ({ w: Math.max(acc.w, room.x + room.w), h: Math.max(acc.h, room.y + room.h) }), { w: 0, h: 0 });
        equal(delivered.cost, evaluateLayoutCost(delivered.layout, bounds.w, bounds.h, m, sample.config).total,
            "normalized cost belongs to the admitted delivery mode");
    }
}
const invalidOnly = tree([invalid]);
const bad = evaluate(invalidOnly, modules());
equal(materializeSaCandidate(["B", "A", "H"], bad, modules(), {}, {}, 2, true), null,
    "a challenger with no admitted delivery is rejected");
equal(materializeSaCandidate(["B", "A", "H"], bad, modules(), {}, {}, 2).layout.length, 2,
    "the incumbent can retain complete finite geometry with a reported pin miss");

const left = { w: 11, h: 1 }, right = { w: 16, h: 1 }, top = { w: 1e15, h: 1 };
const lower = { w: 27, h: 1, leftShape: left, rightShape: right };
const wideShape = { w: 1e15, h: 2, leftShape: top, rightShape: lower };
const wide = { type: "H", left: { type: "leaf", id: "C" }, right: { type: "V", left: { type: "leaf", id: "L" }, right: { type: "leaf", id: "A" } }, curve: [wideShape] };
const wideMap = { C: { id: "C" }, L: { id: "L" }, A: { id: "A", rules: [{ type: "at", dir: ["east"], required: true }] } };
equal(sa.checkBoundariesOnTree(wide, true, true, true, true, wideMap), true, "a tree can be structurally exposed despite a rounded delivered edge gap");
equal(sa.evaluateCost(null, wideMap, {}, 1, { tree: wide, positionMap: [] }).valid, false,
    "a structural pass cannot hide the delivered one-eighth-unit wall gap");

for (const direction of ["north", "east"]) {
    for (const cached of [false, true]) {
        const leftShape = { w: 10, h: 10 }, rightShape = { w: 10, h: 10 };
        const t = { type: "V", left: { type: "leaf", id: "L" }, right: { type: "leaf", id: "B" }, curve: [] };
        const shape = { w: 20, h: 10, get leftShape() { t.right = { type: "leaf", id: "X" }; return leftShape; }, rightShape };
        t.curve.push(shape);
        const m = { L: { id: "L", ratio: 1, rules: [{ type: "at", dir: [direction], required: true }] }, B: { id: "B", ratio: 1 }, X: { id: "X", ratio: 1 } };
        const cache = ["L", "B", "X"].map(id => ({ id, x: 0, y: 0, w: 1, h: 1, centerX: .5, centerY: .5 }));
        const lookup = Object.fromEntries(cache.map(room => [room.id, room]));
        const result = sa.evaluateCost(null, m, {}, 1, { tree: t, positionMap: [] }, 1, true, [], cached ? cache : null, cached ? lookup : null);
        equal(result.valid, direction === "north", "public physical admission follows the leaves actually visited after sibling replacement");
        if (cached) equal([lookup.X.x, lookup.X.w, lookup.B.x, lookup.B.w], [10, 10, 0, 1],
            "the replaced cache-only room retains its data and cannot change pin bounds");
    }
}
// The actual-leaf observer must survive the bounded recursion fallback too.
/** @typedef {{type: string, id?: string, left?: TestNode, right?: TestNode}} TestNode */
/** @type {TestNode} */
let deepTree = { type: "leaf", id: "R0" };
let deepShape = { w: 10, h: 10 };
const deepModules = { R0: { id: "R0", ratio: 1, rules: [{ type: "at", dir: ["east"], required: true }] } };
const deepCache = [{ id: "R0", x: 0, y: 0, w: 1, h: 1, centerX: .5, centerY: .5 }];
for (let i = 1; i < 300; i++) {
    const id = "R" + i;
    deepTree = { type: "V", left: deepTree, right: { type: "leaf", id } };
    deepShape = { w: deepShape.w + 10, h: 10, leftShape: deepShape, rightShape: { w: 10, h: 10 } };
    deepModules[id] = { id, ratio: 1 };
    deepCache.push({ id, x: 0, y: 0, w: 1, h: 1, centerX: .5, centerY: .5 });
}
const deepRoot = { ...deepTree, curve: [deepShape] };
const deepLookup = Object.fromEntries(deepCache.map(room => [room.id, room]));
equal(sa.evaluateCost(null, deepModules, {}, 1, { tree: deepRoot, positionMap: [] }, 1, true, [], deepCache, deepLookup).valid, false,
    "the iterative deep fallback contributes every actual leaf to public physical bounds");

for (const cacheKind of ["allocating", "complete", "lookup-only"]) {
    let moduleReads = 0, rulesReads = 0, directionReads = 0;
    const rule = { type: "at", required: true, get dir() { directionReads++; return ["west"]; } };
    const replacement = { id: "X", ratio: 1, get rules() { rulesReads++; return [rule]; } };
    const m = { L: { id: "L", ratio: 1 }, B: { id: "B", ratio: 1 },
        get X() { equal(this === m, true, "new live module binding retains its source receiver"); moduleReads++; return replacement; },
        get unused() { throw new Error("an unused source binding must stay unread"); } };
    const t = { type: "V", left: { type: "leaf", id: "L" }, right: { type: "leaf", id: "B" }, curve: [] };
    for (let i = 0; i < 2; i++) t.curve.push({ w: 20, h: 10,
        get leftShape() { t.right = { type: "leaf", id: "X" }; return { w: 10, h: 10 }; }, rightShape: { w: 10, h: 10 } });
    const cache = ["L", "B", ...(cacheKind === "complete" ? ["X"] : [])].map(id => ({ id, x: 0, y: 0, w: 1, h: 1, centerX: .5, centerY: .5 }));
    const lookup = Object.fromEntries(cache.map(room => [room.id, room]));
    if (cacheKind === "lookup-only") lookup.X = { id: "X", x: 0, y: 0, w: 1, h: 1, centerX: .5, centerY: .5 };
    const result = sa.evaluateCost(null, m, {}, 1, { tree: t, positionMap: [] }, 1, true, [],
        cacheKind === "allocating" ? null : cache, cacheKind === "allocating" ? null : lookup);
    equal(result.valid, false, "a newly visited module contributes its required pin in every public cache mode");
    equal([moduleReads, rulesReads, directionReads], [1, 1, 1], "one invocation shares binding and rule snapshots across root shapes");
}
for (const hasAtRules of [false, true]) {
    const m = { L: { id: "L", ratio: 1, rules: [{ type: "far", target: ["P"] }] },
        B: { id: "B", ratio: 1, rules: [{ type: "connect", target: ["L"] }] }, X: { id: "X", ratio: 1 } };
    const makeTree = live => {
        const t = { type: "V", left: { type: "leaf", id: "L" }, right: { type: "leaf", id: live ? "B" : "X" }, curve: [] };
        t.curve.push({ w: 20, h: 10, get leftShape() { if (live) t.right = { type: "leaf", id: "X" }; return { w: 10, h: 10 }; }, rightShape: { w: 10, h: 10 } });
        return t;
    };
    const evaluateLive = live => sa.evaluateCost(null, m, {}, 1, { tree: makeTree(live), positionMap: [] }, 1, hasAtRules,
        [{ id: "P", centerX: 23, centerY: 5 }]);
    equal(evaluateLive(true).cost, evaluateLive(false).cost, "a displaced module cannot leave an unrelated advisory far cutoff behind");
}
{
    let reads = 0;
    const shared = { type: "at", required: true, get dir() { reads++; return ["west"]; } };
    const m = { L: { id: "L", ratio: 1 }, B: { id: "B", ratio: 1 },
        X: { id: "X", ratio: 1, rules: [shared] }, Y: { id: "Y", ratio: 1, rules: [shared] } };
    const t = { type: "V", left: { type: "leaf", id: "L" }, right: { type: "leaf", id: "B" }, curve: [] };
    for (const id of ["X", "Y"]) t.curve.push({ w: 20, h: 10,
        get leftShape() { t.right = { type: "leaf", id }; return { w: 10, h: 10 }; }, rightShape: { w: 10, h: 10 } });
    equal(sa.evaluateCost(null, m, {}, 1, { tree: t, positionMap: [] }).valid, false,
        "new bindings across candidates retain their shared required rule");
    equal(reads, 1, "different newly visited modules share the invocation's source-rule snapshot");
}
for (const sample of [
    { npe: ["A", "B", "V"], m: { A: { id: "A", ratio: 1, curve: [{ w: Number.MIN_VALUE, h: 1 }] }, B: { id: "B", ratio: 1, curve: [{ w: 3, h: 1 }] } }, config: { canvasW: 1, canvasH: 1 } },
    { npe: ["A"], m: { A: { id: "A", ratio: 1, curve: [{ w: 1e200, h: 1e200 }] } }, config: { canvasW: 1e200, canvasH: 1e200 } },
]) {
    const fresh = sa.evaluateCost(sample.npe, sample.m, sample.config);
    const supplied = sa.evaluateCost(null, sample.m, sample.config, 1, { tree: fresh.rootNode, positionMap: fresh.positionMap });
    equal([supplied.cost, supplied.valid], [fresh.cost, true], "a no-pin public tree retains fresh-evaluation semantics at zero-width and infinite-cost endpoints");
}
for (const supplied of [false, true]) {
    const m = { L: { id: "L", ratio: 1, curve: [{ w: 10, h: 10 }], rules: [{ type: "at", dir: ["north"], required: true }] },
        X: { id: "X", ratio: 1, curve: [{ w: 10, h: 10 }] } };
    const whole = sa.evaluateCost(["L", "X", "V"], m);
    const cache = [{ id: "L" }], lookup = { L: cache[0] };
    const result = sa.evaluateCost(["L", "X", "V"], m, {}, 1,
        supplied ? { tree: whole.rootNode, positionMap: whole.positionMap } : null, 1, true, [], cache, lookup);
    equal([result.valid, result.cost], [true, whole.cost], "fresh and supplied partial caches use unscored missing-leaf geometry for physical bounds");
    equal([cache.length, Object.hasOwn(lookup, "X")], [1, false], "physical observation does not populate or expand a caller's partial cache");
}
{
    const shapes = [2, 1 / 32].map(rightWidth => ({ w: 16, h: 8,
        leftShape: { w: 16 - rightWidth, h: 8 }, rightShape: { w: rightWidth, h: 8 } }));
    const t = { type: "V", left: { type: "leaf", id: "L" }, right: { type: "leaf", id: "X" }, curve: shapes };
    const m = { L: { id: "L", area: 112, ratio: 1, sideMin: 0, rules: [{ type: "at", dir: ["east"], required: true, weight: 1e-10 }] },
        X: { id: "X", ratio: 1, sideMin: 0 } };
    for (const cacheKind of ["allocating", "complete", "partial"]) {
        const cache = (cacheKind === "complete" ? ["L", "X"] : ["L"]).map(id => ({ id }));
        const lookup = Object.fromEntries(cache.map(room => [room.id, room]));
        const result = sa.evaluateCost(null, m, {}, 1, { tree: t, positionMap: [] }, 1, true, [],
            cacheKind === "allocating" ? null : cache, cacheKind === "allocating" ? null : lookup);
        equal([result.bestShape === shapes[1], result.valid], [true, true], "a missing unpinned destination cannot hide the admissible root shape");
    }
}

async function main() {
    const parsed = parseDSL("room A area=.11x.02 ratio_max=1000\nroom B area=.11x.02 ratio_max=1000 side_min=.5\n[A,B] at north east weight=1e-10 required\nB not at west");
    equal(parsed.errors, [], "the physically feasible thin-layer fixture parses");
    const quick = { ...parsed.config, seed: 42, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true };
    const result = await sa.wongLiuSimulatedAnnealing(parsed.modules, quick);
    equal(result.unsatisfied.length, 0, "zero-anneal search retains a physically valid root shape formerly excluded by structure");
    equal(result.ruleScores.rules.filter(rule => rule.required).every(rule => rule.satisfied), true,
        "the final report agrees with the admitted thin-layer geometry");
    if (typeof Worker === "function") {
        const post = Worker.prototype.postMessage;
        let tasks = 0;
        try {
            Worker.prototype.postMessage = function (...args) { tasks++; return Reflect.apply(post, this, args); };
            const parallel = await sa.wongLiuSimulatedAnnealing(parsed.modules, { ...quick, disableWorkers: false, forceWorkers: true });
            equal(tasks > 0, true, "the physical admission fixture exercised a real worker task");
            equal(parallel, result, "native and serial admission return the same geometry and report");
        } finally { Worker.prototype.postMessage = post; }
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
