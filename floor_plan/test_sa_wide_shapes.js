const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmodule.exports = { mergeShapes, assignCoordinatesInPlace, saShapeCutLength };", context);
const { mergeShapes, assignCoordinatesInPlace, saShapeCutLength } = context.module.exports;
const quick = { initial_t: 1, min_t: 1, seed: 42, requiredMaxRetries: 0, disableWorkers: true };
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function close(actual, expected, label) {
    assert(Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= Math.max(Number.MIN_VALUE, Math.abs(expected) * 8 * Number.EPSILON), label); passed++;
}
const giant = id => ({ id, curve: [{ w: 1e308, h: 1e308 }] });
const mapOf = rooms => Object.fromEntries(rooms.map(room => [room.id, room]));

async function main() {
    const strict = { ...quick, canvasW: 10, canvasH: 10 };
    for (const op of ["H", "V"]) {
        const modules = [giant("A"), giant("B")], map = mapOf(modules);
        const evaluation = sa.evaluateCost(["A", "B", op], map, strict);
        equal([evaluation.valid, evaluation.cost, evaluation.rootNode.curve.length], [true, 100, 1], "overflowing natural axes survive the curve sweep and score finite compression");
        const shape = evaluation.bestShape;
        equal(shape[op === "V" ? "w" : "h"], Infinity, "an overflowing composite retains a marked natural axis");
        const layout = sa.assignCoordinates(evaluation.rootNode, shape, 0, 0, 10, 10);
        equal(layout.map(room => [room.w, room.h]), op === "V" ? [[5, 10], [5, 10]] : [[10, 5], [10, 5]], "equal huge leaves split the finite canvas equally");
        const destinations = Object.fromEntries(modules.map(room => [room.id, { id: room.id }]));
        const savedA = destinations.A;
        assignCoordinatesInPlace(evaluation.rootNode, shape, 0, 0, 10, 10, destinations);
        equal(Object.values(destinations), layout, "allocating and cached coordinate writers use identical wide-axis proportions");
        assert.strictEqual(destinations.A, savedA, "the cached coordinate writer retains destination identity"); passed++;
    }
    const modules = ["A", "B", "C", "D", "E"].map(giant);
    const evaluation = sa.evaluateCost(["A", "B", "V", "C", "D", "V", "E", "V", "H"], mapOf(modules), strict);
    equal([evaluation.cost, evaluation.rootNode.curve.length], [100, 1], "unequal marked row widths propagate through a perpendicular maximum");
    const layout = sa.assignCoordinates(evaluation.rootNode, evaluation.bestShape, 0, 0, 10, 10);
    equal(layout.slice(0, 2).map(room => [room.w, room.h]), [[5, 5], [5, 5]], "the narrower natural row receives the common parent width");
    for (const room of layout.slice(2)) { close(room.w, 10 / 3, "the wider row retains three equal children"); equal(room.h, 5, "both marked heights split correctly"); }
    close(evaluation.bestShape.scaledW, (1e308 / 2 ** 32) * 3, "the wide row retains its finite magnitude in scaled axis units");

    // The natural denominator is 2^1024, represented in 2^32 axis units.
    const parent = { w: Infinity, scaledW: 2 ** 992 };
    for (const exponent of [-1000, -500, 0, 500, 1000]) {
        const child = { w: 2 ** exponent };
        equal(saShapeCutLength(2 ** 1023, child, parent, "w"), 2 ** (exponent - 1), "a finite child is scaled after the assigned span restores its contribution");
    }
    equal(saShapeCutLength(2 ** 1023, { w: Number.MIN_VALUE }, parent, "w"), 0, "an exact half-minimum contribution rounds to zero");
    equal(saShapeCutLength(2 ** 1023, { w: 2 * Number.MIN_VALUE }, parent, "w"), Number.MIN_VALUE, "a representable minimum contribution is retained");
    equal(saShapeCutLength(100, parent, { w: Infinity, scaledW: 2 ** 993 }, "w"), 50, "marked child and parent ratios stay in the same units");

    for (const [a, b, span, expected] of [
        [1.2840665249016554e307, 1.669286482372152e308, 7 * Number.MIN_VALUE, Number.MIN_VALUE],
        [1.7976931348623175e307, 1.6179238213760858e308, 5 * Number.MIN_VALUE, 0],
    ]) {
        const wide = { w: Infinity, scaledW: a / 2 ** 32 + b / 2 ** 32 };
        equal(saShapeCutLength(span, { w: a }, wide, "w"), expected, "finite-child cuts respect the exact subnormal midpoint on both sides");
        equal(saShapeCutLength(span, { w: Infinity, scaledW: a / 2 ** 32 * 16 }, { w: Infinity, scaledW: wide.scaledW * 16 }, "w"), expected,
            "marked-child cuts retain the same midpoint classification");
    }
    const tinyModules = [{ id: "A", curve: [{ w: 1.2840665249016554e307, h: 1 }] }, { id: "B", curve: [{ w: 1.669286482372152e308, h: 1 }] }];
    const tinySpan = 7 * Number.MIN_VALUE;
    const tinyEvaluation = sa.evaluateCost(["A", "B", "V"], mapOf(tinyModules), { canvasW: tinySpan, canvasH: tinySpan });
    equal(Number.isFinite(tinyEvaluation.cost), true, "a positive representable subnormal room remains scoreable");
    const tinyLayout = sa.assignCoordinates(tinyEvaluation.rootNode, tinyEvaluation.bestShape, 0, 0, tinySpan, tinySpan);
    equal(tinyLayout[0].w, Number.MIN_VALUE, "the public allocating writer retains the positive minimum width");
    const tinyMap = { A: { id: "A" }, B: { id: "B" } };
    assignCoordinatesInPlace(tinyEvaluation.rootNode, tinyEvaluation.bestShape, 0, 0, tinySpan, tinySpan, tinyMap);
    equal(Object.values(tinyMap), tinyLayout, "the cached writer shares the exact marked-axis result");
    const ordinarySpan = saShapeCutLength(1.75, { w: 2.537652627714646e-16 },
        { w: Infinity, scaledW: 2 * (8.988465674311588e307 / 2 ** 32) }, "w");
    equal(ordinarySpan, Number.MIN_VALUE, "an ordinary canvas can still need an exact subnormal child cut");

    const unit = 1e308 / 2 ** 32;
    const marked = [[4, 2], [2, 4], [3, 3], [4, 4], [2, 5]].map(([w, h], id) => ({ w: Infinity, h: Infinity, scaledW: w * unit, scaledH: h * unit, id }));
    equal(sa.pruneCurve(marked).map(point => point.id), [1, 2, 0], "two overflowing axes are ordered by retained magnitudes, including ties and dominance");
    const front = [{ w: 1, h: 4 }, { w: 2, h: 2 }, { w: 4, h: 1 }];
    const pruned = sa.pruneCurve(front);
    assert(pruned !== front); passed++;
    equal(pruned.map((point, i) => point === front[i]), [true, true, true], "strict-front pruning returns a new array and retains original point references");
    const custom = [{ w: 1, h: 2 }, { w: 2, h: 1 }];
    custom.slice = function () { return this; };
    const customResult = sa.pruneCurve(custom);
    assert.notStrictEqual(customResult, custom); passed++;
    equal(customResult.map((point, i) => point === custom[i]), [true, true], "a caller's slice method cannot change result ownership");
    class Front extends Array {}
    const subclass = new Front({ w: 1, h: 2 }, { w: 2, h: 1 });
    Object.defineProperty(subclass, Symbol.iterator, { value() { throw new Error("unused iterator"); } });
    const subclassResult = sa.pruneCurve(subclass);
    equal(Object.getPrototypeOf(subclassResult), Array.prototype, "a strict frontier returns a plain array regardless of species or iteration");
    equal(subclassResult.map((point, i) => point === subclass[i]), [true, true], "subclass points retain their identity");

    function brute(L, R, op) {
        const all = [];
        for (const l of L) for (const r of R) all.push(op === "V" ? [l.w + r.w, Math.max(l.h, r.h)] : [Math.max(l.w, r.w), l.h + r.h]);
        return [...new Map(all.filter(([w, h]) => !all.some(([x, y]) => x <= w && y <= h && (x < w || y < h))).map(pair => [pair.join(","), pair])).values()]
            .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    }
    let state = 17;
    const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32; };
    for (let trial = 0; trial < 400; trial++) {
        const pointSet = () => Array.from({ length: 1 + Math.floor(random() * 8) }, () => ({ w: 1 + Math.floor(random() * 20), h: 1 + Math.floor(random() * 20) }));
        const L = sa.pruneCurve(pointSet()), R = sa.pruneCurve(pointSet());
        for (const op of ["H", "V"]) {
            const merged = mergeShapes(L, R, op);
            equal(Array.from(merged, point => [point.w, point.h]), brute(L, R, op), "both linear merges match exhaustive finite Cartesian frontiers");
            equal(Array.from(merged, point => L.includes(point.leftShape) && R.includes(point.rightShape)).every(Boolean), true, "merged choices retain original child witnesses");
        }
    }
    for (const config of [strict, { ...strict, canvasFlexible: true }, quick]) {
        const result = await sa.wongLiuSimulatedAnnealing([giant("A"), giant("B")], config);
        const canvas = config.canvasW || 500;
        equal([result.layout.length, result.cost], [2, canvas * canvas], "public delivery recovers finite strict, flexible and default compression");
        equal(result.layout.every(room => [room.x, room.y, room.w, room.h, room.centerX, room.centerY].every(Number.isFinite) && room.w > 0 && room.h > 0), true,
            "marked natural axes never leak nonfinite delivered rectangles");
    }
    const requiredModules = [{ ...giant("A"), rules: [{ type: "at", dir: ["north"], required: true }] }, giant("B")];
    const serial = await sa.wongLiuSimulatedAnnealing(requiredModules, strict);
    if (typeof Worker === "function") {
        const post = Worker.prototype.postMessage; let calls = 0;
        try {
            Worker.prototype.postMessage = function (...args) { calls++; return Reflect.apply(post, this, args); };
            const parallel = await sa.wongLiuSimulatedAnnealing(requiredModules, { ...strict, disableWorkers: false, forceWorkers: true });
            equal(parallel, serial, "native workers reproduce the complete compressed wide-shape delivery");
            equal(calls, 1, "the wide-shape worker test dispatches a real task");
        } finally { Worker.prototype.postMessage = post; }
    }
    await assert.rejects(sa.wongLiuSimulatedAnnealing([{ id: "A", curve: [{ w: Infinity, h: 10 }] }], strict), /finite positive/); passed++;
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
