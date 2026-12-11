const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");

let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function near(actual, expected, label) {
    assert.ok(Math.abs(actual - expected) <= Math.abs(expected) * 1e-14, label);
    passed++;
}
function rect(id, x, y, w = 10, h = 10) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }

const bounds = { w: 30, h: 30 };
const diagonal = Math.sqrt(1800);
const anchor = rect("Extent", 20, 20);
const west = rect("A", 0, 10);
/** @param {{sideMin?: number}} [mod] */
function checkWall(rule, room = west, mod = { sideMin: 5 }, config = {}, scope = bounds) {
    const layout = [room, anchor], map = { A: { id: "A", ...mod, rules: [rule] }, Extent: { id: "Extent" } };
    const saved = JSON.stringify(rule);
    const cost = sa.calculateTopologicalPenalties(layout, map, scope, config);
    const item = sa.calculateRuleScores(layout, map, scope, config, cost, cost).rules[0];
    equal(item.penalty, cost, "hot and reported wall charges agree");
    equal(item.satisfied, sa.isRuleSatisfied(rule, room, {}, scope, config), "leaf and reported wall verdicts agree");
    equal(JSON.stringify(rule), saved, "direct scoring preserves caller directions");
    return { cost, satisfied: item.satisfied };
}
function avoid(dir) { return { type: "not_at", dir, required: true }; }

for (const dirs of ["north west", "west north", " \tnorth\nwest  ", ["north", "west", "west"]]) {
    const result = checkWall(avoid(dirs));
    near(result.cost, (5 / diagonal) * 50e6, "every spelling charges the west wall exactly once");
    equal(result.satisfied, false, "a flush west wall violates the conjunction");
}
for (const rule of [avoid("north edge"), avoid("edge north"), avoid("north\tedge"), avoid(["edge", "west", "edge"]), { type: "enclosed", required: true }]) {
    const result = checkWall(rule);
    near(result.cost, 25 / 1800 * 50e8, "edge in any position has the single quadratic enclosure charge");
    equal(result.satisfied, false, "the west edge is forbidden independently of direction order");
}
const inside = rect("A", 3, 2);
const combined = checkWall(avoid(["west", "north", "west"]), inside);
const north = checkWall(avoid("north"), inside), westOnly = checkWall(avoid("west"), inside);
equal(combined.cost, north.cost + westOnly.cost, "distinct cardinal shortfalls add and duplicate directions collapse");
equal([combined.satisfied, north.satisfied, westOnly.satisfied], [true, true, true], "clearance past the binary epsilon can still pay a buffer penalty");
near(checkWall(avoid("north"), inside, {}, { sideMin: 7 }).cost, (5 / diagonal) * 50e6, "a direct scope inherits the non-flexible global buffer");
equal(checkWall(avoid("west"), west, { sideMin: 0 }, { sideMin: 7 }), { cost: 0, satisfied: false }, "a local zero removes the buffer and keeps the binary requirement");
equal(checkWall(avoid("west"), west, {}, { sideMin: 0 }), { cost: 0, satisfied: false }, "an explicit zero global buffer is retained");
near(checkWall(avoid("north"), inside, {}, { sideMin: 7, sideMinFlexible: true }).cost, (48 / diagonal) * 50e6,
    "a flexible global side minimum leaves the ordinary wall buffer");
near(checkWall(avoid("north"), inside, { sideMin: 4 }, { sideMin: 7, sideMinFlexible: true }).cost, (2 / diagonal) * 50e6,
    "a local positive buffer applies under a flexible global minimum");
equal(checkWall(avoid("north"), rect("A", 3, 0.1)).satisfied, false, "binary clearance is strictly above the physical epsilon");

const corner = rect("A", 0, 0, 10, 5);
equal(checkWall({ type: "at", dir: "north west", required: true }, corner), { cost: 0, satisfied: true }, "horizontal rooms fit a north-first corner");
equal(checkWall({ type: "at", dir: " \tnorth west\n", required: true }, corner), { cost: 0, satisfied: true },
    "scalar whitespace cannot change the first-wall orientation term");
near(checkWall({ type: "at", dir: "west north", required: true }, corner).cost, 5 / diagonal * 50e6,
    "the first at direction retains the corner orientation preference");
const roundoff = rect("A", 0.2, 0, 0.1, 0.1);
equal(checkWall({ type: "at", dir: "east", required: true, weight: 1e200 }, roundoff, {}, {}, { w: 0.3, h: 1 }),
    { cost: 0, satisfied: true }, "a one-ulp outside edge never produces a negative hot cost");
const tinyOffset = rect("A", 0, 1e-20, 1, 1);
near(checkWall({ type: "at", dir: "north", required: true, weight: 1e308 }, tinyOffset, {}, {}, { w: 3, h: 4 }).cost,
    1e-20 / 5 * 1e308 * 50 * 1e6, "small positive clearance retains its finite price at a huge required weight");
near(checkWall(avoid("edge north"), west, { sideMin: 5e199 }, {}, { w: 3e200, h: 4e200 }).cost, .01 * 50e8,
    "quadratic edge penetration remains measurable on a canvas with an overflowing squared diagonal");
near(checkWall(avoid("edge"), rect("A", 0, 0, 1e-161, 1e-161), { sideMin: 1e-160 }, {}, { w: 3e-160, h: 4e-160 }).cost,
    .04 * 50e8, "subnormal squared dimensions preserve a finite normalized enclosure price");
near(checkWall({ type: "at", dir: "north", required: true, weight: 1e308 }, rect("A", 0, 1e-150), {}, {}, { w: 3e200, h: 4e200 }).cost,
    1e-150 * 1e308 / 5e200 * 50 * 1e6, "an underflowing bare distance ratio can still have a finite weighted price");
near(checkWall({ type: "enclosed", weight: 1e-20 }, rect("A", 0, 0), { sideMin: 1e12 }, {}, { w: 10, h: 10 }).cost,
    5e9, "a tiny positive advisory weight remains effective at the final full-strength endpoint");

const tree = { type: "H", left: { type: "leaf", id: "B" }, right: { type: "leaf", id: "A" } };
const moduleAt = (id, dir, extra = {}) => ({ id, curve: [{ w: 10, h: 10 }], rules: [{ type: "at", dir, required: true, ...extra }] });
const plain = { A: moduleAt("A", "north"), B: { id: "B", curve: [{ w: 10, h: 10 }] } };
equal(sa.checkBoundariesOnTree(tree, true, true, true, true, plain), false, "raw scalar north rejects the lower leaf");
equal(sa.evaluateCost(["B", "A", "H"], plain).valid, false, "public NPE evaluation honors a scalar unconditional boundary");
const grouped = { A: moduleAt("A", "north", { subjectAny: true, subjectGroupId: 0 }),
    B: moduleAt("B", ["north"], { subjectAny: true, subjectGroupId: 0 }) };
equal(sa.checkBoundariesOnTree(tree, true, true, true, true, grouped), true, "an alternative subject is not an independent mandatory pin");
equal(sa.evaluateCost(["B", "A", "H"], grouped).valid, true, "an NPE with a north witness stays eligible");
equal(sa.checkRequiredSatisfied([rect("B", 0, 0), rect("A", 0, 10)], grouped), [], "the actual north witness satisfies the group's predicate");
const failedLayout = [rect("C", 0, 0), rect("A", 0, 10), rect("B", 10, 10)];
equal(sa.checkRequiredSatisfied(failedLayout, { ...grouped, C: { id: "C" } }).length, 1, "a group with no boundary witness still fails once");
equal(sa.checkBoundariesOnTree(tree, true, true, true, true, { ...plain, A: moduleAt("A", "north", { subjectAny: true }) }),
    false, "an ungrouped direct rule keeps its unconditional boundary");

(async () => {
    const { parseDSL } = require("./parser.js");
    const parsed = parseDSL("canvas 100x100\nroom A area=10x10 side_min=1e12\nA enclosed weight=1e-20");
    equal(parsed.errors, [], "the tiny-weight enclosure counterexample is valid DSL");
    const result = await sa.wongLiuSimulatedAnnealing(parsed.modules, { ...parsed.config, disableWorkers: true });
    near(result.ruleScores.rules[0].penalty, 5e9, "public delivery reports the actual finite enclosure charge");
    const scalar = await sa.wongLiuSimulatedAnnealing([{ id: "A", w: 10, h: 10, sideMin: 5,
        rules: [{ type: "not_at", dir: "north\tedge", required: true }] }], { requiredMaxRetries: 0, disableWorkers: true });
    equal([scalar.unsatisfied.length, scalar.ruleScores.rules[0].satisfied], [1, false],
        "the public scalar API agrees with a parsed edge-direction rule");
    near(scalar.ruleScores.rules[0].penalty, 625e6, "public scalar whitespace preserves the enclosure charge");
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
})().catch(error => { console.error(error); process.exitCode = 1; });
