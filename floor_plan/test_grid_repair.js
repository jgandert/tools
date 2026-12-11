const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const I = new Function("module", source.replace("const _internals = {", "const _internals = { pathBetweenRegions, repair, isRectangle,")
    + "\nreturn module.exports._internals;")({ exports: {} });
const door = (target, cwl = 1, any = false) => ({ type: "connect", target, cwl, any, required: true });
function board(rows, modules) {
    const rooms = I.compileRooms(modules, {}, []);
    rooms.forEach(room => { room.quota = 3; });
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}
function solved(state) {
    assert.deepEqual(I.unsatisfiedRequired(state), []);
    for (let owner = 0; owner < state.rooms.length; owner++) {
        assert.ok(I.regionConnected(state, owner), "repair retains every connected room");
        assert.ok(state.cells.includes(owner), "repair never removes a room");
    }
}

// The geometric helper keeps its shortest path. Repair can route around a
// singleton that cannot be an intermediate donor, including under reflection.
for (const reflected of [false, true]) {
    const rows = [[3, 3, 3, 3, 3], [3, 0, 2, 1, 3], [3, 3, 3, 3, 3]];
    if (reflected) rows.forEach(row => row.reverse());
    const state = board(rows, [{ id: "A", rules: [door(["B"])] }, { id: "B" }, { id: "singleton" }, { id: "donor" }]);
    assert.deepEqual(I.pathBetweenRegions(state, 0, i => state.cells[i] === 1), [7]);
    I.repair(state);
    solved(state);
    assert.equal(state.cells[7], 2);
}

// The shortest geometric route crosses a reserved anchor. A hub must choose
// another donor path, even though that anchor's owner has more than one cell.
{
    const state = board(Array.from({ length: 5 }, () => Array(5).fill(3)),
        [{ id: "A", rules: [door(["B"])] }, { id: "B" }, { id: "anchorOwner" }, { id: "donor" }]);
    state.cells[11] = 0;
    state.cells[13] = 1;
    state.cells[12] = state.cells[17] = 2;
    state.rooms[0].isHub = true;
    state.anchorCells = new Set([12]);
    assert.deepEqual(I.pathBetweenRegions(state, 0, i => state.cells[i] === 1), [12]);
    I.repair(state);
    solved(state);
    assert.equal(state.cells[12], 2);
}

// An adjacent singleton cannot furnish this door. The alternative with room
// to widen remains actionable, regardless of its position in the ANY list.
for (const targets of [["narrow", "wide"], ["wide", "narrow"]]) {
    const state = board([[1, 0, 3, 2], [0, 0, 3, 2], [0, 0, 3, 2]],
        [{ id: "A", rules: [door(targets, 2, true)] }, { id: "narrow" }, { id: "wide" }, { id: "donor" }]);
    I.repair(state);
    solved(state);
    assert.equal(state.cells[0], 1);
    assert.ok(I.straightSharedRun(state, 0, 2) >= 2);
}

// A two-party seam can grow by a guarded transfer from the local target.
// A target's already satisfied wall rule still restricts the chosen cell.
for (const protectNorth of [false, true]) {
    const modules = [{ id: "A", rules: [door(["B"], 2)] },
        { id: "B", rules: protectNorth ? [{ type: "at", dir: ["north"], required: true }] : [] }];
    const state = board([[0, 1], [1, 1]], modules);
    assert.equal(I.straightSharedRun(state, 0, 1), 1);
    I.repair(state);
    solved(state);
    assert.equal(I.straightSharedRun(state, 0, 1), 2);
    if (protectNorth) assert.equal(state.cells[1], 1);
}

// Exterior geometry belongs to another scope and is never a widening donor.
{
    const state = board([[0, 1], [1, 1]], [{ id: "A", rules: [{ ...door(["outside"], 2), crossBoundary: true }] }, { id: "B" }]);
    const before = state.cells.slice();
    const exterior = { outside: new Set([1, 2, 3]) };
    I.repair(state, exterior, new Set([0]), [0]);
    assert.deepEqual(state.cells, before);
    assert.equal(I.unsatisfiedRequired(state, exterior).length, 1);
}

// The first corner claim satisfies both pins. Acting on the second pin again
// would turn this required rectangle into an L even though the rule is met.
{
    const state = board([[1, 0, 1], [1, 1, 1], [1, 1, 1]],
        [{ id: "A", shape: "rect", shapeRequired: true,
            rules: [{ type: "at", dir: ["north", "west"], required: true }] }, { id: "B" }]);
    I.repair(state);
    solved(state);
    assert.deepEqual([...state.cells], [0, 0, 1, 1, 1, 1, 1, 1, 1]);
    assert.ok(I.isRectangle(state, 0));
}

// No usable route does not authorize consuming a singleton or crossing mask.
{
    const state = board([[0, 2, 1]], [{ id: "A", rules: [door(["B"])] }, { id: "B" }, { id: "singleton" }]);
    const before = state.cells.slice();
    I.repair(state);
    assert.deepEqual(state.cells, before);
    assert.equal(I.unsatisfiedRequired(state).length, 1);
}

// Route ranking must not multiply every target/board visit by the subject's
// full rule list. Wall and anchor signatures share one legality observation.
{
    let checks = 0;
    const observed = source.replace("function cellLegalForRoom(state, idx, room) {",
        "function cellLegalForRoom(state, idx, room) { observe();");
    const counted = new Function("module", "observe", observed + "\nreturn module.exports._internals;")({ exports: {} }, () => { checks++; });
    const count = 24, width = count * 2 + 5;
    const targets = Array.from({ length: count }, (_, i) => "target" + i);
    const modules = [{ id: "A", rules: [
        ...Array.from({ length: 128 }, () => ({ type: "close", target: ["donor"] })),
        { type: "not_at", dir: ["north"], required: true }, door(targets, 1, true),
    ] }, { id: "donor" }, ...targets.map(id => ({ id }))];
    const state = counted.makeState(width, 5, 1, 1, counted.compileRooms(modules, {}, []));
    state.rooms.forEach(room => { room.quota = 3; });
    state.cells.fill(1);
    state.cells[2 * width] = 0;
    for (let i = 0; i < count; i++) state.cells[2 * width + 2 + 2 * i] = 2 + i;
    counted.repair(state);
    assert.deepEqual(counted.unsatisfiedRequired(state), []);
    assert.ok(checks <= 33, "at most 32 boundary/anchor signatures plus the one committed cell");
}
console.log("Grid repair regression cases passed.");
finishTest();
