const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { parseDSL } = require("./parser.js");
const { buildRuleIndex, applyGuidedMove, orderedToNpe, isValidNPE } = require("./sa_optimized.js");
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
const operand = token => token !== "H" && token !== "V";

// A direct policy oracle keeps eligibility and preference order explicit.
// It does not use the implementation's position/rank cache.
function expectedMove(expression, random, rules) {
    const choices = [];
    if (rules.connectPairs.length) choices.push("connect");
    if (rules.polePrefs.size) choices.push("pole");
    if (!choices.length) return null;
    const choice = choices[Math.floor(random() * choices.length)];
    let left, right;
    if (choice === "connect") {
        const pair = rules.connectPairs[Math.floor(random() * rules.connectPairs.length)];
        const a = expression.findIndex(token => operand(token) && token === pair.a);
        const b = expression.findIndex(token => operand(token) && token === pair.b);
        if (a < 0 || b < 0 || Math.abs(a - b) <= 2) return null;
        right = Math.max(a, b);
        left = right - 1;
    } else {
        const leaves = expression.filter(operand);
        const middle = Math.floor(leaves.length / 2);
        const eligible = [...rules.polePrefs].filter(([id, preference]) => {
            const rank = leaves.indexOf(id);
            return rank >= 0 && (preference === "first" ? rank > middle : rank < middle);
        });
        if (!eligible.length) return null;
        const [id, preference] = eligible[Math.floor(random() * eligible.length)];
        const position = expression.indexOf(id);
        const neighbor = position + (preference === "first" ? -1 : 1);
        left = Math.min(position, neighbor);
        right = Math.max(position, neighbor);
    }
    if (left < 0 || right >= expression.length || !operand(expression[left]) || !operand(expression[right])) return null;
    [expression[left], expression[right]] = [expression[right], expression[left]];
    return { type: "M1", positions: [left, right] };
}

{
    const parsed = parseDSL("room Study\nroom Kitchen\nroom K\nStudy connect Kitchen\nStudy far Kitchen\nStudy at north");
    const before = JSON.stringify(parsed.modules);
    const index = buildRuleIndex(parsed.modules);
    equal(index.connectPairs, [{ a: "Study", b: "Kitchen" }], "scalar targets are complete room names");
    equal(index.farPairs, [{ a: "Study", b: "Kitchen" }], "the public far index retains full scalar names");
    equal([...index.polePrefs], [["Study", "first"]], "scalar cardinal directions create preferences");
    equal(JSON.stringify(parsed.modules), before, "index preparation leaves the parsed input intact");
    const lastDirection = buildRuleIndex([{ id: "Study", rules: [{ type: "at", dir: "north east" }] }]);
    equal([...lastDirection.polePrefs], [["Study", "last"]], "the last cardinal preference retains its prior meaning");
}

let seed = 37;
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
function expressionFor(ids) {
    if (ids.length === 1) return ids;
    const split = 1 + Math.floor(random() * (ids.length - 1));
    const left = expressionFor(ids.slice(0, split));
    const right = expressionFor(ids.slice(split));
    const previous = right.at(-1);
    const cut = previous === "H" ? "V" : previous === "V" ? "H" : random() < 0.5 ? "V" : "H";
    return [...left, ...right, cut];
}
for (let scenario = 0; scenario < 750; scenario++) {
    const ids = Array.from({ length: 2 + scenario % 21 }, (_, i) => `Room${i}`);
    for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    const expression = expressionFor(ids);
    assert.ok(isValidNPE(expression));
    const choices = [...ids, "absent"];
    const connectPairs = scenario % 3 === 0 ? [] : Array.from({ length: 3 }, () => ({
        a: choices[Math.floor(random() * choices.length)], b: choices[Math.floor(random() * choices.length)],
    }));
    const polePrefs = new Map();
    if (scenario % 3 !== 1) {
        for (const id of choices.slice().reverse()) polePrefs.set(id, random() < 0.5 ? "first" : "last");
    }
    const rules = { connectPairs, polePrefs };
    for (const draws of [[0, 0], [0.499999, 0.9], [0.5, 0.5], [1 - Number.EPSILON, 1 - Number.EPSILON]]) {
        const actual = expression.slice(), expected = expression.slice();
        let actualDraws = 0, expectedDraws = 0;
        const move = applyGuidedMove(actual, () => draws[actualDraws++], rules);
        const reference = expectedMove(expected, () => draws[expectedDraws++], rules);
        equal([move, actual, actualDraws], [reference, expected, expectedDraws],
            "guided proposals preserve candidate order, rejected moves, mutations, and RNG consumption");
    }
}
{
    const ids = Array.from({ length: 32 }, (_, i) => `Room${i}`);
    const expression = orderedToNpe(ids);
    let reads = 0;
    const counted = new Proxy(expression.slice(), { get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
    } });
    const rules = { connectPairs: [], polePrefs: new Map(ids.slice().reverse().map((id, i) => [id, i % 2 ? "last" : "first"])) };
    applyGuidedMove(counted, () => 0.65, rules);
    equal(reads <= expression.length + 3, true, "dense preferences use one expression scan and at most three swap reads");
    reads = 0;
    let draws = 0;
    equal(applyGuidedMove(counted, () => { draws++; return 0; }, { connectPairs: [], polePrefs: new Map() }), null,
        "no guide produces no move");
    equal([reads, draws], [0, 0], "no-guide proposals do not inspect the expression or consume helper draws");
}
console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
finishTest();
