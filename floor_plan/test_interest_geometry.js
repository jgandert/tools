// Report bindings and physical measurements are checked against actual cells.
const finishTest = require("./scripts/test-completion.cjs");
const { deepStrictEqual, equal, ok, throws } = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { parseDSL } = require("./parser.js");
const { _internals: I } = require("./grid_optimizer.js");


const source = `cwl 11
room p
room q
room p/x area=2
room hall area=4
room empty area=1
inside empty { cwl 9 }
inside p {
    cwl 2
    room child
    room x area=1 side_min=25
    x connect [child, hall, p] required
    any [child, x] close hall
    inside child {
        room x area=3
        x connect child
        x close x
    }
}
inside q {
    room x area=2 side_min=15
    room child area=1
    any [x, child] close hall
}`;
async function run() {
    const { buildInterestModel, GridGeom, computeMetrics } = await import("./bench/interest_report.js");
    throws(() => buildInterestModel(parseDSL("room bad area=-2")), /DSL errors/);
    const parsed = parseDSL(source);
    deepStrictEqual(parsed.errors, []);
    const model = buildInterestModel(parsed);
    const root = model.root.byId;
    const p = root.get("p"), q = root.get("q"), outside = root.get("hall");
    const pc = p.inside.byId.get("child"), px = p.inside.byId.get("x");
    const qx = q.inside.byId.get("x"), pcx = pc.inside.byId.get("x");
    const literal = root.get("p/x");
    equal(literal.path, "p~1x");
    equal(px.path, "p/x");
    equal(qx.path, "q/x");
    equal(pcx.path, "p/child/x");
    ok(model.leafRooms.includes(root.get("empty")));
    equal(px.scope.config.cwl, 2);
    equal(qx.scope.config.cwl, 11);
    const ruleFor = (room, type) => model.rules.find(item => item.subject === room && item.rule.type === type);
    deepStrictEqual(ruleFor(px, "connect").targets, [pc, outside, p]);
    deepStrictEqual(ruleFor(pcx, "connect").targets, [pc]);
    deepStrictEqual(ruleFor(pcx, "close").targets, [pcx]);
    const groups = model.rules.filter(row => row.subjectGroup);
    equal(groups.length, 4);
    equal(groups[0].subjectGroup, groups[1].subjectGroup);
    equal(groups[2].subjectGroup, groups[3].subjectGroup);
    ok(groups[0].subjectGroup !== groups[2].subjectGroup);
    const other = buildInterestModel(parseDSL("room x area=17"));
    equal(other.leafRooms.length, 1);
    equal(other.root.byId.get("x").area, 17);
    ok(!model.rooms.includes(other.root.byId.get("x")));
    const cloned = structuredClone(parsed);
    cloned.modules[0].inside.modules[0].inside.modules[0].rules[0].target = "hall";
    const deepRule = buildInterestModel(cloned).rules.find(row => row.subject.path === "p/child/x" && row.rule.type === "connect");
    deepStrictEqual(deepRule.targets, [undefined], "a grandparent's declarations cannot supply an immediate exterior binding");

    const parents = [-1, -1, -1, -1, -1, 0, 0, 2, 2, 5];
    const bindings = [p, outside, q, literal, root.get("empty"), pc, px, qx, q.inside.byId.get("child"), pcx];
    const rooms = bindings.map((room, i) => ({ id: room.id, parent: parents[i], rect: true, quota: 4 }));
    const cells = [5, 9, 9, 6, 7, 7, 0, 9, 6, 6, 8, 8, 1, 1, 1, 1, 3, 4];
    function belongs(owner, room) {
        for (let i = owner; i >= 0; i = parents[i]) if (i === room) return true;
        return false;
    }

    // Enumerate shared edges by grid line, then join contiguous edge intervals.
    function oracleWidth(a, b, state) {
        if (belongs(a, b) || belongs(b, a)) return null;
        const lines = new Map();
        function edge(i, j, axis, line, offset) {
            const left = state.cells[i], right = state.cells[j];
            if (!(belongs(left, a) && belongs(right, b)) && !(belongs(left, b) && belongs(right, a))) return;
            const key = axis + line;
            if (!lines.has(key)) lines.set(key, { step: axis === "x" ? state.cellW : state.cellH, offsets: [] });
            lines.get(key).offsets.push(offset);
        }
        for (let i = 0; i < state.cells.length; i++) {
            const x = i % state.W, y = Math.floor(i / state.W);
            if (x + 1 < state.W) edge(i, i + 1, "y", x + 1, y);
            if (y + 1 < state.H) edge(i, i + state.W, "x", y + 1, x);
        }
        let best = 0;
        for (const { step, offsets } of lines.values()) {
            let previous = -2, run = 0;
            for (const offset of offsets) {
                run = previous + 1 === offset ? run + step : step;
                best = Math.max(best, run);
                previous = offset;
            }
        }
        return best;
    }

    let pairChecks = 0;
    for (const [cellW, cellH] of [[10, 10], [10, 15], [20, 5]]) {
        const state = { W: 6, H: 3, cellW, cellH, rooms, cells: cells.slice() };
        const geom = new GridGeom(model, state);
        for (const [i, room] of bindings.entries()) {
            const owned = state.cells.flatMap((owner, cell) => belongs(owner, i) ? [cell] : []);
            const xs = owned.map(c => c % state.W), ys = owned.map(c => Math.floor(c / state.W));
            const w = Math.max(...xs) - Math.min(...xs) + 1, h = Math.max(...ys) - Math.min(...ys) + 1;
            ok(geom.has(room));
            deepStrictEqual(geom.bboxCm(room), { w: w * cellW, h: h * cellH });
            equal(geom.areaCm(room), owned.length * cellW * cellH);
            equal(geom.isRectDelivered(room), w * h === owned.length);
            for (const [dir, touches] of Object.entries({
                north: ys.includes(0), south: ys.includes(state.H - 1), west: xs.includes(0), east: xs.includes(state.W - 1),
            })) equal(geom.wallTouch(room, dir), touches);
            const center = geom.centroidCm(room);
            for (const { value, positions, scale } of [
                { value: center.x, positions: xs, scale: cellW }, { value: center.y, positions: ys, scale: cellH },
            ]) {
                const expected = positions.reduce((sum, n) => sum + (n + 0.5) * scale, 0) / positions.length;
                ok(Math.abs(value - expected) < 1e-10);
            }
            for (const [j, otherRoom] of bindings.entries()) {
                const expected = oracleWidth(i, j, state);
                equal(geom.straightRun(room, otherRoom), expected, `${room.path} / ${otherRoom.path}`);
                equal(geom.adjacent(room, otherRoom), expected > 0);
                pairChecks++;
            }
        }
        equal(geom.straightRun(p, outside), 4 * cellW);
        equal(geom.straightRun(p, literal), 0);
        equal(geom.straightRun(p, pcx), null);
        equal(geom.straightRun(p, undefined), null);
        const regions = I.collectStats(state).regions();
        equal(regions.seamCm(new Set([0]), 0), null);
        equal(regions.seamCm(new Set([0, 1]), new Set([1, 2])), null);
        equal(regions.seamCm(new Set([0]), new Set([1])), cellH);
        const value = computeMetrics(model, geom, { total: 0, satisfied: 0, unsatisfiedList: [] });
        const delivered = new Map(value.area.rooms.map(row => [row.room, row.ratio]));
        equal(delivered.size, model.areaRooms.length);
        ok(delivered.has("p/x") && delivered.has("p~1x") && delivered.has("q/x") && delivered.has("p/child/x"));
        // A fixed board has distinct side minima for otherwise homonymous rooms.
        if (cellW === 10 && cellH === 10) {
            deepStrictEqual(value.advisoryGeometry.delivered.map(row => [row.path, row.minSide]), [["p/x", 20], ["q/x", 10]]);
        }
    }
    const deepOnly = new GridGeom(model, { W: 2, H: 1, cellW: 8, cellH: 5, rooms, cells: [9, 1] });
    for (const room of [p, pc, pcx]) {
        ok(deepOnly.has(room));
        equal(deepOnly.areaCm(room), 40);
        equal(deepOnly.straightRun(room, outside), 5);
    }
    const reverse = i => rooms.length - 1 - i;
    const reversed = new GridGeom(model, {
        W: 6, H: 3, cellW: 10, cellH: 10, cells: cells.map(reverse),
        rooms: [...rooms].reverse().map(r => ({ ...r, parent: r.parent >= 0 ? reverse(r.parent) : -1 })),
    });
    equal(reversed.straightRun(p, outside), 40);
    equal(reversed.areaCm(pcx), 300);
    const otherGeom = new GridGeom(other, { W: 1, H: 1, cellW: 4, cellH: 4, rooms: [{ id: "x", parent: -1 }], cells: [0] });
    const otherMetrics = computeMetrics(other, otherGeom, {});
    deepStrictEqual(otherMetrics.area.rooms, [{ room: "x", ratio: 1, dev: 0 }]);
    deepStrictEqual(otherMetrics.doors, []);
    const stage = { W: 2, H: 1, cellW: 1, cellH: 1, rooms: rooms.slice(0, 5), cells: [0, 1] };
    const coarse = new GridGeom(model, stage);
    ok(coarse.has(p) && !coarse.has(pcx));
    equal(coarse.bboxCm(pcx), null);
    equal(coarse.centroidCm(pcx), null);
    stage.cells[1] = 0;
    equal(new GridGeom(model, stage).areaCm(p), 2, "each new board observation measures the current paint");

    const script = require.resolve("./bench/interest_report.js");
    const missing = script + ".no-such-input";
    const importer = `process.argv = ["host", "elsewhere", "--dsl", ${JSON.stringify(missing)}]; await import(${JSON.stringify(pathToFileURL(script).href)});`;
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e", importer], { encoding: "utf8" });
    equal(imported.status, 0, imported.stderr);
    equal(imported.stdout, "");
    for (const { args, error } of [
        { args: ["--dsl"], error: "--dsl requires a file path" },
        { args: ["--dsl", missing, "1.5"], error: "exactly representable" },
        { args: ["--dsl", missing, "9007199254740993"], error: "exactly representable" },
    ]) {
        const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
        ok(result.status !== 0 && result.stderr.includes(error), result.stderr);
    }
    console.log(`interest geometry: ${pairChecks} directed oracle comparisons, scoped bindings, metrics and CLI passed`);
    finishTest();
}

run().catch(error => { console.error(error); process.exitCode = 1; });
