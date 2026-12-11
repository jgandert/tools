const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const I = new Function("module", source.replace("const _internals = {", "const _internals = { carveFreePath, computeAnchors, cellLegalForRoom,")
    + "\nreturn module.exports._internals;")({ exports: {} });
const wall = (kind, dirs) => ({ type: kind, dir: dirs, required: true });
const connect = target => ({ type: "connect", target, required: true });
function board(rows, modules, quotas = []) {
    const rooms = I.compileRooms(modules, {}, []);
    rooms.forEach((room, i) => { room.quota = quotas[i] ?? 3; });
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}
const all = state => new Set(state.cells.keys());
function neighbors(state, cell) {
    const x = cell % state.W, y = Math.floor(cell / state.W), out = [];
    if (x > 0) out.push(cell - 1);
    if (x + 1 < state.W) out.push(cell + 1);
    if (y > 0) out.push(cell - state.W);
    if (y + 1 < state.H) out.push(cell + state.W);
    return out;
}
function exits(state, owner) {
    const out = new Set();
    for (let cell = 0; cell < state.cells.length; cell++) if (state.cells[cell] === owner) {
        for (const other of neighbors(state, cell)) if (state.cells[other] === -1) out.add(other);
    }
    return out;
}
function owners(state, owner) {
    return Array.from(state.cells.keys()).filter(cell => state.cells[cell] === owner);
}
function safeRoute(before, mask, after, accepted) {
    if (!accepted) { assert.deepEqual(after.cells, before.cells, "a failed route leaves every owner intact"); return; }
    let touches = false;
    for (let cell = 0; cell < before.cells.length; cell++) {
        if (after.cells[cell] !== before.cells[cell]) {
            assert.equal(before.cells[cell], -1);
            assert.equal(after.cells[cell], 0);
            assert.ok(mask.has(cell));
        }
        if (after.cells[cell] === 0 && neighbors(after, cell).some(n => after.cells[n] === 1)) touches = true;
    }
    assert.ok(touches, "the claimed path reaches a foreign target");
    for (let owner = 1; owner < before.rooms.length; owner++) {
        if (exits(before, owner).size) assert.ok(exits(after, owner).size, "guarded path preserves a bystander's physical free exit");
    }
}

// Every orientation has a same-length legal route around the obstacle. A
// permissive sealing pass still cannot claim a cell forbidden to its receiver.
for (const [direction, transform] of Object.entries({
    north: (x, y) => [x, y], south: (x, y) => [x, 4 - y],
    west: (x, y) => [y, x], east: (x, y) => [4 - y, x],
})) for (const kind of ["not_at", "enclosed"]) for (const reverse of [false, true]) {
    const modules = [{ id: "A", rules: reverse ? [wall(kind, [direction])] : [wall(kind, [direction]), connect("B")] },
        { id: "B", rules: reverse ? [connect("A")] : [] }, { id: "obstacle" }];
    const pos = (x, y) => { const [col, row] = transform(x, y); return row * 5 + col; };
    for (const onlyForbidden of [false, true]) {
        const state = board(Array.from({ length: 5 }, () => Array(5).fill(-1)), modules);
        state.cells[pos(1, 1)] = 0;
        state.cells[pos(2, 1)] = 2;
        state.cells[pos(3, 1)] = 1;
        const mask = onlyForbidden ? new Set([pos(1, 1), pos(2, 1), pos(3, 1), pos(1, 0), pos(2, 0), pos(3, 0)]) : all(state);
        const before = state.cells.slice();
        assert.equal(I.tetherRooms(state, [0], mask), !onlyForbidden);
        if (onlyForbidden) assert.deepEqual(state.cells, before);
        else {
            assert.deepEqual(I.unsatisfiedRequired(state), []);
            for (const cell of owners(state, 0)) assert.ok(I.cellLegalForRoom(state, cell, state.rooms[0]));
            assert.ok(I.regionConnected(state, 0));
        }
    }
}

const sealBoard = () => board([[0, -1, -1], [-1, -1, -1], [2, -1, 1]], [{ id: "A" }, { id: "B" }, { id: "C" }]);
const guarded = sealBoard();
assert.ok(I.carveFreePath(guarded, 0, cell => guarded.cells[cell] === 1, all(guarded), false));
assert.deepEqual(owners(guarded, 0), [0, 1, 4, 7]);
assert.deepEqual([...exits(guarded, 2)], [3], "the detour preserves the exit consumed by the first complete route");
for (const allowSeals of [false, true]) {
    const state = sealBoard(), mask = new Set([0, 3, 4, 7]), before = state.cells.slice();
    assert.equal(I.carveFreePath(state, 0, cell => state.cells[cell] === 1, mask, allowSeals), allowSeals);
    if (allowSeals) assert.equal(exits(state, 2).size, 0, "the explicitly permissive final pass retains its contract");
    else assert.deepEqual(state.cells, before);
}
const doubleFace = board([[-1, 0, -1], [2, -1, 1], [2, 2, 1]], [{ id: "A" }, { id: "B" }, { id: "C" }]);
assert.deepEqual([...exits(doubleFace, 2)].sort((a, b) => a - b), [0, 4]);
doubleFace.cells[0] = 0;
assert.equal(exits(doubleFace, 2).size, 1, "two faces onto the same cell supply only one exit");
assert.equal(I.carveFreePath(doubleFace, 0, cell => doubleFace.cells[cell] === 1, new Set([0, 1, 4]), false), false);

const exterior = board([[0, -1, -1, -1, 1, -1, -1]], [{ id: "A" }, { id: "B" }]);
assert.ok(I.carveFreePath(exterior, 0, cell => cell === 4, new Set([0, 1, 2, 3]), false));
assert.deepEqual(Array.from(exterior.cells), [0, 0, 0, 0, 1, -1, -1], "an exterior terminal is recognized outside the claim mask");
const pocket = board([[0, -1, -1, -1, 1, -1, -1]], [{ id: "A" }, { id: "B" }]);
pocket.seedPockets = new Map([[2, 1]]);
assert.ok(I.carveFreePath(pocket, 0, cell => cell === 4, new Set([0, 1, 2, 3]), false));
assert.equal(pocket.cells[2], 0, "the second guarded pass can relax a seed pocket while preserving physical exits");

// A two-conflict case needs another reservation in addition to the first.
// This complete safe witness exists without changing owners or taking a wall.
const longer = board([[-1, -1, -1, -1, -1], [-1, -1, 4, -1, -1], [3, -1, 2, -1, -1], [0, -1, 2, -1, 1]],
    [{ id: "A" }, { id: "B" }, { id: "C" }, { id: "D" }, { id: "E" }]);
const longerBefore = { ...longer, cells: longer.cells.slice() };
const longAccepted = I.carveFreePath(longer, 0, cell => longer.cells[cell] === 1, all(longer), false);
assert.ok(longAccepted, "bounded reroutes recover the independently found seven-retry witness");
safeRoute(longerBefore, all(longer), longer, longAccepted);

for (const dirs of [["north", "west"], ["south", "east"], ["north", "east"], ["south", "west"], ["north", "south", "west"]]) {
    const combined = board(Array.from({ length: 5 }, () => Array(5).fill(-1)),
        [{ id: "dependent", rules: [wall("at", dirs), connect("hub")] }, { id: "hub" }], [1, 3]);
    const split = board(Array.from({ length: 5 }, () => Array(5).fill(-1)),
        [{ id: "dependent", rules: [...dirs.map(dir => wall("at", [dir])), connect("hub")] }, { id: "hub" }], [1, 3]);
    const hubs = new Set([1]);
    assert.deepEqual(I.computeAnchors(split.rooms, hubs, 5, 5), I.computeAnchors(combined.rooms, hubs, 5, 5));
    if (!dirs.includes("north") || !dirs.includes("south")) {
        split.rooms[0].rules.reverse();
        assert.deepEqual(I.computeAnchors(split.rooms, hubs, 5, 5), I.computeAnchors(combined.rooms, hubs, 5, 5), "compatible clauses keep their physical corner in either order");
    }
    combined.rooms[1].isHub = true;
    combined.anchorCells = new Set(I.computeAnchors(combined.rooms, hubs, 5, 5).map(a => a.cell));
    for (const cell of combined.anchorCells) assert.equal(I.cellLegalForRoom(combined, cell, combined.rooms[1]), false);
}

// Exhaustive simple paths are practical only on these tiny test boards. This
// independent oracle checks reachability with the whole-path exit invariant;
// the production search remains bounded on larger boards.
function oracle(state, mask) {
    const foreign = state.rooms.slice(1).map((_, i) => exits(state, i + 1));
    const used = new Set();
    function walk(cell) {
        for (const next of neighbors(state, cell)) {
            if (state.cells[next] === 1) {
                if (foreign.every(set => !set.size || [...set].some(exit => !used.has(exit)))) return true;
                continue;
            }
            if (state.cells[next] !== -1 || !mask.has(next) || used.has(next)) continue;
            used.add(next);
            if (walk(next)) return true;
            used.delete(next);
        }
        return false;
    }
    return owners(state, 0).some(walk);
}
let cases = 0;
for (const count of [3, 4]) {
    function place(positions) {
        if (positions.length !== count) {
            for (let cell = 0; cell < 9; cell++) if (!positions.includes(cell)) place([...positions, cell]);
            return;
        }
        const cells = Array(9).fill(-1);
        positions.forEach((cell, owner) => { cells[cell] = owner; });
        const state = board([cells.slice(0, 3), cells.slice(3, 6), cells.slice(6)], positions.map((_, i) => ({ id: "R" + i })));
        const mask = all(state), before = { ...state, cells: state.cells.slice() };
        const expected = oracle(before, mask);
        const accepted = I.carveFreePath(state, 0, cell => state.cells[cell] === 1, mask, false);
        assert.equal(accepted, expected, JSON.stringify(positions));
        safeRoute(before, mask, state, accepted);
        cases++;
    }
    place([]);
}
assert.equal(cases, 3528);
console.log(`grid routing: legal detours, complete-path exit guards, atomic failure, scoped terminals and ${cases} exhaustive boards passed`);
finishTest();
