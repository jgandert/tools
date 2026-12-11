const assert = require("node:assert/strict");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { Worker, isMainThread, parentPort } = require("node:worker_threads");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, gridResultToLayout, _internals: grid } = require("./grid_optimizer.js");

function price(weight, fraction) {
    return weight * (fraction + fraction * fraction);
}

function close(actual, expected) {
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= Math.abs(expected) * 8 * Number.EPSILON,
        `expected ${expected}, got ${actual}`);
}

function parsed(text) {
    const plan = parseDSL(text);
    assert.deepEqual(plan.errors, []);
    return plan;
}

function oneRoom(W, H, cellW, cellH, cells, limits) {
    const [room] = grid.compileRooms([{ id: "A", area: 1 }], limits, []);
    room.quota = cells.filter(owner => owner === 0).length;
    const state = grid.makeState(W, H, cellW, cellH, [room]);
    state.cells.set(cells);
    return state;
}

function costs(state, active) {
    const breakdown = {};
    const cost = grid.softCost(state, active, undefined, breakdown);
    return { cost, breakdown };
}

function checkElbow() {
    // At either resolution the room occupies 36 cm² of an 8 × 6 cm box.
    for (const scale of [1, 2]) {
        const W = 2 * scale;
        const cells = Array.from({ length: W * W }, (_, i) =>
            i % W < scale || Math.floor(i / W) < scale ? 0 : -1);
        const state = oneRoom(W, W, 4 / scale, 3 / scale, cells, { areaMin: 45, sideMax: 4 });
        const { breakdown } = costs(state, [0]);
        close(breakdown.areaMin, price(30, 9 / 45));
        close(breakdown.sideMax, price(8, 4 / 8) + price(8, 2 / 6));
        for (const hard of [false, true]) {
            close(grid.finalPolishQuality(state, [0], hard).boundsCost, breakdown.areaMin + breakdown.sideMax);
        }
    }
}

function checkLogicalRooms() {
    const plan = parsed([
        "area_min 48", "side_max 7", "room P area=36 area_min=38", "room Q area=36 area_min=38",
        "inside P {", "side_max 5", "room leaf area=36 area_min=0", "}",
        "inside Q {", "area_min 40", "side_max 6", "room leaf area=36", "}",
    ].join("\n"));
    const roots = grid.compileRooms(plan.modules, plan.config, []);
    const children = plan.modules.map((m, i) => {
        const [child] = grid.compileRooms(m.inside.modules, m.inside.config, []);
        return { ...child, index: 2 + i, parent: i };
    });
    const rooms = [...roots, ...children];
    for (const room of rooms) room.quota = 3;
    const state = grid.makeState(3, 2, 4, 3, rooms);
    const activeIdxs = [2, 3];
    state.cells.set([2, 2, 3, 2, 3, 3]);
    const local = costs(state, activeIdxs);
    const layout = gridResultToLayout({ state, activeIdxs, warnings: [], unsatisfied: [] });
    const leavesArea = price(30, 4 / 40);
    const leavesSides = price(8, 3 / 8) + price(8, 1 / 6) + price(8, 2 / 8);
    const parentArea = price(30, 2 / 38);
    const parentSide = price(8, 1 / 8);
    close(local.breakdown.areaMin, leavesArea);
    close(local.breakdown.sideMax, leavesSides);
    close(grid.finalPolishQuality(state, activeIdxs).boundsCost, leavesArea + leavesSides);
    close(layout.breakdown.areaMin, leavesArea + 2 * parentArea);
    close(layout.breakdown.sideMax, leavesSides + 2 * parentSide);
    close(layout.cost, local.cost + 2 * (parentArea + parentSide));
    assert.deepEqual(layout.rooms.map(r => r.name), ["P / leaf", "Q / leaf"]);
}

function checkFractions() {
    function area(n, x, y, floor, fraction) {
        const state = oneRoom(n, 1, x, y, Array(n).fill(0), { areaMin: floor });
        close(costs(state, [0]).breakdown.areaMin, price(30, fraction));
        close(grid.finalPolishQuality(state, [0]).boundsCost, price(30, fraction));
    }
    function side(n, x, cap, fraction) {
        // A one-row room keeps its vertical span exactly at the cap.
        const state = oneRoom(n, 1, x, cap, Array(n).fill(0), { sideMax: cap });
        close(costs(state, [0]).breakdown.sideMax, price(8, fraction));
        close(grid.finalPolishQuality(state, [0]).boundsCost, price(8, fraction));
    }
    area(3, 2 ** -538, 2 ** -538, Number.MIN_VALUE, 1 / 4);
    area(2, Number.MAX_VALUE, 0.125, Number.MAX_VALUE, 3 / 4);
    area(2, Number.MAX_VALUE, 1, Number.MAX_VALUE, 0);
    area(7, 2 ** 31 + 1, 2 ** 31 - 1, 7 * 2 ** 62, 2 ** -62);
    const oneBelow = 18014399046352900;
    assert.equal(BigInt(oneBelow) - 134217729n * 134217731n, 1n);
    area(1, 134217729, 134217731, oneBelow, 1 / oneBelow);
    const edge = 2 ** 26 + 1, roundedArea = 3 * edge * edge;
    assert.equal(BigInt(roundedArea) - 3n * BigInt(edge) ** 2n, 1n);
    area(3, edge, edge, roundedArea, 1 / roundedArea);
    for (const n of [65, 69]) {
        // These different physical shortfalls round to the same binary64 subtraction.
        const floor = 2 ** 34, difference = n * n / 2 ** 32;
        area(1, 2 ** 17 + n / 65536, 2 ** 17 - n / 65536, floor, difference / floor);
    }
    side(2, Number.MAX_VALUE, Number.MAX_VALUE, 1 / 2);
    side(1, 10, Number.MIN_VALUE, 1);
    for (const [n, x] of [[5, 2 ** 52 + 1], [3, 2 ** 52 + 3]]) {
        const exact = BigInt(n) * BigInt(x);
        const cap = n * x;
        assert.equal(exact - BigInt(cap), 1n);
        side(n, x, cap, 1 / Number(exact));
    }
}

function checkPolishOrder() {
    const rooms = grid.compileRooms([{ id: "measured", area: 1 }, { id: "hall" }], {}, []);
    for (const room of rooms) room.quota = 2;
    rooms[0].sideMax = 1;
    const state = grid.makeState(4, 1, 1, 1, rooms), active = [0, 1];
    state.cells.set([0, 0, 0, 1]);
    const current = grid.finalPolishQuality(state, active);
    state.cells.set([0, 1, 1, 1]);
    const candidate = { quality: grid.finalPolishQuality(state, active, false), cells: state.cells.slice() };
    assert.ok(candidate.quality.hallwayBloat > current.hallwayBloat);
    assert.equal(candidate.quality.boundsCost, 0);
    assert.ok(current.boundsCost > 0);
    assert.equal(grid.bestFinalPolishCandidate(state, active, [candidate], current), candidate);
    for (const key of ["requiredViolations", "nonRect", "sideViolations", "aspectViolations"]) {
        assert.ok(grid.compareFinalPolishQuality({ ...candidate.quality, [key]: 1 }, current) > 0, key);
    }

    rooms[1].area = 1;
    delete rooms[0].sideMax;
    const unbounded = costs(state, active);
    rooms[0].areaMin = 3;
    const starved = costs(state, active);
    state.cells.set([0, 0, 0, 1]);
    const fulfilled = costs(state, active);
    assert.equal(fulfilled.cost, unbounded.cost, "swapping the equal-weight rooms ties every ordinary term");
    close(starved.cost - fulfilled.cost, price(30, 2 / 3));
}

function checkSources() {
    const plan = parsed([
        "algo grid", "room P area=100", "P enclosed required",
        "inside P {", "room U area=10", "inside U {", "room leaf area=1", "}", "}",
    ].join("\n"));
    const p = plan.modules[0], u = p.inside.modules[0];
    const reads = [];
    function onceOn(receiver, key, value, inherit = false) {
        const owner = inherit ? Object.create(Object.getPrototypeOf(receiver)) : receiver;
        if (inherit) Object.setPrototypeOf(receiver, owner);
        let count = 0;
        Object.defineProperty(owner, key, { get() {
            assert.equal(this, receiver);
            assert.equal(++count, 1, `${key} sampled once across retries`);
            return value;
        } });
        reads.push(() => count);
    }
    onceOn(plan.config, "areaMin", 31, true);
    onceOn(plan.config, "sideMax", 7);
    onceOn(p, "areaMin", 32, true);
    onceOn(p.inside.config, "areaMin", undefined);
    onceOn(p.inside.config, "sideMax", 5, true);
    onceOn(u, "areaMin", 0);
    onceOn(u.inside.config, "sideMax", undefined, true);
    Object.defineProperty(u, "sideMax", { get() { throw new Error("side_max is a scope operand"); } });
    const result = optimizeGrid(plan, { seed: 7 });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.unsatisfied, ["P enclosed"]);
    assert.equal(result.requiredTotal, 1);
    assert.deepEqual(reads.map(read => read()), Array(reads.length).fill(1));
    assert.deepEqual(result.state.rooms.map(r => [r.id, r.areaMin, r.sideMax]), [
        ["P", 32, 7], ["U", 0, 5], ["leaf", 31, 5],
    ]);
    for (const value of [-1, NaN, Infinity, "7"]) {
        const state = oneRoom(1, 1, 2, 2, [0], { areaMin: value, sideMax: value });
        assert.equal(costs(state, [0]).cost, 0);
        assert.equal(grid.finalPolishQuality(state, [0]).boundsCost, 0);
    }
}

function checkPublic() {
    const bare = parsed("algo grid\nseed 7\nroom X area=100\nX at north required");
    const configured = parsed([
        "algo grid", "seed 7", "area_min 200", "side_max 8", "room X area=100", "X at north required",
        "inside X {", "area_min 9999", "side_max 1", "}",
    ].join("\n"));
    const original = JSON.stringify(configured);
    const baseline = optimizeGrid(bare), raw = optimizeGrid(configured), layout = gridResultToLayout(raw);
    assert.equal(JSON.stringify(configured), original);
    assert.deepEqual(raw.activeIdxs, [0], "a settings-only child scope leaves its room active");
    assert.deepEqual([raw.seed, raw.requiredTotal, raw.unsatisfied, raw.warnings], [7, 1, [], []]);
    assert.deepEqual([baseline.attempt, raw.attempt], [0, 1]);
    assert.deepEqual([layout.canvasW, layout.canvasH], [10, 10]);
    assert.equal(raw.state.rooms[0].quota, raw.state.cells.length);
    assert.equal(raw.state.rooms[0].area, 100);
    close(layout.breakdown.areaMin, price(30, 0.5));
    close(layout.breakdown.sideMax, 2 * price(8, 0.2));
    assert.ok(!Object.hasOwn(gridResultToLayout(baseline).breakdown, "areaMin"));
    assert.ok(!Object.hasOwn(gridResultToLayout(baseline).breakdown, "sideMax"));
    for (const bound of [Number.MIN_VALUE, Number.MAX_VALUE]) {
        const result = optimizeGrid(parsed(`algo grid\narea_min ${bound}\nside_max ${bound}\nroom X area=100\nX at north required`));
        assert.deepEqual([result.requiredTotal, result.unsatisfied], [1, []]);
        assert.ok(Number.isFinite(gridResultToLayout(result).cost));
    }

    const courtyard = parsed([
        "algo grid", "room wing area=400 shape=rect:required", "room court area=80", "court enclosed required",
        "inside wing {", "room suite area=400 shape=rect:required", "inside suite {",
        "room bed area=400 shape=rect:required", "}", "}",
    ].join("\n"));
    const native = optimizeGrid(courtyard, { seed: 7, stageHook() {} });
    assert.equal(native.requiredTotal, 4);
    assert.equal(native.unsatisfied.length, 3);
    const grouped = optimizeGrid(parsed(["room A area=5 shape=rect:required", "room B area=5",
        "room T area=5 shape=rect:required", "any [A,B] connect T required"].join("\n")));
    assert.deepEqual([grouped.requiredTotal, grouped.unsatisfied], [2, []]);
    return { configured, layout };
}

// Run the production classic worker handler and its grid import in a separate
// thread. The posted, structured-cloned configured plan takes the normal adapter.
if (isMainThread) {
    const finishTest = require("./scripts/test-completion.cjs");
    async function main() {
        checkElbow();
        checkLogicalRooms();
        checkFractions();
        checkPolishOrder();
        checkSources();
        const { configured, layout } = checkPublic();
        const worker = new Worker(__filename);
        try {
            const response = once(worker, "message");
            worker.postMessage(configured);
            assert.deepEqual(await response, [{ result: layout }]);
        } finally {
            await worker.terminate();
        }
        console.log("Grid geometry limits, polish, logical rooms, native totals and worker delivery passed.");
        finishTest();
    }
    main().catch(error => { console.error(error); process.exitCode = 1; });
} else {
    const realm = vm.createContext({});
    const load = file => vm.runInContext(readFileSync(require.resolve("./" + file), "utf8"), realm, { filename: file });
    realm.self = realm;
    realm.importScripts = load;
    realm.postMessage = data => parentPort.postMessage(data);
    load("grid_worker.js");
    parentPort.once("message", data => realm.onmessage({ data }));
}
