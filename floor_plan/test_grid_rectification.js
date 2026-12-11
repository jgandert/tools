const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { _internals: I } = require("./grid_optimizer.js");
function board(rows, modules, quotas = []) {
    const rooms = I.compileRooms(modules, {}, []);
    rooms.forEach((room, i) => { room.quota = quotas[i] ?? 1; });
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}
const modules = [
    { id: "A", shape: "rect", shapeRequired: true }, { id: "B", shape: "rect" },
    { id: "C", shape: "free" }, { id: "D", shape: "free" },
];

// The first board already satisfies the hard rectangle. In the second, the
// best board exists between A's and B's turns, never at a full sweep boundary.
for (const rows of [
    [[0, 0, 2], [0, 0, 1], [3, 1, 1]],
    [[0, 0, 2], [0, 1, 1], [3, 1, 1]],
]) {
    const state = board(rows, modules, [4, 3, 1, 1]);
    I.rectify(state, [0, 1, 2, 3]);
    assert.ok(I.isRectangle(state, 0));
    assert.deepEqual([...state.cells], [0, 0, 2, 0, 0, 1, 3, 1, 1]);
    for (let r = 0; r < state.rooms.length; r++) assert.ok(I.regionConnected(state, r));
}

// A construction frontage can be stricter than its native authored door.
// Even without a required rectangle, rectification must keep that native win.
{
    const state = board([[2, 2, 0], [2, 1, 0], [2, 0, 0]], [
        { id: "A", rules: [{ type: "connect", target: ["B"], cwl: 1, required: true }] },
        { id: "B" }, { id: "C" },
    ], [4, 1, 4]);
    state.rooms[0].rules[0].origCwl = 1;
    state.rooms[0].rules[0].cwl = 4;
    assert.ok(state.rooms.every(room => !room.shapeRequired));
    assert.equal(I.deliveredRequiredViolationCount(state, [0, 1, 2]), 0);
    I.rectify(state, [0, 1, 2]);
    assert.equal(I.deliveredRequiredViolationCount(state, [0, 1, 2]), 0);
}

// Free claims can change a required far verdict; keep the incoming success.
{
    const state = board([[1, -1, 0], [2, 0, 0]], [
        { id: "A" }, { id: "B", rules: [{ type: "far", target: ["A"], required: true }] }, { id: "C" },
    ]);
    assert.equal(I.deliveredRequiredViolationCount(state, [0, 1, 2]), 0);
    I.rectify(state, [0, 1, 2]);
    assert.equal(I.deliveredRequiredViolationCount(state, [0, 1, 2]), 0);
    assert.equal(state.cells[1], -1);
}

// Supplied exterior cells belong to this declaring scope. Losing one shape
// can be the better native hard outcome when it gains two authored doors.
{
    const rows = ["FFQAAF", "BFEAAT", "BFFBFF", "BBBBFF"];
    const state = board(rows.map(row => [...row].map(ch => "ABEFQT".indexOf(ch))), [
        { id: "A", shapeRequired: true, rules: ["Q", "T"].map(target =>
            ({ type: "connect", target: [target], cwl: 1, required: true })) },
        { id: "B", rules: [0.5, 1].map(cwl =>
            ({ type: "connect", target: ["door"], cwl, required: true, crossBoundary: true })) },
        { id: "exterior", shape: "free" }, { id: "filler", shape: "free" },
        { id: "Q", shape: "free" }, { id: "T", shape: "free" },
    ]);
    const before = state.cells.slice();
    const mask = new Set([...before.keys()].filter(i => before[i] < 2));
    const ext = { door: new Set([...before.keys()].filter(i => before[i] === 2)) };
    const sizes = I.collectStats(state).sizes;
    state.rooms.forEach((room, i) => { room.quota = sizes[i]; });
    const total = () => {
        const width = I.straightSharedRun(state, 1, ext.door);
        return Number(!I.isRectangle(state, 0)) + Number(width < 0.5) + Number(width < 1);
    };
    assert.equal(total(), 2);
    I.rectify(state, [0, 1], ext, mask);
    assert.equal(total(), 1);
    assert.ok([...before.keys()].every(i => mask.has(i) || state.cells[i] === before[i]));
}

// A frontage target must be foreign. The room's own interior supplies no seam.
{
    const state = board([[0, 0, 1], [0, 0, 1]], [{ id: "P" }, { id: "other" }]);
    const guide = { targets: new Set([0]), need: 2, cwl: 1 };
    state.rooms[0].extKidTopShare = 0.5;
    assert.equal(I.straightFrontageRun(state, 0, guide.targets), 0);
    assert.equal(I.frontageShortfall(state, 0, guide), 2);
    guide.targets.add(1);
    assert.equal(I.straightFrontageRun(state, 0, guide.targets), 2);
    assert.equal(I.frontageShortfall(state, 0, guide), 0);
}

// Independent edge groups measure physical seams; a padded subject box must
// produce exactly the same axis runs as scanning the complete board.
function edgeRuns(state, subject, targets) {
    const groups = new Map();
    const add = (axis, line, offset, a, b) => {
        const eligible = owner => owner >= 0 && owner !== subject && targets.includes(owner);
        if (!((a === subject && eligible(b)) || (b === subject && eligible(a)))) return;
        const key = axis + ":" + line;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(offset);
    };
    for (let i = 0; i < state.cells.length; i++) {
        const x = i % state.W, y = Math.floor(i / state.W);
        if (x + 1 < state.W) add("v", x + 1, y, state.cells[i], state.cells[i + 1]);
        if (y + 1 < state.H) add("h", y + 1, x, state.cells[i], state.cells[i + state.W]);
    }
    const best = { vRun: 0, hRun: 0 };
    for (const [key, positions] of groups) {
        positions.sort((a, b) => a - b);
        let run = 0, previous = -2;
        for (const position of positions) {
            run = position === previous + 1 ? run + 1 : 1;
            previous = position;
            best[key[0] + "Run"] = Math.max(best[key[0] + "Run"], run);
        }
    }
    return best;
}
for (let encoded = 0; encoded < 3 ** 6; encoded++) {
    let remaining = encoded;
    const rows = Array.from({ length: 2 }, () => Array.from({ length: 3 }, () => {
        const value = remaining % 3;
        remaining = Math.floor(remaining / 3);
        return value;
    }));
    const state = board(rows, [{ id: "a" }, { id: "b" }, { id: "c" }]);
    const stats = I.collectStats(state);
    for (const targets of [[0], [1], [0, 1], [2]]) {
        const eligible = new Set(targets);
        for (const subject of [0, 1]) {
            const full = {}, bounded = {};
            I.straightFrontageRun(state, subject, eligible, full);
            I.straightFrontageRun(state, subject, eligible, bounded, stats.bbox[subject]);
            const expected = edgeRuns(state, subject, targets);
            assert.deepEqual({ vRun: full.vRun, hRun: full.hRun }, expected);
            assert.deepEqual(bounded, full);
        }
    }
}
console.log("Grid rectification and 5,832 independent exterior-frontage observations passed.");
finishTest();
