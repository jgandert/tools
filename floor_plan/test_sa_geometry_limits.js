const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { optimizeParsed, optimizeRecursive } = require("./orchestrator.js");
const { parseDSL } = require("./parser.js");

const quick = { initial_t: 1, min_t: 1, requiredMaxRetries: 0, seed: 42, disableWorkers: true };
const north = { type: "at", dir: ["north"], required: true };
const readSource = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
const counted = { draws: 0, exact: 0 };
const internal = vm.runInNewContext(readSource + `
    const originalRng = mulberry32, originalExact = exceptionalRoomGeometryPenalty;
    mulberry32 = seed => {
        const next = originalRng(seed);
        return () => { counted.draws++; return next(); };
    };
    exceptionalRoomGeometryPenalty = (...args) => { counted.exact++; return originalExact(...args); };
    ({ price: calculateRoomGeometryPenalty, prepareSaRoomShapes, wongLiuSimulatedAnnealing });
`, { counted, performance: { now: () => 0 }, console: { log() {}, warn() {} }, setTimeout });
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
const minimum = Number.MIN_VALUE, eps = 1e-6;
const fixed = id => ({ id, w: 10, h: 10, area: 100, rules: [north] });
const dims = room => [room.w, room.h];

function numericalControls() {
    // Reference prices are rounded from exact rational arithmetic on the binary64 inputs.
    const large = 2 ** 250, nearW = large * (1 + 2 ** -52), nearH = large * (1 - 2 ** -52);
    for (const [w, h, areaMin, sideMax, cwm, price, count] of [
        [10, 10, 200, 8, 1, 12300000, 1], [10, 10, 0, 8, 1, 4800000, 1],
        [3, 4, 0, minimum, 1, 40000000, 1], [10, 10, 100, 10, 1, 0, 0],
        [2 ** -538, 2 ** -537, minimum, Infinity, 1, 7500000, 0],
        [.75, minimum, minimum, Infinity, 1, 3125000, 0],
        [Number.MAX_VALUE, 2, Number.MAX_VALUE, Number.MAX_VALUE, 1, 0, 0],
        [minimum, minimum, Number.MAX_VALUE, Infinity, 1, 20000000, 1],
        [134217729, 134217731, 18014399046352900, Infinity, 1, 5.551114957689664e-10, 1],
        [2 ** 17 + 65 / 65536, 2 ** 17 - 65 / 65536, 2 ** 34, Infinity, 1, 5.72594272343907e-10, 0],
        [2 ** 17 + 69 / 65536, 2 ** 17 - 69 / 65536, 2 ** 34, Infinity, 1, 6.452358179004358e-10, 1],
        [.7527048207994022, 1.7932476286325518, 1.3497871349588175, Infinity, 1, 7.408581062156322, 0],
        [2 ** 17 + 1025 / 65536, 2 ** 17 - 1025 / 65536, 2 ** 34, Infinity, 1, 1.4238623843344993e-7, 1],
        [nearW, nearH, 2 ** 500, Infinity, 1, 4.930380657631324e-25, 1],
        [nearW, nearH, 2 ** 500, Infinity, 2 ** 1022, 2.2158278651204453e283, 1],
        [16, 15, 256, 15, minimum, 1328125 * minimum, 1],
        [16, 1, 0, 15, -3 * minimum, -1992188 * minimum, 1],
        [16, 1, 0, 15, Number.MAX_VALUE, Infinity, 1], [10, 10, 200, minimum, 0, 0, 1],
    ]) {
        const room = { id: "A", w, h }, config = { areaMin, sideMax };
        equal(internal.price(room, { ratio: 1 }, config, cwm), price, "the normalized and externally weighted prices use the physical sides");
        equal(sa.countDeliveredGeometryViolations([room], { A: { ratio: 1 } }, config), count, "absolute tolerance and once-per-room count");
    }
    const allTerms = { area: 242, ratioMax: 1, sideMin: 16, areaMin: 256 };
    equal(internal.price({ w: 16, h: 15 }, allTerms, { sideMax: 15 }, minimum), 2169966 * minimum,
        "requested area, aspect, minimum side, area floor and capped side are accumulated before subnormal rounding");
    for (const n of [-1, 0, 1]) {
        const areaRoom = { id: "A", w: eps + n * 2 ** -72, h: 1 };
        const sideRoom = { id: "A", w: 2 * eps + n * 2 ** -71, h: eps };
        equal(sa.countDeliveredGeometryViolations([areaRoom], { A: { ratio: 1 } }, { areaMin: 2 * eps }), Number(n < 0),
            "floor diagnostics distinguish both neighbors of exact equality with the tolerance");
        equal(sa.countDeliveredGeometryViolations([sideRoom], { A: { ratio: 1 } }, { sideMax: eps }), Number(n > 0),
            "axis diagnostics distinguish both neighbors of exact equality with the tolerance");
    }
    let floorReads = 0, capReads = 0;
    const cfg = { get areaMin() { floorReads++; return 200; }, get sideMax() { capReads++; return 8; } };
    const bindings = { ["__proto__"]: { ratio: 1 }, B: { ratio: 1, areaMin: 0 } };
    equal(sa.countDeliveredGeometryViolations([fixed("__proto__"), fixed("B"), fixed("constructor")], bindings, cfg), 2,
        "each declared room counts once and inherited dictionary names are absent");
    equal([floorReads, capReads], [1, 1], "the standalone count observes scope bounds once across rooms");
}

async function candidateControls() {
    for (const [settings, curve, expected] of [
        [{ areaMin: 180 }, [{ w: 10, h: 10 }, { w: 15, h: 12 }], [15, 12]],
        [{ sideMax: 5 }, [{ w: 6, h: 4 }, { w: 5, h: 5 }], [5, 5]],
    ]) {
        const module = { id: "A", ratio: 1, curve: structuredClone(curve) };
        equal(dims(sa.evaluateCost(["A"], { A: module }, settings).bestShape), expected, "NPE evaluation ranks both authored options");
        const selected = await sa.wongLiuSimulatedAnnealing([module], { ...quick, ...settings });
        equal([dims(selected.layout[0]), selected.breakdown.roomPenalty, selected.geometryViolations], [expected, 0, 0],
            "the feasible supplied singleton alternative wins on its delivered price");
        equal(module.curve, curve, "the caller retains every valid supplied point");
    }
    for (const room of [{ id: "A", area: 100 }, { id: "A" }]) {
        const result = await sa.wongLiuSimulatedAnnealing([room], { ...quick, canvasW: 10, canvasH: 10, canvasFlexible: true, sideMax: 10 });
        equal([dims(result.layout[0]), result.breakdown.roomPenalty], [[10, 10], 0], "the generated and residual fixed-area curves can reach the feasible cap");
    }
    function prepared(room, config) {
        const modules = [{ id: "A", ...room }];
        internal.prepareSaRoomShapes(modules, config);
        return Array.from(modules[0].curve, dims);
    }
    const samples = prepared({ area: 100 }, {});
    equal(samples.every(([w, h]) => Math.max(w, h) > 10), true, "ordinary seven-sample witness misses a feasible square");
    const extended = prepared({ area: 100 }, { sideMax: 10 });
    equal(extended.filter(([w, h]) => w !== 10 || h !== 10), samples, "the extra feasible square preserves the rest of the generated frontier");
    equal(prepared({ area: 100 }, { sideMax: 9, areaMin: 400 }), samples, "a conflicting floor and infeasible cap retain the authored area samples");
    equal(prepared({ area: 100 }, { sideMax: 12 }), samples, "a cap already met by a sample adds no square");
    equal(prepared({ area: 100, ratio: 4 }, { sideMax: 10 }), prepared({ area: 100, ratio: 4 }, {}), "an authored ratio supplies its own shapes");
    for (const canvasFlexible of [true, false]) {
        const result = await sa.wongLiuSimulatedAnnealing([{ id: "A", w: 20, h: 20, area: 400, ratio: 1, rules: [north] }],
            { ...quick, canvasW: 10, canvasH: 5, canvasFlexible, sideMax: 8, areaMin: 100 });
        equal([dims(result.layout[0]), result.breakdown.roomPenalty, result.geometryViolations, result.unsatisfied.length],
            [[10, 5], 9900175, 1, 0], "compression is priced and diagnosed on the delivered rectangle");
    }
    const hugeMiss = await sa.wongLiuSimulatedAnnealing([fixed("A")], { ...quick, sideMax: minimum });
    equal([dims(hugeMiss.layout[0]), hugeMiss.breakdown.roomPenalty, hugeMiss.geometryViolations, hugeMiss.unsatisfied,
        hugeMiss.ruleScores.rules.map(r => r.satisfied)], [[10, 10], 40000000, 1, [], [true]],
    "even the least finite cap allows a complete delivery and a satisfied unrelated hard rule");
    equal(parseDSL("side_max 0\nroom X area=1").errors.length > 0, true, "the scope ceiling stays positive");
    equal(parseDSL("room X area=1 side_max=1").errors.length > 0, true, "the ceiling belongs to the scope");
    const parsed = parseDSL("area_min 200\nside_max 8\nside_min 20 flexible\nroom A area=10x10 area_min=0\nA at north required");
    equal(parsed.errors, [], "the existing size-bound DSL parses");
    Object.assign(parsed.config, quick);
    const applied = await optimizeParsed(parsed);
    equal([applied.breakdown.roomPenalty, applied.geometryViolations, applied.unsatisfied], [4800000, 1, []],
        "an explicit room zero suppresses just its global area floor");
    equal((await optimizeParsed({ modules: [] })).geometryViolations, 0, "an empty scope has no delivered violations");
}

function getter(receiver, key, value, location, reads, name) {
    const owner = location === "prototype" ? Object.create(Object.getPrototypeOf(receiver)) : receiver;
    if (owner !== receiver) Object.setPrototypeOf(receiver, owner);
    Object.defineProperty(owner, key, { enumerable: location === "enumerable", get() {
        assert.equal(this, receiver, "the getter retains its original receiver");
        assert.ok(!reads.includes(name), "the input field was observed twice: " + name);
        reads.push(name);
        return value;
    } });
}
function nestedFixture(workers) {
    const reads = [];
    const execution = () => ({ initial_t: 1, min_t: 1, requiredMaxRetries: 0, forceWorkers: workers, disableWorkers: !workers });
    const rootConfig = { ...execution(), k: 2, seed: 40 };
    getter(rootConfig, "areaMin", 200, "prototype", reads, "root floor");
    getter(rootConfig, "sideMax", 8, "enumerable", reads, "root cap");
    const middleConfig = { ...execution(), k: 3, seed: 41 };
    getter(middleConfig, "sideMax", 9, "hidden", reads, "child cap");
    const lastConfig = execution();
    getter(lastConfig, "areaMin", 0, "enumerable", reads, "deep scope zero");
    const outer = fixed("P"), middle = fixed("M"), inner = fixed("C");
    getter(outer, "areaMin", 0, "hidden", reads, "root room zero");
    getter(middle, "areaMin", 125, "enumerable", reads, "middle minimum");
    getter(outer, "inside", { config: middleConfig, modules: [middle] }, "prototype", reads, "outer inside");
    getter(middle, "inside", { config: execution(), modules: [inner] }, "hidden", reads, "middle inside");
    getter(inner, "inside", { config: lastConfig, modules: [fixed("G")] }, "enumerable", reads, "inner inside");
    return { modules: [outer], config: rootConfig, reads };
}
async function runNested(workers) {
    const plan = nestedFixture(workers);
    const result = await optimizeRecursive(plan.modules, plan.config);
    const scopes = [result];
    while (scopes.at(-1).rooms[0].inside) scopes.push(scopes.at(-1).rooms[0].inside);
    equal(scopes.map(s => [s.breakdown.roomPenalty, s.geometryViolations, s.unsatisfied.length]),
        [[4800000, 1, 0], [4600000, 1, 0], [9700000, 1, 0], [(.1 + .1 * .1) * 10000000 * 2, 1, 0]],
        "each partial child config inherits its declaring scope's bounds and keeps its own room override local");
    equal(plan.reads.sort(), ["child cap", "deep scope zero", "inner inside", "middle inside", "middle minimum", "outer inside", "root cap", "root floor", "root room zero"],
        "nested hidden, inherited and enumerable inputs are each observed once");
    equal(Object.hasOwn(plan.modules[0], "inside"), false, "solving leaves the source getter and prototype in place");
    return result;
}
async function sharedNestedInputs() {
    const reads = [], shared = fixed("C"), config = { ...quick };
    getter(shared, "areaMin", 125, "enumerable", reads, "room floor");
    getter(config, "sideMax", 8, "prototype", reads, "scope cap");
    const owners = ["P", "Q"].map(id => ({ ...fixed(id), inside: { config, modules: [shared] } }));
    const result = await optimizeRecursive(owners, { ...quick, areaMin: 200 });
    equal(result.rooms.map(room => room.inside.breakdown.roomPenalty), [7200000, 7200000],
        "shared declarations retain the same advisory price in both local solves");
    equal(reads.sort(), ["room floor", "scope cap"], "shared recursive source fields are captured once per invocation");
}
async function workerControls() {
    function direct(workers) {
        const reads = [], room = fixed("A");
        const config = { ...quick, forceWorkers: workers, disableWorkers: !workers };
        getter(config, "areaMin", 250, "hidden", reads, "scope floor");
        getter(config, "sideMax", 8, "prototype", reads, "scope cap");
        getter(room, "areaMin", 200, "enumerable", reads, "room floor");
        return { config, room, reads };
    }
    async function runDirect(workers) {
        const { room, config, reads } = direct(workers);
        const result = await sa.wongLiuSimulatedAnnealing([room], config);
        equal([result.breakdown.roomPenalty, result.geometryViolations], [12300000, 1], "direct scope and local captures reach the score");
        equal(reads.sort(), ["room floor", "scope cap", "scope floor"], "the direct solver observes each bound on its source once");
        return result;
    }
    const directSerial = await runDirect(false), recursiveSerial = await runNested(false);
    if (typeof Worker !== "function") return;
    const post = Worker.prototype.postMessage, messages = [];
    try {
        Worker.prototype.postMessage = function(...args) {
            const { config, modules } = args[0], [room] = modules;
            messages.push([room.id, config.areaMin, config.sideMax, room.areaMin, config.k, config.seed, Object.hasOwn(room, "inside")]);
            return Reflect.apply(post, this, args);
        };
        equal(await runDirect(true), directSerial, "the real worker returns the same direct geometry, price and hard verdicts");
        equal(await runNested(true), recursiveSerial, "the real workers agree on every recursive scope");
        equal(messages, [
            ["A", 250, 8, 200, undefined, 42, false], ["P", 200, 8, 0, 2, 40, false],
            ["M", 200, 9, 125, 3, 41, false], ["C", 200, 9, undefined, 20, undefined, false],
            ["G", 0, 9, undefined, 20, undefined, false],
        ], "captured fields travel with each scope and search settings stay local");
    } finally { Worker.prototype.postMessage = post; }
}

async function gridWorkerInputs() {
    // Echo the real worker request through structured clone so the check can
    // inspect shared parser bindings independently of the grid search outcome.
    class EchoWorker {
        onmessage = null;
        postMessage(input) { this.onmessage({ data: { result: structuredClone(input) } }); }
        terminate() {}
    }
    const entry = vm.runInNewContext(fs.readFileSync(require.resolve("./orchestrator.js"), "utf8") + "\noptimizeParsed", {
        wongLiuSimulatedAnnealing: sa.wongLiuSimulatedAnnealing, Worker: EchoWorker, URL,
        document: { baseURI: "https://example.test/" },
    });
    const reads = [], config = { algo: "grid" }, room = { id: "P" }, child = { id: "C" };
    const inner = { config: {}, modules: [child] };
    getter(config, "areaMin", 150, "hidden", reads, "root floor");
    getter(config, "sideMax", 8, "prototype", reads, "root cap");
    getter(room, "areaMin", 200, "prototype", reads, "room floor");
    getter(room, "inside", inner, "hidden", reads, "inside");
    getter(inner.config, "sideMax", 9, "enumerable", reads, "child cap");
    getter(child, "areaMin", 0, "enumerable", reads, "child zero");
    const payload = await entry({ config, modules: [room], insideBlocks: { P: inner } });
    equal([payload.config.areaMin, payload.config.sideMax, payload.modules[0].areaMin,
        payload.modules[0].inside.config.sideMax, payload.modules[0].inside.modules[0].areaMin],
        [150, 8, 200, 9, 0], "grid worker dispatch preserves every configured scope and room operand");
    equal(payload.insideBlocks.P === payload.modules[0].inside, true, "the native clone preserves the shared nested scope");
    equal(reads.sort(), ["child cap", "child zero", "inside", "room floor", "root cap", "root floor"],
        "each configured getter retains its receiver and runs once across shared grid scopes");

    // Declare modules first and caps before floors. Two sibling scopes share
    // a config, and the first has a grandchild. The grid compiles breadth first.
    const order = [];
    function orderedConfig(id) {
        return { algo: "grid", get sideMax() { order.push(id + " cap"); return order.length; },
            get areaMin() { order.push(id + " floor"); return order.length; } };
    }
    function orderedRoom(id, inside = undefined) {
        return { id, inside, get areaMin() { order.push(id); return order.length; } };
    }
    const shared = orderedConfig("shared");
    const grand = { modules: [orderedRoom("G")], config: orderedConfig("grand") };
    const first = { modules: [orderedRoom("C", grand)], config: shared };
    const second = { modules: [orderedRoom("D")], config: shared };
    const ordered = await entry({ modules: [orderedRoom("P", first), orderedRoom("Q", second)], config: orderedConfig("root") });
    equal(order, ["root floor", "root cap", "P", "Q", "shared floor", "shared cap", "C", "D", "grand floor", "grand cap", "G"],
        "stateful bounds are observed in grid scope and room order across the native clone");
    equal([ordered.config.sideMax, ordered.modules[1].areaMin, ordered.modules[0].inside.config === ordered.modules[1].inside.config],
        [2, 4, true], "the packet retains the captured order-dependent values and shared config");
    const introduced = { algo: "grid", get areaMin() { this.sideMax = 8; return 150; } };
    const later = await entry({ modules: [{ id: "R" }], config: introduced });
    equal([later.config.areaMin, later.config.sideMax, Object.hasOwn(later.modules[0], "areaMin")], [150, 8, false],
        "a prior bound can supply its later operand while absent room bounds stay absent");

    const seedReads = [];
    const seeded = { algo: "grid", get areaMin() { seedReads.push("floor"); return seedReads.length === 2 ? 200 : 100; },
        get seed() { seedReads.push("seed"); return 7; } };
    const firstSeed = await entry({ modules: [{ id: "A" }], config: seeded });
    equal([firstSeed.config.seed, firstSeed.config.areaMin, seedReads], [7, 200, ["seed", "floor"]],
        "root seed selection precedes a dependent floor, once on the original config");
    const editingFloor = { algo: "grid", seed: 7, get areaMin() { this.seed = 11; return 200; } };
    const fixedStream = await entry({ modules: [{ id: "A" }], config: editingFloor });
    equal([fixedStream.config.seed, fixedStream.config.areaMin, editingFloor.seed], [7, 200, 11],
        "a floor getter cannot replace the already selected grid stream");

    const empty = { modules: [], config: { get areaMin() { throw new Error("empty child floor read"); } } };
    Object.defineProperty(empty.config, "sideMax", { get() { throw new Error("hidden empty child cap read"); } });
    const inactive = await entry({ modules: [{ id: "P", inside: empty }], config: { algo: "grid", seed: 7 } });
    equal([inactive.config.seed, inactive.modules[0].inside.config], [7, {}],
        "settings-only child bounds do not participate in grid compilation or transfer");
    const mixed = { id: "C", area: 100 }, dualReads = [];
    getter(mixed, "sideMax", 8, "hidden", dualReads, "shared cap");
    getter(mixed, "areaMin", 125, "hidden", dualReads, "shared floor");
    const asRoom = { modules: [mixed], config: {} };
    const asConfig = { modules: [{ id: "D" }], config: mixed };
    for (const owners of [[asRoom, asConfig], [asConfig, asRoom]]) {
        dualReads.length = 0;
        const dual = await entry({ config: { algo: "grid" }, modules: owners.map((inside, id) => ({ id, inside })) });
        const fromRoom = dual.modules[owners.indexOf(asRoom)].inside.modules[0];
        const fromConfig = dual.modules[owners.indexOf(asConfig)].inside.config;
        equal([fromRoom === fromConfig, fromConfig.sideMax, fromRoom.areaMin, dualReads], [true, 8, 125, ["shared floor", "shared cap"]],
            "a declaration first seen in either role keeps its effective fields and shared identity");
    }
}

async function controlsWithoutBounds() {
    const rooms = [
        { id: "a", area: 60, ratioMax: 2, rules: [{ type: "at", dir: ["north"] }] },
        { id: "b", area: 52, ratioMax: 3, rules: [{ type: "close", target: ["c"] }] },
        { id: "c", area: 63, ratioMax: 3, rules: [{ type: "far", target: ["a"] }] },
        { id: "d", area: 77, ratioMax: 2, sideMin: 4 },
    ];
    for (const [seed, draws] of [[42, 76], [43, 73], [44, 75]]) {
        const config = { ...quick, seed, k: 1, initial_t: 4, min_t: 1, cooling_rate: .5 };
        counted.draws = counted.exact = 0;
        const result = await internal.wongLiuSimulatedAnnealing(rooms, config);
        equal([result.cost, result.geometryViolations, counted.draws, counted.exact], [259120.97938086296, 0, draws, 0],
            "the established objective and RNG stream are unchanged with the bounds disabled");
        equal(Array.from(result.layout, dims),
            [[6.846531968814577, 9.318729655757586], [9.307255234493143, 9.318729655757586],
                [12.489995996796797, 4.163331998932265], [12.489995996796797, 5.155397656825319]],
            "every selected room retains its geometry");
        equal(await sa.wongLiuSimulatedAnnealing(rooms, { ...config, areaMin: 0 }), await sa.wongLiuSimulatedAnnealing(rooms, config),
            "an explicit zero global floor produces the same complete raw result");
    }
}
async function main() {
    numericalControls();
    await candidateControls();
    await workerControls();
    await sharedNestedInputs();
    await gridWorkerInputs();
    await controlsWithoutBounds();
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
