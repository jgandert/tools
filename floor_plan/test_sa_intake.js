const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }

async function main() {
    let bindings = 0, curves = 0, rules = 0;
    const source = { get A() {
        bindings++;
        if (bindings !== 1) throw new Error("module binding reread");
        return { id: "A", get curve() { curves++; return [{ w: 10, h: 10 }]; }, get rules() {
            rules++; return [{ type: "at", dir: ["north"], required: true }];
        } };
    } };
    equal(sa.evaluateCost(["A"], source).cost, 100, "fresh curve and rule intake use the same captured module");
    equal([bindings, curves, rules], [1, 1, 1], "each active source is observed once across both preparations");

    const map = { A: { id: "A", curve: [{ w: 10, h: 10 }] }, X: { id: "X", get curve() { throw new Error("unused cache curve"); } } };
    const cachedA = { id: "A", x: 0, y: 0, w: 10, h: 10, centerX: 5, centerY: 5 };
    const cachedX = { id: "X", x: 1, y: 1, w: 1, h: 1, centerX: 1.5, centerY: 1.5 };
    equal(sa.evaluateCost(["A"], map, {}, 1, null, 1, true, [], [cachedA, cachedX], { A: cachedA, X: cachedX }).cost,
        100, "a scored cache-only room does not acquire a curve requirement");
    const shape = { w: 10, h: 10, id: "X" };
    const bundle = { tree: { type: "leaf", id: "X", curve: [shape] }, positionMap: [] };
    equal(sa.evaluateCost([], map, {}, 1, bundle).cost, 100, "an authoritative supplied tree does not read the source curve");

    const shadow = { A: { id: "A", curve: [{ w: 10, h: 10 }], rules: [{ type: "close", target: ["B"] }] },
        get B() { throw new Error("unused local binding"); } };
    equal(sa.evaluateCost(["A"], shadow, {}, 1, null, 1, true,
        [{ id: "B", get x() { throw new Error("shadowed phantom geometry"); } }]).cost,
        100, "unused local declarations shadow phantoms before narrowing the module view");

    const config = { canvasW: 10, canvasH: 10, initial_t: 1, min_t: 1, seed: 42, requiredMaxRetries: 0 };
    function input() {
        const counts = { iterations: 0, width: 0 };
        const phantoms = [];
        phantoms[Symbol.iterator] = function* () {
            counts.iterations++;
            if (counts.iterations !== 1) throw new Error("phantom iterator reread");
            yield { id: "T", x: 10, y: 0, w: 10, h: 10 };
        };
        const modules = [{ id: "A", curve: [{ w: 10, h: 10 }], rules: [{ type: "connect", target: ["T"], required: true,
            externalCwl: { targets: new Set(["T"]), get width() { counts.width++; return 20; } } }] }];
        return { modules, phantoms, counts };
    }
    const first = input();
    const serial = await sa.wongLiuSimulatedAnnealing(first.modules, { ...config, disableWorkers: true }, null, first.phantoms);
    equal(first.counts, { iterations: 1, width: 1 }, "an empty indexed array can yield the target that activates a frontage width");
    equal(serial.unsatisfied.length, 1, "the captured external width remains a physical requirement");
    if (typeof Worker === "function") {
        const second = input(), post = Worker.prototype.postMessage; let tasks = 0;
        try {
            Worker.prototype.postMessage = function (...args) { tasks++; return Reflect.apply(post, this, args); };
            const parallel = await sa.wongLiuSimulatedAnnealing(second.modules, { ...config, forceWorkers: true }, null, second.phantoms);
            equal(parallel, serial, "worker delivery uses the same curve, rule and iterable snapshots");
            equal(second.counts, { iterations: 1, width: 1 }, "worker capture observes each active source once");
            equal(tasks, 1, "the combined-intake worker check posts an actual task");
        } finally { Worker.prototype.postMessage = post; }
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
