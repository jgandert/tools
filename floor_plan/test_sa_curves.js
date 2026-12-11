const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmodule.exports = { prepareSaRoomShapes, buildTreeFresh, buildTreeIncremental };", context);
const internal = context.module.exports;
const quick = { initial_t: 1, min_t: 1, seed: 42, requiredMaxRetries: 0, disableWorkers: true };
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
const dims = points => Array.from(points, point => [point.w, point.h]);
const atOrigin = (id, w, h) => ({ id, x: 0, y: 0, w, h, centerX: w / 2, centerY: h / 2 });

// Exhaustive Cartesian combinations are an independent oracle for the linear
// merge's sorted-frontier precondition; ties need only one dimension pair.
function bruteFront(left, right, op) {
    const candidates = [];
    for (const a of left) for (const b of right) {
        candidates.push(op === "V" ? [a.w + b.w, Math.max(a.h, b.h)] : [Math.max(a.w, b.w), a.h + b.h]);
    }
    return [...new Map(candidates.filter(([w, h]) => !candidates.some(([x, y]) => x <= w && y <= h && (x < w || y < h)))
        .map(pair => [pair.join(","), pair])).values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
function rotated(points, offset) { return points.slice(offset).concat(points.slice(0, offset)); }

async function main() {
    const a = [{ w: 4, h: 1 }, { w: 1, h: 4 }, { w: 2, h: 2 }, { w: 5, h: 5 }];
    const b = [{ w: 3, h: 1 }, { w: 1, h: 3 }, { w: 2, h: 2 }];
    for (const op of ["H", "V"]) for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
        const A = rotated(a, i), B = rotated(b, j);
        const originalA = A.slice(), originalB = B.slice();
        const result = sa.evaluateCost(["A", "B", op], { A: { id: "A", curve: A, ratioMax: 10 }, B: { id: "B", curve: B, ratioMax: 10 } });
        equal(dims(result.rootNode.curve), bruteFront(a, b, op), "every authored point order produces the Cartesian Pareto frontier");
        equal([A, B], [originalA, originalB], "frontier preparation leaves caller arrays and point order intact");
    }
    for (const invalid of [undefined, null, "shapes", {}, [], [null], [{ w: -1, h: -1 }], [{ w: Infinity, h: 1 }], [{ w: 1, h: 0 }]]) {
        assert.throws(() => sa.evaluateCost(["A"], { A: { id: "A", curve: invalid } }), /Room 'A'.*(array|finite positive)/); passed++;
    }
    const dirty = [null, { w: -1, h: 1 }, { w: Infinity, h: 1 }, { w: 2, h: 3 }, { w: 1, h: NaN }];
    equal(dims(sa.evaluateCost(["A"], { A: { id: "A", curve: dirty } }).rootNode.curve), [[2, 3]],
        "fresh evaluation filters unusable points before building or compressing them");
    equal(dirty.length, 5, "invalid-point filtering does not edit the source curve");
    for (const useSolver of [false, true]) {
        let reads = 0;
        const growing = [{ get w() { reads++; growing.push({ w: 1, h: 1 }); return 4; }, h: 4 }];
        const room = { id: "A", curve: growing };
        const result = useSolver ? await sa.wongLiuSimulatedAnnealing([room], quick) : sa.evaluateCost(["A"], { A: room });
        equal([result.cost, reads, growing.length], [16, 1, 2], "curve intake captures the initial extent before a getter appends a cheaper option");
    }

    const first = [{ w: 2, h: 1 }, { w: 1, h: 2 }];
    const bindings = { A: { id: "A", curve: first }, unused: { get curve() { throw new Error("unused curve read"); } } };
    const singleton = sa.evaluateCost(["A"], bindings);
    equal([singleton.bestShape.w, singleton.bestShape.h], [2, 1], "a singleton retains its first authored tie even with unused module bindings");
    const dominated = { id: "A", sideMin: 4, curve: [{ w: 3, h: 3 }, { w: 4, h: 4 }] };
    const singletonCost = sa.evaluateCost(["A"], { A: dominated });
    equal([singletonCost.bestShape.w, singletonCost.bestShape.h, singletonCost.cost], [4, 4, 16],
        "a singleton can prefer a dominated option because it satisfies its minimum side");
    const deliveredSingle = await sa.wongLiuSimulatedAnnealing([dominated], quick);
    equal([deliveredSingle.layout[0].w, deliveredSingle.layout[0].h, deliveredSingle.cost], [4, 4, 16], "solver singleton preserves the same authored alternatives");

    const supplied = { tree: singleton.rootNode, positionMap: singleton.positionMap };
    equal(sa.evaluateCost(null, { A: { id: "A", curve: [] } }, {}, 1, supplied).cost, singleton.cost,
        "a supplied tree bundle remains authoritative and does not revalidate unused curve data");
    const shapeInput = [{ id: "A", curve: [{ w: 2, h: 2 }, { w: 4, h: 4 }] }, { id: "B" }];
    internal.prepareSaRoomShapes(shapeInput, { canvasW: 10, canvasH: 10 });
    equal(shapeInput[1].area, 100, "variable-area input is measured before dominated alternatives are removed");
    equal(dims(shapeInput[0].curve), [[2, 2]], "multi-room search receives a private Pareto frontier");

    function accessorFixture() {
        const reads = { curve: 0, w: 0, h: 0, metadata: 0 };
        const point = Object.create({ get h() { reads.h++; return reads.h === 1 ? 3 : -3; } });
        Object.defineProperty(point, "w", { get() { reads.w++; return reads.w === 1 ? 2 : -2; } });
        Object.defineProperty(point, "unrelated", { enumerable: true, get() { reads.metadata++; throw new Error("unused point metadata"); } });
        const curve = Object.freeze([point]);
        const room = { id: "A", rules: [{ type: "at", dir: ["north"], required: true }], get curve() { reads.curve++; return curve; } };
        return { room, reads, point, curve };
    }
    const freshInput = accessorFixture();
    const fresh = sa.evaluateCost(["A"], { A: freshInput.room });
    equal([fresh.cost, dims(fresh.rootNode.curve), freshInput.reads], [6, [[2, 3]], { curve: 1, w: 1, h: 1, metadata: 0 }],
        "fresh evaluation snapshots visible dimensions once and ignores unrelated point getters");
    const serialInput = accessorFixture();
    const serial = await sa.wongLiuSimulatedAnnealing([serialInput.room], quick);
    equal([serial.cost, serialInput.reads], [6, { curve: 1, w: 1, h: 1, metadata: 0 }],
        "solver snapshots inherited/nonenumerable dimensions before cloning and preparation");
    equal([Object.hasOwn(serialInput.point, "h"), Object.isFrozen(serialInput.curve)], [false, true], "snapshotting does not mutate the caller's objects");
    if (typeof Bun !== "undefined") {
        const workerInput = accessorFixture();
        const postMessage = Worker.prototype.postMessage;
        let dispatched = 0;
        try {
            Worker.prototype.postMessage = function (...args) {
                dispatched++;
                return Reflect.apply(postMessage, this, args);
            };
            const worker = await sa.wongLiuSimulatedAnnealing([workerInput.room], { ...quick, disableWorkers: false, forceWorkers: true });
            equal(worker, serial, "native worker and serial delivery use identical custom dimension snapshots");
            equal(workerInput.reads, { curve: 1, w: 1, h: 1, metadata: 0 }, "worker transport sees plain dimensions without re-reading source accessors");
            equal(dispatched, 1, "the native singleton required-rule path dispatched exactly one actual worker task");
        } finally { Worker.prototype.postMessage = postMessage; }
    }

    const custom = [{ w: 4, h: 1 }, { w: 1, h: 4 }, { w: 2, h: 2 }];
    let expected;
    for (let offset = 0; offset < custom.length; offset++) {
        const modules = [{ id: "A", area: 4, ratioMax: 10, curve: rotated(custom, offset) }, { id: "B", area: 2, ratioMax: 10, curve: [{ w: 2, h: 1 }, { w: 1, h: 2 }] }];
        const result = await sa.wongLiuSimulatedAnnealing(modules, quick);
        if (expected) equal(result, expected, "complete seeded solve is independent of custom multi-room point order");
        else expected = result;
    }
    const prepared = [{ id: "A", ratioMax: 10, curve: custom }, { id: "B", ratioMax: 10, curve: [{ w: 2, h: 1 }, { w: 1, h: 2 }] }, { id: "C", ratioMax: 10, curve: [{ w: 3, h: 3 }] }];
    internal.prepareSaRoomShapes(prepared, {});
    const map = Object.fromEntries(prepared.map(room => [room.id, room]));
    let npe = ["A", "B", "V", "C", "H"], tree = internal.buildTreeFresh(npe, map);
    for (let i = 0; i < 30; i++) {
        const next = npe.slice();
        const dirtyPositions = sa.applyM1(next, () => i % 2 ? 0.75 : 0.25).positions;
        const rebuilt = internal.buildTreeIncremental(tree.positionMap, next, dirtyPositions, map);
        const freshResult = sa.evaluateCost(next, map);
        const reusedResult = sa.evaluateCost(null, map, {}, 1, rebuilt);
        equal([reusedResult.cost, dims(rebuilt.tree.curve)], [freshResult.cost, dims(freshResult.rootNode.curve)], "fresh and incremental builds share the normalized frontier contract");
        npe = next; tree = rebuilt;
    }

    for (const { module, config = {}, expectedCount } of [
        { module: {}, expectedCount: 0 }, { module: { area: 100 }, expectedCount: 1 },
        { module: { w: 40, h: 10 }, expectedCount: 1 }, { module: { w: 40 }, expectedCount: 0 },
        { module: { curve: [{ w: 40, h: 10 }] }, expectedCount: 1 },
        { module: {}, config: { ratioMax: 3 }, expectedCount: 1 },
        { module: { ratioMax: 5 }, config: { ratioMax: 2 }, expectedCount: 0 },
        { module: { ratio: 4 }, config: { ratioMax: 2 }, expectedCount: 0 },
        { module: { sideMin: 0 }, config: { sideMin: 100 }, expectedCount: 0 },
    ]) equal(sa.countDeliveredGeometryViolations([atOrigin("A", 40, 10)], { A: module }, config), expectedCount,
        "raw geometry diagnostics use the same effective size/default/local/global limits");
    equal(sa.countDeliveredGeometryViolations([atOrigin("toString", 100, 1)], {}), 0, "inherited dictionary names are not declared modules");
    equal(sa.countDeliveredGeometryViolations([atOrigin("toString", 100, 1)], { toString: { area: 100 } }), 1, "an own binding using a prototype name is still checked");
    const threshold = 1e10, over = 2 ** -19;
    equal(sa.countDeliveredGeometryViolations([atOrigin("A", threshold + over, 1)], { A: { ratioMax: threshold } }), 1,
        "an aspect excess larger than epsilon is not rounded into the threshold");
    equal(sa.countDeliveredGeometryViolations([atOrigin("A", threshold - over, threshold)], { A: { sideMin: threshold } }), 1,
        "a side shortfall larger than epsilon is not rounded into the threshold");
    equal(sa.countDeliveredGeometryViolations([atOrigin("A", 2 + 5e-7, 1)], { A: { ratioMax: 2 } }), 0,
        "sub-epsilon aspect noise remains tolerated");
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
