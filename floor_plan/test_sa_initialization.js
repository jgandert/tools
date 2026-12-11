const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const sa = require("./sa_optimized.js");

const context = { module: { exports: {} } };
vm.runInNewContext(readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nObject.assign(module.exports, { prepareSaRoomShapes, computeBaseCost, assignCoordinatesInPlace, meanSaUphillDelta });", context);
const internals = context.module.exports;
const quick = { initial_t: 1, min_t: 1, seed: 42, requiredMaxRetries: 0, disableWorkers: true };
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function close(actual, expected, label) {
    equal(Math.abs(actual / expected - 1) < 1e-12, true, label);
}
function prepared(room, config = {}) {
    const copy = { id: "A", ...room };
    internals.prepareSaRoomShapes([copy], config);
    return copy;
}

async function main() {
    for (const curve of [[], [{ w: -1, h: -2 }], [{ w: 0, h: 1 }, { w: Infinity, h: 1 }, { w: NaN, h: 1 }]]) {
        await assert.rejects(sa.wongLiuSimulatedAnnealing([{ id: "Bad", curve }], quick), /Bad.*finite positive/);
        passed++;
    }
    const dirty = [{ w: 4, h: 3 }, { w: -2, h: 1 }, null, { w: 2, h: 6 }];
    equal(Array.from(prepared({ curve: dirty }).curve, point => ({ w: point.w, h: point.h })),
        [dirty[0], dirty[3]], "usable custom point snapshots keep supplied order");
    equal(dirty.length, 4, "the user-provided curve stays intact");
    const [widePoint] = prepared({ curve: [{ w: 1e308, h: 1e308 }] }).curve;
    equal([widePoint.w, widePoint.h], [1e308, 1e308], "finite custom sides can be compressed before scoring");

    const curve = [{ w: 2, h: 8 }, { w: 8, h: 2 }];
    const config = { ...quick, canvasW: 12, canvasH: 4, canvasFlexible: true };
    const unconstrained = { id: "Flex", ratioMax: 2 };
    const rigid = { id: "Rigid", curve };
    const withSides = await sa.wongLiuSimulatedAnnealing([{ ...rigid, w: 2, h: 8 }, unconstrained], config);
    equal(await sa.wongLiuSimulatedAnnealing([rigid, unconstrained], config), withSides, "known curve area changes the budget only");
    for (const [points, expected] of [[curve, 32], [[curve[0]], 32], [[curve[0], { w: 1, h: 3 }], 48]]) {
        const inputs = [{ id: "Rigid", curve: points }, { id: "Free" }];
        internals.prepareSaRoomShapes(inputs, config);
        equal(Reflect.get(inputs[1], "area"), expected, "only a constant finite measured area contributes to the residual");
        equal(Reflect.get(inputs[0], "area"), undefined, "curve-only room receives no area-misfit objective");
    }
    {
        const hugeCanvas = { ...quick, canvasW: 1.9e154, canvasH: 1e154 };
        const defined = ["A", "B"].map(id => ({ id, area: 1e308, w: 1, h: 1 }));
        const inferred = await sa.wongLiuSimulatedAnnealing([...defined, { id: "C", ratioMax: 3 }], hugeCanvas);
        const explicit = await sa.wongLiuSimulatedAnnealing([...defined, { id: "C", area: 10, ratioMax: 3 }], hugeCanvas);
        equal(inferred, explicit, "an overflowing known total and canvas area retain the finite residual floor");
        const inputs = [{ id: "A", area: 1.5e308, w: 1, h: 1 }, { id: "C" }];
        internals.prepareSaRoomShapes(inputs, hugeCanvas);
        close(inputs[1].area, 4e307, "a positive residual survives overflow of the total canvas area");
    }
    for (const { fixed, w, h, area } of [
        { fixed: { curve: [{ w: 4.1, h: 25 / 4.1 }, { w: 5, h: 5 }] }, w: 10, h: 5, area: 25 },
        { fixed: { curve: [4.1, 4.8, 5].map(w => ({ w, h: 25 / w })) }, w: 10, h: 5, area: 25 },
        { fixed: { curve: [{ w: 4.1, h: 25 / 4.1 }, { w: 5, h: 5.00000000001 }] }, w: 10, h: 5, area: 50 },
        { fixed: { curve: [{ w: 2e154, h: 1e154 }] }, w: 20, h: 10, area: 10 },
        { fixed: { curve: [{ w: 2e154, h: 1e154 }, { w: 1e154, h: 2e154 }] }, w: 20, h: 10, area: 10 },
        { fixed: { curve: [{ w: 2e154, h: 1e154 }, { w: 3e154, h: 1e154 }] }, w: 20, h: 10, area: 200 },
        { fixed: { w: 1.5e308, h: 1.5e308, curve: [{ w: 1, h: 1 }] }, w: 1.5e308, h: 1.5e308, area: 10 },
    ]) {
        const cfg = { ...quick, canvasW: w, canvasH: h };
        const rigid = { ...fixed, id: "fixed" };
        const free = { id: "free", ratio: 1 };
        const implicit = await sa.wongLiuSimulatedAnnealing([rigid, free], cfg);
        const explicit = await sa.wongLiuSimulatedAnnealing([rigid, { ...free, area }], cfg);
        equal(implicit, explicit, "inferred target matches the available constant-area budget");
    }

    for (const { room, global, ratio } of [
        { room: {}, global: {}, ratio: 6 },
        { room: {}, global: { ratioMax: 1.5 }, ratio: 1.5 },
        { room: { ratioMax: 1 }, global: { ratioMax: 5 }, ratio: 1 },
        { room: { ratioMax: 9 }, global: {}, ratio: 9 },
    ]) {
        const inferred = prepared(room, global);
        equal(inferred.ratioMax, ratio, "an inferred area keeps resolved room and global ratio limits");
        equal(inferred.curve.every(point => Math.max(point.w / point.h, point.h / point.w) < ratio + 1e-12), true, "the generated curve observes its effective ratio");
    }
    const fixed = id => ({ id, area: 100, w: 10, h: 10 });
    for (const { room, global, violations, topology } of [
        { room: { sideMin: 0, cwc: 0 }, global: { sideMin: 50, cwc: 3 }, violations: 0, topology: 0 },
        { room: { sideMin: 15 }, global: { sideMin: 50, sideMinFlexible: true }, violations: 2, topology: 0 },
        { room: {}, global: { sideMin: 50, sideMinFlexible: true }, violations: 0, topology: 0 },
        { room: {}, global: { cwc: 2 }, violations: 0, topology: 2000000 },
    ]) {
        const rooms = ["A", "B"].map(id => ({ ...fixed(id), ...room }));
        const result = await sa.wongLiuSimulatedAnnealing(rooms, { ...quick, ...global });
        equal(result.geometryViolations, violations, "delivered geometry resolves explicit zero and local positive sides");
        equal(result.breakdown.topologicalPenalty, topology, "CWC detection and charging apply the same override");
    }
    for (const { sideMin, expectedMin } of [
        { sideMin: 0, expectedMin: Math.sqrt(100 / 4) },
        { sideMin: 9, expectedMin: 9 },
    ]) {
        const source = prepared({ area: 100, ratioMax: 4, sideMin }, { sideMin: 50, sideMinFlexible: true });
        close(source.curve[0].w, expectedMin, "curve generation retains a local minimum under flexible global settings");
    }

    for (const [area, ratio] of [[1e-300, 1e-30], [1e-300, 3.5e-24], [2 * Number.MIN_VALUE, 0.75], [1e308, 4]]) {
        const points = prepared({ area, ratio }).curve;
        equal(points.length, 2, "both fixed-ratio orientations survive extreme intermediate values");
        close(points[0].w / points[0].h, Math.min(ratio, 1 / ratio), "positive subnormal and overflowed intermediate preserves aspect");
    }
    const sampled = prepared({ area: 1e308, ratioMax: 4 }).curve;
    equal(sampled.length, 7, "representable ratio-bound samples survive an overflowing product");
    close(sampled[0].w, 5e153, "lower aspect sample");
    close(sampled[6].w, 2e154, "upper aspect sample");

    const canvas = { canvasW: 1e154, canvasH: 1e154, canvasFlexible: true };
    close(internals.computeBaseCost(2e154, 1e153, canvas, 1).canvasPenalty, 5e7, "finite overrun survives a squared diagonal overflow");
    close(internals.computeBaseCost(3e154, 1e153, canvas, 1).canvasPenalty, 2e8, "ratio survives both squared terms overflowing");
    const weighted = sa.evaluateCost(["A"], { A: { id: "A", curve: [{ w: 2, h: 1 }] } },
        { canvasW: 1, canvasH: 1e154, canvasFlexible: true }, 1e308);
    close(weighted.cost, 100000002, "a tiny normalized overrun supports a large finite public multiplier");
    const corrected = internals.computeBaseCost(0.3920868362177752, 2.346633468842563e-46,
        { canvasW: 1.2935738778562975e249, canvasH: 2.3466334688425625e-46 }, 5.473225543930249e307).canvasPenalty;
    equal(Math.abs(corrected / 4.947919672204617e-306 - 1) < 8 * Number.EPSILON, true,
        "preweighting a subnormal overrun retains the representable normalized precision");
    const parsed = parseDSL("canvas 1e154x1e154 flexible\nroom A area=3e154x1e153");
    equal(parsed.errors, [], "large finite canvas is valid DSL");
    const solved = await sa.wongLiuSimulatedAnnealing(parsed.modules, { ...quick, ...parsed.config });
    equal(solved.layout.length, 1, "the flexible finite layout reaches the public result");
    close(solved.cost, 3e307, "finite normalized extreme objective");
    const maximum = parseDSL("canvas 1e154x1e154 flexible\nroom A area=1.7976931348623157e308 ratio=1.25\nroom B area=1 ratio=1");
    equal(maximum.errors, [], "largest finite scalar area is valid DSL");
    const atLimit = await sa.wongLiuSimulatedAnnealing(maximum.modules, { ...quick, ...maximum.config });
    equal([atLimit.layout.length, Number.isFinite(atLimit.cost)], [2, true], "rounded complementary heights retain their finite target");
    equal(prepared({ area: Number.MAX_VALUE, ratioMax: 1.25 }).curve.every(shape => Number.isFinite(shape.w * shape.h)), true,
        "every sampled leaf for a finite area has a finite measured area");

    for (const op of ["V", "H"]) {
        const inputs = op === "V" ? [{ w: 1e-200, h: 1 }, { w: 1e150, h: 1 }] : [{ h: 1e-200, w: 1 }, { h: 1e150, w: 1 }];
        const limits = op === "V" ? { canvasW: 1e150, canvasH: 1 } : { canvasH: 1e150, canvasW: 1 };
        const map = Object.fromEntries(["A", "B"].map((id, i) => [id, { id, ratioMax: 1e300, curve: [inputs[i]] }]));
        const hit = sa.evaluateCost(["A", "B", op], map, limits);
        equal(Number.isFinite(hit.cost), true, "representable unscaled child is eligible for search");
        const boxes = sa.assignCoordinates(hit.rootNode, hit.bestShape, 0, 0);
        const mutable = { A: {}, B: {} };
        internals.assignCoordinatesInPlace(hit.rootNode, hit.bestShape, 0, 0, undefined, undefined, mutable);
        const axis = op === "V" ? "w" : "h";
        equal([boxes[0][axis], mutable.A[axis]], [1e-200, 1e-200], "both coordinate writers retain the tiny child");
    }

    equal(internals.meanSaUphillDelta([1, 2, 4]), 7 / 3, "ordinary calibration retains the original arithmetic");
    equal(internals.meanSaUphillDelta([1e308, 1e308]), 1e308, "representable mean despite an overflowing sum");
    const large = Array.from({ length: 12 }, (_, i) => ({
        id: "R" + i,
        curve: [{ w: 1.8e153 * (0.45 + i * 11 % 17 / 20), h: 1.8e153 * (0.43 + i * 7 % 19 / 20) }],
    }));
    const calibrated = await sa.wongLiuSimulatedAnnealing(large, { ...canvas, seed: 3, min_t: Number.MAX_VALUE, disableWorkers: true });
    equal([calibrated.layout.length, Number.isFinite(calibrated.cost)], [12, true], "automatic calibration preserves a representable temperature");
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
