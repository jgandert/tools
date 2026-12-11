// Seed placement must keep its search and random stream while avoiding a
// complete board scan for every candidate/partner reach check.
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { _internals: grid } = require("./grid_optimizer.js");

function random(seed) {
    let state = seed >>> 0;
    const draw = () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ t >>> 15, t | 1);
        t ^= t + Math.imul(t ^ t >>> 7, t | 61);
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    draw.state = () => state;
    return draw;
}
const north = { type: "at", dir: "north", required: true };
const east = { type: "at", dir: "east", required: true };
const connect = (target, extra = {}) => ({ type: "connect", required: true, target, ...extra });
const fixtures = [
    { name: "empty board and a connected pair", rules: [[connect("r1")], [], [{ type: "enclosed", required: true }], [east]],
        W: 8, H: 6, paint: [], expected: [{ 0: 40, 1: 32, 2: 11, 3: 23 }, { 0: 32, 1: 40, 2: 19, 3: 31 }],
        ends: [2327942831, 1312459979], maximumReads: 500 },
    { name: "a target owner has both painted cells and a new seed", rules: [[north], [connect("r0")], [connect(["r0", "r1"], { any: true })], [east]],
        W: 9, H: 6, paint: [[0, 2], [0, 31]], expected: [{ 0: 3, 1: 12, 2: 13, 3: 35 }, { 0: 3, 1: 4, 2: 5, 3: 53 }],
        ends: [2583707619, 4215873541], maximumReads: 600 },
    { name: "mixed local and exterior alternatives plus mirrored pulls", rules: [[connect(["r1", "outside"], { any: true, crossBoundary: true })],
        [connect(["r2", "r3"])], [north], [east]], W: 7, H: 7, paint: [],
        expected: [{ 0: 46, 1: 4, 2: 2, 3: 6 }, { 0: 31, 1: 4, 2: 2, 3: 6 }],
        ends: [2440672625, 3952532453], maximumReads: 2500 },
];

for (const fixture of fixtures) for (const relaxed of [false, true]) {
    const rooms = grid.compileRooms(fixture.rules.map((rules, i) => ({ id: "r" + i, rules })), {}, []);
    rooms.forEach((room, i) => { room.quota = rooms.length - i; });
    const initial = grid.makeState(fixture.W, fixture.H, 1, 1, rooms);
    for (const [owner, cell] of fixture.paint) initial.cells[cell] = owner;
    const cells = Array.from(initial.cells), before = cells.slice();
    let reads = 0;
    const state = { ...initial, cells: new Proxy(cells, { get(array, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return array[key];
    } }) };
    const rng = random(42), result = grid.placeSeeds(rooms.map(room => room.index), state, rng, relaxed);
    assert.deepEqual(result, fixture.expected[Number(relaxed)], fixture.name);
    assert.equal(rng.state(), fixture.ends[Number(relaxed)], "ordered search consumes the established random stream");
    assert.deepEqual(cells, before, "seed placement leaves the live board unchanged");
    assert.ok(reads <= fixture.maximumReads, `${fixture.name}: ${reads} board reads exceed the measured index bound`);
}

// A later call observes the caller's newly painted board. The index must not
// survive a placement invocation or hide a partner's disconnected painted part.
const rooms = grid.compileRooms([{ id: "A", rules: [connect("T")] }, { id: "T" }], {}, []);
rooms.forEach(room => { room.quota = 1; });
const state = grid.makeState(12, 3, 1, 1, rooms);
state.cells[0] = 1;
assert.deepEqual(grid.placeSeeds([0], state, () => .5), { 0: 1 });
state.cells[0] = -1;
state.cells[35] = 1;
assert.deepEqual(grid.placeSeeds([0], state, () => .5), { 0: 11 });
state.cells[0] = 1;
assert.deepEqual(grid.placeSeeds([0], state, () => .5), { 0: 1 });

const crowded = grid.compileRooms(Array.from({ length: 11 }, (_, i) => ({ id: "r" + i, rules: [north] })), {}, []);
crowded.forEach((room, i) => { room.quota = crowded.length - i; });
const failure = grid.makeState(8, 6, 1, 1, crowded), rng = random(42);
assert.equal(grid.placeSeeds(crowded.map(room => room.index), failure, rng), null);
assert.equal(rng.state(), 2833069465, "bounded failure preserves its stopping budget and random stream");
assert.ok(failure.cells.every(owner => owner === -1));
const empty = { ...state, cells: new Proxy([], { get() { throw new Error("empty placement scanned the board"); } }) };
assert.deepEqual(grid.placeSeeds([], empty, () => { throw new Error("empty placement consumed randomness"); }), {});
console.log("grid seed index: ordered placements, painted/seeded targets, call-local refresh and board-read bounds passed");
finishTest();
