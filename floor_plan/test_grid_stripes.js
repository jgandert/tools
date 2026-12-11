const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { optimizeGrid, _internals: I } = require("./grid_optimizer.js");

function compositions(lines, rooms) {
    if (rooms === 1) return [[lines]];
    const result = [];
    for (let first = 1; first <= lines - rooms + 1; first++) {
        for (const tail of compositions(lines - first, rooms - 1)) result.push([first, ...tail]);
    }
    return result;
}

function fits(counts, doorLines, lo, hi) {
    let start = 0;
    return counts.every((count, i) => {
        const end = start + count;
        const overlap = Math.max(0, Math.min(end, hi + 1) - Math.max(start, lo));
        start = end;
        return count >= 1 && overlap >= doorLines[i];
    });
}

// For each cut, find the earliest line with nearest cumulative cell weight.
// Among physically feasible complete partitions, prefer the closest such
// line for the first cut, then the second, and so on.
function referenceCuts(lineCells, quotas, feasible) {
    if (!feasible.length) return null;
    const prefix = [0];
    for (const cells of lineCells) prefix.push(prefix.at(-1) + cells);
    const quotaSum = quotas.reduce((sum, quota) => sum + quota, 0);
    let target = 0;
    for (let i = 0; i + 1 < quotas.length; i++) {
        target += quotas[i] / quotaSum * prefix.at(-1);
        const distance = prefix.map(cells => Math.abs(cells - target));
        const ideal = distance.indexOf(Math.min(...distance));
        const errors = feasible.map(counts => Math.abs(counts.slice(0, i + 1).reduce((a,b) => a + b, 0) - ideal));
        const minimum = Math.min(...errors);
        feasible = feasible.filter((_, j) => errors[j] === minimum);
    }
    return feasible[0];
}

let observations = 0;
for (let lines = 2; lines <= 7; lines++) {
    for (let rooms = 2; rooms <= Math.min(lines, 4); rooms++) {
        const partitions = compositions(lines, rooms);
        for (let code = 0; code < 3 ** rooms; code++) {
            const doors = Array.from({ length: rooms }, (_, i) => Math.floor(code / 3 ** i) % 3);
            for (let lo = 0; lo < lines; lo++) for (let hi = lo; hi < lines; hi++) {
                const valid = partitions.filter(counts => fits(counts, doors, lo, hi));
                const quotas = doors.map((_, i) => 1 + (code + lo + i) % 5);
                for (const weights of [Array(lines).fill(1), Array.from({ length: lines }, (_, i) => (code + i) % 4)]) {
                    assert.deepEqual(I.bandLineCounts(weights, quotas, doors, lo, hi),
                        referenceCuts(weights, quotas, valid));
                    observations++;
                }
            }
        }
    }
}
assert.deepEqual(I.bandLineCounts([1,1,1,1,1], [3,1,1], [1,0,1], 1, 3), [2,1,2]);

function board(rows, quotas) {
    const rooms = I.compileRooms(quotas.map((_, i) => ({ id: "room" + i })), {}, []);
    rooms.forEach((room, i) => { room.quota = quotas[i]; });
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}
function door(state, child, name, width, local = []) {
    state.rooms[child].rules.push({ subject: child, kind: "connect", required: true,
        weight: 1, any: local.length > 0, targets: local, externalTargets: [name], cwl: width });
}
function stripes(state, children, exterior, expected = true) {
    const saved = state.cells.slice();
    const mask = new Set([...saved.keys()].filter(i => children.includes(saved[i])));
    const candidate = I.stripeCandidates(state, children, mask, exterior);
    assert.deepEqual(state.cells, saved);
    if (!expected) {
        assert.equal(candidate, null);
        return;
    }
    assert.ok(candidate);
    assert.equal(candidate.unsat, 0);
    const result = { ...state, cells: candidate.cells };
    assert.ok(I.validChildPartition(result, children, mask, saved));
    assert.deepEqual(I.unsatisfiedRequired(result, exterior), []);
}

// Unequal demands fit one physical four-cell wall, including duplicate
// requirements on the same child. Separate left/right targets need no window.
{
    const state = board([[0,2],[1,2],[1,2],[1,2]], [1,3,4]);
    door(state, 0, "hall", 1);
    door(state, 1, "hall", 1);
    door(state, 1, "hall", 3);
    stripes(state, [0,1], { hall: new Set([1,3,5,7]) });
    const twoSides = board([[2,0,1,3]], [1,1,1,1]);
    door(twoSides, 0, "left", 1);
    door(twoSides, 1, "right", 1);
    const exterior = { left: new Set([0]), right: new Set([3]) };
    stripes(twoSides, [0,1], exterior);
    for (const room of twoSides.rooms.slice(0, 2)) {
        room.rules[0].any = true;
        room.rules[0].externalTargets = ["left", "right"];
    }
    stripes(twoSides, [0,1], exterior);
    // One exterior-door child can occupy the end perpendicular stripe.
    const single = board([[2,0,1]], [1,1,1]);
    door(single, 0, "hall", 1);
    stripes(single, [0,1], { hall: new Set([0]) });
}
// A perpendicular end-band can reach the entire one-cell wall, including
// when four children compete for the candidate budget.
for (const width of [1, 2]) {
    const state = board([[4,0,1,2,3]], [1,1,1,1,1]);
    door(state, 0, "hall", width);
    stripes(state, [0,1,2,3], { hall: new Set([0]) }, width === 1);
}
// A single named exterior can also wrap around a connected parent.
{
    const s = board([[2,2,2,2],[2,0,1,2]], [1,1,6]);
    door(s, 0, "hall", 1);
    door(s, 1, "hall", 1);
    stripes(s, [0,1], { hall: new Set([0,1,2,3,4,7]) });
}
// Each 20-edge door uses half the 40-edge Hall. Remote can lie beyond Hall,
// be unavailable, or touch the opposite side in one or many short segments.
for (const remote of ["registered", "empty", "missing", "short", "segmented"]) {
    const names = remote === "missing" ? ["Wing", "Hall"] : ["Wing", "Hall", "Remote"];
    const narrow = remote === "short" || remote === "segmented";
    if (narrow) {
        const fillers = remote === "short" ? 1 : 20;
        for (let i = 0; i < fillers; i++) names.push("filler" + i);
    }
    const rooms = I.compileRooms(names.map(id => ({ id, area: 40 })), {}, []);
    rooms[0].inside = { config: {}, modules: [39,1].map(area => ({
        id: "child" + area, area, shape: "rect", shapeRequired: true, rules: [{
            type: "connect", target: ["Hall", "Remote"], any: true,
            required: true, crossBoundary: true, cwl: 20,
        }],
    })) };
    const rows = Array.from({ length: 40 }, (_, y) => {
        if (remote === "short") return [2, y === 0 ? 2 : 3, 0, 1];
        if (remote === "segmented") return [2, y % 2 ? 3 + Math.floor(y / 2) : 2, 0, 1];
        return remote === "registered" ? [0,1,2] : [0,1];
    });
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    if (narrow) {
        for (const room of rooms) assert.ok(I.regionConnected(state, room.index));
        assert.equal(I.straightSharedRun(state, 0, 2), 1);
    }
    const saved = state.cells.slice();
    const mask = new Set([...saved.keys()].filter(i => saved[i] === 0));
    assert.equal(I.solveInside(state, 0, [], 1), null);
    const children = state.rooms[0].childIdxs;
    for (const child of children) assert.equal(state.cells.filter(owner => owner === child).length, 20);
    assert.ok(I.validChildPartition(state, children, mask, saved));
    assert.deepEqual(I.requiredShapeViolations(state, children), []);
    assert.deepEqual(I.unsatisfiedRequired(state), []);
}
// The same one-edge Remote can still serve the narrower declaration.
{
    const state = board([[2,0,1,3],[2,0,1,4]], [2,2,2,1,1]);
    for (const child of [0,1]) {
        door(state, child, "hall", 2 - child, [child]);
        state.rooms[child].rules[0].externalTargets.push("remote");
    }
    stripes(state, [0,1], { hall: new Set([0,4]), remote: new Set([3]) });
}
// An explicit region inside the parent can border the other child after
// the split. Both children may reach different physical targets.
{
    const state = board([[2,0,1]], [1,1,1]);
    door(state, 0, "hall", 1);
    door(state, 1, "hall", 1, [1]);
    state.rooms[1].rules[0].externalTargets.push("inside");
    stripes(state, [0,1], { hall: new Set([0]), inside: new Set([1]) });
}
// A registered sibling's logical footprint wins over a conflicting supplied
// exterior alias. All hallway paint may already belong to a descendant.
{
    const s = board([[0,4],[1,4]], [1,1,2,2,2]);
    s.rooms[0].parent = s.rooms[1].parent = 3;
    s.rooms[4].parent = 2;
    door(s, 0, "room2", 1);
    door(s, 1, "room2", 1);
    stripes(s, [0,1], { room2: new Set([1]) });
    stripes(s, [0,1], {});
}
// A child cannot meet an existential door via its own paint. After the
// self-only local alternatives are removed, four slots cannot fit on three.
for (const self of [true, false]) {
    const state = board([[0,0,2],[0,0,2],[1,1,2]], [4,2,3]);
    door(state, 0, "hall", 2, [self ? 0 : 1]);
    door(state, 1, "hall", 2, [self ? 1 : 0]);
    stripes(state, [0,1], { hall: new Set([2,5,8]) }, !self);
}
// Seven edges at pitch 10.1 meet the authored tolerance boundary. The next
// binary64 width needs an eighth edge. Only pitch along the contact matters.
{
    const boundary = 70.700001, pitch = 10.1;
    const value = new DataView(new ArrayBuffer(8));
    value.setFloat64(0, boundary);
    const bits = value.getBigUint64(0);
    for (const offset of [-1, 0, 1]) {
        value.setBigUint64(0, bits + BigInt(offset));
        const width = value.getFloat64(0);
        const fitsSeven = width - 7 * pitch <= 1e-6;
        assert.equal(fitsSeven, offset <= 0);
        for (const vertical of [true, false]) for (const transversePitch of [1, pitch, 100]) {
            const half = Array.from({ length: 14 }, (_, i) => i < 7 ? 0 : 1);
            const rows = vertical ? half.map(owner => [owner, 2]) : [half, Array(14).fill(2)];
            const state = board(rows, [7,7,14]);
            state.cellW = vertical ? transversePitch : pitch;
            state.cellH = vertical ? pitch : transversePitch;
            door(state, 0, "hall", width, [0]);
            door(state, 1, "hall", width, [1]);
            const hall = new Set([...state.cells.keys()].filter(i => state.cells[i] === 2));
            const exterior = { hall };
            assert.equal(I.unsatisfiedRequired(state, exterior).length, fitsSeven ? 0 : 2);
            stripes(state, [0,1], exterior, fitsSeven);
        }
    }
}
// Both axes have four lines on the U. Across its arms, individual bands
// disconnect. The allocation cap must leave the other axis represented.
for (const rows of [
    [[0,1,2,3]], [[0],[1],[2],[3]],
    [[0,4,4,3],[0,4,4,3],[0,4,4,3],[0,1,2,3]],
    [[0,0,0,0],[4,4,4,1],[4,4,4,2],[3,3,3,3]],
]) {
    const state = board(rows, [2.5,2.5,2.5,2.5,6]);
    stripes(state, [0,1,2,3], {});
}
// Exercise the normal public nested construction and native authored doors.
{
    const result = optimizeGrid({ config: {}, modules: [
        { id: "Wing", area: 400, shape: "rect", rules: [
            { type: "connect", target: "Hall", required: true, cwl: 1 },
        ], inside: { config: {}, modules: [1,3].map(width => ({
            id: "child" + width, area: 100 * width, shape: "rect", shapeRequired: true,
            rules: [{ type: "connect", target: "Hall", required: true, crossBoundary: true, cwl: width }],
        })) } }, { id: "Hall", area: 400, shape: "rect" },
    ] }, { seed: 7, lookahead: 0 });
    assert.ok(!result.error, result.error);
    assert.deepEqual(result.unsatisfied, []);
    assert.equal(result.requiredTotal, 5);
    for (const child of result.state.rooms[0].childIdxs) assert.ok(I.regionConnected(result.state, child));
}
console.log("Grid stripe geometry and " + observations + " independent bounded allocations passed.");
finishTest();
