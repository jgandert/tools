"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const extras = "growthCellScore, prepareGrowthGuidance, growRegions, ruleSatisfied,";
const I = new Function("module", source.replace("const _internals = {", "const _internals = {" + extras) + "\nreturn module.exports._internals;")({ exports: {} });
const connect = (target, options = {}) => ({ type: "connect", target, required: true, ...options });
function board(rows, modules, quotas = []) {
    const rooms = I.compileRooms(modules, {}, []);
    for (const room of rooms) room.quota = quotas[room.index] ?? 2;
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}
function scores(rule, exterior) {
    const state = board([[-1, -1, 0, -1, 1]], [{ id: "A", rules: rule ? [rule] : [] }, { id: "B" }]);
    const stats = I.collectStats(state), room = state.rooms[0];
    const authored = JSON.stringify(room.rules);
    const prepared = I.prepareGrowthGuidance(room, stats, exterior);
    const direct = [1, 3].map(idx => I.growthCellScore(idx, room, state, stats, () => 0, exterior));
    assert.deepEqual([1, 3].map(idx => I.growthCellScore(idx, room, state, stats, () => 0, exterior, prepared)), direct);
    assert.equal(JSON.stringify(room.rules), authored, "guidance must leave the authored verdict operands unchanged");
    return direct;
}
const plain = scores(connect("B"));
assert.deepEqual(plain, [-10, 62]);
assert.deepEqual(scores(connect(["A", "B"], { any: true })), plain, "a self alternative supplies no spatial attraction");
assert.deepEqual(scores(connect(["B", "A"], { any: true })), plain);
assert.deepEqual(scores(connect(["A", "B"])), plain, "an impossible universal self operand does not pull growth back into itself");
assert.deepEqual(scores(connect("A")), scores(null));
const self = board([[0, -1, 1]], [{ id: "A", rules: [connect("A")] }, { id: "B" }]);
assert.equal(I.ruleSatisfied(self.rooms[0].rules[0], I.collectStats(self)), false, "the impossible authored self rule remains unsatisfied");

const outside = { out: new Set([4]), empty: new Set() };
const exteriorOnly = scores(connect("out", { crossBoundary: true }), outside);
assert.deepEqual(exteriorOnly, plain);
for (const missing of ["missing", "empty"]) {
    assert.deepEqual(scores(connect([missing, "out"], { any: true, crossBoundary: true }), outside), exteriorOnly);
    assert.deepEqual(scores(connect(["out", missing], { any: true, crossBoundary: true }), outside), exteriorOnly);
    assert.deepEqual(scores(connect(["B", missing], { any: true, crossBoundary: true }), outside), plain);
}
assert.deepEqual(scores(connect(["missing", "empty"], { any: true, crossBoundary: true }), outside), scores(null));
assert.deepEqual(scores(connect(["A", "out"], { any: true, crossBoundary: true }), outside), exteriorOnly);
assert.deepEqual(scores(connect(["B", "out"], { crossBoundary: true }), outside), [-22, 122]);
// A viable exterior target keeps the established precedence over a local one.
assert.deepEqual(scores(connect(["B", "out"], { any: true, crossBoundary: true }), { out: new Set([0]) }), [62, -10]);

const joined = board([[0, 0, 1], [-1, -1, -1]], [{ id: "A", rules: [connect("B", { any: true, cwl: 0 })] }, { id: "B" }]);
const joinedStats = I.collectStats(joined);
const noRule = { ...joined.rooms[0], rules: [] };
assert.equal(I.growthCellScore(3, joined.rooms[0], joined, joinedStats, () => 0),
    I.growthCellScore(3, noRule, joined, joinedStats, () => 0), "an existing viable ANY witness suppresses attraction");

// A satisfied original rule suppresses its mirrored pull even if a different
// receiver remains a potential target. This retains the source quantifier.
const pulled = board([[0, 1, -1, 2], [-1, -1, -1, -1]], [
    { id: "A", rules: [connect(["B", "C"], { any: true, cwl: 0 })] }, { id: "B" }, { id: "C" },
]);
const pullStats = I.collectStats(pulled);
assert.ok(pulled.rooms[2].rules.some(rule => rule.kind === "pull"));
assert.equal(I.growthCellScore(2, pulled.rooms[2], pulled, pullStats, () => 0),
    I.growthCellScore(2, { ...pulled.rooms[2], rules: [] }, pulled, pullStats, () => 0));

let builds = 0, scoreCalls = 0;
const observed = source.replace("function prepareGrowthGuidance(room, stats, extAdj) {", "function prepareGrowthGuidance(room, stats, extAdj) { build();")
    .replace("function growthCellScore(idx, room, state, stats, rng, extAdj, guidance = null) {", "function growthCellScore(idx, room, state, stats, rng, extAdj, guidance = null) { score();")
    .replace("const _internals = {", "const _internals = {growRegions,");
const observedI = new Function("module", "build", "score", observed + "\nreturn module.exports._internals;")({ exports: {} }, () => { builds++; }, () => { scoreCalls++; });
const growing = board([[0, -1, -1, 1], [-1, -1, -1, -1]], [{ id: "A", rules: [connect("B", { any: true, cwl: 0 })] }, { id: "B" }], [4, 1]);
assert.ok(observedI.growRegions(growing, [0], {}, new Set(growing.cells.keys()), () => 0, undefined, true));
assert.deepEqual(Array.from(growing.cells), [0, 0, 0, 1, 0, -1, -1, -1], "a newly satisfied connection discards its attraction before the next growth round");
assert.equal(builds, 3, "prepare once for each changed board that has a scored frontier");
assert.ok(scoreCalls > builds, "several scored cells must exercise reuse on the same board");

// A local ANY needs only one board-distance lookup per unmet target, even on
// ties. Its chosen distance is reused when the candidate is not yet adjacent.
const queried = [];
const measured = source.replace("function nearestCellOfRoom(state, fromIdx, roomIdx) {", "function nearestCellOfRoom(state, fromIdx, roomIdx) { query(roomIdx);")
    .replace("const _internals = {", "const _internals = {growthCellScore,");
const M = new Function("module", "query", measured + "\nreturn module.exports._internals;")({ exports: {} }, room => queried.push(room));
const nearest = board([[1, -1, -1, -1, 0, -1, -1, -1, 2]],
    [{ id: "A", rules: [connect(["C", "B"], { any: true })] }, { id: "B" }, { id: "C" }]);
const distanceScore = M.growthCellScore(3, nearest.rooms[0], nearest, I.collectStats(nearest), () => 0);
assert.equal(distanceScore, -10);
assert.deepEqual(queried, [2, 1]);
queried.length = 0;
nearest.cells[8] = -1;
nearest.cells[6] = 2;
assert.equal(M.growthCellScore(3, nearest.rooms[0], nearest, I.collectStats(nearest), () => 0), -10);
assert.deepEqual(queried, [2, 1], "equally distant targets retain their authored lookup order");
console.log(`Grid guidance regression passed (${scoreCalls} frontier scores, ${builds} preparations).`);
finishTest();
