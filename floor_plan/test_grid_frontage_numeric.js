"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, _internals: I } = require("./grid_optimizer.js");
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const privateModule = { exports: {} };
Function("module", source.replace("const _internals = {",
    "const _internals = { prepareParentFrontage,"))(privateModule);
const hooks = /** @type {any} */ (privateModule.exports)._internals;
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
function near(actual, expected, message) {
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= Math.abs(expected) * 2e-15, message);
    passed++;
}
const connect = (target, cwl = 1, any = false) => ({ type: "connect", required: true, target, cwl, any });
/** @param {string} id @param {number} width @param {string | string[]} [target] @param {boolean} [any] */
const child = (id, width, target = "H", any = false) => ({ id, area: 1,
    rules: [{ ...connect(target, width, any), crossBoundary: true }] });
function compile(widths, parentWidth = 1) {
    const rooms = I.compileRooms([
        { id: "P", area: 10, shape: "free", rules: [connect("H", parentWidth)],
            inside: { config: {}, modules: widths.map((width, i) => child("c" + i, width)) } },
        { id: "H", area: 10, shape: "free", rules: [] },
    ], { ratioMax: 0 }, []);
    hooks.prepareParentFrontage(rooms);
    rooms.forEach(room => { room.quota = 1; });
    return rooms;
}
function price(rooms, cellW = 1, cellH = 1) {
    const state = I.makeState(2, 1, cellW, cellH, rooms);
    state.cells.set([0, 1]);
    const breakdown = {};
    const cost = I.softCost(state, [0, 1], undefined, breakdown);
    equal(cost, Object.values(breakdown).reduce((sum, value) => sum + value, 0), "reported terms use the actual objective");
    return { state, cost, breakdown };
}

// Every requested width is finite. Their sum exceeds binary64, while the
// weighted demand, reach and whole objective remain representable.
for (const widths of [[1e308, 1e308], [1e308, 1e308, 1e308], [Number.MAX_VALUE, Number.MAX_VALUE]]) {
    const rooms = compile(widths), { cost, breakdown } = price(rooms);
    const need = widths.reduce((sum, width) => sum + width / 2 ** 1023, 0);
    near(breakdown["frontage:P"], (need * 0.05) * 2 ** 1023, "finite weighted demand survives its overflowing unweighted sum");
    near(breakdown["frontage_reach:P"], Math.min(...widths) * 0.4, "each individual finite reach retains its weight");
    equal(breakdown["cwl:P"], 4, "a bounded normalized shortage cannot become Infinity / Infinity");
    equal(Number.isFinite(cost), true, "the complete finite objective remains eligible for ordinary comparison");
    equal(JSON.parse(JSON.stringify(rooms))[0].id, "P", "exceptional guide data remains JSON-serializable");
}

for (const widths of [[0.5, 1.5], [Number.MIN_VALUE, 2], [3 * Number.MIN_VALUE, 2], [1e-310, 2]]) {
    const { breakdown } = price(compile(widths));
    equal(breakdown["frontage:P"], 0.05, "one full physical unit survives an overflowing slot quotient");
}

// The ordinary rounded quotients are 3 and 7, but their products overflow.
// Independent integer-unit references retain only 2 and 6 whole slots.
for (const [width, covered] of [
    [5.992310449541053e307, 1.1984620899082105e308],
    [2.5681330498033083e307, 1.540879829881985e308],
]) {
    const rooms = compile([width, Number.MAX_VALUE]);
    const { breakdown } = price(rooms, 1, Number.MAX_VALUE);
    const expected = ((Number.MAX_VALUE / 2 ** 1023 + width / 2 ** 1023 - covered / 2 ** 1023) * 0.05) * 2 ** 1023;
    near(breakdown["frontage:P"], expected, "the weighted deficit retains only the actually available whole slots");
}

// Inherited direct compiled APIs may express an impossible infinite width.
// It stays physically impossible, with an ordinary bounded soft fraction.
{
    const rooms = I.compileRooms([
        { id: "P", area: 1, rules: [connect("H", Infinity)] },
        { id: "H", area: 1, rules: [] },
    ], {}, []);
    rooms.forEach(room => { room.quota = 1; });
    const { state, cost, breakdown } = price(rooms);
    equal(breakdown["cwl:P"], 4, "the normalized infinite-width miss has its limiting finite charge");
    equal(Number.isFinite(cost), true, "an impossible door does not poison unrelated advisory terms with NaN");
    equal(I.unsatisfiedRequired(state).length, 1, "the native hard failure remains visible");
}

// Two overflowing guide sums can still have different magnitudes. The same
// physical seam receives the larger incoming or matched-family preference.
{
    const rooms = I.compileRooms([
        { id: "P", area: 10, rules: [connect("H")], inside: { config: {}, modules: [child("a", 1e308), child("b", 1e308)] } },
        { id: "H", area: 10, rules: [], inside: { config: {}, modules: [0, 1, 2].map(i => child("h" + i, 1e308, "P")) } },
    ], {}, []);
    hooks.prepareParentFrontage(rooms);
    equal(rooms[0].rules[0].frontageByTarget.get(1), rooms[1].frontageGuides[0], "the larger incoming sum wins even when both ordinary sums overflow");
}
for (const choiceWidth of [1e308, Infinity]) {
    const kids = [child("a", 1e308), child("b", 1e308),
        ...[0, 1, 2].map(i => child("choice" + i, choiceWidth, ["H", "Q"], true))];
    const rooms = I.compileRooms([
        { id: "P", area: 10, rules: [connect(["H", "Q"], 1, true)], inside: { config: {}, modules: kids } },
        { id: "H", area: 10, rules: [] }, { id: "Q", area: 10, rules: [] },
    ], {}, []);
    hooks.prepareParentFrontage(rooms);
    const family = rooms[0].frontageGuides.find(guide => guide.targets.size === 2);
    equal(rooms[0].rules[0].frontageByTarget.get(1), family, "the larger matched alternative family survives an overflowing singleton sum");
    equal(rooms[0].rules[0].frontageByTarget.get(2), family, "both actual alternatives use the same selected family");
}

// The public reach diagnostic is unweighted. Its scorer can apply a weight
// before the final overflow, and finite cancellation preserves a finite miss.
{
    const rooms = compile([1.5e308, 1.5e308]);
    const state = I.makeState(2, 2, 1, 4e307, rooms);
    state.cells.set([0, 1, 0, 1]);
    rooms.forEach(room => { room.quota = 2; });
    const breakdown = {};
    const cost = I.softCost(state, [0, 1], undefined, breakdown);
    equal(Number.isFinite(cost), true, "finite physical bounds and large widths retain a finite complete price");
    near(I.frontageShortfall(state, 0, rooms[0].frontageGuides[0]), 1.1e308,
        "a cancelling overflow on one axis can beat the other finite axis");
    near(breakdown["frontage_reach:P"], 4.4e307, "the weighted reach matches its finite physical deficit");
}

// Real construction, required reporting and final publication consume the
// same prepared guides; no private numeric fixture may change their verdicts.
{
    const parsed = { config: {}, modules: [
        { id: "P", area: 100, rules: [connect("H")], inside: { config: {}, modules: [child("A", 1e308), child("B", 1e308)] } },
        { id: "H", area: 100, rules: [] },
        { id: "F", area: 100, rules: [] }, { id: "G", area: 100, rules: [] },
    ] };
    const result = optimizeGrid(parsed, { seed: 1, lookahead: 0, stageHook() {} });
    equal(result.error, undefined, "the public solve retains a complete best effort for infeasible child doors");
    equal(result.unsatisfied.length, 2, "both actually impossible child connections are reported");
    equal(Number.isFinite(I.softCost(result.state, result.activeIdxs, undefined, undefined, true)), true,
        "the delivered public board has a finite normalized price");
}
// Original finite widths, not their already rounded aggregate, determine an
// exceptional near-cancelling deficit. References use Python Fraction values.
{
    const rooms = compile([Number.MAX_VALUE, 2 ** 970]);
    const { state, cost, breakdown } = price(rooms, 1, Number.MAX_VALUE);
    equal(breakdown["frontage:P"], 4.9896007738368e290, "half an overflowing ulp keeps its exact weighted deficit");
    equal(breakdown["cwl:P"], 2.220446049250313e-16, "normalized demand uses the same original operands");
    equal(I.softCost(structuredClone(state), [0, 1]), cost, "exceptional quantities survive an ordinary structured clone");
}
{
    const rooms = compile([10, Number.MIN_VALUE]);
    rooms[0].rules[0].weight = 5;
    const { breakdown } = price(rooms, 1, 10);
    equal(breakdown["cwl:P"], 2 * Number.MIN_VALUE, "the complete weighted fraction survives a subnormal intermediate ratio");
}
{
    const base = 2 ** 53;
    const rooms = compile([base, 1.5, 1.5, 1.5, 1.5, 1.5], base + 8);
    equal(rooms[0].rules[0].frontageByTarget, undefined, "an upward-rounded child sum cannot lower the larger authored width");
    equal(price(rooms, 1, base + 6).breakdown["cwl:P"], 8.881784197001244e-16,
        "the authored native width retains its normalized charge");
}
{
    const rooms = I.compileRooms([
        { id: "P", area: 10, rules: [connect("H")], inside: { config: {}, modules: [
            child("a", Number.MAX_VALUE), child("b", 2 ** 970),
        ] } },
        { id: "H", area: 10, rules: [], inside: { config: {}, modules: [
            child("c", Number.MAX_VALUE, "P"), child("d", 2 ** 970, "P"), child("e", 1, "P"),
        ] } },
    ], {}, []);
    hooks.prepareParentFrontage(rooms);
    equal(rooms[0].rules[0].frontageByTarget.get(1), rooms[1].frontageGuides[0],
        "original width contributions resolve an overflowing aggregate tie");
}

for (const [count, offset, expected] of [[12, 44, 2.8000000000000003], [100, 132, 11.600000000000001]]) {
    const base = 2 ** 53;
    const rooms = compile([base, ...new Array(count).fill(1)]);
    equal(rooms[0].frontageGuides[0].needError, count, "the guide retains its accumulated rounding bias");
    const { breakdown } = price(rooms, 1, base - offset);
    equal(breakdown["frontage:P"], expected, "a correct positive sign cannot conceal a materially wrong deficit magnitude");
    near(breakdown["cwl:P"], ((count + offset) / (base + count)) * 4,
        "normalization uses the unbiased original aggregate");
}
// Every intermediate sum below is exact, although the final whole-slot count
// is unrepresentable. Its remainder still produces a subnormal finite price.
{
    const quantum = 2 ** -1020, widths = [3 * quantum, 5 * quantum];
    let total = 8 * quantum;
    for (let i = 0; i < 20; i++) {
        const width = total * (2 ** 52 - 1);
        widths.push(width);
        total += width;
    }
    const rooms = compile(widths);
    equal(rooms[0].frontageGuides[0].needUnits, undefined, "exact additions need no exceptional sum metadata");
    equal(price(rooms, 1, total).breakdown["frontage:P"], 8.900295434028804e-309,
        "an overflowing count retains a tiny nonzero remainder before weighting");
}
{
    const rooms = compile([0.1, 0.15, 1e15]);
    equal(price(rooms, 1, 1e15 + 0.25).breakdown["frontage:P"], 0.004724442438437108,
        "a finite unsafe integer count also retains its exact remainder");
    equal(price(compile([1, 0.1])).breakdown["frontage:P"], 0.0050000000000000044,
        "ordinary safe slot counts and non-cancelling arithmetic retain their existing price");
}
for (const widths of [[Infinity, Number.MIN_VALUE], [Number.MIN_VALUE, Infinity], [Number.MAX_VALUE, Number.MIN_VALUE, Infinity]]) {
    const { cost, breakdown } = price(compile(widths));
    equal(breakdown["frontage:P"], Infinity, "a genuine infinite demand stays impossible despite an overflowing count");
    equal(cost, Infinity, "an impossible aggregate cannot disappear as an omitted NaN term");
    equal(breakdown["cwl:P"], 4, "its normalized scalar width miss remains bounded");
}
{
    const rooms = I.compileRooms([
        { id: "P", area: 1, rules: [{ ...connect("H", 2), weight: Number.MIN_VALUE }] },
        { id: "H", area: 1, rules: [] },
    ], {}, []);
    rooms.forEach(room => { room.quota = 1; });
    equal(price(rooms).breakdown["cwl:P"], 2 * Number.MIN_VALUE,
        "a direct authored width keeps all factors of its subnormal weighted price");
}
{
    const rooms = compile([1, 1, 1]);
    const state = I.makeState(2, 3, 2 ** 65, 2 ** 65, rooms);
    state.cells.set([0, 1, 0, 1, 0, -1]);
    equal(I.frontageShortfall(state, 0, rooms[0].frontageGuides[0]), 2049,
        "cancellation preserves the original one-third top share before its complement is rounded");
    rooms[0].extKidTopShare = 0.4;
    const guide = { targets: new Set([1]), cwl: 2.5877608974438753e-308, need: 1 };
    state.cellW = state.cellH = 3.026100447569794e-308;
    equal(I.frontageShortfall(state, 0, guide, { vRun: 1, hRun: 1 }, { x0: 0, x1: 3, y0: 0, y1: 2 }, 0.4),
        2.0034565021998843e-308, "a subnormal final reach receives one complete weighted rounding");
}

// Real construction must retain a one-centimeter or tiny requested excess
// next to a large physical run. Stop after observing the actual first board.
for (const [firstWidth, secondWidth, kind, expected] of [
    [1, 1, "reach", 0.4],
    [46291004988627575000, 1, "demand", 0.05],
    [46291004988627575000, 1e-300, "demand", 5.935528151322667e-302],
]) {
    const parsed = parseDSL(["algo grid", "room wing area=1e40", "room hall area=1e40", "room third area=1e40",
        "wing connect hall cwl=1 required", "inside wing {", "room a area=1", "room b area=1",
        `a connect hall cwl=${firstWidth} required`, `b connect hall cwl=${secondWidth} required`, "}"].join("\n"));
    equal(parsed.errors, [], "the finite-range production fixture parses");
    const stop = new Error("captured actual physical candidate");
    let captured = false;
    assert.throws(() => optimizeGrid(parsed, { seed: 2, lookahead: 0, stageHook(stage, attempt, state, active) {
        if (attempt !== 0 || !["growth", "repair", "rectify", "coarse-best"].includes(stage)) return;
        const guide = state.rooms[0].frontageGuides[0], axes = {};
        const box = I.roomExtent(state, 0);
        const run = I.straightFrontageRun(state, 0, guide.targets, axes, box);
        if (kind === "reach" ? Math.min(0.5 * (box.y1 - box.y0 + 1) - axes.vRun,
            0.5 * (box.x1 - box.x0 + 1) - axes.hRun) !== 0 : run !== firstWidth) return;
        const breakdown = {};
        I.softCost(state, active ?? state.rooms.map(room => room.index), undefined, breakdown);
        equal(breakdown[kind === "reach" ? "frontage_reach:wing" : "frontage:wing"], expected,
            "the original finite inputs determine the actual observed production price");
        captured = true;
        throw stop;
    } }), error => error === stop);
    equal(captured, true, "the assertion observes an actual construction stage");
}
console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
