// Independent room, cell, and statement fixtures for delivery metrics.
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { parseDSL } = require("./parser.js");

async function run() {
    const { buildInterestModel, GridGeom, SaGeom, computeMetrics } = await import("./bench/interest_report.js");
    const modelFor = source => buildInterestModel(parseDSL(source));
    const rect = (id, x, y, w, h, children = undefined) => ({ id, x, y, w, h, inside: children && { rooms: children } });
    const required = { total: 7, satisfied: 3, unsatisfiedList: [] };
    const resultFor = (model, geom) => {
        const metrics = computeMetrics(model, geom, required);
        assert.equal(metrics.required, required);
        return metrics;
    };
    function grid(model, ids, cells, cellW = 1, cellH = 1) {
        const rooms = ids.map(id => ({ id, quota: 1, parent: -1 }));
        return new GridGeom(model, { W: cells.length, H: 1, cells, rooms, cellW, cellH });
    }
    function near(actual, expected) {
        assert.ok(Math.abs(actual - expected) <= 2e-14 * Math.max(1, Math.abs(expected)), `${actual} vs ${expected}`);
    }
    function relativeNear(actual, expected) {
        assert.ok(Math.abs(actual - expected) <= 4 * Number.EPSILON * Math.abs(expected), `${actual} vs ${expected}`);
    }
    const labels = ["s1", "s2", "x", "y"];
    const code = `cwl 1
room s1 area=1
room s2 area=1
room x area=1
room y area=1
any [s1,s2] connect [x,y] required
any [s1,s2] connect any [x,y] required
any [s1,s2] close [x,y]
any [s1,s2] close any [x,y]
s1 far s1
s1 connect y required cwl=0
s1 connect [all but s1,s2,x,y] required
s1 far [all but s1,s2,x,y]
s1 far [x,y,y]`;
    const model = modelFor(code);
    const paint = [0, 2, 3, 1];
    for (const geom of [grid(model, labels, paint, 2, 4),
        new SaGeom(model, paint.map((id, x) => rect(labels[id], x * 2, 0, 2, 4)))]) {
        const result = resultFor(model, geom);
        assert.deepEqual(result.soft.close.map(row => row.satisfied), [false, true]);
        assert.deepEqual(result.soft.close[0].subjects, ["s1", "s2"]);
        assert.deepEqual(result.soft.close[0].per.map(p => [p.subject, p.target]),
            [["s1", "x"], ["s1", "y"], ["s2", "x"], ["s2", "y"]]);
        assert.deepEqual(result.doors.map(row => [row.satisfied, row.doorWidth]),
            [[false, 0], [true, 4], [false, 0], [true, null]]);
        assert.equal(result.soft.far[0].satisfied, false);
        assert.deepEqual(result.soft.far[0].per.map(p => [p.present, p.run, p.dist]), [[true, null, null]]);
        assert.equal(result.soft.far[1].satisfied, true);
        assert.deepEqual(result.soft.far[1].per, []);
        const repeats = result.soft.far[2].per;
        assert.deepEqual(repeats.map(p => p.target), ["x", "y", "y"]);
        near(repeats.reduce((s, p) => s + p.dist, 0) / repeats.length, 10 / (3 * Math.hypot(8, 4)));
        assert.deepEqual(result.pending, { doors: [], soft: [] });
    }

    const pendingModel = modelFor(`cwl 2
room s area=1
room t area=1
room later area=1
s connect any [t,later] required
s connect [t,later] required
s connect [s,later] required
s connect [t,later] required cwl=3
s close any [t,later]
s close [s,later]
s close [t,later]
any [s,later] close t
any [t,later] close t`);
    const pendingGrid = grid(pendingModel, ["s", "t"], [0, 1], 3, 2);
    const partial = resultFor(pendingModel, pendingGrid);
    assert.deepEqual(partial.doors.map(row => [row.satisfied, row.doorWidth, row.observedWidth]),
        [[true, null, 2], [false, null, null], [false, null, 2]]);
    assert.equal(partial.pending.doors.length, 1);
    assert.equal(partial.pending.doors[0].satisfied, null);
    assert.equal(partial.pending.doors[0].doorWidth, null);
    assert.deepEqual(partial.soft.close.map(row => row.satisfied), [true, false, true]);
    assert.deepEqual(partial.pending.soft.map(row => row.subject), ["s", "any [t, later]"]);
    assert.deepEqual(partial.soft.close[0].per.map(p => [p.present, p.run]), [[true, 2], [false, null]]);

    const nested = modelFor(`cwl 8
room p area=16
room q area=16
room ext area=16
inside p {
cwl 2
room a area=1
room b area=1
room c area=1
a at west
c at east
a far b
a far p
c close ext
b connect c required
any [a,b] close c
}
inside q {
cwl 3
room a area=1
room b area=1
room c area=1
b connect c required
any [a,b] close c
}`);
    function scopedGeometry(origin) {
        const children = () => [rect("a", 0, 0, 2, 2), rect("b", 4, 0, 2, 2), rect("c", 6, 0, 2, 2)];
        return new SaGeom(nested, [rect("p", origin, 0, 8, 2, children()), rect("q", origin, 4, 8, 2, children()),
            rect("ext", origin + 8, 0, 8, 2)]);
    }
    for (const origin of [0, 2 ** 55]) {
        const geom = scopedGeometry(origin), metrics = resultFor(nested, geom);
        const p = nested.root.byId.get("p"), a = p.inside.byId.get("a"), b = p.inside.byId.get("b");
        assert.equal(geom.straightRun(a, b), 0);
        assert.equal(geom.straightRun(a, p), null);
        assert.equal(geom.straightRun(a, undefined), null);
        assert.equal(geom.centroidCm(undefined), null);
        assert.deepEqual(metrics.doors.map(row => [row.cwl, row.doorWidth, row.satisfied]), [[2, 2, true], [3, 2, false]]);
        assert.deepEqual(metrics.soft.at.map(row => row.satisfied), [true, true]);
        assert.deepEqual(metrics.soft.close.map(row => row.satisfied), [true, true, true]);
        assert.equal(metrics.soft.close.find(row => row.subject === "p/c").per[0].run, 2);
        assert.deepEqual(metrics.soft.close.filter(row => row.subjects.length === 2).map(row => row.subjects),
            [["p/a", "p/b"], ["q/a", "q/b"]]);
        assert.deepEqual(metrics.soft.far.map(row => row.satisfied), [true, false]);
        near(metrics.soft.far[0].per[0].dist, 4 / Math.hypot(8, 2));
    }
    const overlapping = modelFor("room a area=1\nroom b area=1\na far b\na close b\na connect b required cwl=0");
    const invalid = resultFor(overlapping, new SaGeom(overlapping, [rect("a", 0, 0, 4, 4), rect("b", 2, 2, 4, 4)]));
    assert.deepEqual([invalid.soft.far[0].satisfied, invalid.soft.close[0].satisfied, invalid.doors[0].satisfied],
        [false, false, false]);
    assert.equal(invalid.doors[0].doorWidth, null);
    const drift = new SaGeom(overlapping, [rect("a", 1300, 0, 10.1, 4), rect("b", 1300 + 10.1, 0, 2, 4)]);
    assert.equal(drift.straightRun(overlapping.root.byId.get("a"), overlapping.root.byId.get("b")), 4);
    const overlapBelowContactTolerance = new SaGeom(overlapping, [rect("a", 0, 0, 2, 4), rect("b", 1.99, 0, 2, 4)]);
    assert.equal(overlapBelowContactTolerance.straightRun(overlapping.rooms[0], overlapping.rooms[1]), null);
    // A long overlapping interval can swallow the shorter interval's endpoint
    // in a rounded sum. Both observation orders must keep its full 2 cm.
    const P = 2 ** 55;
    for (const ids of [["a", "b"], ["b", "a"]]) {
        const inter = modelFor(ids.map(id => "room " + id + " area=1").join("\n")
            + "\na connect b required cwl=1\nb far a");
        const a = inter.root.byId.get("a"), b = inter.root.byId.get("b");
        const geom = new SaGeom(inter, [rect("a", 0, 0, 1, P + 8), rect("b", 1, P, 1, 2)]);
        assert.equal(geom.straightRun(a, b), 2);
        assert.equal(geom.straightRun(b, a), 2);
        const verdict = resultFor(inter, geom);
        assert.equal(verdict.doors[0].satisfied, true);
        assert.equal(verdict.doors[0].doorWidth, 2);
        assert.equal(verdict.soft.far[0].satisfied, false);
        const penetrates = new SaGeom(inter, [rect("a", 0, 0, 2, 4), rect("b", 1.9375, 0, 2 ** 50, 4)]);
        assert.equal(penetrates.straightRun(a, b), null);
        assert.equal(penetrates.straightRun(b, a), null);
        const bad = resultFor(inter, penetrates);
        assert.equal(bad.doors[0].satisfied, false);
        assert.equal(bad.soft.far[0].satisfied, false);
    }
    const far = modelFor("room a area=1\nroom b area=1\na far b\nb far a");
    for (const dimension of [1.3e308, Number.MAX_VALUE]) {
        const half = dimension / 2;
        const layouts = [grid(far, ["a", "b"], [0, 1], half, dimension),
            new SaGeom(far, [rect("a", 0, 0, half, dimension), rect("b", half, 0, half, dimension)])];
        for (const geom of layouts) {
            assert.equal(geom.planDiagCm(), Infinity);
            for (const row of resultFor(far, geom).soft.far) near(row.per[0].dist, 0.5 / Math.SQRT2);
        }
    }
    // The width can overflow before hypot sees it, and the second center can
    // overflow independently. Both given rectangles still have finite sides.
    for (const geom of [grid(far, ["a", "b"], [0, 1], Number.MAX_VALUE, 1),
        new SaGeom(far, [rect("a", 0, 0, Number.MAX_VALUE, 1), rect("b", Number.MAX_VALUE, 0, Number.MAX_VALUE, 1)])]) {
        for (const row of resultFor(far, geom).soft.far) near(row.per[0].dist, 0.5);
    }
    for (const ids of [["a", "b"], ["b", "a"]]) {
        const frames = modelFor(ids.map(id => "room " + id + " area=1").join("\n")
            + "\na far b\nb far a\na at east\nb at east");
        const a = frames.root.byId.get("a"), b = frames.root.byId.get("b");
        const cancellation = new SaGeom(frames, [rect("a", 0, 0, 2 * P, 1), rect("b", P, 1, 2, 1)]);
        for (const row of resultFor(frames, cancellation).soft.far) {
            relativeNear(row.per[0].dist, Math.SQRT2 / Math.hypot(2 * P, 2));
        }
        for (const x of [0, P, -P]) {
            const stack = new SaGeom(frames, [rect("a", x, 0, 1, 1), rect("b", x, 1, 3, 1)]);
            assert.equal(stack.planDiagCm(), Math.hypot(3, 2));
            assert.equal(stack.wallTouch(a, "east"), false);
            assert.equal(stack.wallTouch(b, "east"), true);
            const report = resultFor(frames, stack);
            assert.equal(report.soft.at.find(row => row.subject === "a").satisfied, false);
            assert.equal(report.soft.at.find(row => row.subject === "b").satisfied, true);
            for (const row of report.soft.far) relativeNear(row.per[0].dist, Math.sqrt(2 / 13));
            for (const [outsideWidth, touches] of [[1.5 - Number.EPSILON, true], [1.5, false], [1.5 + Number.EPSILON, false]]) {
                const boundary = new SaGeom(frames, [rect("a", x, 0, 1, 1), rect("b", x, 1, outsideWidth, 1)]);
                assert.equal(boundary.wallTouch(a, "east"), touches);
            }
        }
        const beyond = new SaGeom(frames,
            [rect("a", 0, 0, Number.MAX_VALUE, 1), rect("b", Number.MAX_VALUE, 0, Number.MAX_VALUE, 1)]);
        assert.equal(beyond.wallTouch(a, "east"), false);
        assert.equal(beyond.wallTouch(b, "east"), true);
    }
    for (const [offset, touches] of [[0.49, true], [0.5, false]]) {
        const walls = new SaGeom(overlapping, [rect("a", 0, 0, 2, 4), rect("b", offset, 4, 2, 4)]);
        assert.equal(walls.wallTouch(overlapping.root.byId.get("b"), "west"), touches);
    }
    const underfilled = modelFor("room p area=400\ninside p {\nroom a area=10\na at east\n}");
    const localBounds = resultFor(underfilled, new SaGeom(underfilled, [rect("p", 20, 10, 20, 20,
        [rect("a", 0, 0, 3, 3)])]));
    assert.equal(localBounds.soft.at[0].satisfied, false, "child walls belong to the physical parent rectangle");
    const emptyAny = parseDSL("room a area=1\na connect [all but a] required");
    emptyAny.modules[0].rules[0].any = true;
    const noAlternatives = buildInterestModel(emptyAny);
    const impossible = resultFor(noAlternatives, grid(noAlternatives, ["a"], [0])).doors[0];
    assert.deepEqual([impossible.satisfied, impossible.doorWidth], [false, null]);

    const global = modelFor("room p area=100\nroom exterior area=100\ninside p { room interior area=50 }");
    const outside = rect("exterior", 10, 0, 5, 10);
    const measured = resultFor(global, new SaGeom(global, [rect("p", 0, 0, 10, 10, [rect("interior", 0, 0, 10, 10)]), outside]));
    assert.deepEqual(measured.area.rooms.map(room => [room.room, room.ratio]), [["p/interior", 2], ["exterior", 0.5]]);
    assert.deepEqual(resultFor(global, new SaGeom(global, [rect("p", 0, 0, 10, 10), outside])).area.rooms,
        [{ room: "exterior", ratio: 1, dev: 0 }]);
    for (const [small, large] of [[Number.MIN_VALUE, 1e308], [1e-300, 1e300], [1e308, 1e308]]) {
        const areas = modelFor(`room s area=${small}\nroom l area=${large}`);
        const ans = resultFor(areas, new SaGeom(areas, [rect("s", 0, 0, small, 1), rect("l", 0, 1, large, 1)]));
        assert.deepEqual(ans.area.rooms.map(item => item.ratio), [1, 1]);
    }
    const equalAreas = modelFor("room s area=1e308\nroom l area=1e308");
    for (const side of [1e-200, 1e154, 1e200]) {
        const sa = new SaGeom(equalAreas, [rect("s", 0, 0, side, side), rect("l", 0, side, side, side)]);
        for (const g of [sa, grid(equalAreas, ["s", "l"], [0, 1], side, side)]) {
            assert.deepEqual(resultFor(equalAreas, g).area.rooms.map(item => item.ratio), [1, 1]);
        }
    }
    const halls = modelFor("room p area=100\nroom rootHall\ninside p {\nroom measured area=40\nroom childHall\n}");
    const hallMetrics = resultFor(halls, new SaGeom(halls, [rect("p", 0, 0, 10, 10,
        [rect("measured", 0, 0, 10, 20 / 3), rect("childHall", 0, 20 / 3, 10, 10 / 3)]), rect("rootHall", 10, 0, .7, 10)]));
    assert.deepEqual(hallMetrics.area.hallways.map(row => row.room), ["p/childHall", "rootHall"]);
    for (const row of hallMetrics.area.hallways) near(row.bloat, 1);
    const unsized = modelFor("room a\nroom b");
    const noRef = resultFor(unsized, new SaGeom(unsized, [rect("a", 0, 0, 1, 1), rect("b", 1, 0, 1, 1)])).area;
    assert.deepEqual(noRef.hallways, []);
    assert.deepEqual(noRef.unavailableHallways.map(row => row.room), ["a", "b"]);
    assert.deepEqual(resultFor(unsized, grid(unsized, ["a", "b"], [0, 1])).area.hallways.map(row => row.bloat), [1, 1]);
    const unsizedChildren = modelFor("room p area=100\ninside p {\nroom a\nroom b\n}");
    const equalChildren = resultFor(unsizedChildren, new SaGeom(unsizedChildren,
        [rect("p", 0, 0, 10, 10, [rect("a", 0, 0, 5, 10), rect("b", 5, 0, 5, 10)])]));
    assert.deepEqual(equalChildren.area.hallways.map(row => row.bloat), [1, 1]);

    const threshold = 2 ** 34, below = threshold - 2 ** -19, ratio = 2 ** 33;
    const limits = modelFor(`room a area=1 side_min=${threshold}\nroom b area=1 ratio_max=${ratio}\na connect b required cwl=${threshold}`);
    const rounded = resultFor(limits, new SaGeom(limits, [rect("a", 0, 0, below, below), rect("b", below, 0, 1, ratio + 2 ** -19)]));
    assert.equal(rounded.sideMin[0].shortfall, 2 ** -19);
    assert.equal(rounded.sideMin[0].violated, true);
    assert.equal(rounded.aspect.find(row => row.room === "b").violated, true);
    const narrow = resultFor(limits, new SaGeom(limits, [rect("a", 0, 0, 1, below), rect("b", 1, 0, 1, below)]));
    assert.equal(narrow.doors[0].doorWidth, below);
    assert.equal(narrow.doors[0].violated, true);
    for (const [side, area, shortfall] of [[2 ** 17, below, 2 ** -19], [2 ** 512, Number.MAX_VALUE, 2 ** 971]]) {
        const conflict = modelFor(`room a area=${area} side_min=${side}`);
        const report = resultFor(conflict, new SaGeom(conflict, [rect("a", 0, 0, 1, 1)]));
        assert.equal(report.advisoryGeometry.intrinsic[0].areaShortfall, shortfall);
    }
    for (const side of [134217729, 134217731, 268435459]) {
        const exactSquare = BigInt(side) ** 2n;
        for (const area of [side * side - 64, side * side, side * side + 64]) {
            const deficit = Number(exactSquare - BigInt(area));
            const conflict = modelFor(`room a area=${area} side_min=${side}`);
            const rows = resultFor(conflict, new SaGeom(conflict, [rect("a", 0, 0, 1, 1)])).advisoryGeometry.intrinsic;
            if (deficit <= 0) assert.equal(rows.length, 0);
            else {
                assert.equal(rows[0].areaShortfall, deficit);
                near(rows[0].squareSideShortfall, deficit / (side + Math.sqrt(area)));
            }
        }
    }
    const tiny = modelFor("room a area=1e-20 side_min=2e-10");
    const tinyResult = resultFor(tiny, new SaGeom(tiny, [rect("a", 0, 0, 1e-10, 1e-10)]));
    assert.equal(tinyResult.sideMin[0].violated, false);
    assert.deepEqual(tinyResult.advisoryGeometry.intrinsic, []);
    // The first two deficits both round to 1e-6. Exact rationals for their
    // original binary64 operands lie on opposite sides of that threshold.
    const exactBoundarySide = 3 * 2 ** -11;
    for (const [side, area, count] of [[0.001, 1e-23, 1], [0.001, 1e-22, 0],
        [exactBoundarySide, exactBoundarySide ** 2 - 1e-6, 0]]) {
        const boundary = modelFor(`room a area=${area} side_min=${side}`);
        const intrinsic = resultFor(boundary, new SaGeom(boundary, [rect("a", 0, 0, 1, 1)])).advisoryGeometry.intrinsic;
        assert.equal(intrinsic.length, count);
        if (count) assert.equal(intrinsic[0].areaShortfall, 1e-6);
    }

    // One pair is requested in both orders, across rule kinds and 180,000
    // target occurrences. Counts are structural and independent of CPU load.
    const repeated = parseDSL("room a area=1\nroom b area=1\na connect b required\na far [b,b,b]\nb close a\na at east west\na not at west east");
    repeated.modules[0].rules[0].target = Array(180000).fill("b");
    for (const rule of repeated.modules[0].rules.filter(r => Array.isArray(r.dir))) {
        rule.dir = [rule.dir[0], ...Array(65536).fill(rule.dir[1])];
    }
    const large = buildInterestModel(repeated), g = new SaGeom(large, [rect("a", 0, 0, 1, 4), rect("b", 1, 0, 1, 4)]);
    const calls = new Map();
    for (const method of ["straightRun", "centerUnits", "frameUnits", "wallTouch"]) {
        const original = g[method].bind(g);
        g[method] = (...args) => { calls.set(method, (calls.get(method) ?? 0) + 1); return original(...args); };
    }
    const counted = resultFor(large, g);
    assert.equal(counted.doors[0].targets.length, 180000);
    assert.equal(counted.doors[0].doorWidth, 4);
    assert.equal(counted.soft.far[0].per.length, 3);
    assert.deepEqual([...calls].sort(), [["centerUnits", 2], ["frameUnits", 1], ["straightRun", 1], ["wallTouch", 2]]);

    // Compare actual cell reads against one primitive logical seam. The
    // straight wall continues across two independently painted descendants.
    const composite = modelFor("room p area=4\nroom q area=4\np connect q required\np close q\np far [q,q]\nq close p\ninside p {\nroom a area=2\nroom b area=2\n}");
    const rr = [{ id: "p", parent: -1 }, { id: "q", parent: -1 }, { id: "a", parent: 0 }, { id: "b", parent: 0 }];
    for (const cellW of [7, 10]) {
        function observe(fullReport) {
            let reads = 0;
            const cells = new Proxy([2, 2, 1, 1, 3, 3, 1, 1], { get(array, key) {
                if (typeof key === "string" && /^\d+$/.test(key)) reads++;
                return array[key];
            } });
            const geom = new GridGeom(composite, { W: 4, H: 2, cellW, cellH: 7, cells, rooms: rr });
            if (fullReport) assert.equal(resultFor(composite, geom).doors[0].doorWidth, 14);
            else assert.equal(geom.straightRun(composite.root.byId.get("p"), composite.root.byId.get("q")), 14);
            return reads;
        }
        assert.equal(observe(true), observe(false));
    }
    const many = parseDSL("room a area=1\nroom b area=1\nroom c area=1\nany [a,b] close c");
    for (const mod of many.modules.slice(0, 2)) {
        const prototype = mod.rules[0];
        mod.rules = Array.from({ length: 4096 }, (_, id) => ({ ...prototype, subjectGroupId: id }));
    }
    const groups = buildInterestModel(many);
    assert.equal(groups.rules.length, 8192);
    assert.equal(groups.statements.size, 4096);
    assert.deepEqual([...groups.statements.keys()].map(group => group.id), Array.from({ length: 4096 }, (_, i) => i));
    assert.equal(resultFor(groups, grid(groups, ["a", "b", "c"], [0, 2, 1])).soft.close.length, 4096);

    const rootCount = 125000;
    const wide = buildInterestModel({ config: {}, modules: Array.from({ length: rootCount }, (_, i) => ({ id: String(i), area: 1 })) });
    const rootGeom = new SaGeom(wide, wide.rooms.map((r, i) => rect(r.id, i, 0, 1, 1)));
    assert.equal(rootGeom.planDiagCm(), Math.hypot(rootCount, 1));
    const cli = require.resolve("./bench/interest_report.js");
    const temp = path.join(__dirname, "temp");
    fs.mkdirSync(temp, { recursive: true });
    const folder = fs.mkdtempSync(path.join(temp, "interest-metrics-"));
    try {
        const file = path.join(folder, "input.dsl");
        for (const input of ["room a area=1", "room a area=1\na far [all but a]", "room a area=1\na connect [all but a] required"]) {
            fs.writeFileSync(file, input);
            const run = spawnSync(process.execPath, [cli, "--dsl", file, "1"], { encoding: "utf8" });
            assert.equal(run.status, 0, run.stderr);
            assert.match(run.stdout, /door-min n\/a/);
        }
    } finally {
        fs.rmSync(folder, { recursive: true, force: true });
    }
    console.log("interest metrics: scoped statements, physical/partial observations, numeric limits, scoped quotas, 180k targets and 125k roots passed");
    finishTest();
}

run().catch(error => { console.error(error); process.exitCode = 1; });
