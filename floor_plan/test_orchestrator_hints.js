const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readDefaultExample } = require("./default_example_cli.js");
const { attachDominanceHints, stripComments } = require("./orchestrator.js");
const { parseDSL } = require("./parser.js");

let passed = 0;
const members = rule => rule.participants ?? rule.subjects ?? [];

// Exhaustive reference: enumerate every eligible pair, then sort the whole
// candidate list. Production uses participant postings and bounded selection.
function referenceHints(rules, scopePath) {
    const rows = rules.map(rule => ({ ...rule, id: `${scopePath}::${rule.id}` }));
    return rows.map(rule => {
        if (rule.required || rule.satisfied !== false) return rule;
        const candidates = rows.filter(candidate => candidate.id !== rule.id
            && candidate.penalty > rule.penalty + 1e-6
            && members(rule).some(id => members(candidate).includes(id)));
        candidates.sort((left, right) => right.penalty - left.penalty || left.id.localeCompare(right.id));
        return { ...rule, dominanceHints: candidates.slice(0, 3).map(candidate => ({
            kind: "penalty-magnitude-correlation",
            counterfactualComputed: false,
            ruleId: candidate.id,
            scopePath,
            text: candidate.text,
            sharedRooms: members(rule).filter(id => members(candidate).includes(id)),
            penalty: candidate.penalty,
            penaltyDifference: candidate.penalty - rule.penalty,
        })) };
    });
}

function compare(rules, scope = "top / suite") {
    const before = structuredClone(rules);
    const actual = attachDominanceHints(rules, scope);
    assert.deepStrictEqual(actual, referenceHints(rules, scope));
    assert.deepStrictEqual(rules, before, "source report is unchanged");
    assert(actual.every((row, index) => row !== rules[index]), "each output row is independently owned");
    passed++;
    return actual;
}

const explicit = [
    { id: "miss", subjects: ["B", "A", "B"], satisfied: false, penalty: 1 },
    { id: "miss", participants: ["A"], required: true, penalty: 100 },
    { id: "z", participants: ["B"], required: true, penalty: 8 },
    { id: "a", participants: ["A", "B"], required: true, penalty: 8 },
    { id: "b", participants: ["B"], required: true, penalty: 8 },
    { id: "c", participants: ["A"], required: true, penalty: 7 },
    { id: "empty", participants: [], subjects: ["A"], penalty: 900 },
    { id: "epsilon", participants: ["A"], penalty: 1 + 1e-6 },
    { id: "none", satisfied: false, penalty: 0 },
];
const explicitRows = compare(explicit);
assert.deepStrictEqual(explicitRows[0].dominanceHints.map(hint => hint.ruleId),
    ["top / suite::a", "top / suite::b", "top / suite::z"]);
assert.deepStrictEqual(explicitRows[0].dominanceHints[0].sharedRooms, ["B", "A", "B"]);
assert.deepStrictEqual(explicitRows[8].dominanceHints, []);
passed += 3;
explicitRows[0].dominanceHints[0].sharedRooms.push("new");
assert.deepStrictEqual(attachDominanceHints(explicit, "top / suite")[0].dominanceHints[0].sharedRooms, ["B", "A", "B"]);
passed++;

compare([]);
compare([
    { id: "x", participants: ["R"], satisfied: false, penalty: -Infinity },
    { id: "é", participants: ["R"], penalty: Infinity },
    { id: "e\u0301", participants: ["R"], penalty: Infinity },
    { id: "bad", participants: ["R"], penalty: NaN },
    { id: "missing", participants: ["R"] },
    { id: "nan-miss", participants: ["R"], satisfied: false, penalty: NaN },
]);

// Fully shared groups and nearly equal penalties used to make an unfiltered
// participant index revisit the same ineligible pair once per room.
for (const outliers of [0, 1, 3]) {
    const allRooms = Array.from({ length: 96 }, (_, i) => `Room${i}`);
    compare(allRooms.map((id, i) => ({ id, participants: allRooms, satisfied: false,
        penalty: i < outliers ? 0 : 10 })), "dense");
}

let state = 9182049;
function random(limit) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
}
const ids = ["a", "a", "B", "z", "é", "e\u0301", "__proto__", "constructor"];
const penalties = [-Infinity, 1, 1 + 1e-6, 1 + 1.01e-6, 4, 8, Infinity, NaN];
for (let run = 0; run < 300; run++) {
    const rules = Array.from({ length: 2 + random(45) }, (_, index) => ({
        id: ids[random(ids.length)],
        text: `row ${index}`,
        [random(2) ? "participants" : "subjects"]: Array.from({ length: random(5) }, () => `R${random(6)}`),
        required: random(5) === 0,
        satisfied: [false, false, true, null, undefined][random(5)],
        penalty: penalties[random(penalties.length)],
    }));
    compare(rules, `top / ${run}`);
}

const { html, cacheBody } = readDefaultExample(true);
const cache = JSON.parse(html.slice(cacheBody.start, cacheBody.end));
const normalized = stripComments(cache.dsl);
assert.equal(normalized, cache.dsl, "the immutable embedded cache key is retained");
passed++;
for (const text of [
    `${cache.dsl}\n# hash comment`,
    `${cache.dsl}\n// slash comment`,
    cache.dsl.split("\n").map((line, i) => `${line} ${i % 2 ? "#" : "//"} comment }`).join("\n"),
    `\n // blank comment\r\n${cache.dsl}\n# // mixed markers\n`,
]) {
    assert.equal(stripComments(text), normalized);
    assert.deepStrictEqual(parseDSL(text), parseDSL(cache.dsl));
    passed++;
}
assert.equal(stripComments("room A // # ignored\nroom B # // ignored\n \n"), "room A\nroom B");
passed++;

console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
