"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { _internals: I, gridResultToLayout } = require("./grid_optimizer.js");
const privateModule = { exports: {} };
Function("module", "exports", fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8")
    .replace("const _internals = {", "const _internals = { ruleSatisfied,"))(privateModule, privateModule.exports);
const { ruleSatisfied } = /** @type {any} */ (privateModule.exports)._internals;

const door = (target, cwl = 0, any = false, required = false, crossBoundary = false) =>
    ({ type: "connect", target, cwl, any, required, crossBoundary });
function board(rows, modules, config = {}, cellW = 1, cellH = cellW) {
    const rooms = I.compileRooms(modules, config, []);
    const state = I.makeState(rows[0].length, rows.length, cellW, cellH, rooms);
    state.cells.set(rows.flat());
    const stats = I.collectStats(state);
    for (const room of rooms) room.quota = Math.max(1, stats.sizes[room.index]);
    return state;
}
const plan = (...names) => names.map(id => ({ id, area: 1, shape: "free", rules: [] }));
function score(state, active = state.rooms.filter(room => state.cells.includes(room.index)).map(room => room.index), ext = undefined) {
    const breakdown = {};
    const total = I.softCost(state, active, ext, breakdown, true);
    assert.ok(Number.isFinite(total));
    const sum = Object.values(breakdown).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(total - sum) <= 1e-10 * Math.max(1, Math.abs(total)), "diagnostics account for every charged term");
    return { total, breakdown };
}
const charge = (scored, name) => scored.breakdown[name] ?? 0;

// ANY prices one complete viable witness, independent of operand order.
for (const required of [false, true]) {
    for (const targets of [["narrow", "wide"], ["wide", "narrow"], ["A", "narrow", "wide"]]) {
        const modules = plan("A", "narrow", "wide", "spare");
        modules[0].rules = [door(targets, 2, true, required)];
        const state = board([[1, 0, 2], [3, 0, 2]], modules);
        assert.ok(ruleSatisfied(state.rooms[0].rules[0], I.collectStats(state)));
        assert.equal(charge(score(state), "cwl:A"), 0);
    }
    for (const targets of [["far", "touching"], ["touching", "far"]]) {
        const modules = plan("A", "far", "touching");
        modules[0].rules = [door(targets, 2, true, required)];
        const state = board([[0, 2, 1], [0, 2, 1]], modules);
        assert.equal(charge(score(state), "connect:A"), 0);
    }
}
{
    const samples = [];
    for (const targets of [["far", "short"], ["short", "far"]]) {
        const modules = plan("A", "short", "filler", "far");
        modules[0].rules = [door(targets, 2, true, true)];
        const state = board([[0, 1, 2, 3]], modules);
        const costs = score(state);
        assert.equal(charge(costs, "cwl:A"), 2, "unpriced required disconnection must not erase the existing contact gradient");
        assert.equal(charge(costs, "connect:A"), 0);
        samples.push(costs);
    }
    assert.deepEqual(samples[0], samples[1]);
}

// Universal averaging and per-target connection additions retain their
// existing objective, including a wrapped edge sum as soft guidance only.
{
    const modules = plan("A", "B", "C", "filler");
    modules[0].rules = [{ type: "close", target: ["B", "C"], any: false }, door(["B", "C"], 2)];
    const state = board([[0, 1, 3, 2]], modules), costs = score(state);
    const diag = Math.hypot(4, 1);
    assert.equal(charge(costs, "close:A"), ((1 / diag + 3 / diag) / 2) * 2);
    assert.equal(charge(costs, "connect:A"), (3 / diag) * 2);
    assert.equal(charge(costs, "cwl:A"), 2);
    const elbow = board([[0, 1], [1, 1]], [
        { id: "A", area: 1, shape: "free", rules: [door("B", 2, false, true)] },
        { id: "B", area: 3, shape: "free", rules: [] },
    ]);
    assert.equal(charge(score(elbow), "cwl:A"), 0);
    assert.equal(ruleSatisfied(elbow.rooms[0].rules[0], I.collectStats(elbow)), false,
        "summed soft frontage is not the native straight-door predicate");
}

for (const kind of ["close", "far"]) {
    const values = [];
    for (const targets of [["target"], ["A", "target"], ["target", "A"]]) {
        const modules = plan("A", "target", "filler");
        modules[0].rules = [{ type: kind, target: targets, any: true }];
        values.push(charge(score(board([[0, 2, 1], [0, 2, 1]], modules)), kind + ":A"));
    }
    assert.ok(values.every(value => value === values[0]));
}

// A target's logical footprint and centroid survive transfer to descendants.
for (const kind of ["connect", "close", "far"]) {
    const values = [];
    for (const subdivided of [false, true]) {
        const modules = plan("A", "parent", "filler", "child");
        modules[0].rules = [{ type: kind, target: "parent", cwl: 3 }];
        const state = board([[0, subdivided ? 3 : 1, 2, 2, 2, 2]], modules);
        state.rooms[3].parent = 1;
        values.push(score(state));
        const geometry = I.collectStats(state).regions();
        assert.equal(geometry.centroid(1).x, 1);
        assert.equal(geometry.sharedLength(0, 1), 1);
    }
    assert.equal(charge(values[0], kind + ":A"), charge(values[1], kind + ":A"));
    assert.equal(charge(values[0], "cwl:A"), charge(values[1], "cwl:A"));
}

// Named exterior targets use the nearest declaring scope, including a
// subdivided target; an unrelated farther homonym or supplied map cannot win.
{
    const modules = plan("wing", "hall", "nested", "hall", "child", "hallChild", "filler");
    const state = board([[4, 6, 5, 1]], modules);
    state.rooms[2].parent = 0; state.rooms[3].parent = 0;
    state.rooms[4].parent = 2; state.rooms[5].parent = 3;
    state.rooms[4].rules = [{ kind: "connect", subject: 4, targets: [], externalTargets: ["hall"],
        any: false, cwl: 1, required: false, weight: 1 }];
    const actual = score(state, [1, 4, 5, 6]);
    const supplied = score(state, [1, 4, 5, 6], { hall: new Set([0]) });
    assert.equal(charge(actual, "connect:child"), 4 / Math.hypot(4, 1));
    assert.deepEqual(supplied, actual);
    assert.equal(I.collectStats(state).regions().externalId(4, "hall"), 3);
}

for (const touching of [true, false]) {
    const modules = plan("wing", "hall", "filler", "child");
    const state = board([touching ? [3, 1, 2, 2] : [3, 2, 2, 1]], modules);
    state.rooms[3].parent = 0;
    state.rooms[3].rules = [{ kind: "connect", subject: 3, targets: [], externalTargets: ["hall"],
        any: false, cwl: 2, required: false, weight: 1 }];
    const costs = score(state);
    assert.equal(charge(costs, "connect:child"), touching ? 0 : (3 / Math.hypot(4, 1)) * 2);
    assert.equal(charge(costs, "cwl:child"), touching ? 2 : 0);
    const adapted = gridResultToLayout({ state, activeIdxs: [1, 2, 3], warnings: [], unsatisfied: [] });
    assert.deepEqual(adapted.breakdown, costs.breakdown);
}

// Supplied region contacts and centers use the actual region, never the
// empty-owner centroid fallback. Invalid, missing and overlapping choices
// supply no witness and cannot alter the price of an existing alternative.
{
    const state = board([[0, 1, 1, 1]], plan("A", "outside"), {}, 0.5, 2);
    const rule = { kind: "connect", subject: 0, targets: [], externalTargets: ["remote"],
        any: true, cwl: 3, required: false, weight: 1 };
    state.rooms[0].rules = [rule];
    const ext = { remote: new Set([3]), near: new Set([1]), overlap: new Set([0, 1]), empty: new Set() };
    const remote = score(state, [0, 1], ext);
    assert.equal(charge(remote, "connect:A"), (3 / Math.hypot(4, 1)) * 2);
    rule.externalTargets = ["missing", "overlap", "empty", "remote"];
    assert.deepEqual(score(state, [0, 1], ext), remote);
    rule.externalTargets = ["remote", "near"];
    const near = score(state, [0, 1], ext);
    assert.equal(charge(near, "connect:A"), 0);
    assert.equal(charge(near, "cwl:A"), (1 / 3) * 4);
}

// Direct and logical contacts use the same captured pitch even when the
// public board exposes live accessors. One scoring pass observes each pitch
// for its own dimensions and once for collectStats, never per logical edge.
for (const nested of [false, true]) {
    const state = nested ? board([[0, 1, 3], [0, 2, 3]], plan("A", "parent", "child", "buffer"))
        : board([[0, 1, 2], [0, 1, 2]], plan("A", "B", "buffer"));
    if (nested) state.rooms[2].parent = 1;
    state.rooms[0].rules = [{ kind: "connect", targets: [1], subject: 0, cwl: 3,
        required: false, any: false, weight: 1 }];
    let reads = 0;
    Object.defineProperty(state, "cellH", { get() { assert.equal(this, state); return ++reads <= 2 ? 1 : 100; } });
    assert.equal(charge(score(state, [0]), "cwl:A"), 4 / 3);
    assert.equal(reads, 2, "logical edge accumulation reuses the already observed pitch");
}

// A partly painted parent owns the union of its direct cells and descendants
// on both sides of a proximity relation. Retired parents gain no rule pass.
{
    const state = board([[0, 2, 2, 3, 3, 1]], plan("P", "B", "child", "buffer"));
    state.rooms[2].parent = 0;
    for (const [subject, target] of [[0, 1], [1, 0]]) {
        state.rooms[subject].rules = [{ kind: "close", subject, targets: [target], weight: 1, required: false }];
    }
    const costs = score(state);
    assert.equal(charge(costs, "close:P"), 8 / Math.hypot(6, 1));
    assert.equal(charge(costs, "close:B"), charge(costs, "close:P"));
    state.cells[0] = 2;
    const retired = score(state);
    assert.equal(Object.hasOwn(retired.breakdown, "close:P"), false);
    assert.equal(charge(retired, "close:B"), charge(costs, "close:B"));
}

// A real advisory proximity charge can be zero: the separated ring and
// center have equal centroids. Keep its existing diagnostic category.
{
    const cells = Array.from({ length: 5 }, (_, y) => Array.from({ length: 5 }, (_, x) =>
        x === 2 && y === 2 ? 0 : x === 0 || y === 0 || x === 4 || y === 4 ? 1 : 2));
    const modules = plan("A", "ring", "buffer");
    modules[0].rules = [door("ring")];
    const costs = score(board(cells, modules));
    assert.equal(Object.hasOwn(costs.breakdown, "connect:A"), true);
    assert.equal(costs.breakdown["connect:A"], 0);
}

console.log("Grid existential, logical-parent and exterior relation costs passed.");
finishTest();
