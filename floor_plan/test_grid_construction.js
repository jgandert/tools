const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, gridResultToLayout, _internals: grid } = require("./grid_optimizer.js");

function checkSpine(quotas, horizontal, band, expectedOwners = []) {
    const state = grid.makeState(8, 6, 1, 1, quotas.map(quota => ({ quota })));
    if (!band) {
        state.cells[0] = 15;
        state.cells[27] = 16;
    }
    const before = state.cells.slice();
    // The first shuffle draw swaps the end hubs. Later draws keep their order.
    const shuffle = Array.from({ length: quotas.length - 1 }, (_, step) => step === 0 ? 0 : 0.99);
    const draws = [horizontal ? 0.25 : 0.75, 0.6, ...shuffle, 0.375];
    let used = 0;
    const spec = grid.paintSpine(state, quotas.map((_, i) => i), () => draws[used++]);
    assert.deepEqual(draws.slice(used), [0.375], "the next draw follows orientation, position and shuffle");
    if (!band) {
        assert.equal(spec, null, "an insufficient span declines the sampled orientation");
        assert.deepEqual(state.cells, before, "a declined paint leaves the entire board intact");
        return;
    }
    const [p, t] = band;
    assert.deepEqual(spec, { horizontal, p, t });
    const expected = before.map((owner, i) => {
        const x = i % state.W;
        const y = Math.floor(i / state.W);
        const depth = horizontal ? y : x;
        return depth >= p && depth < p + t ? expectedOwners[horizontal ? x : y] : owner;
    });
    assert.deepEqual(state.cells, expected, "every cell matches the expected corridor and side bands");
    assert(state.rooms.every((_, i) => grid.regionConnected(state, i)), "each shuffled hub has a connected segment");
}

// Exact ordinary paints include a midpoint on a quota boundary in the horizontal case.
checkSpine([8, 3, 5], true, [2, 2], [2, 2, 1, 1, 0, 0, 0, 0]);
checkSpine([3, 3, 3], false, [4, 2], [2, 2, 1, 1, 0, 0]);
checkSpine([6], true, [3, 1], [0, 0, 0, 0, 0, 0, 0, 0]);
// Small trailing and leading hubs each get one position, including on an exactly full span.
checkSpine([1, 1, 40], true, [1, 4], [2, 2, 2, 2, 2, 2, 1, 0]);
checkSpine([40, 1, 1], false, [1, 6], [2, 1, 0, 0, 0, 0]);
checkSpine([1, 1, 1, 1, 1, 36], false, [1, 6], [5, 1, 2, 3, 4, 0]);
checkSpine(Array(7).fill(1), false, null);
checkSpine(Array(9).fill(1), true, null);

function tetherBoard(target, any, crossBoundary, owners) {
    const rooms = grid.compileRooms([
        { id: "A", rules: [{ type: "connect", target, any, required: true, crossBoundary, cwl: 1 }] },
        { id: "B" },
    ], {}, []);
    const state = grid.makeState(owners.length, 1, 1, 1, rooms);
    state.cells.set(owners);
    return state;
}

// The two A cells share an internal seam. A distinct local or exterior target
// at the opposite end requires the three free cells in between.
for (const { target, extAdj, mask } of [
    { target: ["A", "B"], extAdj: undefined, mask: undefined },
    { target: ["A", "B", "outside"], extAdj: { outside: new Set() }, mask: undefined },
    { target: ["A", "outside"], extAdj: { outside: new Set([5, 6]) }, mask: new Set([0, 1, 2, 3, 4]) },
]) {
    const state = tetherBoard(target, true, !!extAdj, [0, 0, -1, -1, -1, 1, 1]);
    assert.equal(grid.unsatisfiedRequired(state, extAdj).length, 1);
    assert.equal(grid.tetherRooms(state, [0], mask, extAdj), true);
    assert.deepEqual(Array.from(state.cells), [0, 0, 0, 0, 0, 1, 1], "the route preserves target ownership");
    assert.deepEqual(grid.unsatisfiedRequired(state, extAdj), []);
}

for (const bestEffort of [false, true]) {
    const owners = [0, 0, -1, 1];
    const state = tetherBoard(["A"], false, false, owners);
    assert.equal(grid.tetherRooms(state, [0], undefined, undefined, bestEffort), bestEffort);
    assert.deepEqual(Array.from(state.cells), owners, "a self-only tether has no physical endpoint");
    assert.equal(grid.unsatisfiedRequired(state, undefined).length, 1, "the original requirement remains unmet");
}

const plan = parseDSL(`algo grid
room big area=1000000
room tiny area=1
room a area=60000
room b area=60000
room c area=60000
a connect any [big,tiny] required
b connect any [big,tiny] required
c connect any [big,tiny] required`);
assert.deepEqual(plan.errors, []);
const result = optimizeGrid(plan, { seed: 1 });
assert.equal(result.error, undefined);
assert.deepEqual(result.unsatisfied, []);
const declared = plan.modules.map(room => room.id);
assert.deepEqual(result.activeIdxs.map(i => result.state.rooms[i].id), declared);
assert(result.activeIdxs.every(i => grid.regionConnected(result.state, i)), "every declared room owns connected cells");
const layout = gridResultToLayout(result);
assert.deepEqual(layout.rooms.map(room => room.sourceId), declared);
for (const room of layout.rooms) {
    assert([room.x, room.y, room.w, room.h, room.centerX, room.centerY].every(Number.isFinite), room.sourceId);
    assert(room.w > 0 && room.h > 0 && room.parts.length > 0, room.sourceId);
    for (const part of room.parts) {
        assert([part.x, part.y, part.w, part.h].every(Number.isFinite) && part.w > 0 && part.h > 0, room.sourceId);
    }
}
console.log("Grid spine, tether and delivered tiny-hub geometry checks passed.");
finishTest();
