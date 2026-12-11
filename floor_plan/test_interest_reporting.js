const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseDSL } = require("./parser.js");

async function run() {
    const { buildInterestModel, GridGeom, SaGeom, computeMetrics, aggregate, printAggregate, runSASeed } =
        await import("./bench/interest_report.js");
    const samples = values => values.map((value, i) => ({ seed: i + 10, items: [{ value, name: String(i) }] }));
    const summarize = values => aggregate(samples(values), row => row.items, item => item.value);
    for (const sign of [1, -1]) {
        assert.equal(summarize([sign * Number.MAX_VALUE, sign * Number.MAX_VALUE]).mean, sign * Number.MAX_VALUE);
    }
    assert.equal(summarize([0, Number.MIN_VALUE, Number.MIN_VALUE]).mean, Number.MIN_VALUE);
    assert.equal(summarize([3, 5, 5, 2]).mean, 3.75);
    assert.equal(summarize([3, 5, 5, 2]).worst.seed, 11);
    assert.equal(summarize([3, 5, 5, 2]).worst.name, "1");
    assert.equal(summarize([Number.MAX_VALUE, Number.MAX_VALUE, Infinity]).mean, Infinity);
    assert.ok(Number.isNaN(summarize([Number.MAX_VALUE, Number.MAX_VALUE, NaN]).mean));
    assert.ok(Number.isNaN(summarize([NaN, 5]).mean));
    assert.equal(summarize([NaN, 5]).worst.seed, 10);
    assert.equal(summarize([]), null);
    assert.equal(aggregate([{ error: "unsolved" }], () => { throw Error("observed failed solve"); }, () => 1), null);
    let valuesRead = 0;
    const ordered = aggregate(samples([3, 5, 5, 2]), row => row.items, item => { valuesRead++; return item.value; });
    assert.equal(valuesRead, 4);
    assert.equal(Object.hasOwn(ordered, "items"), false);

    const originalLog = console.log;
    const failure = new Error("solver failed");
    await assert.rejects(runSASeed(async () => { throw failure; }, 1, { modules: [], config: {} }, null), error => error === failure);
    assert.equal(console.log, originalLog, "SA failure restores the caller's console logger");

    const required = { total: 0, satisfied: 0, unsatisfiedList: [] };
    const modelFor = dsl => buildInterestModel(parseDSL(dsl));
    const rect = (id, x, y, w, h, rooms) => ({ id, x, y, w, h, inside: rooms && { rooms } });
    const metricsFor = (model, geom) => {
        const result = computeMetrics(model, geom, required);
        assert.equal(result.required, required);
        return result;
    };
    const render = results => {
        const logs = [];
        printAggregate("fixture", results, line => logs.push(line));
        return logs.join("\n");
    };
    const external = modelFor("room P area=1\nroom X area=1\ninside P {\nroom A area=1\nA far X\n}");
    const farMetrics = metricsFor(external, new SaGeom(external,
        [rect("P", 0, 0, 1, 1, [rect("A", 0, 0, 1, 1)]), rect("X", 1.6e308, 0, 1, 1)]));
    const distance = farMetrics.soft.far[0].per[0].dist;
    assert.equal(distance, 1.131370849898476e308);
    const farText = render([{ seed: 7, ...farMetrics }, { seed: 9, ...farMetrics }]);
    assert.ok(farText.includes(`norm-dist mean ${distance}`), farText);
    assert.ok(farText.includes("(P/A vs X, seed 7)"));
    const mixedPairs = { ...farMetrics, soft: { ...farMetrics.soft, far: [{ subject: "first", satisfied: false,
        per: [{ subject: "first", target: "pending", dist: null }, { subject: "first", target: "zero", dist: 0 },
            { subject: "first", target: "repeat", dist: 3 }, { subject: "first", target: "repeat", dist: 3 }] }] } };
    const pairText = render([{ seed: 4, ...mixedPairs }, { seed: 2, ...mixedPairs }]);
    assert.ok(pairText.includes("far: 0/2 satisfied  e.g. violated: first (seed 4)  norm-dist mean 2.00  closest 0.00 (first vs zero, seed 4)"));

    const scoped = modelFor("area_min 31\nside_max 7\nroom P area=5 area_min=32\nroom T area=3 area_min=0\ninside P {\nside_max 5\nroom a area=3\nroom b area=2 area_min=0\n}");
    const owners = [{ id: "P", parent: -1 }, { id: "T", parent: -1 }, { id: "a", parent: 0 }, { id: "b", parent: 0 }];
    const state = { W: 4, H: 2, cellW: 3, cellH: 2, cells: [2, 2, 1, 1, 2, 3, 3, 1], rooms: owners };
    const scopedMetrics = metricsFor(scoped, new GridGeom(scoped, state));
    assert.deepEqual(scopedMetrics.areaMin.map(row => [row.room, row.minimum, row.area, row.shortfall]),
        [["P", 32, 30, 2], ["P/a", 31, 18, 13]]);
    assert.deepEqual(scopedMetrics.sideMax.map(row => [row.room, row.maximum, row.maxSide, row.excess]),
        [["P", 7, 9, 2], ["P/a", 5, 6, 1], ["P/b", 5, 6, 1], ["T", 7, 6, 0]]);
    const moved = metricsFor(scoped, new GridGeom(scoped, { ...state, cells: [2, 2, 1, 1, 2, 2, 3, 1] }));
    assert.deepEqual(moved.areaMin[0], scopedMetrics.areaMin[0], "sibling movement leaves the parent's union unchanged");
    assert.equal(moved.areaMin[1].area, 24);
    const partial = metricsFor(scoped, new GridGeom(scoped, { ...state, cells: [0, 0, 1, 1, 0, 0, 0, 1], rooms: owners.slice(0, 2) }));
    assert.deepEqual(partial.areaMin.map(row => row.room), ["P"]);
    const limitsText = render([{ seed: 5, ...scopedMetrics }]);
    assert.ok(limitsText.includes("E. Required constraints: 0/0 satisfied"));
    assert.ok(limitsText.includes("area_min: 2/2 missed; worst shortfall 13.00cm² (P/a, seed 5)"));
    assert.ok(limitsText.includes("side_max: 3/4 missed; worst excess 2.00cm (P, seed 5)"));

    const partialPlan = { config: { areaMin: 5, sideMax: 3 }, modules: [
        { id: "P", area: 20, areaMin: 17, inside: { config: {}, modules: [{ id: "same", area: 5 }] } },
        { id: "Q", area: 20, inside: { config: { areaMin: 0 }, modules: [{ id: "same", area: 5 }] } },
        { id: "R", area: 20, inside: { config: { areaMin: 99 }, modules: [] } },
    ] };
    const inheritance = buildInterestModel(partialPlan);
    assert.deepEqual(inheritance.rooms.map(room => [room.path, room.areaMin, room.sideMax]),
        [["P", 17, 3], ["P/same", 5, 3], ["Q", 5, 3], ["Q/same", 0, 3], ["R", 5, 3]]);
    const inheritedMetrics = metricsFor(inheritance, new SaGeom(inheritance,
        [rect("P", 0, 0, 4, 5, [rect("same", 0, 0, 2, 2)]), rect("Q", 4, 0, 4, 5, [rect("same", 0, 0, 2, 2)]), rect("R", 8, 0, 4, 5)]));
    assert.deepEqual(inheritedMetrics.areaMin.map(row => row.room), ["P", "P/same", "Q", "R"]);

    function gridLimits(floor, cap, W, H, cells, cellW, cellH) {
        const model = buildInterestModel({ config: { areaMin: floor, sideMax: cap }, modules: [{ id: "A", area: 1 }] });
        return metricsFor(model, new GridGeom(model, { W, H, cells, cellW, cellH, rooms: [{ id: "A", parent: -1 }] }));
    }
    const w = 2 ** 31 + 1, h = 2 ** 31 - 1, floor = 7 * 2 ** 62;
    const hiddenArea = gridLimits(floor, 0, 7, 1, Array(7).fill(0), w, h);
    assert.equal(hiddenArea.areaMin[0].area, floor);
    assert.equal(hiddenArea.areaMin[0].shortfall, 7);
    assert.equal(hiddenArea.areaMin[0].violated, true);
    const pitch = 2 ** 52 + 1, cap = 5 * pitch;
    const hiddenSide = gridLimits(0, cap, 5, 1, Array(5).fill(0), pitch, 1);
    assert.equal(hiddenSide.sideMax[0].maxSide, cap);
    assert.equal(hiddenSide.sideMax[0].excess, 1);
    assert.equal(hiddenSide.sideMax[0].violated, true);
    for (const n of [65, 69]) {
        const x = 2 ** 17 + n / 65536, y = 2 ** 17 - n / 65536;
        const model = buildInterestModel({ config: { areaMin: 2 ** 34 }, modules: [{ id: "A", area: 1 }] });
        for (const geom of [new SaGeom(model, [rect("A", 0, 0, x, y)]),
            new GridGeom(model, { W: 1, H: 1, cells: [0], cellW: x, cellH: y, rooms: [{ id: "A", parent: -1 }] })]) {
            const row = metricsFor(model, geom).areaMin[0];
            assert.equal(row.shortfall, n * n / 2 ** 32);
            assert.equal(row.violated, n === 69);
        }
    }
    const subnormal = gridLimits(Number.MIN_VALUE, 0, 3, 1, [0, 0, 0], 2 ** -538, 2 ** -538).areaMin[0];
    assert.equal(subnormal.area, Number.MIN_VALUE);
    assert.equal(subnormal.shortfall, 0, "physical quarter-subnormal shortfall rounds only for display");
    assert.equal(subnormal.violated, false);
    const saProduct = buildInterestModel({ config: { areaMin: 18014399046352900 }, modules: [{ id: "A", area: 1 }] });
    const saHidden = metricsFor(saProduct, new SaGeom(saProduct, [rect("A", 0, 0, 134217729, 134217731)])).areaMin[0];
    assert.equal(saHidden.shortfall, 1);
    assert.equal(saHidden.violated, true);

    // Both displayed excesses round to E, while the original differences
    // are E-ulp/4 and E+ulp/4. The parent passes; only its child is a witness.
    const E = 1e-6, ulp = 2 ** -72;
    const capTie = buildInterestModel({ config: { sideMax: 5 * ulp / 4 }, modules: [{ id: "parent", area: 1,
        inside: { config: { sideMax: 3 * ulp / 4 }, modules: [{ id: "child", area: 1 }] } }] });
    for (const geom of [new SaGeom(capTie, [rect("parent", 0, 0, E + ulp, E / 2,
        [rect("child", 0, 0, E + ulp, E / 2)])]),
    new GridGeom(capTie, { W: 1, H: 1, cellW: E + ulp, cellH: E / 2, cells: [1],
        rooms: [{ id: "parent", parent: -1 }, { id: "child", parent: 0 }] })]) {
        const tied = metricsFor(capTie, geom);
        assert.deepEqual(tied.sideMax.map(row => [row.excess, row.violated]), [[E, false], [E, true]]);
        const text = render([{ seed: 6, ...tied }, { seed: 3, ...tied }]);
        assert.ok(text.includes("side_max: 2/4 missed; worst excess 1.00e-6cm (parent/child, seed 6)"), text);
    }

    const cli = require.resolve("./bench/interest_report.js");
    const temp = path.join(__dirname, "temp");
    fs.mkdirSync(temp, { recursive: true });
    const folder = fs.mkdtempSync(path.join(temp, "interest-reporting-"));
    try {
        function execute(dsl, seeds = [7]) {
            const file = path.join(folder, "input.dsl");
            fs.writeFileSync(file, dsl);
            const child = spawnSync(process.execPath, [cli, "--dsl", file, ...seeds.map(String)], { encoding: "utf8", timeout: 60000 });
            assert.equal(child.status, 0, child.stderr || String(child.error));
            assert.equal(child.stdout.includes("required rules exist in the DSL"), false);
            return child.stdout;
        }
        assert.match(execute("algo grid\nroom lone area=100 shape=rect:required"), /E\. Required constraints: 1\/1 satisfied/);
        const courtyard = "algo grid\nroom wing area=400 shape=rect:required\nroom court area=80\ncourt enclosed required\ninside wing {\nroom suite area=400 shape=rect:required\ninside suite {\nroom bed area=400 shape=rect:required\n}\n}";
        assert.match(execute(courtyard), /E\. Required constraints: 1\/4 satisfied/);
        const twice = execute(courtyard, [7, 7]);
        assert.equal((twice.match(/required 1\/4,/g) ?? []).length, 2);
        assert.match(twice, /E\. Required constraints: 2\/8 satisfied/);
        assert.match(execute("algo grid\nroom A area=5 shape=rect:required\nroom B area=5\nroom T area=5 shape=rect:required\nany [A,B] connect T required"), /E\. Required constraints: 2\/2 satisfied/);
        assert.match(execute("algo grid\nroom A area=5\nroom B area=5\nroom T area=5\nany [A,B] connect T required"), /E\. Required constraints: 0\/0 satisfied/);
        const extreme = execute("algo grid\nroom tiny area=2e-310\nroom full area=1", [7, 7]);
        assert.ok(extreme.includes("relative-size deviation |ratio-1|: mean 6.250000000000019e+307"), extreme);
        const roundedWitness = execute("algo grid\nroom within area=5.293955920339377e-23 area_min=1e-06\nroom outside area=1.5881867761018131e-22 area_min=1.0000000000000002e-06");
        assert.ok(roundedWitness.includes("area_min: 1/2 missed; worst shortfall 1.00e-6cm² (outside, seed 7)"), roundedWitness);
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
    console.log("interest reporting: native hard totals, streaming means, exact advisory bounds and scoped observations passed");
    finishTest();
}

run().catch(error => { console.error(error); process.exitCode = 1; });
