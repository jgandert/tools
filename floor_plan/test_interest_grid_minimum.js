const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, _internals: I } = require("./grid_optimizer.js");

async function main() {
    const { buildInterestModel, GridGeom, SaGeom, computeMetrics, createStageMetrics, classifyAdvisoryGeometry } =
        await import("./bench/interest_report.js");
    let passed = 0;
    function check(name, run) { run(); passed++; console.log(`PASS ${name}`); }
    function observe(text) {
        const parsed = parseDSL(text);
        assert.deepEqual(parsed.errors, []);
        const model = buildInterestModel(parsed), result = optimizeGrid(parsed, { seed: 1 });
        assert.equal(result.error, undefined);
        const geom = new GridGeom(model, result.state);
        return { parsed, model, result, geom, metrics: computeMetrics(model, geom, {}) };
    }
    check("grid reports its flexible global advisory minimum", () => {
        const { model, result, geom, metrics } = observe("algo grid\nside_min 100 flexible\nroom only area=1\n");
        const native = I.finalPolishQuality(result.state, result.activeIdxs);
        assert.equal(native.sideViolations, 1);
        assert.deepEqual(metrics.sideMin.map(row => [row.room, row.sideMin, row.violated]), [["only", 100, true]]);
        assert.deepEqual(metrics.advisoryGeometry.intrinsic.map(row => [row.room, row.sideMin, row.minimumArea]), [["only", 100, 10000]]);
        assert.equal(metrics.advisoryGeometry.delivered[0].sideMin, 100);
        assert.equal(createStageMetrics(model)(geom, true).sideViol, native.sideViolations);
    });
    check("one model retains independent SA and grid requests", () => {
        const { model, geom } = observe("side_min 100 flexible\nroom only area=1\n");
        const before = model.rooms.map(room => [room.sideMin, room.gridSideMin]);
        const sa = new SaGeom(model, [{ id: "only", x: 0, y: 0, w: 1, h: 1 }]);
        assert.equal(computeMetrics(model, sa, {}).sideMin.length, 0);
        assert.equal(computeMetrics(model, sa, {}).advisoryGeometry.intrinsic.length, 0);
        assert.equal(computeMetrics(model, geom, {}).sideMin[0].sideMin, 100);
        assert.deepEqual(model.rooms.map(room => [room.sideMin, room.gridSideMin]), before);
        assert.equal(computeMetrics(model, sa, {}).sideMin.length, 0);
    });
    check("explicit zero and positive local overrides win in either backend", () => {
        for (const minimum of [0, 3]) {
            const { model, metrics } = observe(`side_min 100 flexible\nroom only area=1 side_min=${minimum}\n`);
            const sa = computeMetrics(model, new SaGeom(model, [{ id: "only", x: 0, y: 0, w: 1, h: 1 }]), {});
            assert.deepEqual(metrics.sideMin.map(row => row.sideMin), minimum ? [minimum] : []);
            assert.deepEqual(sa.sideMin.map(row => row.sideMin), minimum ? [minimum] : []);
            assert.equal(metrics.advisoryGeometry.intrinsic.length, minimum ? 1 : 0);
        }
    });
    check("ordinary global minimum keeps both prior backend measurements", () => {
        const { model, metrics } = observe("side_min 3\nroom only area=1\n");
        const sa = computeMetrics(model, new SaGeom(model, [{ id: "only", x: 0, y: 0, w: 1, h: 1 }]), {});
        assert.equal(metrics.sideMin[0].sideMin, 3);
        assert.equal(sa.sideMin[0].sideMin, 3);
    });
    check("inside scope defaults and zero overrides are resolved independently", () => {
        const { model, result, metrics } = observe(`side_min 100 flexible
room wing area=10
room hall area=4
inside wing {
 side_min 5 flexible
 room a area=1
 room b area=1 side_min=0
}`);
        assert.deepEqual(metrics.sideMin.map(row => [row.room, row.sideMin]), [["wing/a", 5], ["hall", 100]]);
        assert.equal(metrics.sideMin.filter(row => row.violated).length, I.finalPolishQuality(result.state, result.activeIdxs).sideViolations);
        const row = metrics.advisoryGeometry.delivered.find(item => item.room === "wing/a");
        assert.equal(row.sideMin, 5);
        assert.equal(row.kind, "delivered-containing-geometry");
        const root = I.makeState(2, 1, 1, 1, I.compileRooms(parseDSL(`side_min 100 flexible\nroom wing area=10\nroom hall area=4\n`).modules, model.root.config, []));
        root.cells.set([0, 1]);
        const partial = createStageMetrics(model)(new GridGeom(model, root));
        assert.equal(partial.sideTotal, 1, "unobserved children do not become delivered measurements");
    });
    check("custom current geometry adapters retain their supplied threshold", () => {
        const room = { path: "custom", area: 1, sideMin: 2, ratioMax: 3 };
        const geom = { backend: "grid", bboxCm() { return { w: 1, h: 1 }; } };
        const rows = new Map([[room, { minSide: 1, shortfall: 1, violated: true }]]);
        const result = classifyAdvisoryGeometry([room], geom, rows);
        assert.equal(result.intrinsic[0].sideMin, 2);
        assert.equal(result.delivered[0].sideMin, 2);
    });
    check("each original local minimum is observed once during model intake", () => {
        let reads = 0;
        const module = { id: "one", area: 1, rules: [], get sideMin() { reads++; return 0; } };
        const model = buildInterestModel({ config: { sideMin: 10, sideMinFlexible: true }, modules: [module] });
        assert.equal(reads, 1);
        assert.deepEqual([model.rooms[0].sideMin, model.rooms[0].gridSideMin], [0, 0]);
    });
    check("local overrides never observe an unused global fallback", () => {
        const model = buildInterestModel({ config: { get sideMin() { throw Error("unused fallback"); } },
            modules: [0, 3].map((sideMin, i) => ({ id: String(i), area: 1, sideMin, rules: [] })) });
        assert.deepEqual(model.rooms.map(room => room.gridSideMin), [0, 3]);
    });
    check("fallbacks follow each room's original observation order", () => {
        const config = { sideMin: 8 };
        const modules = [{ id: "first", area: 1, rules: [], get sideMin() { config.sideMin = 50; return 0; } },
            { id: "second", area: 1, rules: [] }];
        assert.deepEqual(buildInterestModel({ config, modules }).rooms.map(room => room.gridSideMin), [0, 50]);
        let next = 8;
        const changing = { get sideMin() { return next++; } };
        const plain = ["first", "second"].map(id => ({ id, area: 1, rules: [] }));
        assert.deepEqual(buildInterestModel({ config: changing, modules: plain }).rooms.map(room => room.gridSideMin), [8, 9]);
        assert.equal(next, 10);
    });
    check("earlier declaration fields keep their original order before the local minimum", () => {
        const room = { id: "one", area: 1, sideMin: 2, rules: [], get ratioMax() { this.sideMin = 30; return 3; } };
        const model = buildInterestModel({ config: {}, modules: [room] });
        assert.deepEqual([model.rooms[0].sideMin, model.rooms[0].gridSideMin], [30, 30]);
    });
    check("classification skips parents before observing unused minimums", () => {
        const room = { inside: {}, get sideMin() { throw Error("parent minimum is unused"); },
            get gridSideMin() { throw Error("parent grid minimum is unused"); } };
        const geom = { backend: "grid" };
        assert.deepEqual(classifyAdvisoryGeometry([room], geom, new Map()), { intrinsic: [], delivered: [] });
    });
    console.log(`${passed} grid minimum-side reporting groups passed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
