const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, gridResultToLayout, _internals: grid } = require("./grid_optimizer.js");

const at = (...dir) => ({ type: "at", dir, required: true });
const notAt = (...dir) => ({ type: "not_at", dir, required: true });
const connect = (target, any = false, cwl = 1) => ({ type: "connect", required: true, target, any, cwl });
function board(modules, w = 8, h = 6) {
    const rooms = grid.compileRooms(modules, {}, []);
    for (const room of rooms) room.quota = 1;
    return grid.makeState(w, h, 1, 1, rooms);
}
function pocket(modules, free) {
    const state = board([...modules, { id: "paint" }]);
    state.cells.fill(modules.length);
    for (const cell of free) state.cells[cell] = -1;
    return state;
}
function place(state, rooms, relaxed = true, rng = () => 0.5) {
    const before = state.cells.slice();
    const seeds = grid.placeSeeds(rooms, state, rng, relaxed);
    assert.deepEqual(state.cells, before, "seeding returns a placement and preserves all painted and empty cells");
    return seeds;
}

// A and B fill the last two adjacent cells. Seeding B first exercises the
// incoming endpoint independently of the source's own rule. No edge is wider than one cell.
for (const bFirst of [false, true]) {
    for (const width of [1, 1 + 0.5e-6, 1 + 2e-6, 2]) {
        const state = pocket([{ id: "A", rules: [connect("B", false, width)] },
            { id: "B", rules: bFirst ? [notAt("west")] : [] }], [9, 10]);
        assert.equal(place(state, [0, 1], false), null);
        const seeds = place(state, [0, 1]);
        if (width > 1 + 1e-6) {
            assert.equal(seeds, null, "a wider straight door still needs growth");
        } else {
            assert.deepEqual(new Set(Object.values(seeds)), new Set([9, 10]));
            for (const [room, cell] of Object.entries(seeds)) state.cells[cell] = +room;
            assert.deepEqual(grid.unsatisfiedRequired(state), []);
            assert(state.rooms.every(room => grid.regionConnected(state, room.index)));
        }
    }
}

// A visible contact with paint cannot discharge the missing B. Test both a
// newly sealed A and an earlier A whose last opening the later X would take.
for (const relationship of [connect(["paint", "B"]), connect(["A", "B"], true),
    { type: "close", target: ["paint", "B"], required: true }]) {
    for (const free of [[9], [9, 10]]) {
        const state = pocket([{ id: "A", rules: [relationship] }, { id: "B" }, { id: "X" }], free);
        assert.equal(place(state, free.length === 1 ? [0] : [0, 2]), null, "the future target still needs an opening");
    }
}
for (const relation of [connect("A"), connect(["B", "A"], true), { type: "close", target: "A", required: true }]) {
    const state = pocket([{ id: "A" }, { id: "B", rules: [relation] }], [9]);
    assert.equal(place(state, [0]), null, "an unavoidable incoming partner is still missing");
}
const optional = pocket([{ id: "A" }, { id: "B", rules: [connect(["A", "C"], true)] }, { id: "C" }], [9, 38, 39]);
assert.deepEqual(place(optional, [0]), { 0: 9 }, "B and C can still occupy a legal shared edge");
optional.cells[38] = optional.cells[39] = 3;
assert.equal(place(optional, [0]), null, "two unplaced names without a free edge cannot supply a future contact");
const present = pocket([{ id: "A", rules: [connect(["paint", "B"], true)] }, { id: "B" }], [9]);
assert.deepEqual(place(present, [0], false), { 0: 9 }, "ordinary seeding keeps an already adjacent ANY witness");
assert.deepEqual(place(present, [0]), { 0: 9 }, "one present physical witness completes an ANY");
const pendingWall = pocket([{ id: "A", rules: [connect("paint"), at("north")] }], [9]);
assert.equal(place(pendingWall, [0]), null, "an interior singleton cannot finish a north pin");

// S and C already own nonadjacent cells. A's seed would have no opening in
// either hole. Only cell 8 can satisfy S's incoming ANY, despite the score
// favoring 18. C has no free frontier from which it could become a witness.
for (const kind of ["connect", "close"]) {
    const state = board([{ id: "S", rules: [{ ...connect(["S", "A", "C"], true), type: kind }] },
        { id: "A" }, { id: "C" }, { id: "paint" }], 7, 3);
    state.cells.fill(3);
    state.cells[7] = 0;
    state.cells[20] = 2;
    state.cells[8] = state.cells[18] = -1;
    let draws = 0;
    assert.deepEqual(place(state, [1], true, () => ++draws === 1 ? 0.1 : 0.9), { 1: 8 });
    assert.equal(draws, 1, "the hopeless seed does not consume a score draw");
    state.cells[8] = 1;
    assert.deepEqual(grid.unsatisfiedRequired(state), []);
}
const wide = pocket([{ id: "S", rules: [connect(["A", "C"], true, 2)] }, { id: "A" }, { id: "C" }], [38]);
wide.cells[9] = 0;
for (const cell of [10, 17, 18]) wide.cells[cell] = 2;
assert.equal(place(wide, [1]), null, "two perpendicular contacts with a sealed source cannot supply a wider straight door");
const frontier = pocket([{ id: "S", rules: [connect(["A", "C"], true)] }, { id: "A" }, { id: "C" }], [9, 27, 28]);
frontier.cells[26] = 0;
frontier.cells[29] = 2;
assert.deepEqual(place(frontier, [1]), { 1: 9 }, "both placed alternatives can acquire a shared edge on their free frontiers");
const incomingAll = pocket([{ id: "A" }, { id: "S", rules: [connect(["A", "B"])] }, { id: "B" }], [9, 11]);
incomingAll.cells[10] = 1;
assert.deepEqual(place(incomingAll, [0]), { 0: 9 }, "a sealed ALL target only needs its own pair");

// When every neighbor of a singleton has a fixed owner, a distinct room
// placed later cannot touch it. Positive contact still needs an actual edge.
for (const incoming of [false, true]) {
    for (const any of [false, true]) for (const kind of ["far", "close", "connect"]) {
        const subject = incoming ? "B" : "A";
        const partner = incoming ? "A" : "B";
        const rule = { type: kind, target: any ? [subject, partner] : [partner], any, required: true };
        const state = board(["A", "B", "paint"].map(id => ({ id, rules: id === subject ? [rule] : [] })), 5, 3);
        state.cells.fill(2);
        state.cells[5] = state.cells[9] = -1;
        const seeds = place(state, [0, 1]);
        if (kind === "far") {
            assert.deepEqual(new Set(Object.values(seeds)), new Set([5, 9]));
            for (const [owner, cell] of Object.entries(seeds)) state.cells[cell] = +owner;
            assert.deepEqual(grid.unsatisfiedRequired(state), []);
        } else assert.equal(seeds, null);
    }
}
for (const any of [false, true]) {
    const far = { type: "far", target: ["B", "C"], any, required: true };
    const state = pocket([{ id: "A", rules: [far] }, { id: "B" }, { id: "C" }], [9, 38]);
    state.cells[10] = 1;
    state.rooms[0].isHub = true;
    state.anchorCells = new Set([38]);
    assert.equal(!!place(state, [0]), any, "a future separated room cannot discharge another target's actual ALL contact");
    const self = pocket([{ id: "A", rules: [{ ...far, target: ["A"] }] }], [9]);
    assert.equal(place(self, [0]), null, "a self relation cannot witness separation");
}

// Every vacancy is too far from B. A distinct unplaced C can still witness
// an existential. Neither the subject itself nor an unplaced ALL target can defer B.
for (const { target, any, expected } of [
    { target: ["A", "B", "C"], any: true, expected: true },
    { target: ["A", "B"], any: true, expected: false },
    { target: ["B", "C"], any: false, expected: false },
]) {
    const state = pocket([{ id: "A", rules: [connect(target, any)] }, { id: "B" }, { id: "C" }], [38, 39, 46, 47]);
    state.cells[0] = 1;
    assert.equal(!!place(state, [0], false), expected);
}
const mirrored = pocket([{ id: "A" }, { id: "B", rules: [connect("A")] }], [38, 39, 46, 47]);
mirrored.cells[0] = 1;
assert.equal(place(mirrored, [0], false), null, "a placed mandatory source still pulls the target within reach");
for (const crossBoundary of [false, true]) {
    const options = crossBoundary ? ["A", "B", "C", "outside"] : ["A", "B", "C"];
    const state = board([{ id: "A", rules: [{ ...connect(options, true), crossBoundary }] },
        { id: "B" }, { id: "C" }, { id: "exteriorOwner" }], 7, 1);
    state.cells.set([0, -1, -1, 1, 3, 3, 3]);
    const mask = new Set([0, 1, 2, 3]);
    const external = crossBoundary ? { outside: new Set([4, 5, 6]) } : undefined;
    assert.equal(grid.tetherRooms(state, [0], mask, external), true);
    assert.deepEqual([...state.cells], [0, 0, 0, 1, 3, 3, 3], "tethering routes the available B while C is unplaced");
    assert.deepEqual(grid.unsatisfiedRequired(state, external), []);
}

// Repeated north declarations count once. The southeast cell covers two
// distinct pins, even against a strong advisory preference for the north.
const pinned = pocket([{ id: "A", rules: [at("north"), at("north"), at("south", "east"),
    { type: "at", dir: "north", weight: 100 }, notAt("west")] }], [0, 1, 2, 46, 47]);
assert.deepEqual(place(pinned, [0]), { 0: 47 });
pinned.rooms[0].isHub = true;
pinned.anchorCells = new Set([47]);
assert.deepEqual(place(pinned, [0]), { 0: 1 }, "the reserved anchor and forbidden west wall remain ineligible");
pinned.cells[1] = 1;
assert.deepEqual(place(pinned, [0]), { 0: 46 }, "the isolated north cell still needs space to acquire its other walls");
const enclosed = pocket([{ id: "A", rules: [{ type: "enclosed", required: true }] }], [0, 1]);
assert.equal(place(enclosed, [0]), null);

// Fixed draws on success and bounded failure preserve the normal search's
// score order, seed map and continuation. The 56-room strict search exhausts its node budget.
const ordinary = board([{ id: "A", rules: [at("north", "west")] }, { id: "B", rules: [connect("A")] }, { id: "C" }], 5, 4);
ordinary.rooms.forEach((room, i) => { room.quota = [3, 3, 2][i]; });
const crowded = board(Array.from({ length: 56 }, (_, i) => ({ id: "R" + i })), 8, 7);
for (const { state, expected, draws, next } of [
    { state: ordinary, expected: { 0: 0, 1: 1, 2: 18 }, draws: 23, next: 32 / 47 },
    { state: crowded, expected: null, draws: 9100, next: 40 / 47 },
]) {
    let used = 0;
    const rng = () => (++used * 17 % 47) / 47;
    assert.deepEqual(place(state, state.rooms.map(room => room.index), false, rng), expected);
    assert.equal(used, draws);
    assert.equal(rng(), next);
}

function delivered(dsl, required) {
    const plan = parseDSL("algo grid\n" + dsl);
    assert.deepEqual(plan.errors, []);
    const result = optimizeGrid(plan, { seed: 1 });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.unsatisfied, []);
    const { state, activeIdxs } = result;
    const stats = grid.collectStats(state);
    const verdicts = grid.deliveredRequirements(state, activeIdxs, stats, true);
    assert.equal(verdicts.ruleRows.length, required);
    assert.equal(verdicts.failedRules + verdicts.failedShapes, 0);
    assert.equal(activeIdxs.length, plan.modules.length);
    assert(activeIdxs.every(i => stats.sizes[i] > 0 && grid.regionConnected(state, i)));
    const layout = gridResultToLayout(result);
    assert.deepEqual(layout.rooms.map(r => r.sourceId), plan.modules.map(r => r.id));
    for (const room of layout.rooms) {
        assert(room.w > 0 && room.h > 0 && room.parts.length);
        assert([room.x, room.y, room.w, room.h, room.centerX, room.centerY].every(Number.isFinite));
        assert(room.parts.every(p => [p.x, p.y, p.w, p.h].every(Number.isFinite) && p.w > 0 && p.h > 0));
    }
    return stats;
}
for (const rules of [["only at north south required"], ["only at north required", "only at south required"]]) {
    const { walls } = delivered(["room only area=100", ...rules].join("\n"), rules.length);
    assert(walls[0].north && walls[0].south);
}
const corner = delivered("shapes free\nroom inner\nroom outer\ninner at north west required\nouter at north west required", 2);
assert(corner.walls.every(walls => walls.north && walls.west));
const spans = delivered(["shapes free", "room hub area=250", "room A area=250", "room B area=5", "room C area=5",
    "hub at north south required", "A at north south required", "A connect hub cwl=1 required",
    "B connect hub cwl=1 required", "C connect hub cwl=1 required"].join("\n"), 5);
assert(spans.walls.slice(0, 2).every(walls => walls.north && walls.south), "both hub and dependent recover a full-height room");
const delayed = delivered(["room B area=10000", "room C area=10000", "room A area=1", "room X area=1",
    "B at north west required", "A enclosed required", "X enclosed required",
    "A connect any [B,C] required", "X connect any [B,C] required"].join("\n"), 5);
assert(delayed.walls[0].north && delayed.walls[0].west);
for (const subject of [2, 3]) {
    assert(Object.values(delayed.walls[subject]).every(touches => !touches));
    assert([0, 1].some(partner => delayed.sharedLen(subject, partner) > 0));
}
for (const n of [45, 50, 56]) {
    delivered(Array.from({ length: n }, (_, i) => "room R" + i + " area=1").join("\n"), 0);
}
console.log("Grid seed recovery, partial ANY, physical singleton completion and ordinary draw checks passed.");
finishTest();
