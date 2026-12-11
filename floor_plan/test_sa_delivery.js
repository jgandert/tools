const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { parseDSL } = require("./parser.js");

const context = { module: { exports: {} } };
vm.runInNewContext(readFileSync(require.resolve("./sa_optimized.js"), "utf8") + "\nmodule.exports = { evaluateLayoutCost };", context);
const { evaluateLayoutCost } = context.module.exports;
const quick = { initial_t: 1, min_t: 1, seed: 42, disableWorkers: true, requiredMaxRetries: 0 };
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function room(id, side) { return { id, area: side * side, w: side, h: side, rules: [] }; }

async function main() {
    const single = room("A", 20);
    for (const { source, config, dims, cost } of [
        { source: single, config: { canvasW: 10, canvasH: 5 }, dims: [10, 5], cost: 225 },
        { source: single, config: { canvasW: 10, canvasH: 5, canvasFlexible: true }, dims: [10, 5], cost: 225 },
        { source: room("A", 4), config: { canvasW: 12, canvasH: 5 }, dims: [4, 4], cost: 16 },
        { source: { ...single, area: 1e300 }, config: { canvasW: 10, canvasH: 5, canvasFlexible: true }, dims: [20, 20], cost: 5e299 },
        { source: { ...room("A", 10), sideMin: 10 }, config: { canvasW: 10, canvasH: 9.999, canvasFlexible: true }, dims: [10, 10] },
    ]) {
        const result = await sa.wongLiuSimulatedAnnealing([source], { ...quick, ...config });
        const [rect] = result.layout;
        equal([rect.id, rect.x, rect.y, rect.w, rect.h], ["A", 0, 0, ...dims], "singleton chooses the same delivery policy as multiroom candidates");
        const expected = evaluateLayoutCost(result.layout, rect.w, rect.h, { A: source }, config);
        equal(result.breakdown.total, expected.total, "normalized score describes the delivered dimensions");
        equal([result.cost, result.ruleScores.totalCost, result.repairAttempted, result.geometryViolations],
            [expected.total, expected.total, false, sa.countDeliveredGeometryViolations(result.layout, { A: source }, config)], "singleton metadata comes from its actual layout");
        if (cost !== undefined) equal(result.cost, cost, "known objective or exact freestanding tie");
    }
    const cwc = await sa.wongLiuSimulatedAnnealing([{ ...room("A", 10), cwc: 1 }], quick);
    equal([cwc.cost, cwc.ruleScores.topologicalPenalty, cwc.ruleScores.unreportedTopologicalPenalty], [1000100, 1000000, 1000000],
        "a singleton reports its real missing neighbor and complete topology accounting");
    const impossible = { ...room("A", 10), rules: [{ type: "enclosed", required: true }] };
    const hard = await sa.wongLiuSimulatedAnnealing([impossible], quick);
    equal([hard.layout.length, hard.unsatisfied.length, hard.ruleScores.rules[0].satisfied, hard.repairAttempted], [1, 1, false, false],
        "a physical singleton can return a genuine unsatisfied rule without a fictitious repair");
    const neutral = await sa.wongLiuSimulatedAnnealing([], quick);
    equal([neutral.layout, neutral.cost, neutral.ruleScores.rules], [[], 0, []], "no rooms remains a successful empty solve");
    equal(sa.checkRequiredSatisfied([room("B", 10)], { A: impossible, B: room("B", 10) }), [], "standalone partial diagnostics remain usable");

    const edgeModules = [room("A", 11), room("B", 14), {
        ...room("C", 10), rules: [{ type: "at", dir: ["east"], required: true, weight: 1e12 }],
    }];
    const edgeConfig = { ...quick, canvasW: 7, canvasH: 5, canvasFlexible: false };
    const edgeResult = await sa.wongLiuSimulatedAnnealing(edgeModules, edgeConfig);
    const edgeBounds = edgeResult.layout.reduce((bounds, r) => ({
        w: Math.max(bounds.w, r.x + r.w), h: Math.max(bounds.h, r.y + r.h),
    }), { w: 0, h: 0 });
    const edgeMap = Object.fromEntries(edgeModules.map(module => [module.id, module]));
    const edgeCost = evaluateLayoutCost(edgeResult.layout, edgeBounds.w, edgeBounds.h, edgeMap, edgeConfig);
    equal({ ...edgeResult.breakdown }, { ...edgeCost }, "one-ULP delivered edges use the same physical bounds for every cost term");
    equal([edgeResult.cost >= 0, edgeResult.ruleScores.topologicalPenalty, edgeResult.ruleScores.reportedPenalty,
        edgeResult.ruleScores.unreportedTopologicalPenalty], [true, 0, 0, 0],
    "large valid required weights cannot turn rounding at a delivered edge into a negative final penalty");

    const repairDsl = parseDSL(["A", "B", "C", "D", "E", "F"].map(id => "room " + id + " area=10x10").join("\n")
        + "\nA enclosed required\nB enclosed required\nC enclosed required");
    const repaired = await sa.wongLiuSimulatedAnnealing(repairDsl.modules, { ...quick, canvasW: 17, canvasH: 10 });
    equal(repaired.repairAttempted, true, "deterministic multiroom repair exercised");
    equal(repaired.layout.map(r => r.id).sort(), ["A", "B", "C", "D", "E", "F"], "all requested local IDs have a rectangle");
    const modules = Object.fromEntries(repairDsl.modules.map(room => [room.id, room]));
    const breakdown = evaluateLayoutCost(repaired.layout, 17, 10, modules, { canvasW: 17, canvasH: 10 });
    for (const key of Object.keys(breakdown)) equal(repaired.breakdown[key], breakdown[key], "normalized incumbent/repair " + key);
    equal([repaired.cost, repaired.geometryViolations], [breakdown.total, sa.countDeliveredGeometryViolations(repaired.layout, modules)],
        "multiroom objective and geometry count came from the same selected record");

    for (const { statements, npe, didRepair } of [
        { statements: ["B not at south required", "B not at north required", "D not at west required", "D far E required"],
            npe: "E A V C B H D H V", didRepair: true },
        { statements: ["C not at west required", "E at north required", "E far A required", "E connect D required"],
            npe: "E D V B H A C H V", didRepair: false },
    ]) {
        const source = parseDSL([...[..."ABCDE"].map(id => "room " + id + " area=10x10"), ...statements].join("\n"));
        const result = await sa.wongLiuSimulatedAnnealing(source.modules, quick);
        equal([result.npe.join(" "), result.repairAttempted, result.unsatisfied.length], [npe, didRepair, 0],
            "the winning delivered record follows the accepted repair or global flip");
        const byId = Object.fromEntries(source.modules.map(m => [m.id, m]));
        const w = Math.max(...result.layout.map(r => r.x + r.w)), h = Math.max(...result.layout.map(r => r.y + r.h));
        const expected = evaluateLayoutCost(result.layout, w, h, byId, quick);
        for (const key of Object.keys(expected)) equal(result.breakdown[key], expected[key], "accepted candidate carries its own " + key);
        equal([result.cost, result.ruleScores.topologicalPenalty], [expected.total, expected.topologicalPenalty],
            "accepted candidate cost and report refer to its returned rooms");
    }

    for (const config of [{ canvasW: 500, canvasH: 500, canvasFlexible: true }, {}]) {
        const recovered = await sa.wongLiuSimulatedAnnealing([{ id: "A", area: 1e308, ratio: 1 }], { ...quick, ...config });
        equal([recovered.layout[0].w, recovered.layout[0].h, recovered.cost], [500, 500, 5e307],
            "a finite stretched candidate survives an unrepresentable free score");
    }
    const giant = { id: "A", curve: [{ w: 1e308, h: 1e308 }] };
    const strict = await sa.wongLiuSimulatedAnnealing([giant], { ...quick, canvasW: 10, canvasH: 10 });
    equal([strict.layout[0].w, strict.layout[0].h, strict.cost], [10, 10, 100], "strict compression can use finite sides with an overflowing natural area");
    await assert.rejects(sa.wongLiuSimulatedAnnealing([giant], { ...quick, canvasW: 1e308, canvasH: 1e308 }), /finite.*cost.*A/);
    passed++;
    await assert.rejects(sa.wongLiuSimulatedAnnealing([room("X", 4), room("X", 8)], quick), /Duplicate.*X/);
    passed++;
    const flush = [{ ...room("Bad", 10), rules: [{ type: "at", dir: "north", required: true, weight: 1e308 }] }, room("Other", 10)];
    const flushResult = await sa.wongLiuSimulatedAnnealing(flush, quick);
    equal([flushResult.layout.length, flushResult.cost, flushResult.ruleScores.rules[0].penalty], [2, 200, 0],
        "an exactly flush required wall has zero penalty even with the largest legal weights");
    const unpriced = [{ ...room("Bad", 10), rules: [{ type: "enclosed", required: true, weight: 1e308 }] }, room("Other", 10)];
    await assert.rejects(sa.wongLiuSimulatedAnnealing(unpriced, quick), /finite.*cost.*Bad.*Other/);
    passed++;
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
