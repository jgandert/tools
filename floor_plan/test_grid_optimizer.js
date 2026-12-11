// Tests for grid_optimizer.js — run with: bun test_grid_optimizer.js
import finishTest from "./scripts/test-completion.cjs";
import { parseDSL } from "./parser.js";
import { optimizeGrid, gridResultToLayout, _internals as I } from "./grid_optimizer.js";
import { readFileSync } from "fs";

let passed = 0, failed = 0;
const failures = [];

function assert(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        failures.push(msg);
        console.log(`  FAIL: ${msg}`);
    }
}

// Build a small state by painting rows of room indices (-1 = free).
function paint(rows, rooms) {
    const H = rows.length;
    const W = rows[0].length;
    const state = I.makeState(W, H, 100, 100, rooms);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            state.cells[y * W + x] = rows[y][x];
        }
    }
    return state;
}

function mkRooms(n, quota = 4) {
    return Array.from({ length: n }, (_, i) => ({
        id: `r${i}`, index: i, area: 100, quota, ratioMax: 0, sideMin: 0,
        rect: true, isHub: false, parent: -1, rules: [],
    }));
}

// =============================================================================
// geometry helpers
// =============================================================================
console.log("\n=== geometry helpers ===");
{
    const rooms = mkRooms(2);
    const state = paint([
        [0, 0, 1],
        [0, 0, 1],
        [0, -1, 1],
    ], rooms);

    const e0 = I.roomExtent(state, 0);
    assert(e0.size === 5 && e0.x0 === 0 && e0.x1 === 1 && e0.y0 === 0 && e0.y1 === 2, "roomExtent: size and bbox");
    assert(e0.bboxArea === 6, "roomExtent: bboxArea");
    assert(!I.isRectangle(state, 0), "isRectangle: L-shape is not a rectangle");
    assert(I.isRectangle(state, 1), "isRectangle: 1x3 column is a rectangle");
}

// =============================================================================
// claimCell
// =============================================================================
console.log("\n=== claimCell ===");
{
    const rooms = mkRooms(2);
    const state = paint([
        [0, -1, 1],
        [0, -1, 1],
    ], rooms);

    assert(I.claimCell(state, 1, 0), "claimCell: free cell adjacent to room claimed");
    assert(state.cells[1] === 0, "claimCell: ownership updated");
    assert(!I.claimCell(state, 5, 0), "claimCell: cell not adjacent to room refused");

    // taking the target's last cell must fail (donor would vanish)
    const state2 = paint([[0, 1]], mkRooms(2));
    assert(!I.claimCell(state2, 1, 0), "claimCell: last cell of another room refused");
}

// =============================================================================
// rectifyRoom
// =============================================================================
console.log("\n=== rectifyRoom ===");
{
    // room 0 is an L; the notch belongs to free-shape room 1
    const rooms = mkRooms(2, 4);
    rooms[1].rect = false;
    const state = paint([
        [0, 0, 1, 1],
        [0, 1, 1, 1],
    ], rooms);

    const ok = I.rectifyRoom(state, 0, undefined, undefined, [0, 1]);
    assert(ok, "rectifyRoom: reports success");
    assert(I.isRectangle(state, 0), "rectifyRoom: L-shaped room becomes a rectangle");
    assert(I.isRectangle(state, 0) && I.roomExtent(state, 1).size > 0, "rectifyRoom: donor room still exists");

    // all rooms rect: full grid already rectangular stays untouched
    const rooms2 = mkRooms(2, 2);
    const state2 = paint([
        [0, 0, 1, 1],
        [0, 0, 1, 1],
    ], rooms2);
    const before = state2.cells.slice();
    I.rectify(state2, [0, 1]);
    assert(state2.cells.every((v, i) => v === before[i]), "rectify: already-rect layout unchanged");
}

// =============================================================================
// trySlide
// =============================================================================
console.log("\n=== trySlide ===");
{
    // room 0 (rect, starving: quota 6, size 2) next to free-shape room 1
    // (bloated: quota 2, size 6) — east grow should fire and improve cost
    const rooms = mkRooms(2);
    rooms[0].quota = 6;
    rooms[1].quota = 2;
    rooms[1].rect = false;
    const state = paint([
        [0, 1, 1, 1],
        [0, 1, 1, 1],
    ], rooms);

    const cost = I.softCost(state, [0, 1], undefined);
    const next = I.trySlide(state, 0, "east", true, [0, 1], undefined, () => true, { costBefore: cost });
    assert(next !== null && next < cost, `trySlide: grow east accepted and improves cost (${cost.toFixed(2)} -> ${next?.toFixed(2)})`);
    assert(I.isRectangle(state, 0), "trySlide: grown room still rectangular");
    assert(I.roomExtent(state, 0).size === 4, "trySlide: grew by one full strip");

    // sliding into a wall returns null
    assert(I.trySlide(state, 0, "west", true, [0, 1], undefined, () => true, { costBefore: cost }) === null, "trySlide: grow off-grid refused");

    // shrink that would empty the room returns null
    const rooms2 = mkRooms(2);
    const state2 = paint([[0, 1, 1]], rooms2);
    assert(I.trySlide(state2, 0, "east", false, [0, 1], undefined, () => true, { costBefore: 999 }) === null, "trySlide: shrink of 1-wide room refused");
}

// =============================================================================
// winning-layout shape polish
// =============================================================================
console.log("\n=== winning-layout shape polish ===");
{
    const oneHall = readFileSync(new URL("./bench/user_one_hall.dsl", import.meta.url), "utf8");
    const res = optimizeGrid(parseDSL(oneHall), { seed: 6 });
    assert(!res.error, "shape polish: one-hall fixture solves");
    // Keep the connected pre-polish board that exercised the three side
    // repairs. Upstream frontage decisions can choose a different incumbent.
    const fixture = JSON.parse(readFileSync(new URL("./test_fixtures/grid_one_hall_polish.json", import.meta.url), "utf8"));
    const rooms = res.state.rooms.map((room, i) => {
        const [id, quota] = fixture.registry[i];
        assert(room.id === id, `shape polish: registry room ${i} is ${id}`);
        return { ...room, quota };
    });
    const state = I.makeState(fixture.rows[0].length, fixture.rows.length, fixture.cellW, fixture.cellH, rooms);
    state.cells.set(Array.from(fixture.rows.join(""), id => parseInt(id, 36)));
    const initial = I.finalPolishQuality(state, res.activeIdxs);
    I.polishWinningLayout(state, res.activeIdxs);
    const final = I.finalPolishQuality(state, res.activeIdxs);
    assert(initial.sideViolations === 4 && final.sideViolations === 1,
        `shape polish: side violations improve 4 -> 1 (got ${initial.sideViolations} -> ${final.sideViolations})`);
    assert(final.aspectViolations <= initial.aspectViolations,
        "shape polish: aspect violations do not regress after higher-priority side improvement");
    assert(final.requiredViolations === 0 && final.nonRect === 0,
        "shape polish: required rules and rectangularity remain intact");
}
{
    const defaultDsl = readFileSync(new URL("./bench/user.dsl", import.meta.url), "utf8");
    let before;
    let after;
    const res = optimizeGrid(parseDSL(defaultDsl), {
        seed: 10,
        stageHook(stage, _attempt, state) {
            if (stage === "inside-loud") before = state.cells.slice();
            if (stage === "final-polish") after = state.cells.slice();
        },
    });
    assert(!res.error, "shape polish: default fixture solves");
    assert(after.every((owner, idx) => owner === before[idx]),
        "shape polish: multi-hall layout stays unchanged");
}
{
    const oneHall = readFileSync(new URL("./bench/user_one_hall.dsl", import.meta.url), "utf8");
    const stages = {};
    const res = optimizeGrid(parseDSL(oneHall), {
        seed: 2,
        stageHook(stage, _attempt, state, activeIdxs) {
            if (stage === "inside-loud" || stage === "final-polish") {
                stages[stage] = I.finalPolishQuality(state, activeIdxs);
            }
        },
    });
    assert(!res.error, "compound polish: one-hall fixture solves");
    assert(stages["inside-loud"].sideViolations === 7 && stages["final-polish"].sideViolations === 6,
        `compound polish: paired strips escape single-move minimum 7 -> 6 (got ${stages["inside-loud"].sideViolations} -> ${stages["final-polish"].sideViolations})`);
    assert(stages["final-polish"].aspectViolations <= stages["inside-loud"].aspectViolations,
        "compound polish: aspect violations do not regress");
    assert(stages["final-polish"].requiredViolations === 0 && stages["final-polish"].nonRect === 0,
        "compound polish: required rules and rectangularity remain intact");
    const res2 = optimizeGrid(parseDSL(oneHall), { seed: 2 });
    assert(res2.state.cells.every((owner, idx) => owner === res.state.cells[idx]),
        "compound polish: same seed reproduces identical layout");
}

// =============================================================================
// end-to-end: bench/user.dsl
// =============================================================================
console.log("\n=== end-to-end bench/user.dsl ===");
{
    const dsl = readFileSync(new URL("./bench/user.dsl", import.meta.url), "utf8");
    const parsed = parseDSL(dsl);
    assert(parsed.errors.length === 0, "user.dsl parses without errors");

    const res = optimizeGrid(parsed, { seed: 10 });
    assert(!res.error, "optimizeGrid returns a layout");
    assert(res.unsatisfied.length === 0, `all required rules satisfied (unsat: ${res.unsatisfied.join("; ")})`);

    const { state, activeIdxs } = res;

    // 'loud' is replaced by its children in activeIdxs but still carries its
    // own required rule ('[all but ...] connect any hallways required'),
    // reported via the children's cell union — 23 required rules in the DSL,
    // not 22
    const totalRequired = state.rooms.reduce((s, room, r) =>
        (activeIdxs.includes(r) || room.childIdxs) ? s + room.rules.filter(c => c.required).length : s, 0);
    assert(totalRequired === 23, `parent's own required rule is counted (got ${totalRequired}/23)`);

    // Each child may use either hallway. The combined straight-stripe
    // estimate guides construction on that family; native doors stay at 125.
    const loudParent = state.rooms.find(r => r.id === "loud");
    const loudRule = loudParent.rules.find(c => c.kind === "connect" && c.required);
    const [guide] = loudParent.frontageGuides;
    assert(loudRule.cwl === 125 && loudRule.origCwl === undefined && loudRule.any
        && guide.need === 375 && guide.cwl === 125
        && [...guide.targets].every(t => loudRule.targets.includes(t)) && guide.targets.size === 2,
    "loud keeps its authored any-hallway door and a 375cm advisory guide on those two hallways");

    // full coverage: every cell owned by an active room
    const activeSet = new Set(activeIdxs);
    let covered = true;
    for (const c of state.cells) {
        if (!activeSet.has(c)) {
            covered = false;
        }
    }
    assert(covered, "every grid cell belongs to an active room");

    // every active room is connected
    const roomOk = activeIdxs.every(r => {
        const cellsOf = [];
        for (let i = 0; i < state.cells.length; i++) {
            if (state.cells[i] === r) cellsOf.push(i);
        }
        if (!cellsOf.length) return false;
        const seen = new Set([cellsOf[0]]);
        const queue = [cellsOf[0]];
        const set = new Set(cellsOf);
        while (queue.length) {
            const cur = queue.pop();
            for (const o of [cur - 1, cur + 1, cur - state.W, cur + state.W]) {
                if (set.has(o) && !seen.has(o) &&
                    !(o === cur - 1 && cur % state.W === 0) &&
                    !(o === cur + 1 && o % state.W === 0)) {
                    seen.add(o);
                    queue.push(o);
                }
            }
        }
        return seen.size === cellsOf.length;
    });
    assert(roomOk, "every active room is non-empty and connected");

    // largest inside-child quota share, established before the inside solve
    const loud = state.rooms.find(r => r.id === "loud");
    assert(Math.abs(loud.extKidTopShare - 1 / 3) < 1e-9,
        `loud's three equal children give a top share of 1/3 (got ${loud.extKidTopShare})`);
    assert(Array.isArray(loud.childIdxs) && loud.childIdxs.length === 3,
        "loud is marked as a replaced parent with 3 children");

    // shape defaults: hubs free, everything else rect
    const hallways = state.rooms.filter(r => r.id.startsWith("hallway"));
    assert(hallways.every(r => !r.rect), "hallways default to free shape");
    const office = state.rooms.find(r => r.id === "office");
    assert(office.rect === true, "non-hub rooms default to rect");

    // determinism: same seed, same cells
    const res2 = optimizeGrid(parseDSL(dsl), { seed: 10 });
    assert(res2.state.cells.every((v, i) => v === state.cells[i]), "same seed reproduces identical layout");
}

// =============================================================================
// shapes free: polyomino mode
// =============================================================================
console.log("\n=== shapes free ===");
{
    const dsl = readFileSync(new URL("./bench/user.dsl", import.meta.url), "utf8");
    const parsed = parseDSL("shapes free\n" + dsl);
    assert(parsed.errors.length === 0, "user.dsl with 'shapes free' parses");
    const res = optimizeGrid(parsed, { seed: 10 });
    assert(!res.error, "shapes free: optimizeGrid returns a layout");
    assert(res.state.rooms.filter(r => r.parent === -1).every(r => !r.rect), "shapes free: every outer room is free-form");
}

// =============================================================================
// shape override
// =============================================================================
console.log("\n=== shape override ===");
{
    const dsl = `
canvas 1000x800
cwl 0
room A area=300000 shape=free
room B area=300000
room C area=200000 shape=rect
A connect B required
`;
    const parsed = parseDSL(dsl);
    assert(parsed.errors.length === 0, "override DSL parses");
    const res = optimizeGrid(parsed, { seed: 1 });
    assert(!res.error, "override: optimizeGrid returns a layout");
    const A = res.state.rooms.find(r => r.id === "A");
    const B = res.state.rooms.find(r => r.id === "B");
    const C = res.state.rooms.find(r => r.id === "C");
    assert(A.rect === false, "explicit shape=free wins over rect default");
    assert(B.rect === true && C.rect === true, "default and explicit rect resolved");
    assert(res.unsatisfied.length === 0, "override: required connect satisfied");
    assert(I.isRectangle(res.state, B.index), "override: room B delivered rectangular");
    assert(I.isRectangle(res.state, C.index), "override: room C delivered rectangular");
}

// =============================================================================
// required rectangularity
// =============================================================================
console.log("\n=== required rectangularity ===");
{
    const dsl = `
algo grid
shape rect required
cwl 0
room A area=300000 shape=free
room B area=300000
room C area=200000 shape=rect
A connect B required
`;
    const parsed = parseDSL(dsl);
    assert(parsed.errors.length === 0, "global required-shape DSL parses");
    const res = optimizeGrid(parsed, { seed: 1 });
    assert(!res.error, "global required shape returns a layout");
    const A = res.state.rooms.find(r => r.id === "A");
    const B = res.state.rooms.find(r => r.id === "B");
    const C = res.state.rooms.find(r => r.id === "C");
    assert(A.rect === false && A.shapeRequired === false,
        "explicit shape=free overrides global required rectangle");
    assert(B.rect && B.shapeRequired && C.rect && !C.shapeRequired,
        "the unqualified room inherits a hard rectangle and explicit shape=rect chooses a soft rectangle");
    assert(I.requiredShapeViolations(res.state, res.activeIdxs).length === 0,
        "global required rectangle delivers hard rooms rectangular");
    assert(res.shapeUnsatisfied === 0 && res.unsatisfied.length === 0,
        "global required rectangle reports no satisfied constraint as unsatisfied");
}
{
    const parsed = parseDSL(`
algo grid
shapes free
room A area=300000 shape=rect:required
room B area=300000
`);
    const res = optimizeGrid(parsed, { seed: 3 });
    const A = res.state.rooms.find(r => r.id === "A");
    const B = res.state.rooms.find(r => r.id === "B");
    assert(A.rect && A.shapeRequired && I.isRectangle(res.state, A.index),
        "per-room rect:required overrides global free-form mode");
    assert(!B.rect && !B.shapeRequired, "legacy shapes free remains best-effort free-form mode");
}

// =============================================================================
// straight-run door width (connect satisfaction)
// =============================================================================
console.log("\n=== straight-run door width ===");
{
    // corner-wrapped contact: room0/room1 touch across 3 separate single-cell
    // edges (an L-shaped boundary) — sum = 300cm >= cwl 250, but no single
    // straight run is more than 1 cell (100cm) wide: no door fits
    const rooms = mkRooms(2);
    rooms[0].rules = [{
        kind: "connect",
        required: true,
        subject: 0,
        targets: [1],
        externalTargets: [],
        any: false,
        cwl: 250,
        weight: 1,
    }];
    const state = paint([
        [0, 0, 1],
        [0, 1, 1],
    ], rooms);

    assert(I.straightSharedRun(state, 0, 1) === 1, "straightSharedRun: corner-wrapped contact longest run is 1 cell");
    const unsat = I.unsatisfiedRequired(state, undefined);
    assert(unsat.length === 1 && unsat[0].subject === 0, "corner-wrapped contact (sum >= cwl, run < cwl) is UNSATISFIED");
}
{
    // straight contact: room0/room1 share a full 3-cell-tall wall — run =
    // 300cm >= cwl 250, satisfied
    const rooms = mkRooms(2);
    rooms[0].rules = [{
        kind: "connect",
        required: true,
        subject: 0,
        targets: [1],
        externalTargets: [],
        any: false,
        cwl: 250,
        weight: 1,
    }];
    const state = paint([
        [0, 1],
        [0, 1],
        [0, 1],
    ], rooms);

    assert(I.straightSharedRun(state, 0, 1) === 3, "straightSharedRun: straight contact longest run is 3 cells");
    const unsat = I.unsatisfiedRequired(state, undefined);
    assert(unsat.length === 0, "straight contact with run >= cwl is satisfied");
}
{
    // refine (subdivide-equivalent): halving cell size and doubling every
    // cell into a 2x2 block of the same owner must preserve the straight
    // run in cm (edge count doubles, cell size halves)
    const coarseRooms = mkRooms(2);
    const coarse = paint([
        [0, 1],
        [0, 1],
        [0, 1],
    ], coarseRooms);
    const coarseRunCm = I.straightSharedRun(coarse, 0, 1) * coarse.cellW;

    const fineRooms = mkRooms(2);
    const fine = I.makeState(4, 6, 50, 50, fineRooms);
    for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 2; x++) {
            const owner = coarse.cells[y * 2 + x];
            for (let dy = 0; dy < 2; dy++) {
                for (let dx = 0; dx < 2; dx++) {
                    fine.cells[(y * 2 + dy) * 4 + (x * 2 + dx)] = owner;
                }
            }
        }
    }
    const fineRunCm = I.straightSharedRun(fine, 0, 1) * fine.cellW;
    assert(I.straightSharedRun(fine, 0, 1) === I.straightSharedRun(coarse, 0, 1) * 2, "refine: run cell-count doubles");
    assert(fineRunCm === coarseRunCm, `refine preserves straight run in cm (coarse ${coarseRunCm}, fine ${fineRunCm})`);
}

// =============================================================================
// structured inside stripes
// =============================================================================
console.log("\n=== structured inside stripes ===");
{
    const state = paint([
        [0, 0, 1],
        [0, 0, 1],
        [0, 0, 1],
        [0, 0, 1],
    ], mkRooms(2));
    const runs = {};
    I.longestAxisRun(state, (a, b) => state.cells[a] !== state.cells[b], runs);
    assert(runs.vRun === 4 && runs.vLo === 0 && runs.vHi === 3,
        "longestAxisRun: reports vertical run interval");
    assert(runs.hRun === 0 && runs.hLo === 0 && runs.hHi === -1,
        "longestAxisRun: empty horizontal run has an empty interval");
}
{
    const equal = I.bandLineCounts([16, 16, 16, 16, 16, 16, 16, 16, 16], [48, 48, 48], [3, 3, 3], 0, 8);
    assert(equal?.join(",") === "3,3,3", `bandLineCounts: equal quotas produce equal door-wide bands (got ${equal})`);

    const clamped = I.bandLineCounts([8, 8, 8, 8, 8, 8], [1, 4, 1], [2, 2, 2], 0, 5);
    assert(clamped?.every(count => count >= 2), `bandLineCounts: every door band stays inside frontage window (got ${clamped})`);

    const impossible = I.bandLineCounts([8, 8, 8, 8, 8], [1, 1, 1], [2, 2, 2], 0, 4);
    assert(impossible === null, "bandLineCounts: rejects frontage too short for all doors");
}
{
    const connected = paint([
        [0, 0, 1],
        [0, 1, 1],
    ], mkRooms(2));
    assert(I.regionConnected(connected, 0), "regionConnected: adjacent cells form one region");

    const split = paint([
        [0, 1, 0],
        [1, 1, 1],
    ], mkRooms(2));
    assert(!I.regionConnected(split, 0), "regionConnected: separated cells are rejected");
}
{
    const rooms = mkRooms(2, 6);
    const state = paint([
        [0, 0, 0, 1, 1, 1],
        [0, 0, 0, 1, 1, 1],
    ], rooms);
    const mask = new Set(state.cells.keys());
    const candidate = I.stripeCandidates(state, [0, 1], mask, {});
    assert(candidate?.unsat === 0 && candidate.ragged === 0 && candidate.balance === 0,
        "stripeCandidates: generates connected, rectangular, balanced bands");

    rooms[0].rules = [{ kind: "enclosed", required: true }];
    rooms[1].rules = [{ kind: "enclosed", required: true }];
    assert(I.stripeCandidates(state, [0, 1], mask, {}) === null,
        "stripeCandidates: rejects painted bands that violate per-cell legality");
}

// =============================================================================
// inside-block parent's own required rule, re-checked against child union
// =============================================================================
console.log("\n=== parent rule vs. children's cell union ===");
{
    // rooms 1 and 2 are children of an (unmodeled) parent; room 3 is the
    // outer target (e.g. a hallway). The parent's own connect rule uses the
    // union of its children's cells rather than its own (it owns none once
    // replaced in activeIdxs) — straight 3-cell run against room 3 satisfies
    // cwl 250 (300cm) even though neither child touches room 3 alone across
    // the whole run
    const rooms = mkRooms(4);
    const rule = {
        kind: "connect",
        required: true,
        subject: 0,
        targets: [3],
        externalTargets: [],
        any: false,
        cwl: 250,
        origCwl: 250,
        weight: 1,
    };
    const state = paint([
        [1, 1, 3],
        [1, 1, 3],
        [2, 2, 3],
    ], rooms);

    const union = I.unionCells(state, [1, 2]);
    assert(I.connectSatisfiedFromRegion(state, rule, union, undefined),
        "parent rule satisfied: children's union maintains a straight cwl-wide run to the target");
}
{
    // room 1 touches the target along a vertical wall (2 cells, 200cm);
    // room 2 touches it along a perpendicular horizontal wall elsewhere (2
    // cells, 200cm). Both contacts are real and door-sized at cwl 150, but
    // neither reaches cwl 250 alone, and — since the two runs are on
    // different axes and not collinear — the union doesn't combine them
    // into one longer run either (longest stays 2 cells): the parent rule
    // must report UNSATISFIED at cwl 250 even though 400cm of total contact
    // exists between the union and the target, split across the two children
    const rooms = mkRooms(4);
    const state = paint([
        [1, 1, 3, 3, 3],
        [1, 1, 3, 3, 3],
        [3, 3, 3, 2, 2],
    ], rooms);

    const union = I.unionCells(state, [1, 2]);
    assert(I.straightSharedRun(state, union, 3) === 2, "setup: union/target longest run is 2 cells (perpendicular contacts don't combine)");

    const ruleShort = {
        kind: "connect",
        required: true,
        subject: 0,
        targets: [3],
        externalTargets: [],
        any: false,
        cwl: 250,
        origCwl: 250,
        weight: 1,
    };
    assert(!I.connectSatisfiedFromRegion(state, ruleShort, union, undefined),
        "parent rule unsatisfied: children's union does not maintain a straight cwl-wide run to the target");

    const ruleOk = { ...ruleShort, cwl: 150, origCwl: 150 };
    assert(I.connectSatisfiedFromRegion(state, ruleOk, union, undefined),
        "sanity: the same union/target run satisfies a lower cwl (confirms the threshold, not just the run, drives the result)");
}

// =============================================================================
// Sufficient frontage condition for parents of hub-connected children
// =============================================================================

console.log("\n=== parent frontage sufficient condition ===");

// parent (room 0) is 6x3 at 100cm cells, hub (room 1) sits on part of its
// north side, room 2 fills the rest of that row. Three equal children, cwl
// 125: the old childCount*cwl demand is 375cm, the sufficient condition is
// (1 - 1/3) * 600 + 125 = 525cm.
function frontageFixture(hubCols) {
    const rooms = mkRooms(3);
    Object.assign(rooms[0], { frontageGuides: [{ targets: new Set([1]), need: 375, cwl: 125 }], extKidTopShare: 1 / 3 });
    rooms[1].isHub = true;
    const top = Array.from({ length: 6 }, (_, x) => x < hubCols ? 1 : 2);
    return paint([top, [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]], rooms);
}

{
    const state = frontageFixture(4);
    assert(I.straightFrontageRun(state, 0, state.rooms[0].frontageGuides[0].targets) === 400, "partial frontage: straight hub run is 400cm");
    assert(I.frontageShortfall(state, 0, state.rooms[0].frontageGuides[0]) === 125,
        `frontage run meeting childCount*cwl (375) still falls 125cm short of the sufficient 525 (got ${I.frontageShortfall(state, 0, state.rooms[0].frontageGuides[0])})`);

    const breakdown = {};
    I.softCost(state, [0, 1, 2], undefined, breakdown);
    assert(breakdown["frontage:r0"] === undefined, "the childCount*cwl frontage term does not fire here");
    assert(breakdown["frontage_reach:r0"] > 0, "the sufficient-condition term prices the shortfall");
}
{
    const state = frontageFixture(6);
    assert(I.straightFrontageRun(state, 0, state.rooms[0].frontageGuides[0].targets) === 600, "full frontage: straight hub run is 600cm");
    assert(I.frontageShortfall(state, 0, state.rooms[0].frontageGuides[0]) === 0, "a run covering the whole slicing side has no shortfall");

    const breakdown = {};
    I.softCost(state, [0, 1, 2], undefined, breakdown);
    assert(breakdown["frontage_reach:r0"] === undefined, "no shortfall, no cost");
}
{
    // the children may slice along either axis: a parent whose frontage runs
    // along its short side is fine if that side is short enough to cover
    const rooms = mkRooms(3);
    Object.assign(rooms[0], { frontageGuides: [{ targets: new Set([1]), need: 375, cwl: 125 }], extKidTopShare: 1 / 3 });
    rooms[1].isHub = true;
    const state = paint([
        [1, 0, 0, 0, 0, 2],
        [1, 0, 0, 0, 0, 2],
        [1, 0, 0, 0, 0, 2],
        [1, 0, 0, 0, 0, 2],
    ], rooms);
    assert(I.frontageShortfall(state, 0, state.rooms[0].frontageGuides[0]) === 0,
        "frontage along the parent's full 400cm side satisfies the condition (need 391.7), even though slicing along the 600cm side would not");
}
{
    // an unequal split relaxes the condition: the largest child covers more
    // of the side, so less of it has to be frontage
    const equal = frontageFixture(4);
    const skewed = frontageFixture(4);
    skewed.rooms[0].extKidTopShare = 0.6;
    assert(I.frontageShortfall(skewed, 0, skewed.rooms[0].frontageGuides[0]) < I.frontageShortfall(equal, 0, equal.rooms[0].frontageGuides[0]),
        "a larger dominant child lowers the frontage the parent must provide");
}

// =============================================================================
// Coarse attempt shortlist (two-phase selection)
// =============================================================================

console.log("\n=== coarse attempt shortlist ===");
{
    // the shortlist must keep the lexicographic best of everything it ever saw
    const attempts = [];
    for (let i = 0; i < 40; i++) {
        attempts.push({ unsat: i === 37 ? 0 : 1, ragged: 0, cost: 100 - i, attempt: i });
    }
    const pool = [];
    for (const a of attempts) {
        I.addCandidate(pool, a);
    }
    assert(pool.length === I.COARSE_SHORTLIST, `shortlist is capped at ${I.COARSE_SHORTLIST}`);
    assert(pool[0].attempt === 37, "shortlist head is the lexicographic best (unsat first)");

    const fullBest = attempts.slice().sort(I.compareCandidates)[0];
    assert(pool[0] === fullBest, "top-k selection agrees with scoring the whole pool");

    const shapeValid = { shapeUnsat: 0, unsat: 4, ragged: 0, cost: 100, attempt: 41 };
    const shapeInvalid = { shapeUnsat: 1, unsat: 1, ragged: 1, cost: 1, attempt: 42 };
    assert(I.compareCandidates(shapeValid, shapeInvalid) < 0,
        "required shape violation loses whenever a shape-valid candidate exists");
}
{
    // ties must break on attempt number, never on insertion order
    const a = { unsat: 0, ragged: 1, cost: 5, attempt: 9 };
    const b = { unsat: 0, ragged: 1, cost: 5, attempt: 3 };
    assert(I.compareCandidates(a, b) > 0 && I.compareCandidates(b, a) < 0, "equal keys break on attempt number");

    const forward = [];
    const backward = [];
    for (const c of [a, b]) I.addCandidate(forward, c);
    for (const c of [b, a]) I.addCandidate(backward, c);
    assert(forward[0].attempt === 3 && backward[0].attempt === 3, "shortlist order is insertion-independent");
}

// =============================================================================
// Hallway bloat / over-quota convexity in softCost
// =============================================================================

console.log("\n=== over-quota cost shape ===");
{
    // an area-less room (hallway) over quota must cost strictly more than an
    // area room with the same deviation — the hallway is where every
    // rectangularisation leftover lands, so it has to be the expensive sink
    const bloated = (areaLess) => {
        const rooms = mkRooms(2);
        rooms[0].area = areaLess ? 0 : 100;
        rooms[1].area = 100;
        rooms[0].quota = 2;
        rooms[1].quota = 6;
        const state = paint([
            [0, 0, 0, 1],
            [1, 1, 1, 1],
        ], rooms);
        const breakdown = {};
        I.softCost(state, [0, 1], undefined, breakdown);
        return breakdown.area;
    };
    assert(bloated(true) > bloated(false), "an over-quota hallway costs more than an over-quota room of the same deviation");
}
{
    // convexity: one room at 4x quota must cost more than two rooms at 2x
    const cost = (rows, quotas) => {
        const rooms = mkRooms(quotas.length);
        rooms.forEach((r, i) => {
            r.area = 100;
            r.quota = quotas[i];
        });
        const breakdown = {};
        I.softCost(paint(rows, rooms), rooms.map((_, i) => i), undefined, breakdown);
        return breakdown.area;
    };
    const concentrated = cost([
        [0, 0, 0, 0],
        [1, 1, 2, 2],
    ], [1, 2, 2]);
    const spread = cost([
        [0, 0, 1, 1],
        [0, 0, 1, 1],
    ], [2, 2]);
    assert(concentrated > spread, "one badly bloated room costs more than two mildly bloated ones");
}

// =============================================================================
// compatibility filtering and warnings
// =============================================================================

console.log("\n=== compatibility filtering ===");
{
    const modules = [
        {
            id: "a",
            rules: [
                {
                    type: "connect",
                    target: "b",
                    required: true,
                    subjectAny: true,
                    subjectGroupId: 7,
                },
                { type: "close", target: "outside", crossBoundary: true },
                { type: "connect", target: "b", required: true },
                { type: "mystery", target: "b" },
                { type: "connect", target: "missing", required: true },
            ],
        },
        {
            id: "b",
            rules: [
                { type: "connect", target: "a", subjectAny: true, subjectGroupId: 7 },
                { type: "far", target: "outside", crossBoundary: true },
            ],
        },
    ];
    const before = JSON.stringify(modules);
    const warnings = [];
    const rooms = I.compileRooms(modules, { cwl: 100 }, warnings);

    assert(warnings.filter(w => w.includes("any-subject")).length === 1,
        "any-subject group emits one deduplicated warning");
    assert(warnings.some(w => w.includes("cross-boundary close")) && warnings.some(w => w.includes("cross-boundary far")),
        "cross-boundary close and far emit accurate warnings");
    assert(warnings.some(w => w.includes("unknown rule kind 'mystery'")),
        "unknown programmatic rule kind emits warning");
    assert(warnings.some(w => w.includes("no known targets") && w.includes("was ignored")),
        "rule with only unknown targets is explicitly ignored");
    assert(rooms[0].rules.some(r => r.kind === "connect" && r.required),
        "supported connect rule is preserved");
    assert(!rooms.some(room => room.rules.some(r => ["close", "far", "mystery"].includes(r.kind))),
        "unsupported rules are omitted from compiled rooms");
    assert(rooms[0].rules.filter(r => r.kind === "connect").length === 1,
        "required rule with no known targets is not reported as satisfied");
    assert(JSON.stringify(modules) === before, "compatibility filtering does not mutate parser input");
}
{
    const modules = [{
        id: "child",
        rules: [
            { type: "at", dir: "north", required: true },
            { type: "not_at", dir: "south" },
            { type: "enclosed" },
            { type: "connect", target: "sibling", required: true },
        ],
    }, { id: "sibling", rules: [] }];
    const warnings = [];
    const rooms = I.compileRooms(modules, {}, warnings, { inside: true, scope: "parent" });

    assert(warnings.length === 3 && warnings.every(w => w.includes("was ignored")),
        "inside at, not_at, and enclosed each emit ignored warning");
    assert(rooms[0].rules.length === 1 && rooms[0].rules[0].kind === "connect",
        "inside wall rules are ignored while supported inside connect remains");
}
{
    const parsed = {
        config: { canvasW: 500, canvasH: 400, areaMin: 10, sideMax: 300, cwc: 2 },
        modules: [{
            id: "parent",
            ratio: 1.5,
            areaMin: 20,
            cwc: 3,
            rules: [],
            inside: {
                config: { canvasW: 100, areaMin: 5, sideMax: 50, cwc: 1 },
                modules: [{ id: "child", ratio: 2, rules: [] }],
            },
        }],
    };
    const warnings = [];
    I.warnIgnoredConfig(parsed, I.makeWarningSink(warnings));

    assert(warnings.length === 3, `ignored config settings warn once each across nested scopes (got ${warnings.length})`);
    assert(["canvas", "fixed room ratio", "cwc"].every(name => warnings.some(w => w.includes(name))),
        "ignored config warnings name every unsupported setting");
}

// =============================================================================
// compiler boundaries and equivalent operands
// =============================================================================
console.log("\n=== compiler boundaries ===");
{
    for (const any of [false, true]) {
        const source = [{ id: "A", rules: [{ type: "connect", target: ["B", "B", "B"], required: true, any }] },
            { id: "B", rules: [] }];
        const rooms = I.compileRooms(source, {}, []);
        assert(rooms[0].rules[0].targets.length === 1 && rooms[1].rules.length === 1,
            `duplicate ${any ? "any" : "all"} targets create one relationship and reverse pull`);
        assert(source[0].rules[0].target.length === 3, "target normalization preserves source operands");
    }
    const source = [{ id: "A", sideMin: 0, rules: [{ type: "connect", target: ["B", "C", "B"], required: true }] },
        { id: "B", rules: [] }, { id: "C", rules: [] }];
    const rooms = I.compileRooms(source, { sideMin: 4 }, []);
    assert(JSON.stringify(rooms[0].rules[0].targets) === "[1,2]", "distinct targets retain first-occurrence order");
    assert(rooms[0].sideMin === 0 && rooms[1].sideMin === 4, "explicit zero minimum overrides the scope default");
}
{
    const west = [[1, 1, 1], [0, 1, 1], [1, 1, 1]];
    for (const dirs of [["north", "edge"], ["edge", "north"]]) {
        const rooms = I.compileRooms([{ id: "A", rules: [{ type: "not_at", dir: dirs, required: true }] },
            { id: "B", rules: [] }], {}, []);
        const state = paint(west, rooms);
        assert(I.unsatisfiedRequired(state).length === 1, "not at edge is independent of operand order");
        assert(dirs.length === 2 && rooms[0].rules[0].dirs !== dirs, "compiled directions own their array");
    }
    for (const dir of [undefined, [], "", "constructor", ["edge", "bogus"]]) {
        const warnings = [];
        const rooms = I.compileRooms([{ id: "A", rules: [{ type: "at", dir, required: true }] }], {}, warnings);
        assert(rooms[0].rules.length === 0 && warnings.some(w => w.includes("directions") && w.includes("ignored")),
            `invalid direct directions ${JSON.stringify(dir)} receive a diagnostic`);
    }
    const rooms = I.compileRooms([{ id: "A", rules: [{ type: "at", dir: " north\twest ", required: true }] }], {}, []);
    assert(JSON.stringify(rooms[0].rules[0].dirs) === '["north","west"]', "direct direction strings normalize whitespace");
}
{
    const warnings = [];
    const warn = I.makeWarningSink(warnings);
    const group = [{ id: "A", rules: [{ type: "connect", target: "A", subjectAny: true, subjectGroupId: 0 }] }];
    I.compileRooms(group, {}, warnings, { warn });
    I.compileRooms(group, {}, warnings, { warn, inside: true, scope: "outer" });
    assert(warnings.length === 2 && new Set(warnings).size === 2, "root and parent named outer have distinct warning scopes");
    for (const [scope, id] of [["A:B", "C"], ["A", "B:C"]]) {
        I.compileRooms([{ id, rules: [{ type: "at", dir: "north" }] }], {}, warnings, { warn, inside: true, scope });
    }
    assert(warnings.length === 4, "delimiter-bearing names cannot collide in warning keys");
    const unknown = [];
    I.compileRooms([{ id: "A", rules: [{ type: "connect", target: ["missing", "B", "missing"] }] },
        { id: "B", rules: [] }], {}, unknown);
    assert(unknown.filter(w => w.includes("'missing'")).length === 1, "unknown repeated targets warn once per rule kind and subject");
}
{
    const warnings = [];
    I.warnIgnoredConfig({ config: {}, modules: [{ id: "parent", rules: [], inside: { config: {},
        modules: [{ id: "child", area: 100, w: 1, h: 100, rules: [] }] } }] }, I.makeWarningSink(warnings));
    assert(warnings.length === 1 && warnings[0].includes("dimensions"), "nested requested dimensions are explicitly diagnosed");
    const scalar = [];
    I.warnIgnoredConfig({ config: {}, modules: [{ id: "A", area: 100, rules: [] }] }, I.makeWarningSink(scalar));
    assert(scalar.length === 0, "scalar areas do not imply ignored requested dimensions");
}

{
    for (const type of ["at", "not_at"]) {
        const warnings = [];
        const rooms = I.compileRooms([{ id: "A", rules: [{ type, dir: Array(1), required: true }] }], {}, warnings);
        assert(rooms[0].rules.length === 0 && warnings.length === 1,
            "sparse direction arrays are diagnosed, including not-at holes");
    }
    const warnings = [];
    I.compileRooms([{ id: "A", rules: [{ type: "at", dir: "bad" }, { type: "at", dir: "else" },
        { type: "connect", target: ["B", "missing"] }, { type: "far", target: ["B", "missing"] }] },
        { id: "B", rules: [] }], {}, warnings);
    assert(warnings.length === 4 && new Set(warnings).size === 4,
        "distinct ignored operands and relationship kinds remain distinguishable in warnings");
}

{
    const cyclic = [];
    cyclic.push(cyclic);
    for (const dir of [42n, [42n], cyclic]) {
        const warnings = [];
        const rooms = I.compileRooms([{ id: "A", rules: [{ type: "not_at", dir, required: true }] }], {}, warnings);
        assert(rooms[0].rules.length === 0 && warnings.length === 1,
            "invalid direction diagnostics do not serialize arbitrary input objects");
    }
}

// =============================================================================
// finite physical scale and feasible root quotas
// =============================================================================
console.log("\n=== finite grid area allocation ===");
{
    /** @type {Array<[string, Array<number | undefined>]>} */
    const cases = [["one unmeasured", [undefined]], ["all unmeasured", [undefined, undefined, undefined]],
        ["overflowing total", [1e308, 1e308]], ["subnormal", [Number.MIN_VALUE]],
        ["rounded subnormal 30", [30 * Number.MIN_VALUE]], ["rounded subnormal 72", [72 * Number.MIN_VALUE]],
        ["subnormal and unmeasured", [Number.MIN_VALUE, undefined]], ["skewed minimums", [1e8, 1, 1]]];
    for (const [label, areas] of cases) {
        const parsed = { config: {}, modules: areas.map((area, i) => ({ id: `R${i}`, area, rules: [] })) };
        const result = optimizeGrid(parsed, { seed: 7, lookahead: 0, debugDump: -1 });
        assert(!result.error, `${label}: finite areas produce a grid`);
        if (result.error) continue;
        const { state } = result;
        const quotas = state.rooms.map(room => room.quota);
        assert(quotas.every(quota => Number.isInteger(quota) && quota >= 1)
            && quotas.reduce((sum, quota) => sum + quota, 0) === state.cells.length,
            `${label}: positive quotas exhaust the available cells without a phantom share`);
        assert(Number.isFinite(state.cellW) && state.cellW > 0 && Number.isFinite(I.softCost(state, result.activeIdxs)),
            `${label}: representable cell lengths and objective`);
        assert(result.activeIdxs.every(i => I.roomExtent(state, i).size > 0), `${label}: every delivered room owns cells`);
        if (areas.length === 1) assert(I.softCost(state, result.activeIdxs) === 0,
            `${label}: a room filling its entire requested scope has no area deviation`);
        if (areas.length === 1 && areas[0] !== undefined) {
            const canvasArea = (state.W * state.cellW) * (state.H * state.cellH);
            assert(Math.abs(canvasArea - areas[0]) <= Number.MIN_VALUE,
                `${label}: subnormal scale preserves area to one representable unit`);
        }
    }
    for (const area of [0, -1, Infinity, NaN]) {
        const result = optimizeGrid({ config: {}, modules: [{ id: "invalid", area, rules: [] }] });
        assert(result.error?.includes("area must be finite"), "invalid direct area fails before stochastic retries");
    }
    const nested = optimizeGrid({ config: {}, modules: [{ id: "parent", area: 100, rules: [],
        inside: { config: {}, modules: [{ id: "child", area: Infinity, rules: [] }] } }] });
    assert(nested.error?.includes("child"), "nested direct areas receive the same early validation");
}

// =============================================================================
// bounded contact searches and short-circuit quantifiers
// =============================================================================
console.log("\n=== bounded contact searches ===");
{
    let comparisons = 0;
    let equal = true;
    for (const [W, H] of [[1, 1], [1, 5], [5, 1], [3, 3]]) {
        const state = I.makeState(W, H, 1, 1, mkRooms(3));
        for (let board = 0; board < 3 ** (W * H); board++) {
            let code = board;
            const external = new Set();
            for (let i = 0; i < state.cells.length; i++) {
                state.cells[i] = code % 3 - 1;
                code = Math.floor(code / 3);
                if (state.cells[i] === 1 || (state.cells[i] < 0 && i % 2)) external.add(i);
            }
            const stats = I.collectStats(state);
            for (const [a, b] of [[0, 1], [1, 0], [0, external], [2, external]]) {
                equal &&= stats.straightRun(a, b) === I.straightSharedRun(state, a, b);
                comparisons++;
            }
        }
    }
    assert(equal && comparisons === 80688,
        "bbox-bounded runs match full-grid searches on 80,688 empty, thin, irregular and external-region cases");
}
{
    for (const any of [true, false]) {
        const rooms = mkRooms(2);
        rooms[0].rules = [{ kind: "connect", required: true, subject: 0, targets: [],
            externalTargets: ["first", "unused"], any, cwl: 100 }];
        const state = paint([[0, 1, 1]], rooms);
        const extAdj = { first: new Set([any ? 1 : 2]) };
        let laterReads = 0;
        Object.defineProperty(extAdj, "unused", { get() { laterReads++; return new Set([1]); } });
        const failures = I.unsatisfiedRequired(state, extAdj);
        assert((failures.length === 0) === any && laterReads === 0,
            "an early existential success or universal failure skips later exterior geometry");
    }
}

{
    const modules = [{ id: "cyclic", area: 1, rules: [], inside: { config: {} } }];
    let visits = 0;
    Object.defineProperty(modules[0].inside, "modules", { get() {
        if (++visits > 1000000) throw new Error("unbounded validation traversal");
        return modules;
    } });
    let failure;
    try { optimizeGrid({ config: {}, modules }); } catch (error) { failure = error; }
    assert(failure && failure.message !== "unbounded validation traversal",
        "cyclic direct scope graphs terminate without an unbounded validation queue");
}

// =============================================================================
// atomic inside partitions
// =============================================================================
console.log("\n=== atomic inside partitions ===");

function insideBoard(rows, children, names = ["wing", "outside"]) {
    const rooms = I.compileRooms(names.map(id => ({ id, area: 1 })), {}, []);
    rooms[0].inside = { config: {}, modules: children };
    const state = I.makeState(rows[0].length, rows.length, 1, 1, rooms);
    state.cells.set(rows.flat());
    return state;
}

{
    for (const settings of ["", "shape rect required"]) {
        const parsed = parseDSL(`algo grid\nroom wing area=100\ninside wing {\n${settings}\n}`);
        let subdivided = false;
        const result = optimizeGrid(parsed, { seed: 7, lookahead: 0, stageHook(stage) {
            if (stage === "inside-wing") subdivided = true;
        } });
        assert(!result.error && result.activeIdxs.join() === "0" && result.state.cells.every(owner => owner === 0)
            && !result.state.rooms[0].childIdxs && !subdivided,
        "empty or settings-only inside keeps the parent geometry and leaf registration");
        assert(!I.hasRequiredShape(parsed.config, parsed.modules), "an empty inside default adds no hard-shape retries");
    }
    const config = { shapes: "rect", shapeRequired: true };
    const children = [{ id: "soft", shape: "rect", shapeRequired: false }, { id: "free", shape: "free" }];
    const softParent = { id: "parent", shape: "rect", shapeRequired: false, inside: { config, modules: children } };
    assert(!I.hasRequiredShape(config, [softParent]) && I.hasRequiredShape(config, [{ ...softParent, shapeRequired: true }]),
        "applicable parent or child rectangles determine the retry class");
    const rooms = I.compileRooms([...children, { id: "inherited" }], config, [], { inside: true, scope: "parent" });
    assert(rooms[0].rect && !rooms[0].shapeRequired && !rooms[1].rect && !rooms[1].shapeRequired
        && rooms[2].rect && rooms[2].shapeRequired, "child shape mode and strength override the scope default together");
}
{
    const children = ["a", "b", "c"].map(id => ({ id, area: 1 }));
    for (const { state, diagnostic } of [
        { state: insideBoard([[0, 0, 1]], children), diagnostic: "2 cells for 3 children" },
        { state: insideBoard([[0, 1, 0]], children.slice(0, 1)), diagnostic: "complete connected partition" },
        { state: insideBoard([[0, 1, 0, 1, 0]], children.slice(0, 2)), diagnostic: "complete connected partition" },
    ]) {
        const { cells, rooms } = state;
        const saved = cells.slice();
        const error = I.solveInside(state, 0, [], 7);
        assert(error?.includes("'wing'") && error.includes(diagnostic) && state.cells === cells && state.rooms === rooms
            && cells.every((owner, i) => owner === saved[i]) && rooms.length === 2 && !rooms[0].childIdxs,
        "a failed subdivision preserves every original owner, registration and parent link");
    }
    const modules = [{ id: "tiny", area: 1, inside: {
        config: {}, modules: Array.from({ length: 1000 }, (_, index) => ({ id: "c" + index })),
    } }];
    const result = optimizeGrid({ config: {}, modules }, { seed: 7, lookahead: 0 });
    assert(result.error?.includes("inside 'tiny'") && Array.isArray(result.warnings) && !result.state,
        "all seeds exhausting child capacity return the scoped public error envelope");
}
{
    const original = Int16Array.from([0, 0, 0, 1]);
    const mask = new Set([0, 1, 2]);
    const state = I.makeState(4, 1, 1, 1, mkRooms(4));
    const check = row => { state.cells.set(row); return I.validChildPartition(state, [2, 3], mask, original); };
    assert(check([2, 2, 3, 1]) && !check([2, -1, 3, 1]) && !check([2, 1, 3, 1])
        && !check([2, 3, 2, 1]) && !check([2, 2, 2, 1]) && !check([2, 2, 3, 2]),
    "partition validation checks holes, foreign owners, disconnected or missing children and exterior ownership");
}
{
    const head = `algo grid
room left area=100
room wing area=400
room right area=100
left at west required
right at east required
left far right required
inside wing {
room bridge area=400
`;
    for (const [doors, failures] of [
        ["bridge connect left cwl=1 required\nbridge connect right cwl=1 required", 0],
        ["bridge connect [left,right] cwl=1 required", 0],
        ["bridge connect left cwl=10000 required", 1],
    ]) {
        let previous;
        let exact = false;
        const parsed = parseDSL(head + doors + "\n}");
        const result = optimizeGrid(parsed, { seed: 7, lookahead: 0, stageHook(stage, attempt, state) {
            if (stage === "refine-1") previous = state.cells.slice();
            if (stage === "inside-wing") {
                const [bridge] = state.rooms[1].childIdxs;
                exact = previous.every((owner, i) => state.cells[i] === (owner === 1 ? bridge : owner));
            }
        } });
        assert(!result.error && exact && result.unsatisfied.length === failures, "a single bridge fills its parent and reports each actual door verdict");
        const layout = gridResultToLayout(result);
        assert(layout.rooms.every(room => room.parts.length && [room.x, room.y, room.w, room.h].every(Number.isFinite)),
            "every delivered bridge fixture has nonempty parts and finite geometry");
    }
    const state = insideBoard([[0, 0], [0, 1]], [{ id: "child", area: 1, shape: "rect", shapeRequired: true }]);
    const error = I.solveInside(state, 0, [], 1);
    assert(!error && I.requiredShapeViolations(state, state.rooms[0].childIdxs).length === 1,
        "a single child that inherits an L-shaped footprint exposes its required rectangle violation");
}
{
    const row = [1, ...new Array(11).fill(0), 2];
    const state = insideBoard([row, row, row], [
        { id: "bridge", area: 24, shape: "free", rules: ["left", "right"].map(target =>
            ({ type: "connect", required: true, crossBoundary: true, target, cwl: 1 })) },
        { id: "alcove", area: 9, shape: "free" },
    ], ["wing", "left", "right"]);
    const error = I.solveInside(state, 0, [], 7);
    const [bridge, alcove] = state.rooms[0].childIdxs;
    assert(!error && I.straightSharedRun(state, bridge, 1) > 0 && I.straightSharedRun(state, bridge, 2) > 0
        && I.regionConnected(state, bridge) && I.regionConnected(state, alcove),
    "independent opposite doors remain attainable with multiple children and disjoint seed neighborhoods");
}
{
    const rows = Array.from({ length: 3 }, () => [0, 0, 0, 1, 1, 1, 1, 2, 2]);
    for (const any of [true, false]) {
        const state = insideBoard(rows, [
            { id: "bed", area: 5, rules: [{ type: "connect", target: ["bath", "hall"], crossBoundary: true, required: true, any, cwl: 1 }] },
            { id: "bath", area: 4 },
        ], ["wing", "buffer", "hall"]);
        const source = state.cells.slice();
        const mask = new Set([...source.keys()].filter(i => source[i] === 0));
        const extAdj = { hall: new Set([...source.keys()].filter(i => source[i] === 2)) };
        const error = I.solveInside(state, 0, [], 7);
        const children = state.rooms[0].childIdxs;
        assert(!error && I.validChildPartition(state, children, mask, source) && I.straightSharedRun(state, ...children) > 0
            && I.unsatisfiedRequired(state, extAdj).length === (any ? 0 : 1),
        "a local witness completes a mixed existential, while an unreachable universal operand remains a failure");
        if (any) {
            const stripe = I.stripeCandidates(state, children, mask, extAdj);
            assert(stripe?.unsat === 0, "a mixed existential permits stripes with only local frontage");
        }
    }
}
{
    const rooms = mkRooms(4);
    rooms[2].parent = 1;
    rooms[0].rules = [{ kind: "at", subject: 0, dirs: ["north"], required: true }];
    const state = paint([[2, 2, 3], [0, 2, 3], [0, 2, 3]], rooms);
    const mask = new Set([0, 1, 4, 7]);
    const saved = state.cells.slice();
    I.repair(state, {}, mask, [2]);
    assert(state.cells.every((owner, i) => owner === saved[i]) && !I.tryTransfer(state, 0, 0, {}, mask),
        "scoped repair excludes exterior subjects and masked transfers cannot give them a child cell");
    for (const extAdj of [{}, { missing: new Set() }]) {
        const siblings = mkRooms(3);
        siblings[0].rules = [{ kind: "connect", required: true, subject: 0, targets: [1], externalTargets: ["missing"], any: true, cwl: 0 }];
        const board = paint([[0, 2, 1], [0, 2, 1]], siblings);
        I.repair(board, extAdj, new Set(board.cells.keys()), [0, 1, 2]);
        assert(I.unsatisfiedRequired(board, extAdj).length === 0 && I.straightSharedRun(board, 0, 1) > 0,
            "an unresolved or empty exterior operand leaves its local alternative actionable in repair");
    }
}
{
    const door = (target, cwl, crossBoundary = false) => ({ type: "connect", required: true, target, cwl, crossBoundary });
    const rows = Array.from({ length: 6 }, (_, y) => Array.from({ length: 9 }, (_, x) => x === 8 ? 1 : (x < 2 && y < 3 ? 2 : 0)));
    const state = insideBoard(rows, [
        { id: "r0", area: 17, shape: "free" },
        { id: "r1", area: 13, shape: "rect", shapeRequired: true, rules: [door("hall", 2, true), door("r2", 4)] },
        { id: "r2", area: 17, shape: "rect", shapeRequired: true, rules: [door("r3", 1)] },
        { id: "r3", area: 18, shape: "free", rules: [door("r0", 1)] },
    ], ["wing", "hall", "other"]);
    const error = I.solveInside(state, 0, [], 8);
    const children = state.rooms[0].childIdxs;
    const hall = new Set([8, 17, 26, 35, 44, 53]);
    assert(!error && I.requiredShapeViolations(state, children).length === 0 && !I.unsatisfiedRequired(state, { hall }).length
        && I.straightSharedRun(state, children[1], children[2]) >= 4,
    "the 42-cell finalist replay keeps both hard rectangles and the four-cell door even when sibling balance worsens");
    const rule = state.rooms[children[1]].rules.find(rule => rule.targets.includes(children[2]));
    assert(state.rooms[children[2]].rules.some(pull => pull.src === rule && pull.targets[0] === children[1]),
        "symmetrized guidance still points to its rebased required rule after commit");
    const tied = { shapeUnsat: 0, unsat: 0, ragged: 0, cost: 1 };
    assert(I.compareCandidates(tied, { ...tied }) === 0, "identical inside candidates compare as a finite stable tie");
}
{
    const rooms = mkRooms(2, 50);
    for (const room of rooms) { room.rect = false; room.parent = 2; }
    const board = I.makeState(100, 1, 1, 1, rooms);
    board.cells.fill(0, 0, 95);
    board.cells.fill(1, 95);
    const start = board.cells.slice();
    I.optimizeBoundary(board, [0, 1], {}, () => true);
    const first = I.collectStats(board).sizes;
    board.cells.set(start);
    I.optimizeBoundary(board, [0, 1], {}, () => true, 60);
    assert(first.join() === "65,35" && I.collectStats(board).sizes.join() === "50,50",
        "the two inside boundary budgets can finish a finalist still improving after the first cap");
}
{
    const cases = [
        [[100, undefined], [2 / 3, 1 / 3]],
        [[1e308, 1e308], [1 / 2, 1 / 2]],
        [[1e308, 1e308, undefined], [3 / 8, 3 / 8, 1 / 4]],
        [[Number.MIN_VALUE, undefined], [2 / 3, 1 / 3]],
        [[undefined, undefined], [1 / 2, 1 / 2]],
    ];
    for (const [areas, shares] of cases) {
        const children = areas.map((area, i) => ({ id: "child" + i, area, rules: i === 0
            ? [{ type: "connect", required: true, crossBoundary: true, target: "hall", cwl: 1 }] : [] }));
        const result = optimizeGrid({ config: {}, modules: [
            { id: "wing", area: 100, inside: { config: {}, modules: children } }, { id: "hall", area: 100 },
        ] }, { seed: 7, lookahead: 0, stageHook() {} });
        const parent = result.state.rooms[0];
        const capacity = I.unionCells(result.state, parent.childIdxs).size;
        assert(parent.extKidTopShare === Math.max(...shares)
            && parent.childIdxs.every((idx, i) => result.state.rooms[idx].quota === Math.max(1, Math.round(shares[i] * capacity)))
            && Number.isFinite(gridResultToLayout(result).cost),
        "child quotas and parent frontage use the same finite measured and unspecified shares");
    }
}

{
    // This exceeds V8's positional-argument limit. The scope is too large for
    // its parent, but must reach the normal capacity error instead of throwing.
    const count = 140000;
    const door = { type: "connect", target: "outside", required: true, crossBoundary: true, cwl: 1 };
    const children = Array.from({ length: count }, (_, i) => ({ id: `large${i}`, rules: [door] }));
    const parsed = { config: {}, modules: [
        { id: "wing", area: 1, inside: { config: {}, modules: children } },
        { id: "outside", area: 1 },
    ] };
    const manyChildren = optimizeGrid(parsed, { seed: 1, lookahead: 0, stageHook() {} });
    assert(typeof manyChildren.error === "string" && manyChildren.error.includes("wing"),
        "large child frontage lists return the scoped capacity error without an argument-limit exception");
    for (const child of children) child.rules = [];
    children[0].rules = new Array(count).fill(door);
    const manyRules = optimizeGrid(parsed, { seed: 1, lookahead: 0, stageHook() {} });
    assert(typeof manyRules.error === "string" && manyRules.error.includes("wing"),
        "large per-child door lists return the scoped capacity error without an argument-limit exception");
}

// =============================================================================
// logical room geometry and delivered requirements
// =============================================================================
console.log("\n=== logical room geometry ===");

function nestedRooms(parents, names = parents.map((_, i) => "room" + i)) {
    const children = parents.map(() => []);
    parents.forEach((p, i) => { if (p >= 0) children[p].push(i); });
    return mkRooms(parents.length).map((room, i) => ({
        ...room, id: names[i], parent: parents[i], childIdxs: children[i].length ? children[i] : undefined,
    }));
}
{
    const rooms = nestedRooms([-1, -1, 0, 0, 2, 1, 1], ["wing", "hall", "suite", "bath", "bed", "foyer", "porch"]);
    const state = paint([[4, 4, 5, 5], [4, 4, 5, 5], [3, 3, 6, 6], [3, 3, 6, 6]], rooms);
    const active = [3, 4, 5, 6];
    const geometry = I.collectStats(state).regions();
    assert(geometry.size(0) === 8 && geometry.size(1) === 8 && geometry.size(2) === 4 && geometry.rectangle(0)
        && geometry.wall(0, "north") && !geometry.wall(0, "east"), "grandchildren contribute their size, bounds, walls and rectangle");
    assert(geometry.pair("connect", 0, 1, 400) && geometry.pair("connect", 1, 0, 400 + 0.5e-6)
        && !geometry.pair("connect", 0, 1, 400 + 2e-6) && geometry.pair("close", 0, 1, 999)
        && !geometry.pair("far", 1, 0, 0), "two logical regions share a continuous four-cell door across distinct leaf contributions");
    assert(!geometry.pair("connect", 0, 0, 0) && !geometry.pair("close", 0, 2, 0)
        && !geometry.pair("far", 2, 0, 0), "one logical region cannot form a physical room pair with itself or its ancestor");
    rooms[0].rules.push({ kind: "at", dirs: ["north", "west"], required: true, subject: 0 },
        { kind: "not_at", dirs: ["east", "edge"], required: true, subject: 0 },
        { kind: "connect", cwl: 500, origCwl: 350, targets: [1], required: true, subject: 0 },
        { kind: "enclosed", required: true, subject: 0 });
    rooms[1].rules.push({ kind: "far", targets: [0], required: true, subject: 1 });
    assert(I.unsatisfiedRequired(state).length === 4 && I.deliveredRequiredViolationCount(state, active) === 3,
        "search measures promoted width, while delivery dispatches the original predicate and declared width for each ancestor");
    state.cells[0] = 0;
    assert(I.collectStats(state).regions().size(0) === 8, "partially painted parents include their own cells and their still-realized descendants");
    const lookup = { subject: 0, targets: [1], cwl: 100 };
    assert(!I.connectSatisfiedFromRegion(state, lookup, 0) && I.connectSatisfiedFromRegion(state, lookup, new Set([1])),
        "the explicit-region door helper uses the supplied painted owner or cell set independently of the rule subject");
}
{
    const state = paint([[0, 0], [0, 0]], mkRooms(2));
    const absent = [
        { kind: "not_at", subject: 1, dirs: ["edge"] }, { kind: "enclosed", subject: 1 },
        { kind: "far", subject: 0, targets: [1] }, { kind: "far", subject: 1, targets: [0] },
    ];
    for (const rule of absent) state.rooms[rule.subject].rules.push({ ...rule, required: true });
    assert(I.unsatisfiedRequired(state).length === absent.length, "missing subject or target geometry cannot witness a negative predicate");

    const room = state.rooms[0];
    room.rules = [{ kind: "connect", required: true, subject: 0, targets: [], externalTargets: ["constructor"], cwl: 0 }];
    assert(I.unsatisfiedRequired(state, {}).some(rule => rule === room.rules[0]),
        "an inherited object property cannot supply an exterior region");
    const west = paint([[1, 1, 1], [0, 1, 1], [1, 1, 1]], mkRooms(2));
    const costs = [];
    for (const dirs of [["north", "edge"], ["edge", "north"]]) {
        west.rooms[0].rules = [{ kind: "not_at", dirs, subject: 0, required: false, weight: 2 }];
        const breakdown = {};
        I.softCost(west, [0, 1], undefined, breakdown);
        costs.push(breakdown["at:r0"]);
    }
    assert(costs[0] > 0 && costs[0] === costs[1], "advisory wall exclusion recognizes edge in every operand position");
}
{
    const rooms = nestedRooms([-1, -1, 0, 0, 2, 0, 5], ["wing", "__proto__", "suite", "buffer", "bed", "__proto__", "landing"]);
    const rule = { kind: "connect", subject: 4, targets: [], externalTargets: ["__proto__", "constructor"], any: true, cwl: 1, required: true };
    rooms[4].rules = [rule];
    const state = paint([[1, 4, 3, 6]], rooms);
    const active = [1, 3, 4, 6];
    const regions = I.externalAdjacencyForParent(state, 2);
    assert(Object.getPrototypeOf(regions) === null && regions.__proto__.size === 1 && regions.__proto__.has(3)
        && !regions.constructor.size, "exact-key exterior sets follow the enclosing sibling through its own child");
    assert(I.deliveredRequiredViolationCount(state, active) === 1, "an identically named outer target cannot satisfy a deeper lexical reference");
    const wrongScope = Object.create(null);
    wrongScope.__proto__ = new Set([0]);
    assert(I.unsatisfiedRequired(state, wrongScope).length === 1,
        "an exterior map for another scope cannot override a registered target's lexical identity");
    state.cells.set([1, 3, 4, 6]);
    assert(I.deliveredRequiredViolationCount(state, active) === 0 && I.unsatisfiedRequired(state).length === 0,
        "the intended nested exterior target supplies the existential witness on the repainted board");
    rule.any = false;
    assert(I.deliveredRequiredViolationCount(state, active) === 1,
        "an unresolved name stays a failed universal operand beside a realized logical target");
}
{
    const rooms = nestedRooms([-1, -1, -1, 0], ["wing", "hall", "utility", "bed"]);
    rooms[3].rules.push({ kind: "connect", subject: 3, targets: [], externalTargets: ["hall"], cwl: 0, required: true });
    const state = paint([[3, 1, 1], [2, 2, 2]], rooms);
    const saved = state.cells.slice();
    assert(I.deliveredRequiredViolationCount(state, [1, 2, 3]) === 0 && !I.tryTransfer(state, 1, 2)
        && state.cells.every((owner, i) => owner === saved[i]), "taking a hall cell cannot break a satisfied third-party exterior door");
    rooms[3].rules = [];
    rooms[0].rules.push({ kind: "connect", subject: 0, targets: [1], cwl: 0, required: true });
    assert(!I.tryTransfer(state, 1, 2) && state.cells.every((owner, i) => owner === saved[i]),
        "a subdivided subject's own door remains protected while its exterior target changes");
    rooms[0].rules = [];
    assert(I.tryTransfer(state, 1, 2), "the same connected transfer is legal after removing the actual obligation");
    rooms[1].rules.push({ kind: "connect", subject: 1, targets: [0], cwl: 0, required: true });
    const target = paint([[1, 3, 3], [2, 2, 2]], rooms);
    assert(!I.tryTransfer(target, 1, 2), "moving the target's descendant cannot remove the last seam with its logical parent");
}
{
    const rooms = nestedRooms([-1, -1, -1, 2, 2], ["hall", "other", "wing", "bed", "bath"]);
    const rule = { kind: "connect", subject: 3, targets: [], externalTargets: ["hall"], any: false, cwl: 0, required: true };
    rooms[3].rules = [rule];
    const state = paint([[0, 0, 1, 1], [0, 0, 1, 1], [4, 4, 3, 3], [4, 4, 3, 3]], rooms);
    const saved = state.cells.slice();
    const candidates = I.finalPolishSlideCandidates(state, [0, 1, 3, 4], [[0, 1], [3, 4]], [rule], saved);
    assert(candidates.some(c => c.parent === 2 && c.cells[10] === 4 && c.cells[14] === 4)
        && state.cells.every((owner, i) => owner === saved[i]),
    "a previous outer slide cannot lend its transient exterior contact to another group's candidate");
}
{
    let rng = 19;
    const next = limit => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng % limit; };
    let checks = 0, correct = true;
    for (let trial = 0; trial < 24; trial++) {
        // Shuffle registration order so a child can appear before its parent.
        const order = Array.from({ length: 12 }, (_, i) => i);
        for (let j = order.length - 1; j > 0; j--) { const k = next(j + 1); [order[k], order[j]] = [order[j], order[k]]; }
        const parents = new Array(order.length).fill(-1);
        for (let i = 2; i < order.length; i++) if (next(4)) parents[order[i]] = order[next(i)];
        const rooms = nestedRooms(parents);
        const state = I.makeState(7, 6, 1, 1, rooms);
        for (let i = 0; i < state.cells.length; i++) state.cells[i] = next(13) - 1;
        const masks = rooms.map(() => new Set());
        for (let i = 0; i < state.cells.length; i++) {
            for (let r = state.cells[i]; r >= 0; r = parents[r]) masks[r].add(i);
        }
        const geometry = I.collectStats(state).regions();
        for (let r = 0; r < rooms.length; r++) {
            correct &&= geometry.size(r) === masks[r].size && state.cells.every((o, i) => geometry.contains(r, o) === masks[r].has(i));
            for (let t = r + 1; t < rooms.length; t++) {
                // Parent ancestry is explicit in this independent reference.
                let related = false;
                for (let p = parents[r]; p >= 0; p = parents[p]) if (p === t) related = true;
                for (let p = parents[t]; p >= 0; p = parents[p]) if (p === r) related = true;
                if (related) continue;
                const width = I.straightSharedRun(state, masks[r], masks[t]);
                correct &&= geometry.pair("connect", r, t, 0) === (width > 0)
                    && geometry.pair("connect", r, t, width + 1) === false
                    && (!width || geometry.pair("connect", r, t, width))
                    && geometry.pair("far", r, t, 0) === (!!masks[r].size && !!masks[t].size && !width);
                checks++;
            }
        }
    }
    assert(correct && checks > 800, "logical membership and seam verdicts agree with explicit ancestor unions across shuffled forests");
}
{
    const count = 1024;
    const rooms = nestedRooms(Array.from({ length: count }, (_, i) => i - 1));
    const state = I.makeState(32, 32, 1, 1, rooms);
    state.cells.fill(count - 1);
    const geometry = I.collectStats(state).regions();
    assert(rooms.every((_, i) => geometry.size(i) === 1024 && geometry.rectangle(i) && geometry.contains(i, count - 1)),
        "a thousand ancestors can resolve the same painted descendant through the iterative hierarchy");
}
{
    const declarations = ["room wing area=400 shape=rect:required", "room hall area=400"];
    for (const reversed of [false, true]) {
        const source = ["algo grid", ...(reversed ? declarations.slice().reverse() : declarations),
            "wing connect hall cwl=1 required", "hall close wing required", "wing far hall required",
            "inside wing {", "room suite area=400", "suite connect hall cwl=1 required",
            "inside suite {", "room bed area=400", "}", "}", "inside hall {", "room foyer area=400", "}"].join("\n");
        const parsed = parseDSL(source);
        const result = optimizeGrid(parsed, { seed: 7, lookahead: 0, stageHook() {} });
        const rows = result.ascii.split("\n");
        assert(!parsed.errors.length && !result.error && result.unsatisfied.length === 1 && result.unsatisfied[0].includes("wing far")
            && rows.includes("Required rules: 3/4 satisfied") && rows.includes("Required shapes: 1/1 satisfied")
            && rows.some(line => line.includes("wing / suite connect [hall] cwl=1")),
        "recursive public verdicts include both physical operands, lexical paths and declared door widths in either declaration order");
        assert(rows.filter(line => line.startsWith("  XX  ")).map(line => line.slice(6)).join("\n") === result.unsatisfied.join("\n")
            && I.finalPolishQuality(result.state, result.activeIdxs).requiredViolations === result.unsatisfied.length,
        "ASCII, public failures and polish report the same delivered requirements");
        assert(structuredClone(result.state).rooms.length === result.state.rooms.length,
            "the delivered recursive grid remains transferable to a worker client");
    }
    const courtyard = parseDSL("algo grid\nroom wing area=400 shape=rect:required\nroom court area=80\ncourt enclosed required\ninside wing {\nroom bed area=400 shape=free\n}");
    const result = optimizeGrid(courtyard, { seed: 7, lookahead: 0, stageHook() {} });
    assert(result.shapeUnsatisfied === 1 && result.unsatisfied.includes("wing shape rect required")
        && result.ascii.includes("Required shapes: 0/1 satisfied"), "a subdivided hard rectangle surrounding a courtyard remains a reported failure");
    const widths = parseDSL("algo grid\nroom wing area=400\nroom hall area=400\nwing connect hall cwl=1 required\nwing connect hall cwl=500 required");
    const doors = optimizeGrid(widths, { seed: 7, lookahead: 0, stageHook() {} });
    assert(doors.unsatisfied.length === 1 && doors.unsatisfied[0].endsWith("cwl=500") && doors.ascii.includes("cwl=1\n"),
        "reports distinguish satisfied and unsatisfied doors on the same logical pair");
}

{
    for (const name of ["constructor", "toString", "__proto__"]) {
        const rooms = mkRooms(2, 6);
        rooms[0].rules = [{ kind: "connect", subject: 0, targets: [], externalTargets: [name],
            any: false, required: true, cwl: 0 }];
        const state = paint([[0, 0, 0, 1, 1, 1], [0, 0, 0, 1, 1, 1]], rooms);
        const mask = new Set(state.cells.keys());
        const ordinary = I.stripeCandidates(state, [0, 1], mask, {});
        const empty = I.stripeCandidates(state, [0, 1], mask, Object.create(null));
        assert(JSON.stringify(ordinary) === JSON.stringify(empty),
            "synthetic stripe construction ignores inherited exterior names");
        const adjacent = paint([[0, 1]], rooms);
        assert(I.connectSatisfiedFromRegion(adjacent, rooms[0].rules[0], new Set([0]), { [name]: new Set([1]) }),
            "an explicitly owned exterior Set can use a prototype-spelling name");
    }
}

{
    const rooms = nestedRooms([-1, -1, 0], ["parent", "outside", "child"]);
    const state = paint([[2, 2, 1]], rooms);
    const region = new Set([0, 1]);
    for (const subject of [undefined, 99]) {
        assert(!I.connectSatisfiedFromRegion(state, { subject, targets: [], externalTargets: ["missing"], cwl: 0 }, region),
            "an unregistered synthetic subject with an unresolved exterior target is unsatisfied");
    }
    const geometry = I.collectStats(state).regions();
    for (const other of [0, new Set([0, 1]), new Set([1, 2])]) {
        assert(!geometry.pair("connect", region, other, 0) && !geometry.pair("close", region, other, 0)
            && !geometry.pair("far", region, other, 0),
        "overlapping explicit and logical regions cannot satisfy physical relationship verdicts");
    }
    assert(geometry.pair("connect", region, 1, 0) && geometry.pair("connect", region, new Set([2]), 0),
        "disjoint explicit regions retain their actual shared boundary");
    assert(!I.connectSatisfiedFromRegion(state, { subject: 0, targets: [0], externalTargets: [], cwl: 0 }, region),
        "an explicit parent mask cannot use its own internal edges as a door to its logical identity");
}

{
    for (const explicitChildren of [true, false]) {
        const rooms = nestedRooms([-1, -1, -1, 0], ["suite", "hall", "other", "bed"]);
        if (!explicitChildren) delete rooms[0].childIdxs;
        rooms[0].rules = [{ kind: "connect", subject: 0, targets: [1], externalTargets: [],
            cwl: 3, origCwl: 1, required: true }];
        const state = paint([[3, 1, 1], [2, 2, 2]], rooms);
        state.cellW = state.cellH = 1;
        const saved = state.cells.slice();
        assert(I.deliveredRequiredViolationCount(state, [1, 2, 3]) === 0
            && !I.tryTransfer(state, 1, 2) && state.cells.every((owner, i) => owner === saved[i]),
        "parent-only and explicit-child hierarchies protect the same delivered door during transfers");
    }
}

// =============================================================================
// Summary
// =============================================================================
console.log(`\n${"=".repeat(60)}`);
console.log(`RESULTS: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failures.length > 0) {
    console.log("\nFailed assertions:");
    for (const f of failures) {
        console.log(`  - ${f}`);
    }
}
console.log("=".repeat(60));

finishTest();
process.exit(failed > 0 ? 1 : 0);
