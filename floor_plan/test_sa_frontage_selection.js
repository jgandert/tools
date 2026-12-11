const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const source = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function rect(id, x, y, w, h) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }
function rooms(width = 1) {
    return [{ id: "P", area: 200, rules: [
        { type: "connect", target: width === 1 ? ["L", "R"] : ["L"], any: true, cwl: width, required: true },
        { type: "connect", target: ["L", "R"], any: true, cwl: 15.9, insideFrontage: true, required: false,
            reportOrigin: "derived-inside-frontage-guide", weight: 2 ** 24 },
    ] }, { id: "L", area: 100, rules: [] }, { id: "R", area: 100, rules: [] }];
}
function trial(tag, leftHeight, rightHeight, cost, geometryViolations = 0, parentHeight = 10) {
    return { tag, cost, geometryViolations, repairAttempted: false,
        layout: [rect("P", 10, 0, 20, parentHeight), rect("L", 0, 0, 10, leftHeight), rect("R", 30, 0, 10, rightHeight)] };
}
async function replay(modules, candidates, workers, restartOnly = false) {
    let calls = 0;
    const next = () => candidates[calls++];
    const api = vm.runInNewContext(source + `
        _runSingleSA = async () => next();
        _runWithRestarts = ${restartOnly ? "_runWithRestarts" : "async () => next()"};
        _runTasksInWorkers = async tasks => tasks.map(() => next());
        ({ wongLiuSimulatedAnnealing, _runWithRestarts });
    `, { module: { exports: {} }, performance, setTimeout, DOMException, next,
        console: { log() {}, warn() {} }, navigator: { hardwareConcurrency: 2 } });
    const config = { forceWorkers: workers, disableWorkers: !workers, requiredMaxRetries: candidates.length - 1,
        initial_t: 1, min_t: 1, ...(restartOnly ? { restarts: candidates.length } : {}) };
    const result = await (restartOnly ? api._runWithRestarts : api.wongLiuSimulatedAnnealing)(modules, config);
    return { result, calls };
}
async function main() {
    const short = trial("short", 5, 5, 1);
    const distributed = trial("distributed", 10, 10, 100);
    for (const workers of [false, true]) {
        const input = rooms(), before = structuredClone(input);
        let run = await replay(input, [short, distributed], workers);
        equal(run.result.tag, "distributed", "adequate distributed frontage can beat a cheaper short parent with the same hard outcomes");
        equal(run.result.unsatisfied.length, 0, "construction ranking creates no new hard rule or reported failure");
        equal(input, before, "ranking leaves the caller's rules and operands unchanged");
        const narrowValid = trial("authored-valid", 8, .05, 100);
        const wideInvalid = trial("authored-invalid", 1, 20, 1, 0, 20);
        run = await replay(rooms(8), [wideInvalid, narrowValid], workers);
        equal(run.result.tag, "authored-valid", "an authored hard success takes precedence over the construction preference");
        const geometry = trial("geometry", 10, 10, 200, 0);
        run = await replay(rooms(), [trial("cheap", 10, 10, 1, 2), geometry], workers);
        equal(run.result.tag, "geometry", "equal frontage status retains the existing geometry priority");
        run = await replay(rooms(), [short, { ...short, tag: "later", cost: 2 }], workers);
        equal(run.result.tag, "short", "when every parent is short the ordinary selection remains available");
        const attempts = [short, distributed, { ...distributed, tag: "third", cost: 90 }, { ...distributed, tag: "fourth", cost: 80 },
            { ...distributed, tag: "outside-window", cost: 1 }, { ...distributed, tag: "last", cost: .5 }];
        run = await replay(rooms(), attempts, workers);
        equal(run.result.tag, "outside-window", "natural-success lookahead begins only after an adequately fronted parent");
        equal(run.calls, workers ? 6 : 5, "the bounded existing retry budget can search past a short parent");
        run = await replay(rooms(), [short, distributed], workers, true);
        equal(run.result.tag, "short", "inner restart choice keeps its existing authored-rule priority and cost ranking");
    }
    const capturedShort = (await replay(rooms(), [short], false)).result;
    const capturedWide = (await replay(rooms(), [distributed], false)).result;
    equal([capturedShort.parentFrontageShortfall, capturedWide.parentFrontageShortfall], [true, false],
        "guided single-attempt results preserve their construction status for replay");
    const replayed = sa._selectRequiredBest([capturedShort, capturedWide].map(result => ({ result, unsatisfied: result.unsatisfied })));
    equal(replayed.tag, "distributed", "public ordered replay preserves the same guided parent choice");
    const narrowGuide = rooms(); narrowGuide[0].rules[1].cwl = 4;
    for (const y of [0, 1000.3]) {
        const translated = { tag: "translated", cost: 1, geometryViolations: 0, repairAttempted: false,
            layout: [rect("P", 10, y, 20, 3.9), rect("L", 0, y, 10, 3.9), rect("R", 100, y, 10, 10)] };
        const run = await replay(narrowGuide, [translated], false);
        equal(run.result.parentFrontageShortfall, false, "translation does not change an adequate capacity estimate");
    }
    if (typeof Worker === "function") {
        for (const seed of [42, 43, 44]) {
            const config = { seed, initial_t: 1, min_t: 1, requiredMaxRetries: 2 };
            const serial = await sa.wongLiuSimulatedAnnealing(rooms(), { ...config, disableWorkers: true });
            const parallel = await sa.wongLiuSimulatedAnnealing(rooms(), { ...config, forceWorkers: true });
            equal(parallel, serial, "actual native workers preserve the capacity-aware outer selection");
        }
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
