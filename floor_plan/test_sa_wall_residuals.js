const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const materialize = vm.runInNewContext(readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmaterializeSaCandidate;");

const W = 2 ** 53;
const axes = ["east", "south"];
function rect(id, x, y, w, h) {
    return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 };
}
function dimensions(axis, w, h) {
    return axis === "east" ? { w, h } : { w: h, h: w };
}
function required(type, dir, weight = 1) {
    return { type, dir: [dir], required: true, weight };
}
function checkWalls(label, rooms, scope, expected) {
    const { at, avoids, distance, shortfall, sideMin = .2, weight = 1, perimeter = true } = expected;
    for (const axis of axes) {
        const layout = axis === "east" ? rooms : rooms.map(r => rect(r.id, r.y, r.x, r.h, r.w));
        const subject = layout.find(r => r.id === "A");
        const bounds = scope && dimensions(axis, scope.w, scope.h);
        const w = bounds?.w ?? Math.max(0, ...layout.map(r => r.x + r.w));
        const h = bounds?.h ?? Math.max(0, ...layout.map(r => r.y + r.h));
        const square = w * w + h * h, diag = Math.sqrt(square);
        const strength = weight * 50;
        const linear = d => d / diag * strength * 1e6;
        const quadratic = d => (d * d) / square * strength * 1e8;
        const rules = [required("at", axis, weight), required("not_at", axis, weight)];
        const verdicts = [at, avoids], prices = [linear(distance), linear(shortfall)];
        if (perimeter) {
            rules.push(required("at", "edge", weight), required("not_at", "edge", weight), required("enclosed", axis, weight));
            verdicts.push(at, avoids, avoids);
            prices.push(linear(distance), quadratic(shortfall), quadratic(shortfall));
        }
        const modules = Object.fromEntries(layout.map(r => [r.id, { id: r.id, rules: r === subject ? rules : [], sideMin }]));
        const report = sa.calculateRuleScores(layout, modules, bounds);
        assert.deepEqual(report.rules.map(row => row.satisfied), verdicts, label + " " + axis + " report verdicts");
        assert.deepEqual(report.rules.map(row => row.penalty), prices, label + " " + axis + " report prices");
        if (bounds) {
            assert.deepEqual(rules.map(rule => sa.isRuleSatisfied(rule, subject, {}, bounds)), verdicts, label + " direct verdicts");
            assert.equal(sa.calculateTopologicalPenalties(layout, modules, bounds), prices.reduce((a, b) => a + b), label + " direct topology");
        } else {
            assert.deepEqual(sa.checkRequiredSatisfied(layout, modules).map(v => [v.type, v.dir]),
                rules.filter((_, i) => !verdicts[i]).map(r => [r.type, r.dir]), label + " inferred violations");
        }
    }
}

const a = rect("A", W - 2, 2, 1.75, 1), b = rect("B", W - 2, 0, 2.25, 8);
checkWalls("literal far wall", [a], { w: W, h: 8 }, { at: false, avoids: true, distance: .25, shortfall: 0 });
checkWalls("negative gap", [rect("A", W - 2, 2, 2.25, 1)], { w: W, h: 8 },
    { at: true, avoids: false, distance: 0, shortfall: .45 });
for (const rooms of [[a, b], [b, a]]) {
    checkWalls("equal rounded extrema", rooms, null, { at: false, avoids: true, distance: .5, shortfall: 0 });
}
const flush = { at: true, avoids: false, distance: 0, shortfall: .2 };
checkWalls("self-defined wall", [a], null, flush);
checkWalls("equal exact extrema from different operands", [rect("A", W - 3, 2, 3.25, 1), b], null, flush);
checkWalls("adjacent rounded extrema", [rect("A", W - 2, 2, 1.4375, 1), rect("B", W - 2, 0, 1.5, 8)], null,
    { at: true, avoids: false, distance: .0625, shortfall: .2 - .0625 });
checkWalls("zero lower bound on observed extent", [rect("A", -2, 2, 1.5, 1)], null,
    { at: false, avoids: true, distance: .5, shortfall: 0, perimeter: false });

// All three gaps round to the same binary64 .1. Either the subject or the
// observed extremum can supply the low bits that decide the strict comparison.
const u = 2 ** -55, delta = 2 ** -60;
for (const sign of [-1, 0, 1]) {
    const subject = rect("A", .15 - u, .35, u - sign * delta, .3);
    const expected = { at: sign < 0, avoids: sign > 0, distance: .1, shortfall: sign < 0 ? delta : 0, sideMin: .1, weight: 2 ** 50 };
    checkWalls("literal tolerance " + sign, [subject], { w: .25, h: 1 }, expected);
    checkWalls("inferred tolerance " + sign, [subject, rect("B", 0, 0, .25, 1)], null, expected);
    checkWalls("inferred extremum residual " + sign,
        [rect("A", .15 - u, .35, u, .3), rect("B", .25 - u, 0, u + sign * delta, 1)], null, expected);
}
checkWalls("rounded gap lies on the wrong side of tolerance", [rect("A", .05, .3, .85, .3)], { w: 1, h: 1 },
    { at: false, avoids: true, distance: 1 - (.05 + .85), shortfall: 0, sideMin: .1, perimeter: false });
checkWalls("ordinary zero-reference price retains rounded flush", [rect("A", 1 - 2 ** -53, .3, 2 ** -53 - delta, .3)],
    { w: 1, h: 1 }, { at: true, avoids: false, distance: 0, shortfall: 0, sideMin: 0 });
checkWalls("large-coordinate buffer cancellation", [rect("A", W - 2, 3, 2 ** -54, 1)], { w: W, h: 10 },
    { at: false, avoids: true, distance: 2, shortfall: 2 ** -54, sideMin: 2, weight: 2 ** 50 });

function checkPriceRange(axis) {
    const width = 2 ** 1023, ulp = 2 ** 971;
    const bounds = dimensions(axis, width, 8);
    const orient = r => axis === "east" ? r : rect(r.id, r.y, r.x, r.h, r.w);
    const small = orient(rect("A", -width + ulp / 2, 2, ulp / 2, 1));
    const avoid = { A: { sideMin: Number.MAX_VALUE, rules: [required("not_at", axis), required("enclosed", axis)] } };
    const attract = { A: { rules: [required("at", axis)] }, B: {} };
    // At .5 the physical shortfall is halfway between MAX_VALUE and 2^1024.
    // Expected prices come from normalizing before rounding at that midpoint.
    for (const [part, linear, quadratic, inferred] of [
        [.25, 99999999.99999999, 19999999999.999996, 99999999.99999999],
        [.5, 100000000, 19999999999.999996, 100000000],
        [.75, 100000000, 20000000000, 99999999.99999997],
    ]) {
        const x = width - 2 * ulp, w = (2 + part) * ulp;
        const layout = [orient(rect("A", x, 2, w, 1))];
        const prices = sa.calculateRuleScores(layout, avoid, bounds).rules;
        assert.deepEqual(prices.map(r => [r.satisfied, r.penalty]), [[false, linear], [false, quadratic]]);
        assert.equal(sa.calculateTopologicalPenalties(layout, avoid, bounds), linear + quadratic);
        const pin = sa.calculateRuleScores([small, orient(rect("B", x, 0, w, 8))], attract, null).rules[0];
        assert.deepEqual([pin.satisfied, pin.penalty], [false, inferred]);
    }

    const subject = orient(rect("A", width - 2 * ulp, 2, 2.5 * ulp, 1));
    const price = (type, weight, multiplier) => sa.calculateTopologicalPenalties([subject],
        { A: { sideMin: Number.MAX_VALUE, rules: [required(type, axis, weight)] } }, bounds, {}, multiplier);
    assert.equal(price("not_at", 1.7976931348623156e300, 1), 1.7976931348623155e308);
    assert.equal(price("not_at", 1.797693134862316e300, 1), Infinity);
    assert.equal(price("enclosed", 8.98846567431158e297, 1), Number.MAX_VALUE);
    assert.equal(price("enclosed", 9e297, 1), Infinity);
    for (const [type, below, above] of [["not_at", 4e-9, 6e-9], ["enclosed", 2e-11, 3e-11]]) {
        assert.equal(price(type, Number.MIN_VALUE, below), 0);
        assert.equal(price(type, Number.MIN_VALUE, above), Number.MIN_VALUE);
        assert.equal(price(type, Number.MAX_VALUE, 0), 0);
    }
    const zeroWeight = { A: { sideMin: Number.MAX_VALUE, rules: [{ type: "enclosed", weight: .5 }] } };
    assert.equal(sa.calculateTopologicalPenalties([subject], zeroWeight, bounds, {}, 1, 2), 0);

    // Both near-side shortfalls round to infinity. The farther overshoot
    // determines the perimeter price even if it is visited second.
    const overTwo = orient(rect("A", -ulp / 2, -3 * ulp / 4, ulp / 4, ulp / 4));
    const enclosure = { A: { sideMin: Number.MAX_VALUE, rules: [required("enclosed", axis)] } };
    const reads = [];
    const live = new Proxy(overTwo, { get(room, key) {
        if (key === "x" || key === "w" || key === "y" || key === "h") reads.push(key);
        return room[key];
    } });
    assert.equal(sa.calculateTopologicalPenalties([live], enclosure, bounds), 20000000000);
    assert.deepEqual(reads, ["y", "y", "h", "x", "x", "w"]);
}
for (const axis of axes) checkPriceRange(axis);

// Explicit bounds are live public data. Each entry reads just w and h on
// the original receiver, and one report uses that observation for all rules.
{
    const reads = [];
    const bounds = new Proxy({ w: W, h: 8 }, { get(target, key, receiver) {
        assert.equal(receiver, bounds);
        assert.ok(key === "w" || key === "h");
        reads.push(key);
        return Reflect.get(target, key, receiver);
    } });
    const rule = required("at", "east");
    const modules = { A: { id: "A", rules: [rule] } };
    assert.equal(sa.isRuleSatisfied(rule, a, {}, bounds), false);
    assert.ok(sa.calculateTopologicalPenalties([a], modules, bounds) > 0);
    assert.equal(sa.calculateRuleScores([a], modules, bounds).rules[0].satisfied, false);
    assert.deepEqual(reads, ["w", "h", "w", "h", "w", "h"]);
    let widthReads = 0;
    const liveAnchor = { ...b, get w() { assert.equal(++widthReads, 1); return 2.25; } };
    assert.equal(sa.calculateRuleScores([a, liveAnchor], modules, null).rules[0].penalty, .5 / W * 50 * 1e6);
    assert.equal(widthReads, 1);
    const roomReads = [];
    const live = new Proxy(a, { get(target, key) { roomReads.push(key); return target[key]; } });
    assert.equal(sa.isRuleSatisfied(required("at", "edge"), live, {}, bounds), false);
    assert.deepEqual(roomReads, ["y", "y", "h", "x", "x", "w"]);
    roomReads.length = 0;
    assert.equal(sa.isRuleSatisfied({ type: "at", dir: ["north", "east"] }, live, {}, bounds), false);
    assert.deepEqual(roomReads, ["y"]);
}

function pinnedRoom(axis, id, size, pin = false, weight = 1) {
    return { id, ratio: 1, sideMin: 0, curve: [dimensions(axis, size, 1)], rules: pin ? [required("at", axis, weight)] : [] };
}
function testAdmission(axis) {
    const { w: canvasW, h: canvasH } = dimensions(axis, W, 2);
    const config = { canvasW, canvasH };
    const [across, down] = axis === "east" ? ["V", "H"] : ["H", "V"];
    const modules = { L: pinnedRoom(axis, "L", W - 2), A: pinnedRoom(axis, "A", 1.75, true), B: pinnedRoom(axis, "B", W) };
    const npe = ["L", "A", across, "B", down];
    const fresh = sa.evaluateCost(npe, modules, config);
    assert.equal(fresh.valid, false);
    const bundle = { tree: fresh.rootNode, positionMap: fresh.positionMap };
    for (const supplied of [null, bundle]) {
        for (const ids of [["L", "A", "B"], ["A"], ["L", "B"]]) {
            const cache = ids.map(id => ({ id }));
            const map = Object.fromEntries(cache.map(r => [r.id, r]));
            assert.equal(sa.evaluateCost(npe, modules, config, 1, supplied, 1, true, [], cache, map).valid, false);
            assert.deepEqual(Object.keys(map), ids);
        }
    }
    const layout = sa.assignCoordinates(fresh.rootNode, fresh.bestShape, 0, 0);
    assert.deepEqual(sa.checkRequiredSatisfied(layout, modules).map(v => v.roomId), ["A"]);
    assert.equal(sa.calculateRuleScores(layout, modules, null).rules[0].penalty, .25 / W * 50 * 1e6);
    assert.equal(materialize(npe, fresh, modules, config, {}, 3, true), null);
    const axisSize = axis === "east" ? "w" : "h";
    const valid = structuredClone(fresh.bestShape);
    valid.leftShape.rightShape[axisSize] = 2;
    const tree = { ...fresh.rootNode, curve: [fresh.bestShape, valid] };
    const winner = sa.evaluateCost(null, modules, config, 1, { tree, positionMap: [] });
    assert.equal(winner.bestShape, valid);
    assert.equal(winner.valid, true);
    const delivered = materialize(npe, winner, modules, config, {}, 3, true);
    assert.equal(delivered.layout.find(r => r.id === "A")[axisSize], 2);
    assert.equal(delivered.breakdown.topologicalPenalty, 0);
    // A cached outsider can take part in scoring but cannot move the wall
    // for the visited leaves, even when the pinned leaf lacks a destination.
    const cache = [rect("unused", W, W, W, W), { id: "B" }];
    const map = Object.fromEntries(cache.map(r => [r.id, r]));
    assert.equal(sa.evaluateCost(null, modules, config, 1, { tree, positionMap: [] }, 1, true, [], cache, map).bestShape, valid);
}
for (const axis of axes) testAdmission(axis);

async function checkSolver(axis) {
    const { w: canvasW, h: canvasH } = dimensions(axis, W, 2);
    const config = { canvasW, canvasH, seed: 1, initial_t: 1, min_t: 1, requiredMaxRetries: 0 };
    const modules = [pinnedRoom(axis, "L", W - 2), pinnedRoom(axis, "A", 1.75, true),
        pinnedRoom(axis, "B", W - 2, true), pinnedRoom(axis, "E", 2.25, true)];
    const byId = Object.fromEntries(modules.map(room => [room.id, room]));
    const result = await sa.wongLiuSimulatedAnnealing(modules, { ...config, disableWorkers: true });
    const prices = [.5, 2.25, 0].map(gap => gap / W * 50 * 1e6);
    assert.deepEqual(result.ruleScores.rules.map(r => [r.subjects[0], r.satisfied, r.penalty]),
        [["A", false, prices[0]], ["B", false, prices[1]], ["E", true, 0]]);
    assert.deepEqual(result.unsatisfied.map(v => v.roomId), ["A", "B"]);
    assert.equal(result.breakdown.topologicalPenalty, prices.reduce((a, b) => a + b));
    // This same NPE has a nominal far wall .25 units inside its observed
    // extremum. Amplify the pin so the difference survives the base area cost.
    const weight = 2 ** 80;
    byId.A.rules[0].weight = weight;
    const raw = sa.evaluateCost(result.npe, byId, config);
    const delivered = materialize(result.npe, raw, byId, config, {}, 4);
    const nominal = sa.calculateTopologicalPenalties(delivered.layout, byId, { w: canvasW, h: canvasH });
    assert.equal(nominal, .25 / W * (50 * weight) * 1e6 + 2 / W * 50 * 1e6);
    assert.equal(delivered.breakdown.topologicalPenalty, .5 / W * (50 * weight) * 1e6 + prices[1]);
    assert.equal(raw.cost, delivered.breakdown.area + delivered.breakdown.aspectPenalty + delivered.breakdown.canvasPenalty
        + nominal + delivered.breakdown.roomPenalty);
    assert.ok(raw.cost < delivered.cost);
    byId.A.rules[0].weight = 1;
    if (typeof Worker === "function") {
        const post = Worker.prototype.postMessage;
        let tasks = 0;
        try {
            Worker.prototype.postMessage = function(...args) { tasks++; return Reflect.apply(post, this, args); };
            const worker = await sa.wongLiuSimulatedAnnealing(modules, { ...config, forceWorkers: true });
            assert.ok(tasks > 0);
            assert.deepEqual(worker, result);
        } finally { Worker.prototype.postMessage = post; }
    }
}
async function main() {
    for (const axis of axes) await checkSolver(axis);
    console.log("SA wall residuals passed on both axes.");
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
