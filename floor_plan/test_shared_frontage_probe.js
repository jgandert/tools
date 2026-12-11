const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseDSL } = require("./parser.js");
const I = require("./grid_optimizer.js")._internals;

async function main() {
    const P = await import("./bench/shared_frontage_probe.js");
    const { buildInterestModel, computeMetrics, GridGeom } = await import("./bench/interest_report.js");
    let checks = 0;
    function check(name, run) { run(); checks++; console.log(`PASS ${name}`); }
    function deliver(text, width = 8, height = 6, board = undefined) {
        const parsed = parseDSL(text);
        assert.deepEqual(parsed.errors, []);
        const warnings = [], rooms = I.compileRooms(parsed.modules, parsed.config, warnings);
        const state = I.makeState(width, height, 1, 1, rooms);
        const byId = new Map(rooms.map(room => [room.id, room.index]));
        state.cells.set((board ?? Array.from({ length: width * height }, (_, i) =>
            i % width < 3 ? (Math.floor(i / width) < 3 ? "suite" : "donor") : rooms[1].id)).map(id => byId.get(id)));
        const stats = I.collectStats(state);
        for (const room of rooms) room.quota = stats.sizes[room.index];
        let activeIdxs = rooms.map(room => room.index);
        for (let cursor = 0; cursor < state.rooms.length; cursor++) {
            if (!state.rooms[cursor].inside) continue;
            assert.equal(I.solveInside(state, cursor, warnings, 1, I.makeWarningSink(warnings)), null);
            const children = state.rooms[cursor].childIdxs;
            if (children) activeIdxs = activeIdxs.filter(i => i !== cursor).concat(children);
        }
        return { parsed, state, activeIdxs, warnings, seed: 1, attempt: 0, unsatisfied: [], byId };
    }
    const plan = (hall = "hall", extra = "", inside = "", weights = [3, 1]) => `algo grid
room suite area=9
room ${hall} area=30
room donor area=9
inside suite {
 room main area=${weights[0]}
 room study area=${weights[1]}
 [main, study] connect ${hall} required
 ${inside}
}
${extra}`;
    const paths = rooms => rooms.map(room => {
        const parts = [];
        for (let i = room.index; i >= 0; i = rooms[i].parent) parts.unshift(rooms[i].id);
        return JSON.stringify(parts);
    });
    function assertLeafBoard(result) {
        const active = new Set(result.activeIdxs);
        assert.ok(result.state.cells.every(owner => active.has(owner)));
        for (const index of active) assert.ok(!result.state.rooms[index].childIdxs?.length);
        assert.equal(I.validChildPartition(result.state, result.activeIdxs, new Set(result.state.cells.keys()), result.state.cells), true);
    }
    function southGrow(result) {
        const projection = P.projectRootFootprints(result.state);
        for (let x = 0; x < 3; x++) projection.cells[3 * projection.W + x] = result.byId.get("suite");
        return projection.cells;
    }
    check("native weighted quotas follow the new parent mask", () => {
        const result = deliver(plan()), before = structuredClone(result.state);
        const trial = P.reconstructRootCandidate(result.state, southGrow(result), result.seed);
        assert.equal(trial.error, undefined); assertLeafBoard(trial);
        const children = trial.state.rooms[0].childIdxs;
        assert.deepEqual(children.map(i => trial.state.rooms[i].quota), [9, 3]);
        assert.equal(P.childQuality(trial.state, children).deviation, 0);
        assert.deepEqual(structuredClone(result.state), before);
        assert.equal(I.deliveredRequiredViolationCount(trial.state, trial.activeIdxs), 0);
    });
    check("equal weights retain native minimum-one integer rounding", () => {
        const result = deliver(plan("hall", "", "", [1, 1]));
        const projection = P.projectRootFootprints(result.state);
        projection.cells[3 * projection.W] = 0;
        projection.cells[3 * projection.W + 1] = 0;
        const trial = P.reconstructRootCandidate(result.state, projection.cells, 1);
        assert.equal(trial.error, undefined);
        assert.deepEqual(trial.state.rooms[0].childIdxs.map(i => trial.state.rooms[i].quota), [6, 6]);
        assertLeafBoard(trial);
    });
    check("nested subject and donor rebuilt, unaffected target subtree preserved", () => {
        const result = deliver(plan("hall", `inside hall {
 room passageA
 room passageB
 passageA connect passageB required
}
inside donor {
 room storeA
 room storeB
 inside storeA { room smallStore }
}`, "inside study { room grandleaf }"));
        const before = structuredClone(result.state), oldPaths = paths(result.state.rooms);
        const projection = P.projectRootFootprints(result.state);
        assert.equal(Array.from(projection.cells).filter(i => i === 0).length, 9);
        const target = southGrow(result);
        const trial = P.reconstructRootCandidate(result.state, target, 1);
        assert.equal(trial.error, undefined); assertLeafBoard(trial);
        assert.deepEqual(P.projectRootFootprints(trial.state).cells, target);
        const newPaths = paths(trial.state.rooms);
        for (let i = 0; i < target.length; i++) if (projection.cells[i] === 1) {
            assert.equal(newPaths[trial.state.cells[i]], oldPaths[result.state.cells[i]]);
        }
        for (const room of trial.state.rooms) for (const rule of room.rules) {
            assert.equal(rule.subject, room.index);
            for (const target of rule.targets ?? []) assert.ok(trial.state.rooms[target]);
            if (rule.src) assert.ok(trial.state.rooms[rule.src.subject].rules.includes(rule.src));
        }
        assert.deepEqual(structuredClone(result.state), before);
        assert.equal(I.deliveredRequiredViolationCount(trial.state, trial.activeIdxs), 0);
    });
    check("all ancestors project to roots, special exterior names retain frontage", () => {
        for (const hall of ["hall", "__proto__"]) {
            const result = deliver(plan(hall, `inside ${hall} {\nroom passageA\nroom passageB\n}`, "inside study { room grandleaf }"));
            const run = P.probeFrontageResult(result, buildInterestModel(result.parsed));
            assert.equal(run.scopes.length, 1);
            assert.deepEqual(run.scopes[0].families, [[hall]]);
            assert.deepEqual(run.scopes[0].search.baselineRuns, [3]);
            assert.ok(run.scopes[0].search.certified > 0);
            assert.ok(run.scopes[0].valid > 0);
            if (run.scopes[0].best) assertLeafBoard(run.scopes[0].best);
        }
    });
    check("every root scope is considered, including the singleton case", () => {
        const result = deliver(`algo grid
room suite area=9
room hall area=30
room donor area=9
inside suite {\nroom sole\nsole connect hall required\n}
inside donor {\nroom a\nroom b\n[a,b] connect hall required\n}`);
        const run = P.probeFrontageResult(result, buildInterestModel(result.parsed));
        assert.deepEqual(run.scopes.map(scope => scope.parent), ["suite", "donor"]);
        assert.ok(run.scopes.every(scope => scope.valid > 0));
        for (const scope of run.scopes) for (const option of scope.eligible) {
            assert.ok(option.moves.every(move => move.startsWith(scope.parent + ":")));
        }
    });
    check("advisory targets excluded; genuine local ANY alternatives suppress reservation", () => {
        const result = deliver(plan("hall", "", "[main,study] connect donor"));
        const model = buildInterestModel(result.parsed);
        assert.deepEqual(P.probeFrontageResult(result, model).scopes[0].families, [["hall"]]);
        for (const child of result.state.rooms[0].childIdxs) {
            const rule = result.state.rooms[child].rules.find(r => r.required);
            rule.any = true;
            rule.targets = result.state.rooms[0].childIdxs.filter(i => i !== child);
        }
        assert.equal(P.probeFrontageResult(result, model).scopes.length, 0);
        for (const child of result.state.rooms[0].childIdxs) {
            result.state.rooms[child].rules.find(r => r.required).targets = [child];
        }
        assert.equal(P.probeFrontageResult(result, model).scopes.length, 1);
    });
    check("ALL exterior families separate; ANY family retains actual alternatives", () => {
        const result = deliver(plan());
        for (const child of result.state.rooms[0].childIdxs) {
            result.state.rooms[child].rules.find(rule => rule.required).externalTargets.push("donor");
        }
        const model = buildInterestModel(result.parsed);
        assert.deepEqual(P.probeFrontageResult(result, model).scopes[0].families, [["hall"], ["donor"]]);
        for (const child of result.state.rooms[0].childIdxs) result.state.rooms[child].rules.find(rule => rule.required).any = true;
        assert.deepEqual(P.probeFrontageResult(result, model).scopes[0].families, [["hall", "donor"]]);
    });
    check("shape thresholds use native measured-difference semantics", () => {
        const rooms = I.compileRooms([{ id: "one", area: 12, ratioMax: 2.999999, sideMin: 2.000001 }], {}, []);
        rooms[0].quota = 12;
        const state = I.makeState(6, 2, 1, 1, rooms); state.cells.fill(0);
        const quality = P.childQuality(state, [0]), native = I.finalPolishQuality(state, [0]);
        assert.equal(quality.aspect, native.aspectViolations); assert.equal(quality.side, native.sideViolations);
        assert.equal(quality.aspect, 1); assert.equal(quality.side, 1);
    });
    check("area uses observed shares and missing observations stay unavailable", () => {
        const result = deliver(plan());
        result.state.cellW = result.state.cellH = 1e-163;
        const model = buildInterestModel(result.parsed);
        const native = computeMetrics(model, new GridGeom(model, result.state), {});
        const expected = native.area.rooms.reduce((sum, row) => sum + row.dev, 0) / native.area.rooms.length;
        assert.equal(P.probeFrontageResult(result, model).baselineArea, expected);
        const plain = deliver(plan().replace(/ area=\d+/g, ""));
        assert.equal(P.probeFrontageResult(plain, buildInterestModel(plain.parsed)).baselineArea, null);
    });
    check("large finite area observations retain a finite mean", () => {
        const parsed = parseDSL("room large area=1\nroom tinyA area=3.5e-309\nroom tinyB area=3.5e-309\n");
        assert.deepEqual(parsed.errors, []);
        const rooms = I.compileRooms(parsed.modules, parsed.config, []);
        rooms.forEach(room => { room.quota = 1; });
        const state = I.makeState(3, 1, 1, 1, rooms); state.cells.set([0, 1, 2]);
        const result = P.probeFrontageResult({ state, activeIdxs: [0, 1, 2] }, buildInterestModel(parsed));
        assert.ok(Number.isFinite(result.baselineArea));
        assert.ok(result.baselineArea > 6e307 && result.baselineArea < 7e307);
    });
    check("soft nonrectangularity remains separate from native hard validity", () => {
        const rooms = I.compileRooms([{ id: "a", area: 3 }, { id: "b", area: 1 }], {}, []);
        rooms[0].quota = 3; rooms[1].quota = 1;
        const state = I.makeState(2, 2, 1, 1, rooms); state.cells.set([0, 0, 0, 1]);
        assert.equal(P.childQuality(state, [0]).nonRect, 1);
        assert.equal(I.deliveredRequiredViolationCount(state, [0, 1]), 0);
    });
    check("deep valid authored scopes stay outside compiled-registry clone traversal", () => {
        const depth = 640;
        const text = "algo grid\ncwl 0\nroom wing area=2\nroom hall area=1\ninside wing {\nroom a\na connect hall required\n"
            + "inside a {\nroom a\n".repeat(depth) + "}\n".repeat(depth + 1);
        const parsed = parseDSL(text);
        assert.deepEqual(parsed.errors, []);
        const result = require("./grid_optimizer.js").optimizeGrid(parsed, { seed: 1 });
        assert.equal(result.error, undefined);
        const projected = P.projectRootFootprints(result.state);
        assert.equal(projected.rooms[0].inside, result.state.rooms[0].inside);
        const copied = P.reconstructRootCandidate(result.state, projected.cells, result.seed);
        assert.equal(copied.error, undefined); assertLeafBoard(copied);
        assert.equal(I.deliveredRequiredViolationCount(copied.state, copied.activeIdxs), 0);
    });
    const temporaryRoot = path.join(__dirname, "temp");
    fs.mkdirSync(temporaryRoot, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(temporaryRoot, "frontage-test-"));
    try {
        const file = path.join(tmp, "plain.dsl");
        fs.writeFileSync(file, "algo grid\nroom only area=1\n");
        check("malformed CLI/DSL stops before any solve and preserves explicit duplicates", () => {
            for (const token of ["bad", "Infinity", "1.5", "9007199254740993", "0x1", "--unknown"]) {
                assert.throws(() => P.runFrontageProbe([token], () => {}), /exactly representable/);
            }
            for (const args of [["--dsl"], ["--dsl", file, "--dsl", file], ["--dsl", "--unknown"]]) {
                assert.throws(() => P.runFrontageProbe(args, () => {}), /selector/);
            }
            const lines = [];
            P.runFrontageProbe(["--dsl", file, "0", "0"], line => lines.push(line));
            assert.ok(lines.some(line => line.startsWith("run 1, requested 0, delivered 0")));
            assert.ok(lines.some(line => line.startsWith("run 2, requested 0, delivered 0")));
            assert.ok(lines.some(line => line.includes("experiment inapplicable")));
            fs.writeFileSync(file, "algo grid\nroom only area=1\ninvalid_directive\n");
            assert.throws(() => P.runFrontageProbe(["--dsl", file, "1"], () => {}), /DSL errors/);
        });
        check("tiny frontage remains visible and missing hallway samples are unavailable", () => {
            fs.writeFileSync(file, "algo grid\ncwl 0\nroom wing area=4e-11\nroom hall area=8e-12 shape=free\nroom study area=1.6e-11\ninside wing {\nroom small area=9e-12\nroom large area=3.1e-11\n[small,large] connect hall required\n}\n");
            const lines = [];
            P.runFrontageProbe(["--dsl", file, "1"], line => lines.push(line));
            const line = lines.find(line => line.includes("frontage cm"));
            assert.match(line, /e-6 -> .*e-6/);
            assert.ok(lines.some(line => line.includes("hallway bloat mean/worst n/a/n/a")));
            assert.ok(lines.some(line => line.includes("hallway bloat mean n/a -> n/a")));
        });
        check("symlinked CLI still validates and executes", () => {
            const entry = path.join(tmp, "frontage-entry.js");
            fs.symlinkSync(path.join(__dirname, "bench/shared_frontage_probe.js"), entry);
            const child = spawnSync(process.execPath, [entry, "bad-seed"], { encoding: "utf8", timeout: 10000 });
            assert.equal(child.status, 1);
            assert.match(child.stderr, /exactly representable/);
        });
        check("built-in fixture paths do not depend on working directory", () => {
            const child = spawnSync(process.execPath, [path.join(__dirname, "bench/shared_frontage_probe.js"), "1"],
                { cwd: tmp, encoding: "utf8", timeout: 120000 });
            assert.equal(child.status, 0, child.stderr);
            assert.equal((child.stdout.match(/requested 1, delivered/g) ?? []).length, 2);
            assert.ok(child.stdout.includes("native hard-valid availability"));
            assert.ok(child.stdout.includes("full shape side/aspect/nonrect"));
            assert.ok(child.stdout.includes("hallway bloat mean/worst"));
            assert.ok(child.stdout.includes("baseline fallback when no eligible proposal"));
            assert.ok(child.stdout.includes("quota-normalized sibling ratio"));
        });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    console.log(`${checks} shared-frontage regression groups passed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
