"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
function test(name, run) {
    try { run(); } catch (error) { throw new Error(name, { cause: error }); }
}
const { parseDSL } = require("./parser.js");
const { optimizeGrid, _internals: I } = require("./grid_optimizer.js");
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const observed = source.replace("const _internals = {",
    "const _internals = { projectedSeedRules, prepareGrowthGuidance, placeInsideSeeds, stripeFrontage,");
const privateModule = { exports: {} };
Function("module", observed)(privateModule);
const hooks = /** @type {any} */ (privateModule.exports)._internals;

const door = (target, cwl = 1, any = false) => ({ type: "connect", required: true, target, cwl, any });
const child = (id, rules) => ({ id, area: 1, rules: rules.map(rule => ({ ...rule, crossBoundary: true })) });
function plan(children, doors, otherRules = {}) {
    return { config: {}, modules: [
        { id: "wing", area: 100, rules: doors, inside: { config: {}, modules: children } },
        ...["left", "right", "filler"].map(id => ({ id, area: 100, rules: otherRules[id] ?? [] })),
    ] };
}
function prepared(parsed) {
    let rooms;
    const stop = new Error("observed first coarse board");
    assert.throws(() => optimizeGrid(parsed, { seed: 7, lookahead: 0, stageHook(stage, _attempt, state) {
        if (stage === "growth") { rooms = state.rooms; throw stop; }
    } }), error => error === stop);
    return rooms;
}
function paint(rows, rooms, cellW = 1, cellH = cellW) {
    const state = I.makeState(rows[0].length, rows.length, cellW, cellH, rooms.map(room => ({ ...room })));
    state.cells.set(rows.flat());
    const sizes = I.collectStats(state).sizes;
    state.rooms.forEach((room, i) => { room.quota = Math.max(1, sizes[i]); });
    return state;
}
function prices(state) {
    const breakdown = {};
    I.softCost(state, state.rooms.map(r => r.index), undefined, breakdown);
    return breakdown;
}
function nativeRows(state, active) {
    return I.deliveredRequirements(state, active, I.collectStats(state), true).ruleRows;
}

test("an unrelated child door leaves the parent's actual coarse door satisfied", () => {
    const parsed = parseDSL(["algo grid", "room wing area=100", "room left area=100", "room right area=100",
        "wing connect left cwl=1 required", "inside wing {", "room kid area=1", "kid connect right cwl=100 required", "}"].join("\n"));
    assert.deepEqual(parsed.errors, []);
    const before = JSON.stringify(parsed);
    let coarse;
    const result = optimizeGrid(parsed, { seed: 7, lookahead: 0, stageHook(stage, _attempt, state) {
        if (stage === "coarse-best") {
            const length = I.collectStats(state).regions().seamCm(0, 1);
            coarse = { narrowContact: length >= 1 && length < 100, failed: I.unsatisfiedRequired(state).length };
        }
    } });
    assert.deepEqual(coarse, { narrowContact: true, failed: 0 });
    assert.deepEqual(result.unsatisfied, ["wing / kid connect [right] cwl=100"]);
    assert.equal(result.requiredTotal, 2);
    assert.equal(JSON.stringify(parsed), before);
});

test("a compound construction rule prices, grows, seeds, and repairs each actual target", () => {
    for (const any of [true, false]) for (const targets of [["left", "right"], ["right", "left"]]) {
        const rooms = prepared(plan([child("kid", [door("right", 3)])], [door(targets, 1, any)]));
        const fits = paint([[1, 0, 2], [3, 0, 2], [3, 0, 2]], rooms);
        const rule = rooms[0].rules.find(r => r.required);
        assert.equal(I.unsatisfiedRequired(fits).length, 0);
        assert.equal(prices(fits)["cwl:wing"] ?? 0, 0);
        const seeds = hooks.projectedSeedRules(fits, {}, 0, 1);
        assert.ok(seeds.ownRule(rule) && seeds.incomingRule(rule, 1) && seeds.incomingRule(rule, 2));
        const growth = hooks.prepareGrowthGuidance(rooms[0], I.collectStats(fits));
        assert.deepEqual(growth[0], any ? null : { need: [], needExt: [] });
        const saved = fits.cells.slice();
        I.repair(fits, undefined, undefined, [0]);
        assert.deepEqual(fits.cells, saved);

        const short = paint([[1, 0, 2], [1, 0, 3], [1, 0, 3]], rooms);
        assert.equal(I.unsatisfiedRequired(short).length, any ? 0 : 1);
        assert.equal(prices(short)["cwl:wing"] ?? 0, any ? 0 : 8 / 3);
        assert.deepEqual(nativeRows(short, [0, 1, 2, 3]).map(row => row.ok), [true]);
        assert.deepEqual(hooks.prepareGrowthGuidance(rooms[0], I.collectStats(short))[0],
            any ? null : { need: [2], needExt: [] });
        if (!any) {
            assert.equal(hooks.projectedSeedRules(short, {}, 0, 1).incomingRule(rule, 2), false);
            const mirrored = hooks.prepareGrowthGuidance(rooms[2], I.collectStats(short));
            assert.deepEqual(mirrored[0], { need: [0], needExt: [] });
        }
    }
});

test("a strip preserves a compound parent's narrower native door", () => {
    const spec = plan([child("kid", [door("left", 3)])], [door(["left", "right"])]);
    spec.modules.push({ id: "back", area: 100, rules: [] });
    const rooms = prepared(spec);
    const board = () => paint([[3, 1, 0], [4, 1, 2]], rooms);
    const state = board();
    const scope = [0, 1, 2, 3, 4];
    assert.equal(I.unsatisfiedRequired(state).length, 1);
    assert.deepEqual(nativeRows(state, scope).map(row => row.ok), [true]);
    const before = state.cells.slice();
    const slide = I.trySlide(state, 3, "east", true, scope, undefined, () => true, { feasibilityOnly: true });
    assert.equal(slide, null);
    assert.deepEqual(state.cells, before);
    const control = board();
    control.rooms[0].rules = [];
    assert.notEqual(I.trySlide(control, 3, "east", true, scope, undefined, () => true, { feasibilityOnly: true }), null);
    const single = board();
    I.optimizeBoundary(single, scope, undefined, () => true, 1);
    assert.deepEqual(nativeRows(single, scope).map(row => row.ok), [true]);
});

test("a child door reserves the same pair on an incoming parent declaration", () => {
    const rooms = prepared(plan([child("kid", [door("right", 3)])], [], {
        right: [door(["wing", "left"], 1)],
    }));
    const short = paint([[0, 2, 1], [3, 2, 1], [3, 2, 1]], rooms);
    assert.equal(I.unsatisfiedRequired(short).length, 1);
    assert.deepEqual(nativeRows(short, [0, 1, 2, 3]).map(row => row.ok), [true]);
    const fits = paint([[0, 2, 1], [0, 2, 3], [0, 2, 3]], rooms);
    assert.deepEqual(I.unsatisfiedRequired(fits), []);
});

test("separate child doors fit different runs of one exterior", () => {
    const spec = plan([child("a", [door("left", 2)]), child("b", [door("left", 2)])], [door("left")]);
    const root = paint([[1, 1, 1, 1], [1, 0, 0, 1], [1, 0, 0, 1], [2, 2, 3, 3]], prepared(spec));
    assert.equal(I.collectStats(root).regions().seamCm(0, 1), 2);
    assert.deepEqual(I.unsatisfiedRequired(root), []);
    assert.equal(prices(root)["frontage:wing"], 0.1);
    const result = optimizeGrid(spec, { seed: 7, lookahead: 0, stageHook() {} });
    assert.ok(!result.error);
    const [a, b] = result.state.rooms[0].childIdxs;
    const divided = paint([[1, 1, 1, 1], [1, a, b, 1], [1, a, b, 1], [2, 2, 3, 3]], result.state.rooms);
    assert.deepEqual(nativeRows(divided, [1, 2, 3, a, b]).map(row => row.ok), [true, true, true]);
});

test("target choices reserve capacity once per child and permit distribution among exteriors", () => {
    const spec = plan([
        child("a", [door(["left", "right"], 2, true), door(["right", "left", "right"], 1, true)]),
        child("b", [door(["left", "right"], 2, true)]),
    ], [door(["left", "right"])]);
    const rows = [[1, 0, 0, 2], [1, 0, 0, 2], [3, 3, 3, 3]];
    const root = paint(rows, prepared(spec));
    assert.deepEqual(I.unsatisfiedRequired(root), []);
    assert.equal(prices(root)["frontage:wing"], 0.1);
    const result = optimizeGrid(spec, { seed: 7, lookahead: 0, stageHook() {} });
    const [a, b] = result.state.rooms[0].childIdxs;
    const divided = paint([[1, a, b, 2], [1, a, b, 2], [3, 3, 3, 3]], result.state.rooms);
    assert.deepEqual(nativeRows(divided, [1, 2, 3, a, b]).map(row => row.ok), [true, true, true, true]);
});

test("an exactly matched family keeps its normalized soft gradient", () => {
    const kids = [child("a", [door(["left", "right"], 2, true)]), child("b", [door(["right", "left"], 2, true)])];
    for (const [targets, expected] of [[["right", "left"], 2], [["wing", "left", "right"], 2],
        [["left", "right", "filler"], 0], [["left"], 0]]) {
        const state = paint([[1, 0, 0, 2], [1, 0, 0, 2], [3, 3, 3, 3]], prepared(plan(kids, [door(targets, 1, true)])));
        assert.deepEqual(I.unsatisfiedRequired(state), []);
        assert.equal(prices(state)["cwl:wing"] ?? 0, expected);
        assert.equal(prices(state)["frontage:wing"], 0.1);
    }
});

test("a family measures its own exterior and repeated child doors contribute only the peak", () => {
    const rooms = prepared(plan([
        child("a", [door(["left", "right"], 2), door("right", 3), door("right", 1)]),
        child("b", [door("right", 2)]),
    ], [door("left"), door("right")]));
    const state = paint([[1, 0, 2], [1, 0, 2], [1, 0, 3], [1, 0, 3]], rooms);
    state.rooms[1].isHub = true;
    const cost = prices(state);
    // Left needs 2 and has 4. Right needs 3+2 and has one two-unit slot.
    assert.ok(Math.abs(cost["frontage:wing"] - 0.15) <= 1e-14);
    assert.deepEqual(I.unsatisfiedRequired(state).map(rule => rule.targets), [[2]]);
    const longer = paint([[1, 0, 2], [1, 0, 2], [3, 0, 2], [3, 0, 2]], rooms);
    assert.deepEqual(I.unsatisfiedRequired(longer), []);
});

test("a non-hub exterior retains its physical frontage after subdivision", () => {
    const rooms = prepared(plan([child("kid", [door("right", 3)])], [door("right")]));
    const leaf = { ...rooms[2], id: "inner", parent: 2, index: 4, rules: [] };
    rooms[2] = { ...rooms[2], childIdxs: [4] };
    const state = paint([[1, 0, 4], [3, 0, 4]], [...rooms, leaf], 0.5, 1.5);
    assert.equal(I.straightFrontageRun(state, 0, new Set([2])), 3);
    assert.equal(prices(state)["frontage:wing"] ?? 0, 0);
    assert.deepEqual(I.unsatisfiedRequired(state), []);
});

test("only a distinct local binding can spare the exterior", () => {
    const root = rules => paint([[1, 0, 2], [3, 0, 2]], prepared(plan([
        child("kid", rules), child("left", []),
    ], [door("right")])));
    for (const targets of [["kid", "right"], ["wing", "unknown", "right", "kid"], ["right", "right"]]) {
        const self = root([door(targets, 3, true)]);
        assert.equal(I.unsatisfiedRequired(self).length, 1);
        assert.ok(prices(self)["frontage:wing"] > 0);
    }
    const local = root([door(["kid", "left", "right"], 3, true)]);
    assert.deepEqual(I.unsatisfiedRequired(local), []);
    assert.equal(prices(local)["frontage:wing"], undefined);
    const all = root([door(["left", "right"], 3)]);
    assert.equal(I.unsatisfiedRequired(all).length, 1);
    const ignored = root([{ ...door("right", 9), subjectAny: true }]);
    assert.deepEqual(I.unsatisfiedRequired(ignored), []);
    assert.equal(prices(ignored)["frontage:wing"], undefined);

    const scoped = plan([child("kid", [{ type: "connect", required: true, target: "right" }])], [door("right")]);
    scoped.config = { cwl: 9 };
    const inherited = paint([[1, 0, 2, 3]], prepared(scoped));
    assert.deepEqual(I.unsatisfiedRequired(inherited), []);
    assert.equal(prices(inherited)["frontage:wing"], undefined, "the compiled child uses its own scope default");
});

test("inside seed and stripe preparation use the same local alternatives", () => {
    const mask = new Set([7, 6, 5, 4, 3, 2, 1]);
    const exterior = { out: new Set([0]) };
    for (const [targets, expected] of [["out", 3], [["kid", "out"], 3], [["sibling", "out"], 7]]) {
        const kids = [child("kid", [door(targets, 1, true)]), child("sibling", [])];
        const rooms = I.compileRooms(kids, {}, [], { inside: true });
        const state = paint([[1, -1, -1, -1, -1, -1, -1, -1]], rooms);
        assert.equal(hooks.placeInsideSeeds(state, [0, 1], mask, exterior, () => 0)[0], expected);
        assert.equal(Boolean(hooks.stripeFrontage(state, [0, 1], mask, exterior)), expected === 3);
    }
});

test("a self alternative supplies no incoming circulation edge", () => {
    const parse = lines => parseDSL(["algo grid", ...["a", "b", "c", "d"].map(id => `room ${id} area=100`), ...lines].join("\n"));
    for (const outgoing of ["a connect b required", "a connect any [a,b] required"]) {
        const base = [outgoing, "b connect a required", "c connect a required"];
        const [room] = prepared(parse(base));
        assert.equal(Boolean(room.isHub), false);
        assert.equal(room.rect, true);
        const [hub] = prepared(parse([...base, "d connect a required"]));
        assert.equal(hub.isHub, true);
        assert.equal(hub.rect, false);
    }
});

test("a genuine local alternative defers its live width to native child compilation", () => {
    const parsed = parseDSL(["algo grid", "room wing area=100", "room hall area=100", "inside wing {",
        "room kid area=8", "room sibling area=8", "kid connect any [sibling,hall] cwl=1 required", "}"].join("\n"));
    assert.deepEqual(parsed.errors, []);
    const rule = parsed.modules[0].inside.modules[0].rules[0];
    let reads = 0;
    Object.defineProperty(rule, "cwl", { enumerable: true, get() {
        assert.equal(this, rule);
        return ++reads === 1 ? 1 : 100000;
    } });
    let observedGrowth = false;
    const result = optimizeGrid(parsed, { seed: 3, lookahead: 0, stageHook(stage) {
        if (!observedGrowth && stage === "growth") {
            assert.equal(reads, 0, "an optional exterior consumes no construction width");
            observedGrowth = true;
        }
    } });
    assert.equal(result.error, undefined);
    assert.equal(observedGrowth, true);
    assert.equal(reads, 1);
    assert.equal(result.state.rooms.find(room => room.id === "kid").rules[0].cwl, 1);
    assert.deepEqual(result.unsatisfied, []);
    assert.equal(result.requiredTotal, 1);
});

test("one frontage target observation supplies its normalization and binding", () => {
    const kid = child("kid", [door(["sibling", "right"], 1, true)]);
    const spec = plan([kid, child("sibling", [])], []);
    const rule = kid.rules[0];
    let reads = 0;
    Object.defineProperty(rule, "target", { enumerable: true, get() {
        assert.equal(++reads, 1, "normalization retains its first declared target value");
        return ["sibling", "right"];
    } });
    const rooms = prepared(spec);
    assert.equal(reads, 1);
    assert.equal(rooms[0].frontageGuides, undefined);
});

test("ordinary room diagnostics have no child-frontage shortfall", () => {
    const rooms = I.compileRooms([{ id: "A", area: 1 }, { id: "B", area: 1 }], {}, []);
    const state = paint([[0, 1]], rooms);
    assert.equal(I.frontageShortfall(state, 0), 0);
    assert.equal(I.frontageShortfall(state, 0, rooms[0].frontageGuides?.[0]), 0);
    assert.equal(I.frontageShortfall(state, 0, { targets: new Set([1]), cwl: 3, need: 6 }), 0);
});

test("one child quantifier observation precedes its target binding", () => {
    const kid = child("kid", [door(["kid", "sibling", "right"], 1000, true)]);
    const spec = plan([kid, child("sibling", [])], [door("left"), door("right")]);
    const rule = kid.rules[0];
    const order = [];
    let reads = 0;
    Object.defineProperty(rule, "any", { enumerable: true, get() {
        assert.equal(this, rule);
        order.push("any");
        return ++reads % 2 === 1;
    } });
    Object.defineProperty(rule, "target", { enumerable: true, get() {
        assert.equal(this, rule);
        order.push("target");
        return ["kid", "sibling", "right"];
    } });
    const rooms = prepared(spec);
    assert.deepEqual(order, ["any", "target"]);
    assert.equal(reads, 1);
    assert.equal(rooms[0].frontageGuides, undefined);
    assert.deepEqual(rooms[0].rules.filter(rule => rule.required).map(rule => rule.cwl), [1, 1]);
});

console.log("Grid parent frontage, target choices, distinct circulation edges, and live inputs passed.");
finishTest();
