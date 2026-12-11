const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const sa = require("./sa_optimized.js");
const { meanCosts } = require("./bench/sa_bench.js");
const { parseDefaultExampleHtml } = require("./default_example_cli.js");
const { prepareGeometryScope, measureGeometry, addGeometryMetrics, emptyGeometryMetrics, areaErrorM } = require("./bench/sa_geometry.js");
const { auditPipelineScopes } = require("./bench/pipeline_audit.js");

const quick = "initial_t 1\nmin_t 1\n";
const html = dsl => '<!-- <textarea id="rules-input">room decoy</textarea> --><TEXTAREA id=rules-input>' + quick + dsl + "</TEXTAREA>";
const readJson = (output, prefix) => output.split("\n").filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
const large = (2n ** 90n).toString();

function cli(script, args, dsl, mode = "native", status = 0) {
    const native = require.resolve("./sa_optimized.js");
    const child = spawnSync(process.execPath, ["--require", require.resolve("./test_fixtures/sa_bench_input.cjs"),
        path.join(__dirname, "bench", script + ".js"), ...args], { encoding: "utf8", timeout: 30000,
        env: { ...process.env, LO_PATH: native, BASE_PATH: native, CANDIDATE_PATH: native, SA_BENCH_TEST_HTML: html(dsl), SA_BENCH_TEST_MODE: mode } });
    assert.ifError(child.error);
    assert.equal(child.status, status, `${script} ${args.join(" ")}\n${child.stdout}\n${child.stderr}`);
    return { out: child.stdout, err: child.stderr, calls: readJson(child.stderr, "SOLVE ") };
}

function geometryTargets() {
    const points = [{ w: -1, h: 2 }, { w: 4.1, h: 25 / 4.1 }, { w: 5, h: 5 }];
    const modules = [{ id: "curve", curve: points }, { id: "free", sideMin: 0 }, { id: "dimensions", w: 2, h: 3 }];
    const original = structuredClone(modules), config = { canvasW: 12, canvasH: 5, sideMin: 8, ratioMax: 2 };
    const scope = prepareGeometryScope(modules, config);
    assert.deepEqual(modules, original);
    assert.deepEqual([...scope.byId.values()].map(({ target: t }) => [t.area, t.ratioMax, t.sideMin]), [[null, 2, 8], [29, 2, 0], [null, 2, 8]]);
    assert.equal(sa.prepareDeliveredGeometryTargets([{ id: "X" }])[0].area, 10000);
    assert.equal(sa.prepareDeliveredGeometryTargets([{ id: "X" }])[0].ratioMax, 6);
    assert.equal(sa.prepareDeliveredGeometryTargets([{ id: "X", ratio: 3 }])[0].ratioMax, Infinity);
    for (const [curve, expected] of [[[{ w: 2e154, h: 1e154 }, { w: 1e154, h: 2e154 }], 10],
        [[{ w: 2e154, h: 1e154 }, { w: 3e154, h: 1e154 }], 200]]) {
        const targets = sa.prepareDeliveredGeometryTargets([{ id: "curve", curve }, { id: "free" }], { canvasW: 20, canvasH: 10 });
        assert.deepEqual(targets.map(t => t.area), [null, expected]);
    }
    const huge = sa.prepareDeliveredGeometryTargets([{ id: "known", area: 1.5e308 }, { id: "free" }], { canvasW: 1.9e154, canvasH: 1e154 });
    assert.ok(Math.abs(huge[1].area / 4e307 - 1) < 1e-12);
    const scratch = [{ w: 2, h: 3 }];
    const borrowed = [{ id: "a", get curve() { scratch[0] = { w: 2, h: 3 }; return scratch; } },
        { id: "b", get curve() { scratch[0] = { w: 4, h: 5 }; return scratch; } }, { id: "c" }];
    assert.equal(sa.prepareDeliveredGeometryTargets(borrowed, { canvasW: 10, canvasH: 10 })[2].area, 74,
        "each geometry curve is owned before a later declaration reuses its storage");
    const mutableConfig = { canvasW: 10, canvasH: 10 };
    const mutableRoom = { id: "a", get area() { mutableConfig.canvasW = 20; return 26; } };
    assert.equal(sa.prepareDeliveredGeometryTargets([mutableRoom, { id: "c" }], mutableConfig)[1].area, 74,
        "geometry settings are captured before source room getters");
    const minUpdatesArea = { id: "a", area: 2, get sideMin() { this.area = 26; return 0; } };
    assert.equal(sa.prepareDeliveredGeometryTargets([minUpdatesArea, { id: "c" }], { canvasW: 10, canvasH: 10 })[1].area, 74,
        "geometry observations retain native module-field order");
    for (const axis of ["east", "south"]) {
        const origin = 2 ** 45;
        const first = { x: origin, y: origin, w: 1, h: 1 }, second = { ...first, w: 1.05078125, h: 1.05078125 };
        assert.equal(sa.deliveredWallClearance([first, second], first, axis), 0.05078125,
            "a diagnostic clearance retains sub-threshold endpoint residuals");
    }
    const constrained = [{ id: "__proto__", area: 10, ratioMax: 2, sideMin: 4, areaMin: 20 }];
    const settings = { sideMax: 6 }, layout = [{ id: "__proto__", w: 8, h: 1 }];
    const m = measureGeometry(prepareGeometryScope(constrained, settings), layout, "strict");
    assert.deepEqual([m.geometryViolations, m.aspectViol, m.sideViol, m.areaMinViol, m.sideMaxViol, m.areaErrorCm2], [1, 1, 1, 1, 1, 2]);
    assert.equal(m.geometryViolations, sa.countDeliveredGeometryViolations(layout, Object.fromEntries(constrained.map(r => [r.id, r])), settings));
    const total = emptyGeometryMetrics();
    const expensive = measureGeometry(prepareGeometryScope([{ id: "x", area: 1e308 }], {}), [{ id: "x", w: 1, h: 1 }], "large");
    addGeometryMetrics(total, expensive);
    addGeometryMetrics(total, expensive);
    assert.equal(areaErrorM(total), 2 * (1e308 / 1e6));
    assert.equal(meanCosts([4, 4, 4, 4, 3, 4, 4, 1]), 3.5);
    assert.equal(meanCosts([1, 4, 4, 3, 4, 4, 4, 4]), 3.5);
    assert.equal(meanCosts([Number.MAX_VALUE, Number.MAX_VALUE]), Number.MAX_VALUE);
}

function coverage(stats) {
    function delivery(rooms, path) {
        const local = { path, rules: [] };
        return { algo: "sa", rooms, ruleReport: { scopes: [local, ...rooms.flatMap(r => r.inside?.ruleReport.scopes ?? [])] } };
    }
    const modules = [{ id: "container", inside: { config: {}, modules: [{ id: "x" }] } }];
    const top = prepareGeometryScope(modules, { areaMin: 90, sideMax: 8 });
    const child = { id: "x", w: 10, h: 5 }, container = { id: "container", w: 10, h: 8 };
    const nested = delivery([child], "top / container");
    const good = delivery([{ ...container, inside: nested }], "top");
    const rows = auditPipelineScopes(top, good, stats, -1);
    assert.deepEqual(rows.map(row => row.path), ["top", "top / container"]);
    const inner = rows[1].metrics;
    assert.deepEqual([inner.areaTargets, inner.areaErrorCm2, inner.areaMinViol, inner.sideMaxViol], [1, 30, 1, 1]);
    for (const [bad, error] of [
        [delivery([container], "top"), /missing delivered inside scope/],
        [delivery([{ ...container, inside: delivery([], "top \/ container") }], "top"), /missing delivered room 'x'/],
        [delivery([{ ...container, inside: delivery([child, child], "top \/ container") }], "top"), /duplicate delivered room 'x'/],
        [delivery([{ ...container, inside: delivery([{ ...child, id: "other" }], "top \/ container") }], "top"), /unexpected delivered room/],
        [{ ...good, algo: "grid" }, /expected SA delivery/],
        [{ ...good, ruleReport: { scopes: [good.ruleReport.scopes[0]] } }, /native report scope/],
        [{ ...good, ruleReport: { scopes: [...good.ruleReport.scopes, { path: "stray", rules: [] }] } }, /unexpected native report scopes/],
    ]) assert.throws(() => auditPipelineScopes(top, bad, stats, -1), error);
    let idReads = 0;
    const many = Array.from({ length: 256 }, (_, i) => ({ get id() { idReads++; return String(i); }, area: 4 }));
    const byId = prepareGeometryScope(many, {});
    auditPipelineScopes(byId, delivery(many.map((_, i) => ({ id: String(i), w: 2, h: 2 })), "top"), stats, 3);
    assert.equal(idReads, many.length, "each declaration is indexed once, including leaf-only siblings");
}

function rawCommands() {
    const plain = "k 7\niter 3\nroom R&#101;al area=100";
    const single = cli("bench", ["1e2"], plain);
    assert.deepEqual(single.calls.map(c => [c.ids, c.k, c.iter, c.seed]), [[["Real"], 7, 3, "100"]]);
    assert.equal(readJson(cli("bench", [large], plain).out, "BENCH_RESULT ")[0].seedLiteral, large);
    const args = ["2.5", "--workers", large, "-0", large];
    const aggregate = cli("bench_seeds", args, plain, "mutate");
    assert.deepEqual(aggregate.calls.map(c => [c.k, c.iter, c.seed, c.forceWorkers, c.area]),
        [large, "-0", large].map(seed => [2.5, 3, seed, true, 100]));
    const [json] = readJson(aggregate.out, "AGG ");
    assert.deepEqual([json.k, json.workers, json.seeds, json.costs], [2.5, true, `${large}/-0/${large}`, [100, 100, 100]]);
    assert.deepEqual([json.requiredRulesActive, json.satisfiedSeeds, json.unsatTotal], [false, null, null]);
    const defaults = cli("bench_seeds", [], plain, "mutate");
    assert.deepEqual(defaults.calls.map(c => [c.k, c.iter, c.seed]), ["42", "43", "44"].map(seed => [7, 3, seed]));
    const limits = "canvas 16x4\nratio_max 2\nside_min 8\nk 9\nroom a side_min=0";
    const geometry = cli("geom_audit", [".5", "-3"], limits);
    assert.match(geometry.out, /k=0\.5 /);
    assert.match(geometry.out, /aspect=4\.00\/2\.00 ASPECT! side=4\/0/);
    const [metric] = readJson(geometry.out, "AUDIT_AGG ")[0];
    assert.deepEqual([metric.aspectViol, metric.sideViol, metric.areaErrM], [1, 0, 0]);
    assert.match(cli("geom_audit", ["2", "1"], "room a").out, /area=10000\/10000/);
    const childDsl = "k 9\nroom loud area=100\ninside loud {\n" + quick + "room child area=100\n}";
    const focused = cli("bench_geom", ["8e-1", large], childDsl);
    assert.deepEqual(focused.calls.map(c => [c.ids, c.k]), [[["loud"], .8], [["child"], 20]]);
    assert.match(focused.out, new RegExp(`SEED ${large} k=0\\.8`));
    assert.equal(cli("bench_geom", ["2", "-3"], plain, "native", 1).calls.length, 0);
    assert.match(cli("bench_geom", ["2", "-3"], childDsl, "drop-child", 1).err, /SEED -3 inside loud: missing delivered room 'child'/);

    for (const [file, bad] of [["bench", ["42junk"]], ["bench_seeds", ["2", "42", "1.5"]], ["geom_audit", ["1", "42", "1e-400"]],
        ["bench_geom", ["0x10", "42"]], ["pipeline_audit", ["42", "9007199254740993"]], ["long_range_ab", ["42", "1.5"]]]) {
        const rejected = cli(file, bad, plain, "native", 1);
        assert.equal(rejected.calls.length, 0);
        assert.doesNotMatch(rejected.err, /PAGE_READ/);
    }
    for (const file of ["bench", "bench_seeds", "geom_audit", "bench_geom", "pipeline_audit", "long_range_ab"]) {
        const badDsl = cli(file, [], "room only\nonly not at souht required", "native", 1);
        assert.match(badDsl.err, /unknown direction 'souht'/);
        assert.equal(badDsl.calls.length, 0);
    }
}

function comparisons() {
    const group = "any [A,B] enclosed required\nA connect B required\nA far B required";
    const nested = "canvas 40x20\nroom A area=100\nroom B area=100\n" + group
        + "\ninside A {\n" + quick + "room X area=25\nroom Y area=25\n" + group.replaceAll("A", "X").replaceAll("B", "Y") + "\n}";
    const pipeline = cli("pipeline_audit", ["42"], nested);
    assert.equal((pipeline.out.match(/required=1\/2 exempt=1/g) ?? []).length, 6);
    assert.match(pipeline.out, /INNER top \/ A rooms=2/);
    const named = "room A/B area=100\nroom A area=100\ninside A/B {\n" + quick + "room X area=25\n}\ninside A {\n" + quick
        + "room B area=100\ninside B {\n" + quick + "room X area=25\n}\n}";
    const names = cli("pipeline_audit", ["1"], named);
    assert.match(names.out, /INNER top \/ A~1B rooms=1/);
    assert.match(names.out, /INNER top \/ A \/ B rooms=1/);
    assert.equal(cli("pipeline_audit", ["1"], "algo grid\nroom a", "native", 1).calls.length, 0);

    const costDsl = "room parents area=100\nparents not at south weight=7e299 required";
    const native = cli("bench_seeds", ["2", "42", "43"], costDsl);
    const [aggregate] = readJson(native.out, "AGG ");
    assert.ok(aggregate.costs[0] > Number.MAX_VALUE / 2);
    assert.equal(aggregate.avgCost, aggregate.costs[0]);
    const paired = cli("long_range_ab", ["42", "43"], costDsl);
    const [hard, soft] = readJson(paired.out, "AGG ");
    for (const key of ["baseAverage", "candidateAverage", "baseMedian", "candidateMedian"]) assert.equal(hard[key], aggregate.costs[0]);
    assert.deepEqual([hard.averageDeltaPct, hard.ties, hard.requiredRulesActive, hard.baseSatisfied], [0, 2, true, 0]);
    assert.deepEqual([soft.requiredRulesActive, soft.baseSatisfied, soft.candidateSatisfied, soft.baseUnsatisfiedTotal], [false, null, null, null]);
    assert.ok(paired.calls.every(c => c.k === 2 && c.iter === 1 && c.retries === 0 && c.disableWorkers));
    const mutable = cli("long_range_ab", ["-3", large], costDsl, "mutate");
    assert.ok(mutable.calls.every(c => c.area === 100));
    assert.deepEqual(mutable.calls.map(c => c.required), [true, true, true, true, false, false, false, false]);
    assert.ok(readJson(mutable.out, "AGG ").every(s => s.ties === 2 && s.averageDeltaPct === 0));
    const tiny = cli("long_range_ab", ["1", "2"], costDsl, "subnormal");
    assert.ok(readJson(tiny.out, "AGG ").every(s => s.averageDeltaPct === 100));
    const zero = cli("long_range_ab", ["1", "2"], costDsl, "zero-baseline");
    assert.ok(readJson(zero.out, "AGG ").every(s => s.averageDeltaPct === null && s.averageDeltaReason === "zero baseline"));
    for (const mode of ["missing-failures", "invalid-failures"]) {
        const required = "room A area=100\nA enclosed required";
        const seeds = cli("bench_seeds", ["1", "42"], required, mode, 1);
        assert.match(seeds.err, /expected an unsatisfied-rule array/);
        assert.equal(seeds.calls.length, 1);
        const geometry = cli("geom_audit", ["1", "42", "43"], required, mode, 1);
        assert.match(geometry.err, /SEED 42: expected an unsatisfied-rule array/);
        assert.doesNotMatch(geometry.out, /^SEED |^AUDIT_AGG /m);
        assert.equal(geometry.calls.length, 1);
        const pair = cli("long_range_ab", ["42"], required, mode, 1);
        assert.match(pair.err, /expected an unsatisfied-rule array/);
        assert.equal(pair.calls.length, 1);
    }
    const optional = cli("long_range_ab", ["42"], "room A area=100", "missing-failures");
    assert.ok(readJson(optional.out, "AGG ").every(row => row.requiredRulesActive === false && row.baseSatisfied === null));
    assert.match(cli("geom_audit", ["1", "42"], "room A area=100\nA enclosed required").out, /unsat=1\n/);
    assert.match(cli("geom_audit", ["1", "42"], "room A area=100", "missing-failures").out, /unsat=n\/a\n/);
    const invalid = cli("long_range_ab", ["1", "2"], costDsl, "invalid", 1);
    assert.equal(invalid.calls.length, 2);
    assert.match(invalid.err, /default-required candidate seed 1: expected a finite nonnegative solver cost/);
}

async function main() {
    assert.equal(parseDefaultExampleHtml(html("room R&#101;al")).parsed.modules[0].id, "Real");
    assert.equal(parseDefaultExampleHtml(Buffer.from(html("room R&#101;al"))).parsed.modules[0].id, "Real");
    geometryTargets();
    coverage((await import("./bench/interest_report.js")).saRequiredStats);
    rawCommands();
    comparisons();
    console.log("SA benchmark inputs, native scope coverage, geometry targets, paired costs and snapshot isolation passed.");
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
