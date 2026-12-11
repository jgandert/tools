"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { _internals: I } = require("./grid_optimizer.js");
const door = (target, cwl) => ({ type: "connect", target, cwl, required: true });
function board(rows, modules, cellW = 1, cellH = cellW) {
    const rooms = I.compileRooms(modules, {}, []);
    const state = I.makeState(rows[0].length, rows.length, cellW, cellH, rooms);
    state.cells.set(rows.flat());
    const sizes = I.collectStats(state).sizes;
    for (const room of rooms) room.quota = Math.max(sizes[room.index], 1);
    return state;
}
const active = state => state.rooms.map(room => room.index);

function measureSeamReads(state, query) {
    let reads = 0;
    state.cells = new Proxy(state.cells, {
        get(cells, key) {
            if (typeof key === "string" && /^\d+$/.test(key)) reads++;
            return Reflect.get(cells, key, cells);
        },
    });
    const stats = I.collectStats(state);
    reads = 0;
    query(stats);
    return reads;
}

async function main() {
    const { buildInterestModel, GridGeom, computeMetrics } = await import("./bench/interest_report.js");
    // Compare the native verdict with a separate physical measurement. The
    // exact threshold witness exceeds epsilon even though the shifted bound
    // rounds onto the measured width, side or aspect.
    for (const [width, side, ratio, expected] of [
        [2.000001, 2.000001, 2.999999, 1],
        [2.0000005, 2.0000005, 2.9999995, 0],
        [2.000002, 2.000002, 2.999998, 1],
    ]) {
        const modules = [
            { id: "A", area: 12, sideMin: side, ratioMax: ratio, rules: [door("hall", width)] },
            { id: "hall" },
        ];
        const state = board([[0, 0, 0, 0, 0, 0, 1], [0, 0, 0, 0, 0, 0, 1]], modules);
        const quality = I.finalPolishQuality(state, active(state));
        const preview = I.finalPolishQuality(state, active(state), false);
        assert.equal(preview.requiredViolations, undefined);
        assert.deepEqual({ ...preview, requiredViolations: quality.requiredViolations }, quality);
        const model = buildInterestModel({ config: {}, modules });
        const metrics = computeMetrics(model, new GridGeom(model, state), {});
        assert.deepEqual([quality.requiredViolations, quality.sideViolations, quality.aspectViolations],
            [expected, expected, expected]);
        assert.deepEqual([metrics.doors[0].violated, metrics.sideMin[0].violated, metrics.aspect[0].violated],
            [Boolean(expected), Boolean(expected), Boolean(expected)]);
        const stats = I.collectStats(state), rule = state.rooms[0].rules.find(r => r.kind === "connect");
        assert.equal(Boolean(I.growthConnectionDemand(rule, state.rooms[0], stats)?.need.length), Boolean(expected));
    }

    // Check the direct one-edge shortcut, logical parents, explicit exterior
    // sets and non-square diagnostic pitches against the measured seam.
    /** @type {Array<[number[][], number, number]>} */
    const geometryCases = [
        [[[0, 1]], 1, 1], [[[0, 1], [0, 1]], 1, 1],
        [[[0, 1], [0, 1], [0, 1]], 10, 1], [[[0, 0, 0], [1, 1, 1]], 10, 1],
    ];
    for (const [rows, cw, ch] of geometryCases) {
        const state = board(rows, [{ id: "A" }, { id: "B" }], cw, ch);
        const geometry = I.collectStats(state).regions();
        const width = rows.length > 1 && rows[0].length > 2 ? rows[0].length * cw : rows.length * ch;
        const exterior = new Set([...state.cells.keys()].filter(i => state.cells[i] === 1));
        for (const threshold of [width, width + 0.0000005, width + 0.000001, width + 0.000002]) {
            const expected = threshold - width <= 1e-6;
            assert.equal(geometry.pair("connect", 0, 1, threshold), expected);
            assert.equal(geometry.pair("connect", 0, exterior, threshold), expected);
        }
        state.rooms.push({ ...state.rooms[0], index: 2, id: "parent", parent: -1 });
        state.rooms[0].parent = 2;
        const nested = I.collectStats(state).regions();
        assert.equal(nested.pair("connect", 2, 1, width + 0.000001), width + 0.000001 - width <= 1e-6);
    }

    // A proposed vertical door has physical height, including when a future
    // alternative still occupies only a free cell on a diagnostic board.
    for (const { cw, ch, expected } of [{ cw: 10, ch: 1, expected: false }, { cw: 1, ch: 10, expected: true }]) {
        const state = board([[0, -1, 1]], [
            { id: "A", rules: [{ ...door(["B", "C"], 5), any: true }] }, { id: "B" }, { id: "C" },
        ], cw, ch);
        const rule = state.rooms[0].rules.find(r => r.kind === "connect");
        assert.equal(I.projectedSeedRules(state, {}, 1, 2).incomingRule(rule, 1), expected);
    }

    // Independently enumerate feasible integer lengths. A beyond-board result
    // means no available stripe can meet the authored physical threshold.
    let cellCases = 0;
    for (const pitch of [Number.MIN_VALUE, 1e-10, 0.1, 1, 1.25, 1000000000, 1e100]) {
        for (const maximum of [1, 2, 3, 7, 32, 127]) {
            for (const count of [1, 2, 3, maximum, maximum + 1]) {
                for (const offset of [-2e-6, -1e-6, 0, 0.5e-6, 1e-6, 2e-6]) {
                    const cwl = Math.max(0, count * pitch + offset);
                    let expected = maximum + 1;
                    for (let cells = 1; cells <= maximum; cells++) {
                        if (cwl - cells * pitch <= 1e-6) { expected = cells; break; }
                    }
                    assert.equal(I.cwlCells({ W: maximum, H: 1, cellW: pitch }, cwl), expected);
                    cellCases++;
                }
            }
        }
    }

    // Candidate enumeration restores its input after both accepted and denied
    // slides. Ranking never paints a candidate, even when it returns no winner.
    const states = [
        board([[0, 0, 1, 1, 2, 2], [0, 0, 1, 1, 2, 2]], [
            { id: "A", area: 4, rules: [{ type: "at", dir: ["east"], required: true }] },
            { id: "B", area: 4 }, { id: "C", area: 4 },
        ]),
        board([[0, 1, 1, 1, 1], [0, 1, 1, 1, 1]], [
            { id: "A", area: 4, ratioMax: 1 }, { id: "B", area: 6 },
        ]),
    ];
    for (const [index, state] of states.entries()) {
        const ids = active(state), saved = state.cells.slice(), identity = state.cells;
        const current = I.finalPolishQuality(state, ids);
        if (index === 0) {
            assert.equal(current.requiredViolations, 1, "the east-wall rule is compiled and genuinely fails");
            assert.equal(state.rooms[0].rules.filter(rule => rule.required).length, 1);
        }
        const candidates = I.finalPolishSlideCandidates(state, ids, I.finalPolishGroups(state, ids),
            I.requiredRules(state.rooms), saved);
        assert.ok(candidates.length > 1);
        assert.strictEqual(state.cells, identity);
        assert.deepEqual(state.cells, saved);
        let expected = null;
        for (const candidate of candidates) {
            const view = { ...state, cells: candidate.cells };
            const quality = I.finalPolishQuality(view, ids);
            if (I.compareFinalPolishQuality(quality, current) < 0 &&
                (!expected || I.compareFinalPolishQuality(quality, expected.quality) < 0)) {
                expected = { candidate, quality };
            }
        }
        // Supported getters must execute on the original state; unrelated
        // accessors need not run just to rank a saved ownership array.
        for (const field of ["W", "H", "cellW", "cellH", "rooms"]) {
            const value = state[field];
            Object.defineProperty(state, field, { get() {
                assert.strictEqual(this, state);
                return value;
            } });
        }
        Object.defineProperty(state, "unused", { enumerable: true, get() { throw new Error("unused field"); } });
        const chosen = I.bestFinalPolishCandidate(state, ids, candidates, current);
        assert.strictEqual(chosen, expected?.candidate ?? null);
        assert.equal(Boolean(chosen), Boolean(index));
        assert.strictEqual(state.cells, identity);
        assert.deepEqual(state.cells, saved);
        if (index === 0) {
            const contender = rows => {
                const cells = new Int16Array(rows.flat());
                const view = { W: state.W, H: state.H, cellW: state.cellW, cellH: state.cellH, rooms: state.rooms, cells };
                return { cells, quality: I.finalPolishQuality(view, ids, false) };
            };
            const valid = contender([[1, 1, 2, 2, 0, 0], [1, 1, 2, 2, 0, 0]]);
            const invalid = contender([[1, 1, 0, 0, 2, 2], [1, 1, 0, 0, 2, 2]]);
            assert.strictEqual(I.bestFinalPolishCandidate(state, ids, [valid, invalid], current), valid);
            assert.equal(valid.quality.requiredViolations, 0);
            assert.equal(invalid.quality.requiredViolations, 1);
            assert.deepEqual(state.cells, saved, "a rejected hard-rule rival is never painted");
        }
        if (chosen) {
            const tie = { cells: chosen.cells.slice(), quality: { ...chosen.quality } };
            assert.strictEqual(I.bestFinalPolishCandidate(state, ids, [chosen, tie], current), chosen);
            assert.deepEqual(state.cells, saved);
        }
    }
    // A descending room pair must not scan once in each ID order, nor do a
    // cell-length scan before its physical-axis scan on nonsquare boards.
    for (const [cw, ch] of [[1, 1], [10, 1]]) {
        const state = board([[0, 1], [0, 1]], [{ id: "A" }, { id: "B" }], cw, ch);
        const reads = measureSeamReads(state, stats => {
            assert.equal(stats.regions().pair("connect", 1, 0, 2), true);
        });
        assert.ok(reads <= 12, `one scan of four edges read ${reads} cells`);
    }
    // A wide, lower-ID hall must not expand each small subject's scan to the
    // entire board. Count cell reads after the initial statistics pass.
    const count = 32, W = 64, H = 64;
    const modules = [{ id: "Hall" }, ...Array.from({ length: count }, (_, i) =>
        ({ id: "R" + i, rules: [door("Hall", 2)] }))];
    const large = board(Array.from({ length: H }, (_, y) => Array.from({ length: W }, (_, x) =>
        x < W - 2 ? 0 : 1 + Math.floor(y / 2))), modules);
    const reads = measureSeamReads(large, stats => {
        const verdicts = I.deliveredRequirements(large, active(large), stats, true);
        assert.equal(verdicts.ruleRows.length, count);
        assert.equal(verdicts.failedRules, 0);
    });
    assert.ok(reads <= count * 60, `small room seams read ${reads} cells`);
    console.log(`Grid physical thresholds, ${cellCases} integer stripe minima and immutable candidate ranking passed.`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
