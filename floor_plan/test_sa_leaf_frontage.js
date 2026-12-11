const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { optimizeRecursive } = require("./orchestrator.js");
const { parseDSL } = require("./parser.js");

const quick = { initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true, seed: 0 };
const rectangle = (id, x, y, w, h) => ({ id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 });
function fixture() {
    const config = { ...quick, canvasW: 40, canvasH: 100, ratioMax: 5 / 3, sideMin: 0, cwl: 0, _physicalParentWalls: true };
    const targets = ["Remote", "Hall"];
    const widths = [18.099, 21.099, 21.099];
    const rooms = ["A", "B", "C"].map((id, i) => ({
        id, area: [500, 600, 700][i], rules: [
            { type: "connect", any: true, target: targets, crossBoundary: true, required: true,
                cwlByTarget: new Map([["Remote", 200], ["Hall", widths[i]]]) },
            { type: "at", dir: ["east"], weight: 2 },
        ],
    }));
    const phantoms = [rectangle("Remote", 120, 0, 10, 200), rectangle("Hall", 40, 18, 20, 60)];
    return { rooms, config, phantoms };
}
const solve = (f, allow = false) => sa.wongLiuSimulatedAnnealing(f.rooms, f.config, null, f.phantoms, undefined, allow);
let assertions = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); assertions++; }

async function physicalDoors() {
    const f = fixture(), snapshot = structuredClone(f);
    const ordinary = await solve(f), repaired = await solve(f, true);
    equal(ordinary.unsatisfied.length > 0, true, "ordinary required retries still miss a door on this offset partial wall");
    equal(repaired.unsatisfied, [], "all three doors pass after the fixed-frame construction");
    equal(sa.checkRequiredSatisfied(repaired.layout, Object.fromEntries(f.rooms.map(r => [r.id, r])), f.phantoms, f.config), [],
        "fresh physical checks agree with the returned rooms");
    const overlaps = repaired.layout.map(r => Math.max(0, Math.min(r.y + r.h, 78) - Math.max(r.y, 18)));
    const doors = [18.099, 21.099, 21.099];
    equal(overlaps.every((width, i) => width >= doors[i] - 0.1 && width < doors[i]), true,
        "every exterior door meets its own tolerated width");
    equal(repaired.ruleScores.rules.filter(r => r.required).map(r => r.satisfied), [true, true, true], "native report covers each child");
    equal(repaired.ruleScores.rules.filter(r => !r.required).length, 3, "all advisory rows survive");
    equal([repaired.cost, repaired.ruleScores.totalCost], [repaired.breakdown.total, repaired.breakdown.total],
        "the published price and rule scores describe the delivered stripe");
    const published = await optimizeRecursive(f.rooms, f.config, null, f.phantoms);
    equal(published.rooms.map(({ id, x, y, w, h }) => [id, x, y, w, h]), repaired.layout.map(({ id, x, y, w, h }) => [id, x, y, w, h]),
        "the public terminal-scope call returns the same verified child rectangles");
    equal(f, snapshot, "targets, geometry, maps and rule arrays remain caller-owned");
    if (typeof Worker === "function") {
        const workerFixture = { ...f, config: { ...f.config, disableWorkers: false, forceWorkers: true } };
        equal(await solve(workerFixture, true), repaired, "the coordinator's construction agrees after a native worker retry");
    }
}

async function ordinaryFallbacks() {
    for (const fixed of [{ curve: [{ w: 20, h: 25 }] }, { w: 20, h: 25 }, { ratio: 1.25 }]) {
        const f = fixture();
        Object.assign(f.rooms[0], fixed);
        equal(await solve(f, true), await solve(f), "fixed room geometry retains the complete ordinary result");
    }
    const short = fixture();
    short.phantoms[1].h = 59;
    equal(await solve(short, true), await solve(short), "insufficient frontage retains the same selected ordinary result");
    const easy = fixture();
    easy.rooms = easy.rooms.slice(0, 1);
    easy.rooms[0].area = 1600;
    easy.phantoms[1] = rectangle("Hall", -10, 0, 10, 100);
    const success = await solve(easy);
    equal(success.unsatisfied, [], "the ordinary single-room layout already has a door");
    equal(await solve(easy, true), success, "an ordinary success keeps its full geometry and price");
    const flat = fixture();
    flat.config._physicalParentWalls = false;
    equal(await solve(flat, true), await solve(flat), "a nonphysical scope keeps its complete result");
}

const solverSource = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
async function traced(f, allow) {
    const trace = { streams: [], stripes: [], faces: [], faceLayouts: [], offered: [], prices: [], fullChecks: 0 };
    const api = vm.runInNewContext(solverSource + `
        const originalRandom = mulberry32, originalCandidate = saChildFrontageCandidate;
        const originalMaterialize = materializeSaCandidate, originalFace = saFrontageStripe;
        const originalAssign = saAssignSlicingFrame, originalPrice = evaluateLayoutCost, originalCheck = checkRequiredSatisfied;
        let constructing = false, pricing = false;
        mulberry32 = seed => {
            const next = originalRandom(seed), draws = [];
            trace.streams.push({seed, draws});
            return () => { const value = next(); draws.push(value); return value; };
        };
        saFrontageStripe = (...args) => {
            if (constructing) trace.faces.push(args[4].id);
            return originalFace(...args);
        };
        saAssignSlicingFrame = (...args) => {
            const ok = originalAssign(...args);
            if (constructing && !pricing && ok) trace.faceLayouts.push(args[6]);
            return ok;
        };
        checkRequiredSatisfied = (...args) => {
            if (constructing) trace.fullChecks++;
            return originalCheck(...args);
        };
        evaluateLayoutCost = (...args) => {
            const value = originalPrice(...args);
            if (pricing) trace.prices.push(value.total);
            return value;
        };
        materializeSaCandidate = (...args) => {
            if (!constructing) return originalMaterialize(...args);
            pricing = true;
            try {
                const result = originalMaterialize(...args);
                trace.offered.push(result?.layout ?? null);
                return result;
            } finally { pricing = false; }
        };
        saChildFrontageCandidate = (...args) => {
            constructing = true;
            try {
                const result = originalCandidate(...args);
                trace.stripes.push(result?.layout ?? null);
                return result;
            } finally { constructing = false; }
        };
        wongLiuSimulatedAnnealing;
    `, { trace, performance, setTimeout, console });
    const result = await api(f.rooms, f.config, null, f.phantoms, undefined, allow);
    return { trace, result };
}
async function retryAndNativeAdmission() {
    const f = fixture();
    Object.assign(f.config, { initial_t: 1.5, min_t: 1, cooling_rate: 0.8, k: 1, requiredMaxRetries: 2 });
    const ordinary = await traced(f, false), repaired = await traced(f, true);
    equal(JSON.stringify(repaired.trace.streams), JSON.stringify(ordinary.trace.streams), "the draw sequence and retry streams match exactly");
    equal(ordinary.trace.streams.length, 3, "all three requested ordinary retries execute");
    equal([ordinary.trace.stripes.length, repaired.trace.stripes.length], [0, 1], "the constructor runs once after the retry winner");
    const tight = {
        config: { ...f.config, canvasW: 10, canvasH: 10, ratioMax: 4 },
        phantoms: [rectangle("Hall", 10, 0, 5, 10)],
        rooms: ["A", "B", "C"].map(id => ({ id, area: 20, rules: [
            { type: "connect", any: true, target: ["Hall"], required: true, crossBoundary: true, cwl: 10 / 3 + 0.1 },
        ] })),
    };
    const rejected = await traced(tight, true), unchanged = await traced(tight, false);
    const offered = rejected.trace.faceLayouts[0];
    equal(Boolean(offered), true, "the native slicing tree emits the proposed tight-window rectangles");
    equal(sa.checkRequiredSatisfied(offered, Object.fromEntries(tight.rooms.map(r => [r.id, r])), tight.phantoms, tight.config).length > 0,
        true, "the native predicate catches its rounded short door");
    equal(JSON.stringify(rejected.result), JSON.stringify(unchanged.result), "a physically rejected stripe preserves the entire ordinary result");
    equal(rejected.trace.offered.length, 0, "a rejected single-face contact spends no complete pricing pass");
}

async function exteriorAlternatives() {
    const height = 0.1 + 0.1 + 0.1;
    const config = { ...quick, seed: 1, canvasW: 9, canvasH: height, cwl: 0, sideMin: 0,
        sideMinFlexible: true, ratioMax: 100, _physicalParentWalls: true };
    const phantoms = [rectangle("West", -1, 0, 1, height), rectangle("South", 0, height, 9, 1)];
    for (const targets of [["West", "South"], ["South", "West"]]) {
        const rooms = ["A", "B", "C"].map(id => ({ id, area: 0.0001, ratioMax: 100, sideMin: 0, rules: [
            { type: "connect", any: true, required: true, target: targets, crossBoundary: true, cwl: 0 },
        ] }));
        const f = { rooms, config, phantoms }, ordinary = await solve(f);
        equal(ordinary.unsatisfied.length, 3, "the ordinary winner misses all three doors for either order");
        const published = await optimizeRecursive(rooms, config, null, phantoms);
        equal(published.unsatisfied, [], "the public leaf solve finds a native-valid exterior in either authored order");
        equal(published.rooms.every((r, i) => r.y + r.h === height
            && Math.abs(r.x - 3 * i) < 1e-12 && Math.abs(r.w - 3) < 1e-12), true,
            "the emitted children have three separate three-unit south doors within ordinary endpoint rounding");
        const { trace } = await traced(f, true);
        equal(trace.faceLayouts.length, targets[0] === "West" ? 2 : 1, "the native geometry check visits each face up to the first usable one");
        equal([trace.offered.length, trace.fullChecks], [1, 1], "both operand orders use one complete pricing pass and final hard check");
    }
}

async function boundedFullPricing() {
    const west = Array.from({ length: 64 }, (_, i) => rectangle("West" + i, -1, 128 + 0.5 * i, 1, 0.3));
    const phantoms = [...west, rectangle("South", 0, 256, 9, 1), rectangle("North", 0, -1, 9, 1)];
    const ids = [...west.map(r => r.id), west[0].id, "South", "North"];
    const config = { ...quick, seed: 1, canvasW: 9, canvasH: 256, cwl: 0, sideMin: 0, sideMinFlexible: true,
        ratioMax: 100, _physicalParentWalls: true };
    const rooms = ["A", "B", "C"].map(id => ({ id, area: 0.0001, rules: [
        { type: "connect", any: true, target: ids, cwl: 0, required: true, crossBoundary: true },
    ] }));
    const chosen = await traced({ rooms, config, phantoms }, true);
    equal(Array.from(chosen.trace.faces), [...west.map(r => r.id), "South"], "each disjoint west face is checked once before the successful south face");
    equal([chosen.trace.faceLayouts.length, chosen.trace.offered.length, chosen.trace.fullChecks], [65, 1, 1],
        "65 face geometries require only one complete price and one full required-rule check");
    equal(Array.from(chosen.result.unsatisfied), [], "the actual selected winner supplies every child a door");

    const huge = {
        config: { ...quick, canvasW: 1e155, canvasH: 1e155, cwl: 2, sideMin: 0, ratioMax: 1, _physicalParentWalls: true },
        phantoms: [rectangle("West", -1, 0, 1, 10), rectangle("North", 0, -1, 10, 1)],
        rooms: ["A", "B", "C"].map(id => ({ id, area: 1, rules: [
            { type: "connect", any: true, required: true, target: ["West", "North"], cwl: 2, crossBoundary: true },
        ] })),
    };
    const ordinary = await traced(huge, false), failedPrice = await traced(huge, true);
    equal(Number.isFinite(ordinary.result.cost) && ordinary.result.unsatisfied.length > 0, true, "the ordinary small layout has a finite delivered price");
    equal(Array.from(failedPrice.trace.prices), [Infinity], "the actual full-frame area overflows in its sole complete price");
    equal([Array.from(failedPrice.trace.faces), failedPrice.trace.offered.length, failedPrice.trace.fullChecks], [["West"], 1, 0],
        "a nonfinite price returns immediately without visiting the second face");
    equal(JSON.stringify(failedPrice.result), JSON.stringify(ordinary.result), "a natively unpriceable stripe preserves the complete ordinary result");
}

async function nestedScope() {
    const parsed = parseDSL([
        "canvas 300x400", "side_min 100", "cwl 125", "ratio_max 4:1", "room P area=80000", "room Hall area=40000",
        "P connect Hall required", "inside P {", "room B area=40000", "room A area=40000", "[B,A] connect Hall required",
        "inside A {", "room G area=40000", "G connect B cwl=225 required", "}", "}",
    ].join("\n"));
    equal(parsed.errors, [], "the three-level control parses");
    const middle = parsed.modules.find(r => r.id === "P").inside;
    const inner = middle.modules.find(r => r.id === "A").inside;
    for (const cfg of [parsed.config, middle.config, inner.config]) Object.assign(cfg, quick);
    const source = fs.readFileSync(require.resolve("./orchestrator.js"), "utf8");
    async function run(forceOrdinary) {
        const scopes = [];
        const api = vm.runInNewContext(source + "\noptimizeParsed;", {
            performance, console, setTimeout, DOMException,
            wongLiuSimulatedAnnealing(modules, config, signal, phantoms, cadence, allow) {
                scopes.push([modules.length, !!config._physicalParentWalls, allow]);
                return sa.wongLiuSimulatedAnnealing(modules, config, signal, phantoms, cadence, forceOrdinary ? false : allow);
            },
        });
        return { result: await api(parsed), scopes };
    }
    const current = await run(false), ordinary = await run(true);
    equal(current.scopes, [[2, false, false], [2, true, false], [1, true, true]], "only the observed terminal fixed parent permits construction");
    const positions = r => r.rooms.map(({ id, x, y, w, h }) => [id, x, y, w, h]);
    for (const level of [r => r, r => r.rooms.find(x => x.id === "P").inside]) {
        equal(JSON.stringify(positions(level(current.result))), JSON.stringify(positions(level(ordinary.result))),
            "root and intermediate placements retain their ordinary child frames");
    }
}

(async () => {
    await physicalDoors();
    await ordinaryFallbacks();
    await retryAndNativeAdmission();
    await exteriorAlternatives();
    await boundedFullPricing();
    await nestedScope();
    console.log(`RESULTS: ${assertions} passed, 0 failed`);
    finishTest();
})().catch(error => { console.error(error); process.exitCode = 1; });
