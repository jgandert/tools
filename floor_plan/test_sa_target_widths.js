const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
function rectangle(id, x, y, w, h) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }

async function main() {
    const widths = new Map([["External", 15]]);
    const rule = { type: "connect", target: ["B", "External"], required: true, cwl: 4, cwlByTarget: widths };
    const modules = { A: { id: "A", rules: [rule] }, B: { id: "B", rules: [] } };
    const layout = [rectangle("A", 10, 0, 5, 15), rectangle("B", 0, 0, 10, 5)];
    const external = rectangle("External", 15, 0, 10, 15);
    equal(sa.checkRequiredSatisfied(layout, modules, [external]), [], "local width four and external width fifteen can share one ALL statement");
    equal(sa.calculateTopologicalPenalties(layout, modules, { w: 15, h: 15 }, {}, 1, 1, null, [external]), 0,
        "the continuous penalty uses the same target-specific widths");
    const report = sa.calculateRuleScores(layout, modules, { w: 15, h: 15 }, {}, 0, 0, [external]);
    equal([report.rules.length, report.rules[0].satisfied, report.rules[0].penalty], [1, true, 0],
        "annotations retain one authored report entry");
    const shortExternal = rectangle("External", 15, 0, 10, 5);
    equal(sa.checkRequiredSatisfied(layout, modules, [shortExternal]).length, 1, "an insufficient exterior seam fails ALL");
    rule.any = true;
    equal(sa.checkRequiredSatisfied(layout, modules, [shortExternal]), [], "a short local witness remains sufficient for ANY");
    equal(sa.calculateTopologicalPenalties(layout, modules, { w: 15, h: 15 }, {}, 1, 1, null, [shortExternal]), 0,
        "the continuous ANY penalty can choose the original local witness");

    const inherited = Object.create({ type: "connect", target: "7", required: true, cwl: 2,
        cwlByTarget: new Map([["7", 8]]) });
    const named = { A: { id: "A", rules: [inherited] } };
    equal(sa.checkRequiredSatisfied([rectangle("A", 0, 0, 4, 4)], named, [rectangle(7, 4, 0, 4, 4)]).length, 1,
        "scalar normalization retains inherited width annotations and canonical numeric target IDs");
    const protoRule = { type: "connect", target: "__proto__", required: true, cwl: 0,
        cwlByTarget: new Map([["__proto__", 8]]) };
    equal(sa.checkRequiredSatisfied([rectangle("A", 0, 0, 4, 4)], { A: { id: "A", rules: [protoRule] } },
        [rectangle("__proto__", 4, 0, 4, 4)]).length, 1, "prototype-like target names retain their own width");

    const input = [{ id: "A", area: 100, w: 10, h: 10, rules: [{ type: "connect", target: "B", required: true,
        cwl: 0, cwlByTarget: new Map([["B", 20]]) }] }, { id: "B", area: 100, w: 10, h: 10, rules: [] }];
    const config = { seed: 1, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true };
    const serial = await sa.wongLiuSimulatedAnnealing(input, config);
    equal([serial.unsatisfied.length, serial.ruleScores.rules[0].satisfied], [1, false],
        "public solve, repair and report retain the annotated width");
    equal([...widths], [["External", 15]], "caller width maps are never modified");
    if (typeof Worker === "function") {
        const worker = await sa.wongLiuSimulatedAnnealing(input, { ...config, disableWorkers: false, forceWorkers: true });
        equal(worker, serial, "structured-cloned worker rule maps preserve complete solver behavior");
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
