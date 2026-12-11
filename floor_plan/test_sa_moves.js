const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { applyM4, buildLinearFallback, orderedToNpe, isValidNPE } = require("./sa_optimized.js");

let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
const operand = token => token !== "H" && token !== "V";

// The exhaustive pair list is a small mathematical oracle for the distribution,
// independent of the production row-rank calculation.
for (let size = 0; size <= 40; size++) {
    const ids = Array.from({ length: size }, (_, i) => i === 0 ? "H" : i === 1 ? "V" : `room${i}`);
    const expressions = [buildLinearFallback(ids.map(id => ({ id }))), orderedToNpe(ids)];
    for (const expression of expressions) {
        const slots = expression.flatMap((token, i) => operand(token) ? [i] : []);
        const pairs = [];
        for (let i = 0; i < slots.length; i++) {
            for (let j = i + 2; j < slots.length; j++) pairs.push([slots[i], slots[j]]);
        }
        if (!pairs.length) {
            const copy = [...expression];
            let draws = 0;
            equal(applyM4(copy, () => { draws++; return 0.5; }), null, "small expressions have no long-range pair");
            equal([copy, draws], [expression, 0], "a null move neither mutates nor draws randomness");
            continue;
        }
        for (let rank = 0; rank < pairs.length; rank++) {
            const copy = [...expression];
            let draws = 0;
            const move = applyM4(copy, () => { draws++; return (rank + 0.5) / pairs.length; });
            const [a, b] = pairs[rank];
            const expected = [...expression];
            [expected[a], expected[b]] = [expected[b], expected[a]];
            equal([move, copy, draws], [{ type: "M4", positions: [a, b] }, expected, 1],
                "every rank selects the exact pair and consumes one draw");
            equal(isValidNPE(copy), isValidNPE(expression), "operand swaps retain complete-tree validity");
        }
        for (const draw of [0, 1 - Number.EPSILON]) {
            const copy = [...expression];
            equal(applyM4(copy, () => draw).positions, pairs[draw === 0 ? 0 : pairs.length - 1],
                "both ends of the random interval select the expected pair");
        }
    }
}

for (const draw of [NaN, Infinity, -1, 1]) {
    const expression = ["A", "B", "V", "C", "H"];
    assert.throws(() => applyM4(expression, () => draw), /M4 random value/);
    passed++;
    equal(expression, ["A", "B", "V", "C", "H"], "invalid random values cannot start an unbounded row walk or mutate the input");
}

// A large input would require nearly fifty million temporary pair arrays under
// explicit enumeration. Its endpoint selection still has one draw and two writes.
const large = buildLinearFallback(Array.from({ length: 10000 }, (_, i) => ({ id: i })));
equal(applyM4(large, () => 1 - Number.EPSILON).positions,
    [2 * 9997 - 1, 2 * 9999 - 1], "large expressions retain the final lexicographic pair");
equal(isValidNPE(large), true, "the large operand swap preserves expression validity");

console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
