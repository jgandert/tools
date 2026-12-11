"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, gridResultToLayout, _internals: I } = require("./grid_optimizer.js");

const local = { exports: {} };
Function("module", "exports", fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8")
    .replace("const _internals = {", "const _internals = { subdivide, renderAscii,"))(local, local.exports);
const { subdivide, renderAscii } = /** @type {any} */ (local.exports)._internals;

// Every physical branch stays only 4 x 3 cells wide while its registered
// ancestors accumulate. A real sole-child publication must retain its owner.
function stagedBoard(total) {
    const leaf = branch => branch + 64 * Math.floor((total - 1 - branch) / 64);
    const rooms = Array.from({ length: total }, (_, index) => ({
        index, id: "R" + index, area: 1, quota: 12, rules: [], rect: true, inside: undefined,
        parent: index === 0 ? -1 : index <= 64 ? 0 : index - 64,
    }));
    const state = I.makeState(32, 24, 1, 1, rooms);
    for (let cell = 0; cell < state.cells.length; cell++) {
        const x = cell % 32, y = Math.floor(cell / 32);
        state.cells[cell] = leaf(1 + Math.floor(x / 4) + 8 * Math.floor(y / 3));
    }
    const subject = leaf(1);
    rooms[subject].inside = { config: {}, modules: [{ id: "new-child", area: 1 }] };
    return { state, subject };
}

for (const nextOwner of [32767, 32768, 65536]) {
    const { state, subject } = stagedBoard(nextOwner);
    const before = [...state.cells];
    assert.equal(I.solveInside(state, subject, [], 1), null);
    assert.equal(state.rooms.length, nextOwner + 1);
    assert.equal(state.rooms[nextOwner].parent, subject);
    assert.deepEqual([...state.cells], before.map(owner => owner === subject ? nextOwner : owner));
    assert.equal(state.cells.filter(owner => owner === nextOwner).length, 12);
    assert.ok(I.regionConnected(state, nextOwner));
    const originalWidth = state.W, originalHeight = state.H;
    const published = [...state.cells];
    subdivide(state);
    assert.equal(state.W, originalWidth * 2);
    assert.equal(state.H, originalHeight * 2);
    for (let y = 0; y < state.H; y++) for (let x = 0; x < state.W; x++) {
        assert.equal(state.cells[y * state.W + x], published[Math.floor(y / 2) * originalWidth + Math.floor(x / 2)]);
    }
}

// The registration guard uses the same observed array that compilation uses;
// it introduces no additional live declaration read on a successful path.
{
    let reads = 0;
    const child = { id: "child", area: 1 };
    const parent = { id: "parent", area: 1, inside: { config: {}, get modules() {
        reads++;
        return [child];
    } } };
    const rooms = I.compileRooms([parent], {}, []), state = I.makeState(2, 1, 1, 1, rooms);
    state.cells.fill(0);
    reads = 0;
    assert.equal(I.solveInside(state, 0, [], 0), null);
    assert.equal(reads, 3);
    assert.deepEqual([...state.cells], [1, 1]);
}

// Capacity is checked before touching declarations or painting a wrapped ID.
{
    const parent = { id: "root", parent: -1, inside: { config: {}, modules: [{
        get id() { throw new Error("a rejected declaration must remain unread"); },
    }] } };
    const rooms = [parent];
    rooms.length = 0x80000000;
    const state = I.makeState(1, 1, 1, 1, rooms);
    state.cells[0] = 0;
    const cells = state.cells;
    assert.match(I.solveInside(state, 0, [], 0), /registered owner capacity/);
    assert.equal(state.rooms, rooms);
    assert.equal(state.cells, cells);
    assert.equal(state.cells[0], 0);
    assert.equal(parent["childIdxs"], undefined);
}

function decodeAscii(state, active, ascii) {
    const lines = ascii.split("\n"), boardRows = lines.filter(line => line.startsWith("  |"));
    assert.equal(boardRows.length, state.H);
    const legendAt = lines.indexOf("Legend (cells / quota):");
    const tokens = lines.slice(legendAt + 1, legendAt + 1 + active.length).map(line => line.trim().split(/\s+/)[0]);
    assert.equal(new Set(tokens).size, active.length, "each displayed room has a distinct token");
    const width = tokens.length ? tokens[0].length : 1;
    assert.ok(tokens.every(token => token.length === width && !/null|undefined/.test(token)));
    const decoded = [];
    for (const row of boardRows) {
        assert.equal(row.length, state.W * width + 4);
        const body = row.slice(3, -1);
        for (let x = 0; x < state.W; x++) {
            const token = body.slice(x * width, (x + 1) * width);
            decoded.push(/^\.+$/.test(token) ? -1 : active[tokens.indexOf(token)]);
        }
    }
    for (const frame of lines.filter(line => /^  -+$/.test(line))) assert.equal(frame.length, state.W * width + 4);
    assert.deepEqual(decoded, [...state.cells], "the printed map and legend recover the real owners");
    return width;
}

// Exercise the alphabet boundary, an empty cell, reordered active indices,
// and the next token-width boundary without depending on the token formula.
for (const count of [1, 62, 63, 1297]) {
    const rooms = I.compileRooms(Array.from({ length: count }, (_, i) => ({ id: "room" + i, area: 1 })), {}, []);
    const state = I.makeState(count + 1, 1, 1, 1, rooms);
    for (let i = 0; i < count; i++) { state.cells[i] = i; rooms[i].quota = 1; }
    const active = rooms.map(room => room.index).reverse(), stats = I.collectStats(state);
    const verdicts = I.deliveredRequirements(state, active, stats, true);
    const width = decodeAscii(state, active, renderAscii(state, active, stats, verdicts));
    assert.equal(width, count <= 62 ? 1 : count <= 1296 ? 2 : 3);
}

const parsed = parseDSL(["algo grid", "room wing area=9", "room rest area=100", "inside wing {",
    ...Array.from({ length: 62 }, (_, i) => `room c${i} area=1`), "}"].join("\n"));
assert.deepEqual(parsed.errors, []);
const result = optimizeGrid(parsed, { seed: 0, lookahead: 0, stageHook() {} });
assert.equal(result.error, undefined);
assert.equal(result.activeIdxs.length, 63);
assert.deepEqual(result.unsatisfied, []);
assert.equal(decodeAscii(result.state, result.activeIdxs, result.ascii), 2);
assert.ok(gridResultToLayout(result).rooms.every(room => room.parts.length > 0));
console.log("Registered owners, refinement, capacity rollback and ASCII maps passed.");
finishTest();
