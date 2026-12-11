"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { optimizeGrid, gridResultToLayout, _internals: I } = require("./grid_optimizer.js");
function board(W, H, cells, pitch = 1, heightPitch = pitch) {
    const count = Math.max(...cells) + 1;
    const rooms = I.compileRooms(Array.from({ length: count }, (_, i) => ({ id: "R" + i, area: 1 })), {}, []);
    const state = I.makeState(W, H, pitch, heightPitch, rooms);
    state.cells.set(cells);
    for (const room of rooms) room.quota = cells.filter(owner => owner === room.index).length || 1;
    return state;
}
function delivered(state, activeIdxs = state.rooms.filter(room => state.cells.includes(room.index)).map(room => room.index)) {
    return gridResultToLayout({ state, activeIdxs, warnings: [], unsatisfied: [], seed: 7, attempt: 0 });
}
function verify(state, layout, activeIdxs) {
    const xEdges = Array.from({ length: state.W + 1 }, (_, x) => x * state.cellW);
    const yEdges = Array.from({ length: state.H + 1 }, (_, y) => y * state.cellH);
    const xIndex = new Map(xEdges.map((value, i) => [value, i]));
    const yIndex = new Map(yEdges.map((value, i) => [value, i]));
    const reconstructed = new Array(state.cells.length).fill(-1);
    assert.equal(layout.rooms.length, activeIdxs.length);
    for (let r = 0; r < activeIdxs.length; r++) {
        const owner = activeIdxs[r], room = layout.rooms[r];
        assert.equal(room.sourceId, state.rooms[owner].id);
        assert.ok(room.parts.length > 0);
        let x0 = state.W, y0 = state.H, x1 = 0, y1 = 0;
        for (const part of room.parts) {
            assert.ok([part.x, part.y, part.w, part.h].every(Number.isFinite));
            assert.ok(part.w > 0 && part.h > 0);
            const left = xIndex.get(part.x), right = xIndex.get(part.x + part.w);
            const top = yIndex.get(part.y), bottom = yIndex.get(part.y + part.h);
            assert.ok(left !== undefined && right !== undefined && top !== undefined && bottom !== undefined,
                "both reconstructed part edges must be the shared canonical lattice coordinates");
            assert.ok(left < right && top < bottom);
            x0 = Math.min(x0, left); x1 = Math.max(x1, right);
            y0 = Math.min(y0, top); y1 = Math.max(y1, bottom);
            for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
                const index = y * state.W + x;
                assert.equal(reconstructed[index], -1, "parts must not overlap");
                assert.equal(state.cells[index], owner, "each covered cell belongs to this room");
                reconstructed[index] = owner;
            }
        }
        assert.equal(room.x, xEdges[x0]); assert.equal(room.y, yEdges[y0]);
        assert.equal(room.w, xEdges[x1] - xEdges[x0]);
        assert.equal(room.h, yEdges[y1] - yEdges[y0]);
        assert.ok(Number.isFinite(room.centerX) && Number.isFinite(room.centerY));
        if (Number.isFinite(xEdges[x0] + xEdges[x1])) assert.equal(room.centerX, (xEdges[x0] + xEdges[x1]) / 2);
        if (Number.isFinite(yEdges[y0] + yEdges[y1])) assert.equal(room.centerY, (yEdges[y0] + yEdges[y1]) / 2);
        assert.ok(room.centerX >= xEdges[x0] && room.centerX <= xEdges[x1]);
        assert.ok(room.centerY >= yEdges[y0] && room.centerY <= yEdges[y1]);
    }
    assert.deepEqual(reconstructed, [...state.cells]);
}

// A straightforward per-owner reference checks the ordinary unit-pitch
// first-encounter order independently from the grouped board scan.
function unitParts(state, owner) {
    const parts = [];
    for (let y = 0; y < state.H; y++) {
        for (let x = 0; x < state.W; x++) {
            if (state.cells[y * state.W + x] !== owner) continue;
            const start = x;
            while (x + 1 < state.W && state.cells[y * state.W + x + 1] === owner) x++;
            const width = x - start + 1;
            const above = parts.find(part => part.x === start && part.w === width && part.y + part.h === y);
            if (above) above.h++;
            else parts.push({ x: start, y, w: width, h: 1 });
        }
    }
    return parts;
}
for (let mask = 1; mask < 511; mask++) {
    const state = board(3, 3, Array.from({ length: 9 }, (_, i) => (mask >> i) & 1));
    const layout = delivered(state, [1, 0]);
    verify(state, layout, [1, 0]);
    assert.deepEqual(layout.rooms[0].parts, unitParts(state, 1));
    assert.deepEqual(layout.rooms[1].parts, unitParts(state, 0));
}

let intervals = 0, splitIntervals = 0;
for (const pitch of [Number.MIN_VALUE, 1e-160, 0.1, 0.2, Math.PI, 1.3, Math.sqrt(2) / 24, 1e154]) {
    for (let lo = 0; lo < 40; lo++) for (let hi = lo + 1; hi <= 40; hi++) {
        const cells = Array.from({ length: 40 }, (_, i) => i < lo ? 0 : i < hi ? 1 : 2);
        const state = board(40, 1, cells, pitch);
        const ids = [...new Set(cells)];
        const layout = delivered(state, ids);
        verify(state, layout, ids);
        const horizontalParts = layout.rooms.find(room => room.sourceId === "R1").parts.length;
        if (horizontalParts > 1) splitIntervals++;
        const attainable = lo * pitch + (hi * pitch - lo * pitch) === hi * pitch;
        if (attainable) assert.equal(horizontalParts, 1, "an attainable fractional span remains one piece");
        else assert.ok(horizontalParts > 1);
        // Transposition exercises vertical merges instead of horizontal runs.
        const vertical = board(1, 40, cells, pitch);
        const verticalLayout = delivered(vertical, ids);
        verify(vertical, verticalLayout, ids);
        const verticalParts = verticalLayout.rooms.find(room => room.sourceId === "R1").parts.length;
        if (attainable) assert.equal(verticalParts, 1, "attainable vertical merges remain one piece");
        else assert.ok(verticalParts > 1);
        intervals++;
    }
}
assert.ok(splitIntervals > 0, "unattainable merged spans must exercise the splitting branch");

// The known [2,7] span cannot reach its rounded far edge with one width.
const example = board(10, 10, Array.from({ length: 100 }, (_, i) => {
    const x = i % 10, y = Math.floor(i / 10);
    return x >= 2 && x < 7 && y >= 2 && y < 7 ? 1 : 0;
}), 0.1);
const exampleLayout = delivered(example, [0, 1]);
verify(example, exampleLayout, [0, 1]);
assert.ok(exampleLayout.rooms[1].parts.length > 1);
assert.equal(exampleLayout.rooms[1].w, 0.7000000000000001 - 0.2);

for (const area of [1, 1e308]) {
    const result = optimizeGrid({ config: {}, modules: [{ id: "A", area }, { id: "B", area }] }, { seed: 0, lookahead: 0 });
    assert.ok(!result.error);
    verify(result.state, gridResultToLayout(result), result.activeIdxs);
}
const single = optimizeGrid({ config: {}, modules: [{ id: "A", area: 1 }] }, { seed: 0, lookahead: 0 });
const singleLayout = gridResultToLayout(single);
assert.equal(singleLayout.rooms[0].h, singleLayout.canvasH);

// Finite canonical endpoints can have an overflowing sum. This diagnostic
// board still has a finite canvas, exact fragments and representable centers.
for (const { W, H } of [{ W: 2, H: 1 }, { W: 1, H: 2 }]) {
    const largePitch = board(W, H, [0, 1], Number.MAX_VALUE / 2);
    const largeLayout = delivered(largePitch, [0, 1]);
    verify(largePitch, largeLayout, [0, 1]);
    assert.equal(W === 2 ? largeLayout.canvasW : largeLayout.canvasH, Number.MAX_VALUE);
    assert.equal(W === 2 ? largeLayout.rooms[1].centerX : largeLayout.rooms[1].centerY, 1.3482698511467367e308);
}

// Measure the grouping helper independently of score calculation: each owner
// entry is read once, even when every column belongs to a different room.
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const grouped = new Function("module", source.replace("const _internals = {", "const _internals = { gridParts,") +
    "\nreturn module.exports._internals.gridParts;")({ exports: {} });
const wide = board(32, 24, Array.from({ length: 768 }, (_, i) => i % 32));
let reads = 0;
const observed = new Proxy(wide.cells, { get(target, key) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, target);
} });
const records = grouped({ ...wide, cells: observed }, wide.rooms.map(room => room.index));
assert.equal(reads, 768);
assert.equal(records.size, 32);
assert.ok([...records.values()].every(region => region.parts.length === 1));
console.log(`Grid fragment coverage/order, ${intervals * 2} physical intervals and one-pass owner reads passed.`);
finishTest();
