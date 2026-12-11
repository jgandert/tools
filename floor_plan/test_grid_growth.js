"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const extras = "growRegions, regionStaysConnected, requiredRules,";
const I = new Function("module", source.replace("const _internals = {", "const _internals = {" + extras) + "\nreturn module.exports._internals;")({ exports: {} });
function board(rows, modules, quotas = []) {
    const rooms = I.compileRooms(modules, {}, []);
    for (const room of rooms) room.quota = quotas[room.index] ?? 2;
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}
const all = state => new Set(state.cells.keys());
const wall = dir => ({ type: "not_at", dir, required: true });
function rotate(rows) {
    return rows[0].map((_, x) => rows.map(row => row[x]).reverse());
}
let rows = [[-1, -1, -1, 1], [0, 0, 0, 1]];
for (const dir of ["north", "east", "south", "west"]) {
    for (const reverse of [false, true]) {
        const state = board(rows, [{ id: "A", rules: [wall(dir)] }, { id: "H" }], [3, 5]);
        state.rooms[1].isHub = true;
        const order = Array.from(state.cells.keys());
        const mask = new Set(reverse ? order.reverse() : order);
        assert.ok(I.growRegions(state, [0], {}, mask, () => 0, undefined, false, [0, 1]));
        assert.deepEqual(I.collectStats(state).sizes, [3, 5]);
        assert.equal(I.unsatisfiedRequired(state).length, 0, "legal hub growth must reach the complete wall before any forced claim");
        assert.ok(state.rooms.every(room => I.regionConnected(state, room.index)));
    }
    rows = rotate(rows);
}
const deficits = board([[2, 0, 0, 0, 0], [0, -1, -1, -1, -1], [0, 1, 1, 1, 1]],
    [{ id: "H1" }, { id: "H2" }, { id: "sealed" }], [8, 6, 1]);
assert.ok(I.growRegions(deficits, [2], {}, all(deficits), () => 0, undefined, false, [0, 1, 2]));
assert.deepEqual(I.collectStats(deficits).sizes, [8, 6, 1], "each fallback claim updates the next deficit comparison");

// A numeric legality bonus must not be outweighed by an extreme quota deficit.
const largeDeficit = board([[-1, 1], [0, 1]], [{ id: "A", rules: [wall("north")] }, { id: "H" }], [10000, 2]);
assert.ok(I.growRegions(largeDeficit, [0], {}, all(largeDeficit), () => 0, undefined, false, [0, 1]));
assert.equal(largeDeficit.cells[0], 1);
const forced = board([[-1, -1], [0, 0]], [{ id: "A", rules: [wall("north")] }], [4]);
assert.ok(I.growRegions(forced, [0], {}, all(forced), () => 0, undefined, false, [0]));
assert.ok(forced.cells.every(owner => owner === 0), "last-resort filling remains available when no legal frontier exists");
const resume = board([[-1, -1, -1], [0, 1, -1]], [{ id: "A", rules: [wall("north")] }, { id: "blocked" }], [5, 1]);
const scoredBoards = [];
assert.ok(I.growRegions(resume, [0], {}, all(resume), () => {
    scoredBoards.push(Array.from(resume.cells));
    return 0;
}, undefined, false, [0]));
assert.deepEqual(scoredBoards, [[0, 0, 0, 0, 1, -1]], "a newly opened legal frontier returns to ordinary scored growth");
assert.deepEqual(Array.from(resume.cells), [0, 0, 0, 0, 1, 0]);
const forcedOrder = board([[-1, -1, -1], [2, 0, 1]],
    [{ id: "A", rules: [wall("north")] }, { id: "B", rules: [wall("north")] }, { id: "excluded" }], [3, 1, 2]);
assert.ok(I.growRegions(forcedOrder, [0, 1], {}, all(forcedOrder), () => { throw new Error("no legal score exists"); }, undefined, false, [0, 1]));
assert.deepEqual(Array.from(forcedOrder.cells), [0, 0, 0, 2, 0, 1], "without a new legal frontier the forced sweep retains mask order and live deficits");
const blocked = board([[0, -1, -1]], [{ id: "A" }], [3]);
blocked.rooms[0].isHub = true;
blocked.anchorCells = new Set([1]);
assert.ok(I.growRegions(blocked, [0], {}, all(blocked), () => 0, undefined, true));
assert.deepEqual(Array.from(blocked.cells), [0, -1, -1], "quota growth stops at a legal stall without forcing a reserved cell");
const detached = board([[0, 1, -1]], [{ id: "A" }, { id: "outside" }]);
assert.equal(I.growRegions(detached, [0], {}, new Set([0, 2]), () => 0, undefined, false, [0]), false);
assert.equal(detached.cells[2], -1, "an excluded neighbor is not an eligible absorber");

const standby = board([[0, -1, -1, 2, -1, 1]], [{ id: "H" }, { id: "G", rules: [wall("north")] }, { id: "excluded" }]);
standby.rooms[0].isHub = true;
standby.anchorCells = new Set([1]);
const writes = [];
const rawStandbyCells = Array.from(standby.cells);
standby.cells = new Proxy(rawStandbyCells, { set(target, property, value) {
    writes.push([Number(property), value]);
    target[property] = value;
    return true;
} });
assert.ok(I.growRegions(standby, [], {}, new Set([1, 4, 2]), () => { throw new Error("standby group has no scored rooms"); }, undefined, false, [0, 1]));
assert.deepEqual(writes, [[1, 0], [2, 0], [4, 1]], "a standby owner's newly legal frontier precedes the next forced mask cell");

function adjacent(i, width, height) {
    const out = [];
    const x = i % width, y = Math.floor(i / width);
    if (y) out.push(i - width);
    if (y + 1 < height) out.push(i + width);
    if (x) out.push(i - 1);
    if (x + 1 < width) out.push(i + 1);
    return out;
}
let connectivityChecks = 0;
for (const [width, height] of [[3, 2], [6, 1], [1, 6]]) {
    for (let code = 0; code < 3 ** 6; code++) {
        let digits = code;
        const cells = Int16Array.from({ length: 6 }, () => { const owner = digits % 3; digits = Math.floor(digits / 3); return owner; });
        const state = { W: width, H: height, cells };
        for (let owner = 0; owner < 3; owner++) for (let skip = -1; skip < 6; skip++) {
            const remaining = new Set(Array.from(cells.keys()).filter(i => cells[i] === owner && i !== skip));
            const queue = remaining.size ? [remaining.values().next().value] : [];
            const seen = new Set(queue);
            for (let j = 0; j < queue.length; j++) for (const next of adjacent(queue[j], width, height)) {
                if (remaining.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
            }
            assert.equal(I.regionStaysConnected(state, owner, skip), remaining.size > 0 && seen.size === remaining.size);
            connectivityChecks++;
        }
    }
}

const cached = board([[0, -1, -1], [-1, 1, 2], [-1, 1, 2]],
    [{ id: "A", rules: [{ type: "connect", target: "B", required: true, cwl: 1 }] }, { id: "B" }, { id: "C" }]);
const baseline = cached.cells.slice();
const rules = I.requiredRules(cached.rooms);
const shared = new Map([[rules[0], false]]);
function context(state) {
    return { rules, stats: I.collectStats(state), connectedDonors: new Set(), satisfaction: new Map([[rules[0], false]]),
        initialSatisfaction: shared, affectedRules: new Map() };
}
const cache = context(cached);
assert.ok(I.claimCell(cached, 1, 0, undefined, undefined, cache));
assert.equal(I.unsatisfiedRequired(cached).length, 0);
const joined = cached.cells.slice();
assert.equal(I.claimCell(cached, 4, 2, undefined, undefined, cache), false, "a newly satisfied contact must survive the next occupied transfer");
assert.deepEqual(cached.cells, joined);
assert.equal(shared.get(rules[0]), false, "the changed candidate must not publish into the shared baseline");
const sibling = { ...cached, cells: baseline.slice() };
assert.ok(I.claimCell(sibling, 4, 2, undefined, undefined, context(sibling)), "an untouched sibling uses the original unsatisfied baseline");
assert.equal(I.unsatisfiedRequired(sibling).length, 1);

const rollback = board([[0, 1, 1], [0, 2, 1]], [{ id: "A" }, { id: "B" }, { id: "singleton" }]);
const saved = rollback.cells.slice();
assert.equal(I.trySlide(rollback, 0, "east", true, [0, 1, 2], undefined, () => true,
    { feasibilityOnly: true, initialStats: I.collectStats(rollback), initialSatisfaction: new Map(), rules: [] }), null);
assert.deepEqual(rollback.cells, saved, "a later singleton veto rolls back the earlier occupied strip transfer");

// The reordered legality check must still visit candidates in mask order and
// draw only for adjacent legal cells. A one-cell growth exposes the work saved.
let checks = 0, draws = 0;
const counted = source.replace("function cellLegalForRoom(state, idx, room) {", "function cellLegalForRoom(state, idx, room) { count();")
    .replace("const _internals = {", "const _internals = {growRegions,");
const C = new Function("module", "count", counted + "\nreturn module.exports._internals;")({ exports: {} }, () => { checks++; });
const row = board([Array(100).fill(-1)], [{ id: "A" }], [2]);
row.cells[0] = 0;
assert.ok(C.growRegions(row, [0], {}, all(row), () => { draws++; return 0; }, undefined, true));
assert.equal(checks, 1);
assert.equal(draws, 1);
assert.equal(row.cells[1], 0);

let scans = 0;
const measured = source.replace("function collectStats(state) {", "function collectStats(state) { scan();")
    .replace("const _internals = {", "const _internals = {growRegions,");
const M = new Function("module", "scan", measured + "\nreturn module.exports._internals;")({ exports: {} }, () => { scans++; });
for (const width of [8, 64, 256]) {
    scans = 0;
    const impossibleWall = board([Array(width).fill(-1), Array(width).fill(0)], [{ id: "A", rules: [wall("north")] }], [width * 2]);
    assert.ok(M.growRegions(impossibleWall, [0], {}, all(impossibleWall), () => { throw new Error("forbidden wall has no legal score"); }));
    assert.ok(impossibleWall.cells.every(owner => owner === 0));
    assert.ok(scans >= 1 && scans <= 2, "forcing an entirely prohibited wall must not rescan statistics for every cell");
}
console.log(`Grid growth regression passed (${connectivityChecks} independent connectivity cases).`);
finishTest();
