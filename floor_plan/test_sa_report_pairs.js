const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmodule.exports = { requiredPairObligations, requiredConnectPairKey, saPenaltyPercent };", context);
const { requiredPairObligations, requiredConnectPairKey, saPenaltyPercent } = context.module.exports;
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
const binding = id => typeof id === "symbol" ? id : String(id);

// Enumerate every legal target choice, then intersect those alternatives. This
// deliberately retains all alternatives as a small, independent logical oracle.
function oracle(statement, eligible, blocked, symbols) {
    const alternatives = [], subjects = [];
    for (const { id, rule } of statement.members) {
        const targets = new Map();
        let valid = eligible(id);
        for (const target of rule.target ?? []) {
            if (binding(id) === binding(target) || !eligible(target)) {
                if (!rule.any) { valid = false; break; }
            } else targets.set(requiredConnectPairKey(id, target, symbols), target);
        }
        if (!valid || (rule.any && !targets.size)) continue;
        const choices = rule.any ? [...targets.keys()].map(key => [key]) : [[...targets.keys()]];
        alternatives.push(...choices);
        subjects.push({ id, rule, targets });
    }
    const keys = alternatives.length ? alternatives[0].filter(key => alternatives.every(choice => choice.includes(key))) : [];
    const mandatory = keys.map(key => [key, subjects.map(({ id, rule, targets }) => ({ id, target: targets.get(key), rule }))]);
    return { mandatory, viable: alternatives.length > 0,
        compatible: !!blocked && alternatives.some(choice => choice.every(key => !blocked.has(key))) };
}
function observe(statement, eligible, blockedTargets) {
    const symbols = new Map(), referenceSymbols = new Map();
    const blocked = blockedTargets === null ? null : new Set(blockedTargets.map(([a, b]) => requiredConnectPairKey(a, b, symbols)));
    const referenceBlocked = blockedTargets === null ? null : new Set(blockedTargets.map(([a, b]) => requiredConnectPairKey(a, b, referenceSymbols)));
    const actual = requiredPairObligations(statement, eligible, blocked, symbols);
    const expected = oracle(statement, eligible, referenceBlocked, referenceSymbols);
    // Convert only the VM-created containers, retaining authored IDs and rules.
    const normalized = { mandatory: [...actual.mandatory].map(([key, witnesses]) => [key,
        Array.from(witnesses, ({ id, target, rule }) => ({ id, target, rule }))]), viable: actual.viable, compatible: actual.compatible };
    equal(normalized, expected, "mandatory pairs retain ordered aliases and complete existential viability");
    equal([...symbols], [...referenceSymbols], "symbol numbering retains source traversal order");
}
let state = 821;
function random(n) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; }
const ids = ["A", "B", "C", "D", 1, "1", Symbol("same"), Symbol("same"), "a:b", ""];
for (let i = 0; i < 20000; i++) {
    const live = new Set(ids.filter(() => random(4) !== 0).map(binding));
    const members = Array.from({ length: random(7) }, () => ({ id: ids[random(ids.length)],
        rule: { any: !!random(2), target: Array.from({ length: random(8) }, () => ids[random(ids.length)]) } }));
    const blocked = i % 3 ? Array.from({ length: random(7) }, () => [ids[random(ids.length)], ids[random(ids.length)]]) : null;
    observe({ members }, id => live.has(binding(id)), blocked);
}
const subjects = Array.from({ length: 128 }, (_, i) => "S" + i), targets = Array.from({ length: 512 }, (_, i) => "T" + i);
for (const any of [false, true]) {
    const statement = { members: subjects.map(id => ({ id, rule: { any, target: targets } })) };
    const result = requiredPairObligations(statement, () => true, null, new Map());
    equal([result.mandatory.size, result.viable, result.compatible], [0, true, false], "large alternative groups have no compulsory pair");
}
observe({ members: [
    { id: "A", rule: { any: true, target: ["B", "C"] } },
    { id: "D", rule: { any: false, target: ["absent"] } },
    { id: "E", rule: { any: false, target: [] } },
] }, id => id !== "absent", [["A", "B"], ["A", "C"]]);

equal(saPenaltyPercent(2210 * Number.MIN_VALUE, 1024), 216 * Number.MIN_VALUE, "multiply before the final subnormal rounding");
equal(saPenaltyPercent(-2210 * Number.MIN_VALUE, 1024), -216 * Number.MIN_VALUE, "signed exceptional percentages retain their sign");
equal(saPenaltyPercent(Number.MIN_VALUE, 2), 50 * Number.MIN_VALUE, "a zero rounded ratio can have a positive representable percentage");
equal(saPenaltyPercent(1, 3), 1 / 3 * 100, "ordinary percentage operation order remains unchanged");
equal(saPenaltyPercent(10, 0), 0, "nonpositive totals retain neutral percentage");
equal(saPenaltyPercent(Infinity, Infinity), NaN, "indeterminate nonfinite ratios remain visible");
for (const grouped of [false, true]) {
    const layout = [{ id: "A", x: 0, y: 0, w: 100, h: 100, centerX: 50, centerY: 50 }];
    const rule = { type: "not_at", dir: ["west"], weight: Number.MIN_VALUE,
        ...(grouped ? { subjectAny: true, subjectGroupId: 1 } : {}) };
    const scores = sa.calculateRuleScores(layout, { A: { id: "A", area: 10000, sideMin: .1, rules: [rule] } }, { w: 100, h: 100 }, {}, 10000);
    equal(scores.rules[0].percentOfTotal, 7 * Number.MIN_VALUE, "public grouped and ungrouped reports retain the tiny percentage");
}
console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
