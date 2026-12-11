const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, _internals: I } = require("./grid_optimizer.js");

function board(rows, preferences) {
    const cells = Int32Array.from(rows.join(""), Number);
    const modules = preferences.map((fields, i) => ({ id: `r${i}`, ...fields }));
    const rooms = I.compileRooms(modules, {}, []);
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(cells);
    const sizes = I.collectStats(state).sizes;
    for (const room of rooms) room.quota = sizes[room.index];
    return state;
}

async function main() {
    const { tailArguments, probeTailBoard, measureTailStage, finalMissOrigins, TailCohort,
        runTailAudit, historicalTailPopulation } = await import("./bench/tail_audit.js");
    const { buildInterestModel, GridGeom, computeMetrics } = await import("./bench/interest_report.js");
    const { traceStageRun } = await import("./bench/stage_quality.js");
    const both = state => probeTailBoard(state, state.rooms.map(r => r.index));
    const two = [1, 2];
    assert.deepEqual(tailArguments(["1", "2"]).seeds, two);
    assert.equal(tailArguments([]).paths.length, 2);
    assert.equal(tailArguments([]).paths.every(p => path.isAbsolute(p) && fs.existsSync(p)), true);
    assert.deepEqual(tailArguments(["-3", "--dsl", "x", "1000000000000000128"]).labels, ["-3", "1000000000000000128"]);
    for (const token of ["", "oops", "--unknown", "0x10", "9007199254740993", "2.5", "Infinity"]) {
        assert.throws(() => tailArguments(["1", token]), /exactly representable/);
    }
    for (const args of [["1", "2", "--dsl"], ["--dsl", "--dsl"], ["--dsl", "x", "--dsl", "y", "1", "2"]]) {
        assert.throws(() => tailArguments(args), /--dsl/);
    }
    const oneHall = path.resolve(__dirname, "bench/user_one_hall.dsl");
    const text = fs.readFileSync(oneHall, "utf8"), all = tailArguments([]).seeds;
    assert.ok(historicalTailPopulation(oneHall, text, all));
    assert.ok(historicalTailPopulation(oneHall, text, all.slice().reverse()));
    assert.ok(!historicalTailPopulation(oneHall, text, all.slice(1).concat(2)));
    assert.ok(!historicalTailPopulation(oneHall, text + "\n# changed\n", all));
    assert.ok(!historicalTailPopulation(path.resolve("other.dsl"), text, all));

    const stale = board(["0122"], [{}, {}, { ratioMax: 1 }]);
    const original = stale.cells.slice();
    const found = both(stale);
    assert.deepEqual(found.macro.viable.members, [1, 2]);
    assert.equal(found.macro.examined, 4);
    assert.ok(found.macro.viable.fixes.has("aspect:2"));
    assert.deepEqual(stale.cells, original);
    const squares = board(["0123", "0123", "0123", "0123"], [{}, {}, {}, {}]);
    const exhausted = both(squares);
    assert.deepEqual([exhausted.macro.clusters, exhausted.macro.examined, exhausted.macro.viable], [6, 7992, null]);
    assert.deepEqual([exhausted.single, exhausted.compound], [0, null]);

    const swap = board(["000", "111"], [{ ratioMax: 2, rules: ["west", "east", "north", "south"].map(dir =>
        ({ type: "at", dir: [dir], required: true })) }, {}]);
    const active = [0, 1], before = I.collectStats(swap);
    const baseRows = I.deliveredRequirements(swap, active, before, true).ruleRows;
    const losing = { ...swap, cells: Int32Array.from([0, 1, 1, 0, 1, 1]) };
    const otherRows = I.deliveredRequirements(losing, active, I.collectStats(losing), true).ruleRows;
    assert.deepEqual(baseRows.map(r => r.ok), [true, true, true, false]);
    assert.deepEqual(otherRows.map(r => r.ok), [true, false, true, true]);
    assert.equal(both(swap).macro.viable, null);
    // Feed the same real losing board through the two strip result interfaces.
    // Selection may return one compound witness; the audit independently vets it.
    const originalSingles = I.finalPolishSlideCandidates, originalCompound = I.bestCompoundFinalPolishCandidate;
    try {
        const candidate = { cells: losing.cells, quality: I.finalPolishQuality(losing, active), parent: -1 };
        I.finalPolishSlideCandidates = () => [candidate];
        I.bestCompoundFinalPolishCandidate = () => candidate;
        const rejected = both(swap);
        assert.deepEqual([rejected.single, rejected.compound], [0, null]);
        const shapeSwap = board(["021", "011"], [{ ratioMax: 1 }, {}, {}]);
        shapeSwap.rooms[0].shapeRequired = shapeSwap.rooms[1].shapeRequired = true;
        const ids = [0, 1, 2];
        const switched = { ...shapeSwap, cells: Int32Array.from([0, 0, 1, 0, 2, 1]) };
        const shapeVerdicts = s => I.deliveredRequirements(s, ids, I.collectStats(s), true).shapeRows.map(row => row.ok);
        assert.deepEqual(shapeVerdicts(shapeSwap), [true, false]);
        assert.deepEqual(shapeVerdicts(switched), [false, true]);
        const swappedShapeCandidate = { cells: switched.cells, quality: I.finalPolishQuality(switched, ids), parent: -1 };
        I.finalPolishSlideCandidates = () => [swappedShapeCandidate];
        I.bestCompoundFinalPolishCandidate = () => swappedShapeCandidate;
        const guarded = both(shapeSwap);
        assert.deepEqual([guarded.single, guarded.compound], [0, null]);
        I.finalPolishSlideCandidates = scratch => { scratch.cells.fill(1); throw new Error("injected on scratch"); };
        const saved = swap.cells.slice();
        assert.throws(() => both(swap), /injected on scratch/);
        assert.deepEqual(swap.cells, saved);
    } finally { I.finalPolishSlideCandidates = originalSingles; I.bestCompoundFinalPolishCandidate = originalCompound; }
    const originalQuality = I.finalPolishQuality;
    try {
        I.finalPolishQuality = (scratch, idxs, required) => {
            if (required === false) throw new Error("injected during macro scoring");
            return originalQuality(scratch, idxs, required);
        };
        assert.throws(() => both(stale), /during macro scoring/);
        assert.deepEqual(stale.cells, original);
    } finally { I.finalPolishQuality = originalQuality; }

    const donor = board(["00000001", "00000001"], [{ area: 100, sideMin: 3 }, { area: 100, ratioMax: 1 }]);
    const witnesses = both(donor);
    assert.ok(witnesses.single > 0);
    assert.ok(witnesses.singleFixes.has("aspect:1"));
    assert.ok(!witnesses.singleFixes.has("side_min:0"));

    const synthetic = new Map([
        ["coarse-best", { misses: new Set(["area:k"]), areas: new Map([["k", 4]]), cellW: 1, cellH: 1 }],
        ["refine-0", { misses: new Set(), areas: new Map([["k", 4]]), cellW: 1, cellH: 1 }],
        ["inside-p", { misses: new Set(["area:k"]), areas: new Map([["k", 4], ["p/a", 5]]), cellW: 1, cellH: 1 }],
    ]);
    assert.deepEqual(finalMissOrigins(synthetic), ["area:k@inside-p (room area unchanged, measured cohort changed)"]);
    const parsedNative = parseDSL(text), modelNative = buildInterestModel(parsedNative);
    const trace = traceStageRun(parsedNative, modelNative, 15, {}, (g, final) => measureTailStage(modelNative, g, final));
    const miss = "area:live_dine";
    const start = [...trace.stages.entries()].reduce((last, [stage, row]) => row.misses.has(miss) ? last || stage : null, null);
    assert.equal(start, "refine-0", "the maintained seed recovers at coarse-best and misses again on the first refinement");
    const origins = finalMissOrigins(trace.stages);
    assert.ok(origins.includes(`${miss}@${start}`));
    assert.ok(origins.some(row => row.includes("@inside-loud (room area unchanged, measured cohort changed)")));
    const final = trace.stages.get("final"), delivered = optimizeGrid(parsedNative, { seed: 15 });
    assert.deepEqual(final.activeIdxs, delivered.activeIdxs);
    assert.deepEqual(final.state.cells, delivered.state.cells);
    assert.deepEqual(final.metrics.area, computeMetrics(modelNative, new GridGeom(modelNative, delivered.state), {}).area);

    const extreme = board(["01"], [{ area: 5e-309 }, { area: 1 }]);
    const em = buildInterestModel(parseDSL("room r0 area=5e-309\nroom r1 area=1"));
    const actual = computeMetrics(em, new GridGeom(em, extreme), {});
    const cohort = new TailCohort();
    cohort.add(actual); cohort.add(actual);
    assert.match(cohort.format(), /5e\+307\/1e\+308, bloat mean\/worst n\/a/);
    const large = new TailCohort();
    large.add({ area: { rooms: Array(200000).fill({ dev: 1 }), hallways: [] }, aspect: [], sideMin: [] });
    assert.match(large.format(), /1.00\/1.00/);
    const absent = new TailCohort();
    absent.add({ area: { rooms: [], hallways: [] }, aspect: [], sideMin: [] });
    assert.match(absent.format(), /area mean\/worst n\/a, bloat mean\/worst n\/a/);

    fs.mkdirSync(path.join(__dirname, "temp"), { recursive: true });
    const dir = fs.mkdtempSync(path.join(__dirname, "temp/tail-audit-"));
    const fixture = path.join(dir, "plan.dsl");
    const cli = path.resolve(__dirname, "bench/tail_audit.js");
    try {
        fs.writeFileSync(fixture, "room a area=100\nroom b area=70 ratio_max=1.1:1");
        const duplicate = spawnSync(process.execPath, [cli, "--dsl", "plan.dsl", "1", "1"], { cwd: dir, encoding: "utf8" });
        assert.equal(duplicate.status, 0, duplicate.stderr);
        assert.match(duplicate.stdout, /returned two-strip witness 2\/2, neither observed 0\/2/);
        assert.match(duplicate.stdout, /Diagnostic population/);
        assert.doesNotMatch(duplicate.stdout, /gate passes|falls below threshold|search-cap|contact-lock|donor-geometry/);
        fs.writeFileSync(fixture, "room A area=73\nroom B area=131\nroom C area=43\nA connect B required cwl=1000");
        const retry = optimizeGrid(parseDSL(fs.readFileSync(fixture, "utf8")), { seed: 2 });
        assert.notEqual(retry.seed, 2);
        const lines = [];
        runTailAudit(["--dsl", fixture, "2", "2"], { writeLine: line => lines.push(line) });
        assert.ok(lines.some(line => line.includes(`requested 2, delivered ${retry.seed}, attempt ${retry.attempt}, unsatisfied ${retry.unsatisfied.length}`)));
        fs.writeFileSync(fixture, ["room left area=100", "room right area=100", ...["left", "right"].flatMap(parent => [
            `inside ${parent} {`, "room core area=100", "inside core {", "room leaf area=100 side_min=100", "}", "}",
        ])].join("\n"));
        const nested = [];
        runTailAudit(["--dsl", fixture, "1", "1"], { writeLine: row => nested.push(row) });
        for (const parent of ["left", "right"]) assert.ok(nested.some(row => row.includes(`side_min:${parent}/core/leaf@inside-${parent}/core`)));
        fs.writeFileSync(fixture, "unknown directive\nroom A");
        assert.throws(() => runTailAudit(["--dsl", fixture, "1", "2"]), /DSL errors/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    console.log("Tail audit delivered-stream attribution, geometry, bounded search, native hard identity, cohorts and CLI passed.");
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
