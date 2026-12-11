const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const publicApi = require("./orchestrator.js");
const source = fs.readFileSync(require.resolve("./orchestrator.js"), "utf8");
const quick = { initial_t: 1, min_t: 1, k: 1, seed: 7, requiredMaxRetries: 0, disableWorkers: true };
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function room(id, inside) { return { id, w: 10, h: 10, rules: [], ...(inside ? { inside } : {}) }; }
/** @param {any[]} modules @param {Record<string, any>} [config] */
function scope(modules, config = quick) { return { modules, config }; }
function solved(modules) {
    const rules = modules.flatMap(module => (module.rules ?? []).map((rule, i) => ({
        id: `${String(module.id)}:${i}`, text: String(module.id), penalty: 0, satisfied: true, ...rule,
    })));
    return { cost: 0, breakdown: { topologicalPenalty: 0 }, layout: modules.map((module, i) => ({
        id: module.id, x: i * 10, y: 0, w: 10, h: 10, centerX: i * 10 + 5, centerY: 5,
    })), ruleScores: { totalCost: 0, topologicalPenalty: 0, reportedPenalty: 0, unreportedTopologicalPenalty: 0,
        weightSemantics: "test", rules } };
}
/** @param {Function} solver @param {{now: () => number}} [clock] */
function controlled(solver, clock = performance) {
    const context = { require, module: { exports: {} }, wongLiuSimulatedAnnealing: solver,
        performance: clock, setTimeout, DOMException };
    vm.runInNewContext(source, context);
    return context.module.exports;
}
async function rejects(action, name, label) {
    await assert.rejects(action, error => error !== null && typeof error === "object" && "name" in error && error.name === name, label); passed++;
}
async function main() {
    for (const entry of [modules => publicApi.optimizeParsed({ modules }), publicApi.optimizeRecursive,
        publicApi.optimizeSaRecursive]) {
        const result = await entry([room("Leaf")]);
        equal([result.algo, result.rooms[0].id, result.ruleReport.scopes.length], ["sa", "Leaf", 1],
            "omitted programmatic configuration has the same SA default");
    }
    let captured;
    const defaults = controlled(async (modules, config) => { captured = config; return solved(modules); });
    await defaults.optimizeParsed({ modules: [room("A")], config: { k: undefined, iter: undefined } });
    equal([captured.k, captured.iter], [20, 1], "explicit undefined uses orchestrator search defaults");
    for (const field of ["k", "iter"]) {
        await rejects(() => publicApi.optimizeParsed(scope([room("A")], { ...quick, [field]: null })), "RangeError",
            "an explicit null search parameter remains invalid");
    }
    await assert.rejects(() => defaults.optimizeParsed(scope([room("A")], { algo: "grdi" })), /Unknown optimization algorithm/);
    passed++;
    await assert.rejects(() => defaults.optimizeRecursive([room("A")], { algo: "grdi" }), /Unknown optimization algorithm/);
    passed++;

    const aborted = new AbortController(); aborted.abort();
    let reads = 0;
    const unread = [{ id: "A", get rules() { reads++; return []; } }];
    for (const action of [() => publicApi.optimizeParsed(scope(unread), aborted.signal),
        () => publicApi.optimizeRecursive(unread, {}, aborted.signal),
        () => publicApi.optimizeSaRecursive(unread, {}, aborted.signal),
        () => publicApi.optimizeParsed(scope(unread, { algo: "grid" }), aborted.signal)]) {
        await rejects(action, "AbortError", "pre-abort rejects before preparing either optimizer");
    }
    equal(reads, 0, "pre-abort does not read rule getters");
    const immediate = new AbortController();
    const pending = publicApi.optimizeParsed(scope(unread), immediate.signal);
    immediate.abort();
    await rejects(() => pending, "AbortError", "immediate cancellation is checked after the entry await");
    equal(reads, 0, "immediate cancellation also avoids input preparation");
    const postAbort = new AbortController();
    const late = controlled(async modules => { queueMicrotask(() => postAbort.abort()); return solved(modules); });
    await rejects(() => late.optimizeParsed(scope([room("A")]), postAbort.signal), "AbortError",
        "cancellation between a solver resolution and its continuation is observed");

    let now = 0, calls = 0;
    const cadences = [];
    const timerAbort = new AbortController();
    const timed = controlled(async (modules, config, signal, phantoms, cadence) => {
        calls++; now += 3; cadences.push(cadence); return solved(modules);
    }, { now: () => now });
    const timer = setTimeout(() => timerAbort.abort(), 0);
    try {
        await rejects(() => timed.optimizeParsed(scope(Array.from({ length: 30 }, (_, i) =>
            room(`Suite${i}`, scope([room("Child")])))), timerAbort.signal), "AbortError",
        "one cadence lets an abort timer interrupt many individually short scopes");
    } finally { clearTimeout(timer); }
    equal(calls < 31, true, "recursive cancellation prevents remaining scopes from starting");
    equal(new Set(cadences).size, 1, "recursive and solver work share one elapsed-time clock");
    const reportAbort = new AbortController();
    let reportClock = 0;
    const reportTime = controlled(async modules => {
        const result = solved(modules);
        result.ruleScores.rules = [{ id: "long-report", penalty: 0, satisfied: true,
            get text() { reportClock += 9; setTimeout(() => reportAbort.abort(), 0); return "finished"; } }];
        return result;
    }, { now: () => reportClock });
    await rejects(() => reportTime.optimizeParsed(scope([room("A")]), reportAbort.signal), "AbortError",
        "a long final report observes timer cancellation before publication");

    const middle = room("Middle");
    Object.defineProperty(middle, "inside", { value: scope([room("Grandchild")]) });
    const nested = await publicApi.optimizeParsed(scope([room("Outer", scope([middle]))]));
    equal(nested.rooms[0].inside.rooms[0].inside.rooms[0].id, "Grandchild",
        "non-enumerable nested specifications survive scope resolution");
    const messages = [];
    const measured = controlled(async (modules, config, signal, phantoms) => {
        const wire = structuredClone({ modules, phantoms }); messages.push(wire); return solved(modules);
    });
    const leafA = room("LeafA"); leafA.rules.push({ type: "far", target: "Hall" });
    const leafB = room("LeafB"); leafB.rules.push({ type: "close", target: "Hall" });
    const plan = scope([room("SuiteA", scope([leafA])), room("SuiteB", scope([leafB])), room("Hall"), room("Unrelated")]);
    const before = structuredClone(plan);
    const delivered = await measured.optimizeParsed(plan);
    equal(messages.every(message => message.modules.every(module => !Object.hasOwn(module, "inside"))), true,
        "worker-bound scope inputs omit descendant specifications");
    equal(messages.slice(1).map(message => Array.from(message.phantoms, item => item.id)), [["Hall"], ["Hall"]],
        "leaf scopes project only referenced exterior rooms, including ordinary close and far rules");
    equal(delivered.ruleReport.scopes.length, 3, "stripped solver payloads retain every delivered child scope");
    equal(plan, before, "recursive solving leaves caller data unchanged");
    equal(messages[1].phantoms[0].x, 20, "external coordinates are relative to the containing room");
    equal(messages[2].phantoms[0].x, 10, "each sibling projection uses its own origin");

    messages.length = 0;
    const deepLeaf = room("Leaf"); deepLeaf.rules.push({ type: "far", target: "Hall" });
    await measured.optimizeParsed(scope([room("Shell", scope([room("Box", scope([deepLeaf]))])), room("Hall")]));
    equal(messages.map(message => Array.from(message.phantoms, item => item.id)), [[], ["Hall"], ["Hall"]],
        "ancestor geometry needed only by a deeper descendant remains visible");
    messages.length = 0;
    const idLeaf = room("toString"); idLeaf.rules.push({ type: "far", target: ["17", "__proto__", "constructor"] });
    await measured.optimizeRecursive([room(0, scope([idLeaf])), room(17), room("__proto__"), room("constructor")], quick,
        undefined, [{ id: "17", x: 999, y: 0, w: 10, h: 10 }]);
    equal(Array.from(messages[1].phantoms, item => item.id), [17, "__proto__", "constructor"],
        "canonical numeric and prototype-like names use the nearest scope");
    equal(messages[1].phantoms[0].x, 10, "a string-keyed ancestor cannot replace the nearer numeric declaration");

    let operandReads = 0;
    const getterRule = { type: "far", get target() { operandReads++; return "Hall"; } };
    const getterLeaf = room("Leaf"); getterLeaf.rules.push(getterRule);
    await measured.optimizeParsed(scope([room("Shell", scope([getterLeaf])), room("Hall")]));
    equal(operandReads, 1, "frontage inspection, projection and child solving share one operand snapshot");
    const outsideChild = { ...room("A"), rules: [{ type: "connect", target: "X", cwl: 1, required: true, crossBoundary: true }] };
    const outsideParent = [room("Shell", scope([outsideChild]))];
    const plainOutside = { id: "X", x: 20, y: 0, w: 4, h: 4 };
    const finiteCenter = await publicApi.optimizeRecursive(outsideParent, quick, undefined, [plainOutside]);
    for (const value of [NaN, Infinity]) {
        equal(await publicApi.optimizeRecursive(outsideParent, quick, undefined,
            [{ ...plainOutside, centerX: value, centerY: value }]), finiteCenter,
        "nonfinite optional rectangle centers use the same finite coordinate fallback during projection");
    }

    const withRule = id => ({ ...room(id), rules: [{ type: "at", dir: "north" }] });
    const collision = await measured.optimizeParsed(scope([
        room("A / B", scope([withRule("First")])),
        room("A", scope([room("B", scope([withRule("Second")]))])),
        room("A ~1 B", scope([withRule("Third")])),
        room("A::B", scope([withRule("Fourth")])),
    ]));
    const reports = collision.ruleReport.scopes.filter(report => report.rules.length);
    equal(new Set(reports.map(report => report.path)).size, 4, "escaped literal path components cannot collide with nested paths");
    equal(new Set(reports.map(report => report.rules[0].id)).size, 4, "scoped rule identifiers remain unique");
    equal(reports.some(report => report.path === "top / A / B"), true, "ordinary scoped paths retain their readable spelling");

    const savedLog = console.log;
    try {
        console.log = () => {};
        const outcomes = [];
        for (const remote of ["Box", "Remote"]) {
            const parsed = parseDSL(`room Shell area=10x10\nroom ${remote} area=10x10\ninside Shell {\nroom Box area=10x10\ninside Box {\nroom Leaf area=10x10\nLeaf connect Box cwl=4 required\n}\n}`);
            equal(parsed.errors, [], "homonym counterexample is valid DSL");
            const makeQuick = plan => { Object.assign(plan.config, quick); for (const module of plan.modules) if (module.inside) makeQuick(module.inside); };
            makeQuick(parsed);
            const result = await publicApi.optimizeParsed(parsed);
            const inner = result.rooms.find(item => item.id === "Shell").inside.rooms[0].inside;
            outcomes.push([inner.unsatisfied.length, inner.ruleReport.scopes[0].rules[0].satisfied]);
        }
        equal(outcomes, [[1, false], [1, false]], "an unavailable containing name cannot rebind to a farther ancestor");
    } finally { console.log = savedLog; }
    const gridAbort = new AbortController();
    await rejects(() => publicApi.optimizeParsed({ config: { algo: "grid", seed: 7 }, modules: [
        { id: "A", rules: [], get area() { gridAbort.abort(); return 100; } },
    ] }, gridAbort.signal), "AbortError", "synchronous grid dispatch checks cancellation before publishing its result");
    for (const algo of ["sa", "grid"]) {
        const warningAbort = new AbortController();
        await rejects(() => publicApi.optimizeParsed({ modules: [room("A")], config: { ...quick, algo },
            get warnings() { warningAbort.abort(); return ["recorded"]; },
        }, warningAbort.signal), "AbortError", "cancellation while assembling final warnings is observed");
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
