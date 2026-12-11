// Stage observations must match an independent measurement of the production winner.
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { optimizeGrid } = require("./grid_optimizer.js");
const { parseDSL } = require("./parser.js");

async function run() {
    const { buildInterestModel, GridGeom, computeMetrics, createStageMetrics } = await import("./bench/interest_report.js");
    const { traceStageRun, summarizeStages, runStageQuality } = await import("./bench/stage_quality.js");
    const retryDsl = "room A area=73\nroom B area=131\nroom C area=43\nA connect B required cwl=1000";
    const parsed = parseDSL(retryDsl), model = buildInterestModel(parsed);
    const winner = optimizeGrid(parsed, { seed: 2 });
    const singleStream = optimizeGrid(parsed, { seed: 2, debugDump: -1 });
    assert.notEqual(winner.seed, 2, "fixture exercises a public retry to another stream");
    assert.equal(winner.unsatisfied.length, 1);
    const counters = new Map(), early = ["growth", "repair", "rectify"];
    const solverCalls = [], measuredStages = [], eagerWinner = new Map();
    let phase = "", stream = 0;
    const wrapped = (input, opts) => {
        solverCalls.push([opts.seed, !!opts.stageHook]);
        if (!opts.stageHook) return optimizeGrid(input, opts);
        const original = opts.stageHook;
        const output = optimizeGrid(input, { ...opts, stageHook(stage, attempt, state, active, parentIndex) {
            phase = stage;
            stream = opts.seed;
            if (early.includes(stage)) {
                counters.set(opts.seed, (counters.get(opts.seed) ?? 0) + 1);
                if (opts.seed === winner.seed && attempt === winner.attempt) {
                    const complete = computeMetrics(model, new GridGeom(model, state), {});
                    eagerWinner.set(stage, complete.area.rooms.map(room => room.dev));
                }
            }
            original(stage, attempt, state, active, parentIndex);
        } });
        if (opts.seed === 2) {
            assert.equal(output.attempt, singleStream.attempt, "hooked optimizer continues to run one requested stream");
            assert.deepEqual(output.state.cells, singleStream.state.cells);
        }
        return output;
    };
    const measure = createStageMetrics(model);
    const run = traceStageRun(parsed, model, 2, {}, (geom, final) => {
        measuredStages.push([stream, phase, final]);
        return measure(geom, final);
    }, wrapped);
    assert.deepEqual(solverCalls, [[2, true], [2, false], [winner.seed, true]]);
    assert.deepEqual([run.requestedSeed, run.deliveredSeed, run.attempt, run.unsatisfied], [2, winner.seed, winner.attempt, winner.unsatisfied.length]);
    assert.ok(counters.get(winner.seed) > 3);
    assert.equal(measuredStages.some(([, name]) => early.includes(name)), false);
    assert.equal(measuredStages.filter(([s, name]) => s === winner.seed && name === "coarse-best").length, 4,
        "only the winning growth/repair/rectify snapshots plus current coarse paint are measured at coarse-best");
    assert.ok(measuredStages.every(([, stage, final]) => final === (stage === "final")));
    for (const stage of early) assert.deepEqual(run.stages.get(stage).area, eagerWinner.get(stage));
    assert.deepEqual(run.stages.get("final"), measure(new GridGeom(model, winner.state), true));
    assert.equal(run.stages.get("coarse-best").advisoryGeometry, null);

    const smallDsl = "room a area=20\nroom b area=80";
    const simple = parseDSL(smallDsl), simpleModel = buildInterestModel(simple), simpleMeasure = createStageMetrics(simpleModel);
    const zeroLines = [], initialStreams = [];
    const signed = runStageQuality(["-0", "+0"], {
        readDsl: () => smallDsl, writeLine: line => zeroLines.push(line),
        solve(p, opts) { initialStreams.push(opts.seed); return optimizeGrid(p, opts); },
    });
    assert.equal(signed.ok, true);
    for (const [i, token] of ["-0", "+0"].entries()) {
        const requested = Number(token), ordinary = optimizeGrid(simple, { seed: requested }), current = signed.runs[i];
        assert.ok(Object.is(current.requestedSeed, requested));
        assert.ok(Object.is(ordinary.seed, +0) && Object.is(current.deliveredSeed, ordinary.seed));
        assert.ok(Object.is(initialStreams[i], ordinary.seed));
        assert.equal(current.attempt, ordinary.attempt);
        assert.ok(Object.is(Number(current.deliveredLabel), ordinary.seed));
        assert.ok(zeroLines.includes(`Run ${i + 1}: requested ${token}, delivered ${i === 0 ? "0" : "+0"}, attempt ${ordinary.attempt}, unsatisfied 0`));
    }
    assert.equal(initialStreams.length, 2);

    const wideLines = [], wide = runStageQuality(["2"], {
        readDsl: () => "room tiny area=1e-16\nroom large area=1e16\nroom hall", writeLine: line => wideLines.push(line),
    });
    assert.equal(wide.ok, true);
    const final = wide.summary.totals.get("final");
    assert.equal(final.area.worst, 1.9230769230769233e+30);
    assert.equal(final.bloat.mean, 0.5);
    const fields = wideLines.find(line => /^final\s/.test(line)).trim().split(/\s+/);
    assert.deepEqual(fields, ["final", "1/1", `${final.area.mean.toFixed(2)}/${final.area.worst.toFixed(2)}`,
        `${final.bloat.mean.toFixed(2)}/${final.bloat.worst.toFixed(2)}`, `${final.aspectViol}/${final.aspectTotal}`,
        `${final.sideViol}/${final.sideTotal}`, `${final.enclosedSat}/${final.enclosedTotal}`, `${final.farSat}/${final.farTotal}`]);
    assert.equal(zeroLines.find(line => /^final\s/.test(line)).trim().split(/\s+/).length, fields.length);

    let first, sameCalls = [];
    const bestInitial = traceStageRun(simple, simpleModel, 5, { lookahead: 0 }, simpleMeasure, (p, opts) => {
        sameCalls.push([opts.seed, !!opts.stageHook]);
        if (opts.stageHook) { first = optimizeGrid(p, opts); return { ...first, unsatisfied: ["test best effort"] }; }
        return { ...first, seed: 5, unsatisfied: ["test best effort"] };
    });
    assert.deepEqual(sameCalls, [[5, true], [5, false]]);
    assert.equal(bestInitial.attempt, first.attempt);
    let recoverCalls = [];
    const recovered = traceStageRun(simple, simpleModel, 4, { lookahead: 0 }, simpleMeasure, (p, opts) => {
        recoverCalls.push([opts.seed, !!opts.stageHook]);
        if (opts.seed === 4 && opts.stageHook) return { error: "controlled initial construction failure" };
        if (!opts.stageHook) return { ...first, seed: 5 };
        return optimizeGrid(p, opts);
    });
    assert.deepEqual(recoverCalls, [[4, true], [4, false], [5, true]]);
    assert.deepEqual([recovered.requestedSeed, recovered.deliveredSeed, recovered.attempt], [4, 5, first.attempt]);

    const nestedDsl = `room p area=100
room q area=100
room p/wing area=100
inside p {
room wing area=100
inside wing {
room x area=100 side_min=100
}
}
inside q {
room wing area=100
inside wing {
room x area=100 side_min=100
}
}
inside p/wing { room x area=100 }`;
    const lines = [], errors = [], goodCalls = [];
    let reads = 0;
    const duplicate = runStageQuality(["--dsl", "chosen", "7", "7"], { readDsl: file => {
        reads++; assert.equal(file, "chosen"); return nestedDsl;
    }, solve: (p, options) => { goodCalls.push([options.seed, !!options.stageHook]); return optimizeGrid(p, options); },
    writeLine: line => lines.push(line), writeError: line => errors.push(line) });
    assert.deepEqual([reads, errors, duplicate.ok, goodCalls], [1, [], true, [[7, true], [7, true]]]);
    assert.deepEqual(duplicate.runs.map(r => [r.ordinal, r.label, r.deliveredSeed]), [[1, "7", 7], [2, "7", 7]]);
    const scopeStages = duplicate.summary.order.filter(name => name.startsWith("inside-"));
    assert.deepEqual(scopeStages, ["inside-p", "inside-q", "inside-p~1wing", "inside-p/wing", "inside-q/wing"]);
    for (const stage of scopeStages) assert.equal(duplicate.summary.totals.get(stage).runs, 2);
    assert.ok(lines.some(line => line.startsWith("Run 2: requested 7, delivered 7, attempt")));
    assert.ok(lines.some(line => line.includes("q/wing/x misses side_min in 2/2 runs")));

    // A partial observation has a mixture of decidable and pending grouped
    // rules. Only the two printed advisory kinds may request physical seams.
    const mixedDsl = `room a area=4 side_min=5 ratio_max=2
room b area=6
room later area=3
any [a,later] far b
a far any [b,later]
a enclosed
later enclosed
a connect b required
a close later
b at east`;
    const m = buildInterestModel(parseDSL(mixedDsl));
    const board = { W: 2, H: 1, cellW: 2, cellH: 3, rooms: [{ id: "a", quota: 1 }, { id: "b", quota: 1 }], cells: [0, 1] };
    const complete = computeMetrics(m, new GridGeom(m, board), {});
    const limited = new GridGeom(m, board), stageMeasure = createStageMetrics(m), requests = [];
    for (const fn of ["centerUnits", "frameUnits", "rectFlag", "isRectDelivered"]) limited[fn] = () => { throw new Error(`unused stage query ${fn}`); };
    const seam = limited.straightRun.bind(limited);
    limited.straightRun = (a, b) => { requests.push([a.path, b.path]); return seam(a, b); };
    const observed = stageMeasure(limited, true);
    assert.deepEqual(requests, [["a", "b"]]);
    assert.deepEqual(observed, {
        area: complete.area.rooms.map(r => r.dev), bloat: complete.area.hallways.map(r => r.bloat),
        aspectViol: complete.aspect.filter(r => r.violated).length, aspectTotal: complete.aspect.length,
        sideViol: complete.sideMin.filter(r => r.violated).length, sideTotal: complete.sideMin.length,
        enclosedSat: complete.soft.enclosed.filter(r => r.satisfied).length, enclosedTotal: complete.soft.enclosed.length,
        farSat: complete.soft.far.filter(r => r.satisfied).length, farTotal: complete.soft.far.length,
        advisoryGeometry: complete.advisoryGeometry,
    });

    const emptyRow = { area: [], bloat: [], aspectViol: 0, aspectTotal: 0, sideViol: 0, sideTotal: 0,
        enclosedSat: 0, enclosedTotal: 0, farSat: 0, farTotal: 0 };
    const largeRow = { ...emptyRow, area: new Array(1_000_000).fill(2), bloat: [Number.MAX_VALUE, Number.MAX_VALUE] };
    const totals = summarizeStages([
        { stages: new Map([["coarse-best", emptyRow], ["refine-1", emptyRow], ["inside-a", emptyRow], ["final", largeRow]]) },
        { stages: new Map([["refine-0", emptyRow], ["inside-b", emptyRow], ["final-polish", emptyRow], ["final", largeRow]]) },
        { error: "no layout" },
    ]);
    assert.deepEqual(totals.order, ["coarse-best", "refine-0", "refine-1", "inside-a", "inside-b", "final-polish", "final"]);
    const sum = totals.totals.get("final");
    assert.deepEqual([sum.runs, sum.area.count, sum.area.mean, sum.area.worst, sum.bloat.mean], [2, 2_000_000, 2, 2, Number.MAX_VALUE]);
    assert.equal(totals.totals.get("inside-b").area.mean, null);

    const noRead = () => { throw new Error("unexpected file read"); };
    assert.throws(() => runStageQuality(["--dsl"], { readDsl: noRead }), /requires a file path/);
    for (const token of ["1.5", "9007199254740993", "--bad"]) {
        assert.throws(() => runStageQuality(["--dsl", "missing", "7", token], { readDsl: noRead }), /exactly representable/);
    }
    assert.throws(() => runStageQuality(["1"], { readDsl: () => "room bad area=-1" }), /DSL errors/);
    const huge = "1267650600228229401496703205376", failures = [];
    const mixedRun = runStageQuality(["-0", huge, "-0"], { readDsl: () => smallDsl,
        solve: (p, opts) => opts.seed === 2 ** 100 ? { error: "failed production stream" } : optimizeGrid(p, opts),
        writeLine: () => {}, writeError: line => failures.push(line) });
    assert.equal(mixedRun.ok, false);
    assert.deepEqual(mixedRun.runs.map(r => r.label), ["-0", huge, "-0"]);
    assert.equal(Object.is(mixedRun.runs[0].requestedSeed, -0), true);
    assert.ok(failures[0].includes(huge));
    assert.equal(mixedRun.summary.totals.get("final").runs, 2);
    const temp = path.join(__dirname, "temp"); fs.mkdirSync(temp, { recursive: true });
    const folder = fs.mkdtempSync(path.join(temp, "stage-quality-"));
    try {
        const file = path.join(folder, "invalid.dsl"), cli = require.resolve("./bench/stage_quality.js");
        for (const { dsl, text } of [{ dsl: "room A area=-1", text: /DSL errors/ },
            { dsl: Array.from({ length: 57 }, (_, i) => `room r${i} area=1`).join("\n"), text: /57 root rooms exceed the coarse capacity of 56 cells/ }]) {
            fs.writeFileSync(file, dsl);
            const run = spawnSync(process.execPath, [cli, "--dsl", file, "2"], { encoding: "utf8", timeout: 15000 });
            assert.equal(run.status, 1); assert.match(run.stderr, text);
        }
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
    console.log(`stage quality: production retry 2→3 attempt 61; ${counters.get(3)} early events, 3 winning snapshots; duplicate scopes, exact seeds, stage union and 2M samples passed`);
    finishTest();
}
run().catch(error => { console.error(error); process.exitCode = 1; });
