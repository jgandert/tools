const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { assignCoordinates, checkBoundariesOnTree, evaluateCost, isValidNPE } = require("./sa_optimized.js");
const assignInPlace = vm.runInNewContext(readFileSync(require.resolve("./sa_optimized.js"), "utf8") + "\nassignCoordinatesInPlace");

let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }

// Start with known rectangles. The tree encodes their physical cuts, so the
// expected geometry and exposed edges are available independently of either walk.
const tiles = [];
function partition(x, y, w, h, depth) {
    if (depth === 0) {
        const id = tiles.length === 0 ? "__proto__" : tiles.length;
        tiles.push({ id, x, y, w, h });
        return { node: { type: "leaf", id }, shape: { w, h } };
    }
    const fraction = depth % 3 === 0 ? .25 : depth % 3 === 1 ? .75 : .5;
    const horizontal = depth % 2 === 0;
    const cut = (horizontal ? h : w) * fraction;
    const left = horizontal ? partition(x, y, w, cut, depth - 1) : partition(x, y, cut, h, depth - 1);
    const right = horizontal ? partition(x, y + cut, w, h - cut, depth - 1) : partition(x + cut, y, w - cut, h, depth - 1);
    return { node: { type: horizontal ? "H" : "V", left: left.node, right: right.node },
        shape: { w, h, leftShape: left.shape, rightShape: right.shape } };
}
const { node, shape } = partition(0, 0, 256, 128, 6);
for (const [width, height] of [[undefined, undefined], [32, undefined], [undefined, 48], [37, 93], [0, 0]]) {
    const expected = tiles.map(tile => {
        const sx = (width ?? 256) / 256, sy = (height ?? 128) / 128;
        const x = -13 + tile.x * sx, y = 5 + tile.y * sy, w = tile.w * sx, h = tile.h * sy;
        return { id: tile.id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 };
    });
    equal(assignCoordinates(node, shape, -13, 5, width, height), expected, "scaled rectangles keep their geometry and left-first order");

    const destinations = expected.map(room => ({ id: room.id }));
    const inherited = Object.fromEntries(destinations.slice(0, 5).map(room => [room.id, room]));
    const map = Object.assign(Object.create(inherited), Object.fromEntries(destinations.slice(6).map(room => [room.id, room])));
    equal(assignInPlace(node, shape, -13, 5, width, height, map), undefined, "the cached writer returns after filling the supplied map");
    equal(destinations, expected.map((room, i) => i === 5 ? { id: room.id } : room), "inherited destinations are written and a missing destination is skipped");
    equal(destinations.every((room, i) => i === 5 ? !Object.hasOwn(map, room.id) : map[room.id] === room), true, "every cached room keeps its identity");
}

const directions = ["north", "south", "east", "west"];
for (const tile of tiles) {
    const touches = [tile.y === 0, tile.y + tile.h === 128, tile.x + tile.w === 256, tile.x === 0];
    for (let mask = 0; mask < 16; mask++) {
        const flags = directions.map((_, i) => Boolean(mask & (1 << i)));
        const outer = Object.fromEntries(directions.map((dir, i) => [dir, flags[i]]));
        const exposed = directions.filter((_, i) => flags[i] && touches[i]);
        for (const dirs of [["north"], ["south"], ["east"], ["west"], ["edge"], ["north", "west"]]) {
            const ok = dirs.every(dir => dir === "edge" ? exposed.length > 0 : exposed.includes(dir));
            const map = { [tile.id]: { rules: [{ type: "at", required: true, dir: dirs }] } };
            equal(checkBoundariesOnTree(node, ...flags, map), ok, "positional bounds match the known rectangle edges");
            equal(checkBoundariesOnTree(node, outer, map), ok, "named bounds match the same geometric oracle");
        }
    }
}

function liveSiblings() {
    const reads = [];
    let replaced = false;
    function leaf(id) {
        return { type: "leaf", get id() {
            reads.push(id);
            if (id === "B") replaced = true;
            return id;
        } };
    }
    const left = { type: "H", left: leaf("A"), right: leaf("B") };
    const right = { type: "H", left: leaf("C"), right: leaf("D") };
    const tree = { type: "V", get left() { reads.push("left node"); return left; },
        get right() { reads.push("right node"); return replaced ? right : leaf("stale"); } };
    const leftShape = { w: 1, h: 2, leftShape: { w: 1, h: 1 }, rightShape: { w: 1, h: 1 } };
    const rightShape = { w: 2, h: 4, leftShape: { w: 2, h: 1 }, rightShape: { w: 2, h: 3 } };
    const rootShape = { w: 3, h: 4, get leftShape() { reads.push("left shape"); return leftShape; },
        get rightShape() {
            reads.push("right shape");
            if (replaced) throw new Error("shape selected after walking the left branch");
            return rightShape;
        } };
    return { tree, rootShape, reads };
}
const nodeReads = ["left node", "A", "B", "right node", "C", "D"];
const coordinateReads = ["left shape", "right shape", ...nodeReads];
const live = liveSiblings();
const liveRooms = assignCoordinates(live.tree, live.rootShape, 0, 0, 1, 4);
equal(live.reads, coordinateReads, "both shapes are selected before descent and the right node is read after the complete left branch");
equal(liveRooms.map(({ id, x, y, w, h, centerX, centerY }) => [id, x, y, w, h, centerX, centerY]), [
    ["A", 0, 0, 1 / 3, 2, 1 / 6, 1], ["B", 0, 2, 1 / 3, 2, 1 / 6, 3],
    ["C", 1 / 3, 0, 2 / 3, 1, 2 / 3, .5], ["D", 1 / 3, 1, 2 / 3, 3, 2 / 3, 2.5],
], "a right child uses its own proportional span and selected shape");
const cached = liveSiblings(), destinations = liveRooms.map(({ id }) => ({ id }));
assignInPlace(cached.tree, cached.rootShape, 0, 0, 1, 4, Object.fromEntries(destinations.map(room => [room.id, room])));
equal(cached.reads, coordinateReads, "the cached writer observes the same live-node and shape reads");
equal(destinations, liveRooms, "the cached writer sees the replacement right subtree");
const boundary = liveSiblings();
equal(checkBoundariesOnTree(boundary.tree, true, true, true, true, { stale: { rules: [{ type: "at", dir: "west", required: true }] } }), true,
    "the boundary walk reaches the replacement right subtree");
equal(boundary.reads, nodeReads, "the boundary walk observes each live sibling at its turn");

const leftFailure = { type: "H", left: { type: "leaf", id: "A" }, get right() { throw new Error("visited the right subtree"); } };
equal(checkBoundariesOnTree(leftFailure, true, true, true, true, { A: { rules: [{ type: "at", required: true, dir: "south" }] } }), false,
    "a failed left boundary skips even the right property read");
Object.defineProperty(leftFailure.left, "id", { get() { throw new Error("left failure"); } });
const unitSplit = { w: 1, h: 2, leftShape: { w: 1, h: 1 }, rightShape: { w: 1, h: 1 } };
assert.throws(() => assignCoordinates(leftFailure, unitSplit, 0, 0), /left failure/); passed++;
assert.throws(() => assignInPlace(leftFailure, unitSplit, 0, 0, undefined, undefined, {}), /left failure/); passed++;

function nestOnLeft(tree, shape, makeRight) {
    for (let i = 0; i < 300; i++) {
        tree = { type: "V", left: tree, get right() { return makeRight(i); } };
        shape = { w: shape.w + 1, h: 4, leftShape: shape, rightShape: { w: 1, h: 4 } };
    }
    return { tree, shape };
}
const nested = liveSiblings();
const wrapped = nestOnLeft(nested.tree, nested.rootShape, id => ({ type: "leaf", id }));
const nestedRooms = liveRooms.map(({ id }) => ({ id, h: 0 }));
assignInPlace(wrapped.tree, wrapped.shape, 0, 0, undefined, undefined, Object.fromEntries(nestedRooms.map(room => [room.id, room])));
equal(nested.reads, coordinateReads, "a deeply nested cached branch preserves shape and node getter order");
equal(nestedRooms.map(room => room.h), [2, 2, 1, 3], "the replacement subtree fills the original cached rooms at depth");
const failed = nestOnLeft({ type: "H", left: { type: "leaf", id: "first" }, get right() { throw new Error("visited a failed sibling"); } },
    unitSplit, () => { throw new Error("resumed a failed ancestor"); });
equal(checkBoundariesOnTree(failed.tree, { north: true, south: true, east: true, west: true },
    { first: { rules: [{ type: "at", required: true, dir: "south" }] } }), false, "a deep left failure skips all pending right getters");

const wideNpe = ["A", "B", "V"], wideModules = Object.create(null);
wideModules.A = { id: "A", curve: [{ w: 1.2840665249016554e307, h: 1 }] };
wideModules.B = { id: "B", curve: [{ w: 1.669286482372152e308, h: 1 }] };
for (let i = 0; i < 300; i++) {
    const id = "row" + i;
    wideModules[id] = { id, curve: [{ w: 1, h: 1 }] };
    wideNpe.push(id, "H");
}
const wide = evaluateCost(wideNpe, wideModules, { canvasW: 1, canvasH: 1 });
equal(wide.bestShape.w, Infinity, "the deep public expression carries its overflowing natural width");
const tinyWidth = 7 * Number.MIN_VALUE;
const wideRooms = assignCoordinates(wide.rootNode, wide.bestShape, 0, 0, tinyWidth, 301);
const wideMap = { A: { id: "A" }, B: { id: "B" } };
assignInPlace(wide.rootNode, wide.bestShape, 0, 0, tinyWidth, 301, wideMap);
equal(wideRooms[0].w, Number.MIN_VALUE, "the explicit stack keeps the rounded wide-axis cut at depth");
equal([wideMap.A, wideMap.B], wideRooms.slice(0, 2), "both writer paths retain the representable subnormal width");

// A left comb with a room between successive cuts is a normalized NPE.
// Running both evaluator paths also tests the tree and shapes made by the solver.
const count = 40000, modules = Object.create(null);
/** @type {(string|number)[]} */
const expression = [0];
for (let id = 0; id < count; id++) {
    modules[id] = { id, curve: [{ w: 1, h: 1 }] };
    if (id) expression.push(id, "V");
}
modules[0].rules = [{ type: "at", required: true, dir: "west" }];
modules[count - 1].rules = [{ type: "at", required: true, dir: "east" }];
equal(isValidNPE(expression), true, "the deep slicing expression is valid");
const evaluation = evaluateCost(expression, modules);
equal([evaluation.valid, Number.isFinite(evaluation.cost), evaluation.bestShape.w, evaluation.bestShape.h], [true, true, count, 1],
    "a 40,000-room skew tree is evaluated, checked and laid out");
const deep = assignCoordinates(evaluation.rootNode, evaluation.bestShape, 0, 0);
equal(deep.length, count, "all 40,000 leaves are emitted once");
equal(deep.every((r, i) => r.id === i && Math.abs(r.x - i) < 1e-6 && Math.abs(r.w - 1) < 1e-9 && r.y === 0 && r.h === 1), true,
    "every strip matches its independently known position, width and order");
const rooms = deep.map(({ id }) => ({ id })), lookup = Object.fromEntries(rooms.map(room => [room.id, room]));
const repeated = evaluateCost(null, modules, {}, 1, { tree: evaluation.rootNode, positionMap: evaluation.positionMap }, 1, true, [], rooms, lookup);
equal([repeated.cost, repeated.valid], [evaluation.cost, true], "the deep cached evaluation has the same score and structural verdict");
equal(rooms, deep, "the cached evaluator fills all original destination objects at depth");
console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
