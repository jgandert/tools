"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { _internals: I } = require("./grid_optimizer.js");

const pair = [0, 1];
const allow = () => true;
const narrow = [0, 1, 1, 0, 1, 1];
const wide = [0, 0, 1, 0, 0, 1];

function board(cells = narrow, pitchY = 1) {
    const rooms = I.compileRooms([
        { id: "A", area: 1, shape: "rect", ratioMax: 1 },
        { id: "B", area: 1, shape: "rect" },
    ], {}, []);
    rooms[0].quota = 4;
    rooms[1].quota = 2;
    const state = I.makeState(3, 2, 1, pitchY, rooms);
    state.cells.set(cells);
    return state;
}

function feasible(state) {
    return { feasibilityOnly: true, initialStats: I.collectStats(state), initialSatisfaction: new Map() };
}

// Each intermediate single-cell paint rags both rectangles. The complete
// strip preserves both shapes and must still reach the numeric comparison.
for (const pitchY of [1, 1.5e307, 3e307]) {
    const state = board(narrow, pitchY);
    const costBefore = I.softCost(state, pair);
    const target = I.softCost(board(wide, pitchY), pair);
    assert.equal(Number.isFinite(costBefore), pitchY === 1);
    const trial = board(narrow, pitchY);
    trial.cells[1] = 0;
    assert.ok(!I.isRectangle(trial, 0) && !I.isRectangle(trial, 1));
    const next = I.trySlide(state, 0, "east", true, pair, undefined, allow, { costBefore });
    if (pitchY === 3e307) {
        assert.equal(target, Infinity);
        assert.equal(next, null, "an infinite tie rolls back the full strip");
        assert.deepEqual(Array.from(state.cells), narrow);
        assert.equal(I.optimizeBoundary(state, pair, undefined, allow, 1), Infinity);
        assert.deepEqual(Array.from(state.cells), narrow);
    } else {
        assert.ok(target > 0 && target < costBefore);
        assert.equal(next, target, "return the measured improvement, including when starting at infinity");
        assert.deepEqual(Array.from(state.cells), wide);
    }
}

// The reverse strip worsens the real objective. Only an explicit feasibility
// request may commit it for a caller to rank by its own criteria.
const reversed = board(wide);
const originalCost = I.softCost(reversed, pair);
assert.equal(I.trySlide(reversed, 0, "east", false, pair, undefined, allow, { costBefore: originalCost }), null);
assert.deepEqual(Array.from(reversed.cells), wide);
assert.equal(I.trySlide(reversed, 0, "east", false, pair, undefined, allow, feasible(reversed)), 0);
assert.deepEqual(Array.from(reversed.cells), narrow);
assert.ok(I.softCost(reversed, pair) > originalCost);

for (const options of [() => ({ costBefore: Infinity }), feasible]) {
    for (const grow of [true, false]) {
        const cells = grow ? narrow : wide;
        for (const scope of [[0], [1]]) {
            const state = board(cells);
            assert.equal(I.trySlide(state, 0, "east", grow, scope, undefined, allow, options(state)), null);
            assert.deepEqual(Array.from(state.cells), cells, "both occupied owners must belong to the supplied scope");
        }
        const veto = board(cells);
        assert.equal(I.trySlide(veto, 0, "east", grow, pair, undefined, () => false, options(veto)), null);
        assert.deepEqual(Array.from(veto.cells), cells);
    }

    const modules = [{ id: "A", shape: "rect" }, { id: "B" }, { id: "C" }];
    const rooms = I.compileRooms(modules, {}, []);
    for (const room of rooms) room.quota = 2;
    const mixed = I.makeState(3, 2, 1, 1, rooms);
    mixed.cells.set([0, 1, 1, 0, 2, 2]);
    const before = mixed.cells.slice();
    assert.equal(I.trySlide(mixed, 0, "east", true, pair, undefined, allow, options(mixed)), null);
    assert.deepEqual(mixed.cells, before, "a late out-of-scope donor restores earlier in-scope transfers");

    const ragged = I.makeState(4, 3, 1, 1, rooms);
    ragged.cells.set([0, 0, 1, 1, 0, 2, 2, 1, 0, 0, 1, 1]);
    const edge = ragged.cells.slice();
    assert.equal(I.trySlide(ragged, 0, "east", false, pair, undefined, allow, options(ragged)), null);
    assert.deepEqual(ragged.cells, edge, "a shrink only gives away the focal room's own cells");

    const protectedRooms = I.compileRooms([modules[0], modules[1], {
        id: "C", rules: [{ type: "connect", target: "B", required: true }],
    }], {}, []);
    for (const room of protectedRooms) room.quota = 2;
    const protectedState = I.makeState(3, 2, 1, 1, protectedRooms);
    protectedState.cells.set([0, 1, 2, -1, 1, -1]);
    const protectedPaint = protectedState.cells.slice();
    const scope = [0, 1, 2];
    assert.equal(I.deliveredRequiredViolationCount(protectedState, scope), 0);
    assert.equal(I.trySlide(protectedState, 0, "east", true, scope, undefined, allow, options(protectedState)), null);
    assert.deepEqual(protectedState.cells, protectedPaint, "an initially satisfied third-party door survives the slide");
}

const room = (id, area, rules = []) => ({ id, area, shape: "rect", rules });
const door = (target, cwl = 1) => ({ type: "connect", target, cwl, required: true });
const far = { type: "far", target: "A", required: true };
const freeSwap = [room("A", 2), room("B", 2, [far]), room("C", 1, [door("A")]), room("D", 1)];
const doorSwap = [room("A", 2, [door("C")]), room("B", 1), room("C", 1, [door("B")]), room("D", 1), room("E", 1)];

function ruleBoard(modules, cells, widen) {
    const rooms = I.compileRooms(modules, {}, []);
    for (const entry of rooms) entry.quota = entry.area;
    if (widen) {
        const [index, width] = widen;
        const rule = rooms[index].rules.find(request => request.required);
        rule.origCwl = rule.cwl;
        rule.cwl = width;
    }
    const state = I.makeState(3, cells.length / 3, 1, 1, rooms);
    state.cells.set(cells);
    return state;
}

for (const fixture of [
    { modules: [room("A", 2), room("B", 1, [far])], cells: [0, -1, 1], accept: false },
    { modules: freeSwap, cells: [0, -1, 1, 3, 2, 1], accept: false },
    { modules: [room("A", 2, [{ ...door("outside"), crossBoundary: true }]), room("B", 1)],
        cells: [0, -1, 1], exterior: { outside: new Set([1]) }, accept: false },
    { modules: doorSwap, cells: [0, 1, 2, 3, 1, 4], widen: [2, 3], accept: false },
    { modules: [room("A", 2), room("B", 1), room("C", 1, [door("B", 2)]), room("D", 1), room("E", 1)],
        cells: [0, 1, 2, 3, 1, 4], widen: [2, 3], accept: true },
    { modules: [room("A", 2), room("B", 1), room("C", 2, [door("B")]), room("D", 1)],
        cells: [0, 1, 2, 3, 1, 2], widen: [2, 2], accept: false },
    { modules: [room("A", 4, [door("B", 2)]), room("B", 2)], cells: narrow, widen: [0, 3], accept: true },
]) {
    for (const mode of ["scored", "feasible", "boundary"]) {
        const state = ruleBoard(fixture.modules, fixture.cells, fixture.widen);
        const active = state.rooms.map(entry => entry.index);
        const ext = fixture.exterior;
        const verdicts = () => I.deliveredRequirements(state, active, I.collectStats(state), true, ext, new Set([-1]))
            .ruleRows.map(row => row.ok);
        const before = verdicts();
        const costBefore = I.softCost(state, active, ext);
        if (mode === "boundary") {
            const score = I.optimizeBoundary(state, active, ext, allow, 1);
            assert.equal(score, I.softCost(state, active, ext));
        } else {
            const settings = mode === "scored" ? { costBefore } : feasible(state);
            const result = I.trySlide(state, 0, "east", true, active, ext, allow, settings);
            assert.equal(result !== null, fixture.accept);
            if (!fixture.accept) assert.deepEqual(Array.from(state.cells), fixture.cells);
            if (fixture.accept && mode === "scored") assert.equal(result, I.softCost(state, active, ext));
        }
        const after = verdicts();
        assert.ok(before.every((was, i) => !was || after[i]), "every formerly true native rule retains its own verdict");
    }
}

// An explicit diagnostic subset can omit a rule. The growth caller selects
// its free-cell policy separately from a complete refinement move.
const partial = ruleBoard([room("A", 2), room("B", 1, [far])], [0, -1, 1]);
assert.equal(I.trySlide(partial, 0, "east", true, pair, undefined, allow, { feasibilityOnly: true, rules: [] }), 0);
partial.cells[1] = -1;
assert.ok(I.claimCell(partial, 1, 0));

console.log("Grid slides passed scored and feasibility-only moves, atomic scope, rectangle and native rule checks");
finishTest();
