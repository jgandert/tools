const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { assignCoordinatesInPlace, evaluateNpeCost, materializeSaCandidate } = vm.runInNewContext(
    readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\n;({ assignCoordinatesInPlace, evaluateNpeCost, materializeSaCandidate })", { module: { exports: {} } });

const W = 2 ** 54, m = Number.MIN_VALUE;
const quick = { seed: 42, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true, ratioMax: 1e35 };
function leaf(id, w, h = 1) { return { node: { type: "leaf", id }, shape: { w, h } }; }
function split(op, l, r) {
    return { node: { type: op, left: l.node, right: r.node }, shape: {
        w: op === "V" ? l.shape.w + r.shape.w : Math.max(l.shape.w, r.shape.w),
        h: op === "H" ? l.shape.h + r.shape.h : Math.max(l.shape.h, r.shape.h),
        leftShape: l.shape, rightShape: r.shape } };
}
function advancing(rooms) {
    assert.ok(rooms.every(r => r.x < r.x + r.w && r.y < r.y + r.h
        && [r.x + r.w, r.y + r.h, r.centerX, r.centerY].every(Number.isFinite)));
}
function both(p, x, y, w, h, ids) {
    const rooms = sa.assignCoordinates(p.node, p.shape, x, y, w, h);
    const cache = Object.fromEntries(ids.map(id => [id, { id }]));
    assert.equal(assignCoordinatesInPlace(p.node, p.shape, x, y, w, h, cache), undefined);
    assert.deepEqual(ids.map(id => cache[id]), rooms);
    return rooms;
}
for (const op of ["V", "H"]) {
    const part = (id, length) => op === "V" ? leaf(id, length, 10) : leaf(id, 10, length);
    const long = split(op, part("L", W), part("B", 1));
    const top = op === "V" ? "x" : "y", extent = op === "V" ? "w" : "h";
    for (const [full, unit] of [[W, 2], [500, 2 ** -44]]) {
        const rooms = both(long, 0, 0, op === "V" ? full : 10, op === "H" ? full : 10, ["L", "B"]);
        advancing(rooms);
        assert.deepEqual(rooms.map(r => [r[top], r[extent]]), [[0, full - unit], [full - unit, unit]]);
    }
    const deeper = split(op, part("L", W - 2), split(op, part("A", 1), part("B", 1)));
    const rooms = both(deeper, 0, 0, undefined, undefined, ["L", "A", "B"]);
    assert.deepEqual(rooms.map(r => [r[top], r[extent]]), [[0, W - 4], [W - 4, 2], [W - 2, 2]]);
    const perpendicular = split(op, part("L", W), split(op === "V" ? "H" : "V", part("A", 1), part("B", 1)));
    const same = both(perpendicular, 0, 0, undefined, undefined, ["L", "A", "B"]);
    assert.deepEqual(same.slice(1).map(r => [r[top], r[extent]]), [[W - 2, 2], [W - 2, 2]]);
}
const pair = split("V", leaf("L", W), leaf("B", 1));
for (const [origin, span] of [[-W, 8], [-W, W + 4], [W, 16], [1, W], [-1, W], [W, W]]) {
    const rooms = both(pair, origin, -3, span, 1, ["L", "B"]);
    advancing(rooms);
    assert.equal(rooms[0].x + rooms[0].w, rooms[1].x);
    assert.ok(rooms[1].x + rooms[1].w <= origin + span);
}
for (const op of ["V", "H"]) {
    const along = op === "V" ? "x" : "y", extent = op === "V" ? "w" : "h";
    const part = (id, length) => op === "V" ? leaf(id, length, 1) : leaf(id, 1, length);
    const tiny = W * 1e-40, origin = -W / 4 - 4, span = W * 1.25 + 4;
    const p = split(op, split(op, part("a", tiny), part("b", tiny)), part("r", W));
    const rooms = both(p, op === "V" ? origin : 0, op === "H" ? origin : 0, op === "V" ? span : 1,
        op === "H" ? span : 1, ["a", "b", "r"]);
    assert.equal(rooms[2][along] + rooms[2][extent], W);
    const wall = { type: "at", dir: [op === "V" ? "east" : "south"], required: true };
    assert.equal(sa.isRuleSatisfied(wall, rooms[2], { r: rooms[2] }, { w: op === "V" ? W : 1, h: op === "H" ? W : 1 }), true);
    // Both rows' rounded far coordinates equal W. The other row exposes
    // the true W+1 wall; a right width of 4 instead of 5 leaves a real gap.
    const q = split(op, part("l", W), part("r", 1));
    const row = both(q, op === "V" ? 1 : 0, op === "H" ? 1 : 0, op === "V" ? W : 1, op === "H" ? W : 1, ["l", "r"]);
    assert.deepEqual([row[1][along], row[1][extent]], [W - 4, 5]);
    const anchor = { id: "anchor", x: op === "V" ? 1 : 2, y: op === "H" ? 1 : 2, w: op === "V" ? W : 1, h: op === "H" ? W : 1 };
    assert.deepEqual(sa.checkRequiredSatisfied([...row, anchor], { l: {}, r: { rules: [wall] }, anchor: {} }), []);
    // The nearest relative left width lands one step short of the desired
    // interior seam. Its neighbor reaches W and still leaves both tail steps.
    const start = -W / 4 - 2, full = 1.25 * W + 8;
    const near = split(op, part("l", W), split(op, part("a", .125), part("b", .125)));
    const aligned = both(near, op === "V" ? start : 0, op === "H" ? start : 0,
        op === "V" ? full : 1, op === "H" ? full : 1, ["l", "a", "b"]);
    assert.deepEqual(aligned.slice(1).map(r => [r[along], r[extent]]), [[W, 3], [W + 4, 3]]);
    const reference = { ...anchor, [along]: start, [extent]: full };
    assert.deepEqual(sa.checkRequiredSatisfied([...aligned, reference], { l: {}, a: {}, b: { rules: [wall] }, anchor: {} }), []);
}
const subnormal = split("V", leaf("a", m), leaf("b", 3));
assert.deepEqual(both(subnormal, -m, 0, 2 * m, 1, ["a", "b"]).map(r => [r.x, r.w]), [[-m, m], [0, m]]);
assert.ok(both(subnormal, 0, 0, 0, 0, ["a", "b"]).every(r => r.w === 0 && r.h === 0));
// Public pricing exposes an independently rounded zero, including an
// unpinned omitted leaf. Generated delivery can still reserve a minimum step.
for (const ids of [["little", "large"], ["large", "little"]]) {
    const map = { little: { id: "little", ratio: 1, curve: [{ w: m, h: 1 }] },
        large: { id: "large", ratio: 1, curve: [{ w: 3, h: 1 }], rules: [{ type: "at", dir: ["north"], required: true }] } };
    const config = { canvasW: 1, canvasH: 1, _physicalParentWalls: true };
    const expression = [...ids, "V"];
    const result = sa.evaluateCost(expression, map, config);
    assert.equal(result.valid, false);
    for (const supplied of [null, { tree: result.rootNode, positionMap: result.positionMap }]) {
        const all = [{ id: "large" }, { id: "little" }];
        const cached = sa.evaluateCost(expression, map, config, 1, supplied, 1, true, [], all, { large: all[0], little: all[1] });
        assert.deepEqual([cached.valid, all[1].w], [false, 0]);
        const large = { id: "large" };
        assert.equal(sa.evaluateCost(expression, map, config, 1, supplied, 1, true, [], [large], { large }).valid, false);
    }
    const delivered = materializeSaCandidate(expression, result, map, config, {}, 2, true);
    advancing(delivered.layout);
    assert.equal(delivered.breakdown.topologicalPenalty, 0);
}
// A genuine ordinary 0.25 residual in one row survives repair elsewhere.
const wall = 2 ** 53;
const normal = split("V", leaf("p", wall - 2), leaf("e", 1.75));
const top = split("H", normal, split("V", leaf("q", wall), leaf("t", .125)));
const rows = both(top, 0, 0, undefined, undefined, ["p", "e", "q", "t"]);
assert.deepEqual([rows[1].x, rows[1].w], [wall - 2, 1.75]);
advancing(rows);
// Independent ordinary subnormal rounding can overhang the nominal frame.
const units = prefix => split("V", leaf(prefix + "0", 1), leaf(prefix + "1", 1));
const overhang = split("H", split("V", units("a"), units("b")), pair);
const stretched = sa.assignCoordinates(overhang.node, overhang.shape, 0, 0, 3 * m, 2);
assert.deepEqual(stretched.slice(0, 4).map(r => [r.x, r.w]), [[0, m], [m, m], [2 * m, m], [3 * m, m]]);
assert.equal(stretched[5].x + stretched[5].w, 3 * m);
// A same-axis sibling can also keep its already advancing overhang while
// the other child is repaired inside the original two-step left frame.
{
    const entries = [["T", 1.5, 3], ["U", .5 + Number.EPSILON / 2, 3], ["A", .75, 2], ["B", .75, 2],
        ["C", .75, 1], ["D", .75, 1], ["F", 1.5, 1], ["G", 3, 1]];
    const map = Object.fromEntries(entries.map(([id, w, h]) => [id, { id, ratio: 1, curve: [{ w, h }] }]));
    const expression = ["T", "U", "V", "A", "B", "V", "C", "D", "V", "F", "H", "V", "G", "H", "V"];
    const config = { canvasW: 5 * m, canvasH: 3 * m };
    assert.equal(sa.isValidNPE(expression), true);
    const result = sa.evaluateCost(expression, map, config);
    const rooms = both({ node: result.rootNode, shape: result.bestShape }, 0, 0, 5 * m, 3 * m, entries.map(e => e[0]));
    const expected = [[0, 0, 1, 3], [1, 0, 1, 3], [2, 0, 1, 2], [3, 0, 1, 2],
        [4, 0, 1, 1], [5, 0, 1, 1], [4, 1, 2, 1], [2, 2, 3, 1]];
    assert.deepEqual(rooms.map(r => [r.x / m, r.y / m, r.w / m, r.h / m]), expected);
    const out = materializeSaCandidate(expression, result, map, config, {}, entries.length, true);
    assert.deepEqual(Array.from(out.layout, r => [r.x / m, r.y / m, r.w / m, r.h / m]), expected);
}

function liveCase(allocate) {
    const reads = [], cache = { L: { id: "L" }, new: { id: "new" } };
    const leftShape = { w: W, h: 1 }, rightShape = { w: 1, h: 1 };
    const shape = { w: W, h: 1, get leftShape() { reads.push("left shape"); return leftShape; },
        get rightShape() { reads.push("right shape"); return rightShape; } };
    const node = { type: "V", get left() { reads.push("left"); return { type: "leaf", get id() { reads.push("L"); return "L"; } }; },
        get right() {
            reads.push("right");
            if (!allocate) assert.equal(cache.L.w, W);
            return { type: "leaf", get id() { reads.push("new"); return "new"; } };
        } };
    const rooms = allocate ? sa.assignCoordinates(node, shape, 0, 0) : (assignCoordinatesInPlace(node, shape, 0, 0, W, 1, cache), Object.values(cache));
    assert.deepEqual(reads, ["left shape", "right shape", "left", "L", "right", "new"]);
    assert.deepEqual(rooms.map(r => [r.id, r.x, r.w]), [["L", 0, W - 2], ["new", W - 2, 2]]);
}
liveCase(true); liveCase(false);
const overlappingCache = {};
assignCoordinatesInPlace(pair.node, pair.shape, 0, 0, W, 1, { L: overlappingCache, B: overlappingCache });
assert.deepEqual([overlappingCache.x, overlappingCache.w], [W - 2, 2]);

const modules = { L: { id: "L", ratio: 1, curve: [{ w: W, h: 10 }] }, B: { id: "B", ratio: 1,
    curve: [{ w: 1, h: 10 }], cwc: 2, rules: [{ type: "at", dir: ["east"], required: true }] } };
const npe = ["L", "B", "V"];
for (const width of [W, 500]) {
    const config = { ...quick, canvasW: width, canvasH: 10 };
    const fresh = sa.evaluateCost(npe, modules, config);
    const bundle = { tree: fresh.rootNode, positionMap: fresh.positionMap };
    for (const supplied of [null, bundle]) {
        const arr = [{ id: "L" }, { id: "B" }], lookup = { L: arr[0], B: arr[1] };
        const next = sa.evaluateCost(npe, modules, config, 1, supplied, 1, true, [], arr, lookup);
        assert.deepEqual([next.cost, next.valid], [fresh.cost, true]);
        advancing(arr);
        assert.equal(arr[1].x + arr[1].w, width);
        const partial = [{ id: "B" }];
        assert.equal(sa.evaluateCost(npe, modules, config, 1, supplied, 1, true, [], partial, { B: partial[0] }).valid, true);
        assert.deepEqual(partial[0], arr[1]);
    }
    const final = materializeSaCandidate(npe, fresh, modules, config, {}, 2, true);
    assert.equal(final.layout[1].x + final.layout[1].w, width);
    assert.equal(final.breakdown.topologicalPenalty, 1e6);
}
const freeResult = sa.evaluateCost(npe, modules);
const outside = materializeSaCandidate(npe, freeResult, modules, quick, {}, 2, true);
advancing(outside.layout);
assert.equal(outside.layout[1].x + outside.layout[1].w, 500);
// Both positive raw leaves advance in this first diagnostic, but the left
// child exhausts its entire single-step parent. The second shape fits both.
const tiny = s => ({ w: s, h: m, leftShape: { w: m, h: m }, rightShape: { w: m, h: m } });
const bad = tiny(m), good = tiny(2 * m), lookup = { L: { id: "L", ratio: 1 }, B: { id: "B", ratio: 1 } };
const tree = { ...pair.node, curve: [bad] }, bundle = { tree, positionMap: [] };
const raw = sa.evaluateCost(null, lookup, {}, 1, bundle);
assert.deepEqual([raw.cost, raw.valid, raw.bestShape === bad], [0, true, true]);
assert.equal(materializeSaCandidate(npe, raw, lookup, {}, {}, 2), null);
const poison = [{ get id() { throw new Error("a failed private write entered scoring"); } }];
assert.equal(evaluateNpeCost(null, lookup, {}, 1, bundle, 1, false, [], poison, { L: {}, B: {} }).cost, Infinity);
tree.curve.push(good);
assert.equal(sa.evaluateCost(null, lookup, {}, 1, bundle).bestShape, good);
assert.equal(materializeSaCandidate(npe, raw, lookup, {}, {}, 2).layout[1].x, m);
// A supplied external rectangle may be narrower than its coordinate ULP.
const A = { id: "A", x: W, y: 0, w: 1, h: 10, centerX: W, centerY: 5 };
const E = { ...A, id: "E", y: 10, centerY: 15 };
assert.deepEqual(sa.checkRequiredSatisfied([A], { A: { id: "A", rules: [
    { type: "connect", target: ["E"], cwl: .75, required: true }] } }, [E]), []);

/** @type {ReturnType<typeof leaf> | ReturnType<typeof split>} */
let deep = leaf("last", .25);
for (let i = 0; i < 12000; i++) deep = split("V", leaf(i, .25), deep);
deep = split("V", leaf("large", W), deep);
const many = sa.assignCoordinates(deep.node, deep.shape, 0, 0, W, 1);
advancing(many);
assert.equal(many.at(-1).x + many.at(-1).w, W);

async function main() {
    const source = Object.values(modules);
    for (const width of [W, 500]) {
        const config = { ...quick, canvasW: width, canvasH: width === 500 ? 500 : 10 };
        const result = await sa.wongLiuSimulatedAnnealing(source, config);
        advancing(result.layout);
        assert.equal(result.ruleScores.rules[0].satisfied, true);
        assert.equal(result.ruleScores.unreportedTopologicalPenalty, 1e6);
        assert.equal(result.cost, result.breakdown.total);
        if (typeof Worker === "function" && width === 500) {
            const post = Worker.prototype.postMessage;
            let tasks = 0;
            try {
                Worker.prototype.postMessage = function(...args) { tasks++; return Reflect.apply(post, this, args); };
                const worker = await sa.wongLiuSimulatedAnnealing(source, { ...config, disableWorkers: false, forceWorkers: true });
                assert.ok(tasks > 0);
                assert.deepEqual(worker, result);
            } finally { Worker.prototype.postMessage = post; }
        }
    }
    console.log("SA slicing span recovery passed.");
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
