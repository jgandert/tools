// Delivered-grid tail diagnostics. Usage: bun bench/tail_audit.js [--dsl file] [seed...]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDSL } from "../parser.js";
import { _internals as I } from "../grid_optimizer.js";
import { buildInterestModel, computeMetrics } from "./interest_report.js";
import { parseSeedArgs } from "./seed_args.js";
import { traceStageRun } from "./stage_quality.js";

const oneHall = fileURLToPath(new URL("./user_one_hall.dsl", import.meta.url));
const fixtures = [oneHall, fileURLToPath(new URL("./user.dsl", import.meta.url))];
const historicalFixture = "1b349bbaf541d55654af0beabd241cfe5e1b3e3b3c1ca17fd2e9f70d9be681a2";
const defaultSeeds = Array.from({ length: 20 }, (_, i) => i + 1);

export function tailArguments(args) {
    const tokens = [];
    let selected;
    for (let i = 0; i < args.length; i++) {
        if (args[i] !== "--dsl") { tokens.push(args[i]); continue; }
        if (selected !== undefined) throw new Error("provide at most one --dsl option");
        if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error("--dsl requires a file path");
        selected = args[++i];
    }
    const seeds = parseSeedArgs(tokens, defaultSeeds);
    if (seeds.length < 2) throw new Error("tail audit needs at least two seeds");
    return { paths: selected === undefined ? fixtures : [selected], seeds, labels: tokens.length ? tokens : seeds.map(String) };
}

// Snapshot the measured scalars now: GridGeom describes the currently painted
// board. Only the final observation needs a board and native active owner list.
export function measureTailStage(model, geom, final) {
    const metrics = computeMetrics(model, geom, {});
    const misses = new Set();
    const areas = new Map();
    for (const room of model.areaRooms) {
        const index = geom.indices.get(room);
        const size = geom.regions.size(index);
        if (size) areas.set(room.path, size);
    }
    for (const row of metrics.area.rooms) if (row.dev > 0.25) misses.add(`area:${row.room}`);
    for (const row of metrics.area.hallways) if (row.bloat > 1.5) misses.add(`bloat:${row.room}`);
    for (const row of metrics.aspect) if (row.violated) misses.add(`aspect:${row.room}`);
    for (const row of metrics.sideMin) if (row.violated) misses.add(`side_min:${row.room}`);
    const observation = { misses, areas, cellW: geom.state.cellW, cellH: geom.state.cellH };
    if (!final) return observation;
    const paths = new Map(), activeIdxs = [];
    for (const [room, index] of geom.indices) {
        if (room.inside) continue;
        activeIdxs.push(index);
        paths.set(index, room.path);
    }
    return { ...observation, metrics, state: geom.state, activeIdxs, paths };
}

export function finalMissOrigins(stages) {
    const origins = new Map();
    let previous;
    for (const [name, stage] of stages) {
        const cohortChanged = previous && (previous.areas.size !== stage.areas.size
            || [...stage.areas.keys()].some(path => !previous.areas.has(path)));
        for (const key of stage.misses) {
            if (previous?.misses.has(key)) continue;
            const path = key.slice(5);
            const unchanged = key.startsWith("area:") && cohortChanged
                && stage.cellW === previous.cellW && stage.cellH === previous.cellH
                && stage.areas.get(path) === previous.areas.get(path);
            origins.set(key, unchanged ? `${name} (room area unchanged, measured cohort changed)` : name);
        }
        previous = stage;
    }
    return [...previous.misses].map(key => `${key}@${origins.get(key)}`);
}

function shapeFlags(state, roomIdx, box) {
    const room = state.rooms[roomIdx];
    const width = (box.x1 - box.x0 + 1) * state.cellW;
    const height = (box.y1 - box.y0 + 1) * state.cellH;
    const short = Math.min(width, height);
    return {
        side: room.sideMin > 0 && room.sideMin - short > 1e-6,
        aspect: room.ratioMax > 0 && Math.max(width, height) / short - room.ratioMax > 1e-6,
    };
}

function shapeImproves(candidate, current) {
    return candidate.sideViolations < current.sideViolations || candidate.aspectViolations < current.aspectViolations;
}

function candidateFixes(context, board, quality) {
    const { activeIdxs, current, baselineVerdicts, flags } = context;
    const stats = I.collectStats(board);
    if (baselineVerdicts) {
        // Both views have the same room/rule registry and active indices. The
        // stable row positions also distinguish repeated, identically named rules.
        const next = I.deliveredRequirements(board, activeIdxs, stats, true);
        if (baselineVerdicts.ruleRows.some((row, i) => row.ok && !next.ruleRows[i].ok)
            || baselineVerdicts.shapeRows.some((row, i) => row.ok && !next.shapeRows[i].ok)) return null;
        quality.requiredViolations = next.failedRules + next.failedShapes;
    } else quality.requiredViolations = I.deliveredRequiredViolationCount(board, activeIdxs, stats);
    if (I.compareFinalPolishQuality(quality, current) >= 0) return null;
    const fixes = new Set();
    for (const i of activeIdxs) {
        const before = flags.get(i);
        if (!before.aspect && !before.side) continue;
        const after = shapeFlags(board, i, stats.bbox[i]);
        if (before.aspect && !after.aspect) fixes.add(`aspect:${i}`);
        if (before.side && !after.side) fixes.add(`side_min:${i}`);
    }
    return fixes;
}

function stripReachability(context) {
    const { state, activeIdxs, groups, current } = context;
    let single = 0;
    const singleFixes = new Set();
    if (!current.sideViolations && !current.aspectViolations) return { single, singleFixes, compound: null };
    const scratch = { ...state, cells: state.cells.slice() };
    const singles = I.finalPolishSlideCandidates(scratch, activeIdxs, groups, undefined, state.cells);
    for (const candidate of singles) {
        if (!shapeImproves(candidate.quality, current)) continue;
        const fixes = candidateFixes(context, { ...state, cells: candidate.cells }, candidate.quality);
        if (!fixes) continue;
        single++;
        for (const key of fixes) singleFixes.add(key);
    }
    // Neutral first steps can be essential. Recheck the native helper’s chosen
    // two-step witness against individual baseline obligations as well.
    const best = I.bestCompoundFinalPolishCandidate(scratch, activeIdxs, groups, undefined, current, state.cells, singles);
    const compound = best && shapeImproves(best.quality, current)
        ? candidateFixes(context, { ...state, cells: best.cells }, best.quality) : null;
    return { single, singleFixes, compound };
}

function rectangularUnion(stats, members) {
    let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1, population = 0;
    for (const room of members) {
        if (!stats.sizes[room]) return null;
        const box = stats.bbox[room];
        x0 = Math.min(x0, box.x0); x1 = Math.max(x1, box.x1);
        y0 = Math.min(y0, box.y0); y1 = Math.max(y1, box.y1);
        population += stats.sizes[room];
    }
    // Disjoint, occupied members exactly fill this rectangle. Consequently
    // their room-adjacency graph is connected without a second board scan.
    return population === (x1 - x0 + 1) * (y1 - y0 + 1) ? { x0, x1, y0, y1 } : null;
}

function* combinations(items, size, start = 0, prefix = []) {
    if (prefix.length === size) { yield prefix.slice(); return; }
    for (let index = start; index <= items.length - (size - prefix.length); index++) {
        prefix.push(items[index]);
        yield* combinations(items, size, index + 1, prefix);
        prefix.pop();
    }
}

function permutations(items) {
    if (items.length < 2) return [items];
    const out = [];
    for (let index = 0; index < items.length; index++) {
        const rest = items.slice(0, index).concat(items.slice(index + 1));
        for (const tail of permutations(rest)) out.push([items[index], ...tail]);
    }
    return out;
}

function cutCandidates(low, high, share) {
    const span = high - low + 1;
    if (span <= 10) return Array.from({ length: span - 1 }, (_, index) => low + index);
    const ideal = low + span * share - 1;
    return [...new Set([Math.floor(ideal) - 1, Math.floor(ideal), Math.ceil(ideal), Math.ceil(ideal) + 1])]
        .filter(cut => cut >= low && cut < high);
}

function* guillotineAssignments(extent, order, quotas) {
    if (order.length === 1) {
        yield { regions: [{ ...extent, room: order[0] }] };
        return;
    }
    for (let count = 1; count < order.length; count++) {
        for (const axis of ["x", "y"]) {
            const low = axis === "x" ? extent.x0 : extent.y0;
            const high = axis === "x" ? extent.x1 : extent.y1;
            const leftQuota = order.slice(0, count).reduce((sum, room) => sum + quotas.get(room), 0);
            const totalQuota = order.reduce((sum, room) => sum + quotas.get(room), 0);
            for (const cut of cutCandidates(low, high, leftQuota / totalQuota)) {
                const first = axis === "x" ? { ...extent, x1: cut } : { ...extent, y1: cut };
                const second = axis === "x" ? { ...extent, x0: cut + 1 } : {
                    ...extent,
                    y0: cut + 1,
                };
                for (const left of guillotineAssignments(first, order.slice(0, count), quotas)) {
                    for (const right of guillotineAssignments(second, order.slice(count), quotas)) {
                        yield { regions: left.regions.concat(right.regions) };
                    }
                }
            }
        }
    }
}

function paintAssignment(state, assignment) {
    for (const region of assignment.regions) {
        for (let y = region.y0; y <= region.y1; y++) {
            for (let x = region.x0; x <= region.x1; x++) state.cells[y * state.W + x] = region.room;
        }
    }
}

function macroReachability(context) {
    const { state, stats, activeIdxs, current, flags, groups } = context;
    const scratch = { ...state, cells: state.cells.slice() };
    const quotas = new Map(activeIdxs.map(i => [i, state.rooms[i].quota]));
    let clusters = 0, examined = 0;
    for (const group of groups) {
        for (let size = 2; size <= Math.min(4, group.length); size++) {
            for (const members of combinations(group, size)) {
                const extent = rectangularUnion(stats, members);
                if (!extent) continue;
                clusters++;
                const oldSides = members.reduce((sum, i) => sum + Number(flags.get(i).side), 0);
                const oldAspects = members.reduce((sum, i) => sum + Number(flags.get(i).aspect), 0);
                scratch.cells.set(state.cells);
                for (const order of permutations(members)) {
                    for (const assignment of guillotineAssignments(extent, order, quotas)) {
                        examined++;
                        if (!oldSides && !oldAspects) continue;
                        let sides = 0, aspects = 0;
                        for (const region of assignment.regions) {
                            const shape = shapeFlags(state, region.room, region);
                            sides += Number(shape.side);
                            aspects += Number(shape.aspect);
                        }
                        if (sides >= oldSides && aspects >= oldAspects) continue;
                        // Every surviving assignment overwrites its entire cluster.
                        paintAssignment(scratch, assignment);
                        const quality = I.finalPolishQuality(scratch, activeIdxs, false);
                        if (!shapeImproves(quality, current)) continue;
                        const fixes = candidateFixes(context, scratch, quality);
                        if (fixes) return { clusters, examined, viable: { members, quality, fixes } };
                    }
                }
            }
        }
    }
    return { clusters, examined, viable: null };
}

export function probeTailBoard(state, activeIdxs) {
    const stats = I.collectStats(state);
    const current = I.finalPolishQuality(state, activeIdxs);
    const context = {
        state, activeIdxs, stats, current, groups: I.finalPolishGroups(state, activeIdxs),
        flags: new Map(activeIdxs.map(i => [i, shapeFlags(state, i, stats.bbox[i])])),
        baselineVerdicts: current.requiredViolations ? I.deliveredRequirements(state, activeIdxs, stats, true) : null,
    };
    return { ...stripReachability(context), macro: macroReachability(context) };
}

function shapeEvidence(final, reach) {
    const byPath = new Map([...final.paths].map(([index, path]) => [path, index]));
    const rows = [];
    for (const [kind, measures] of [["aspect", final.metrics.aspect], ["side_min", final.metrics.sideMin]]) {
        for (const row of measures) {
            if (!row.violated) continue;
            const key = `${kind}:${byPath.get(row.room)}`, witnesses = [];
            if (reach.singleFixes.has(key)) witnesses.push("single strip");
            if (reach.compound?.has(key)) witnesses.push("returned two-strip witness");
            if (reach.macro.viable?.fixes.has(key)) witnesses.push("first macro witness");
            rows.push(`${kind}:${row.room} (${witnesses.length ? `resolved by ${witnesses.join(", ")}` : "unresolved by observed witnesses"})`);
        }
    }
    return rows;
}

function addSample(acc, value) {
    const next = acc.sum + value;
    if (acc.scaled) acc.sum += value / Number.MAX_VALUE;
    else if (!Number.isFinite(next) && Number.isFinite(acc.sum) && Number.isFinite(value)) {
        acc.sum = acc.sum / Number.MAX_VALUE + value / Number.MAX_VALUE;
        acc.scaled = true;
    } else acc.sum = next;
    acc.count++;
    if (acc.worst === null || value > acc.worst) acc.worst = value;
}

function samplePair(sample, suffix = "") {
    if (!sample.count) return "n/a";
    const mean = (sample.sum / sample.count) * (sample.scaled ? Number.MAX_VALUE : 1);
    return `${mean.toFixed(2)}${suffix}/${sample.worst.toFixed(2)}${suffix}`;
}

export class TailCohort {
    constructor() {
        const samples = () => ({ count: 0, sum: 0, scaled: false, worst: null });
        this.area = samples();
        this.bloat = samples();
        this.runs = 0;
        this.aspect = 0; this.aspectTotal = 0;
        this.side = 0; this.sideTotal = 0;
    }

    add(metrics) {
        this.runs++;
        for (const r of metrics.area.rooms) addSample(this.area, r.dev);
        for (const r of metrics.area.hallways) addSample(this.bloat, r.bloat);
        for (const r of metrics.aspect) { this.aspectTotal++; if (r.violated) this.aspect++; }
        for (const r of metrics.sideMin) { this.sideTotal++; if (r.violated) this.side++; }
    }

    format() {
        return `area mean/worst ${samplePair(this.area)}, bloat mean/worst ${samplePair(this.bloat, "x")}, aspect ${this.aspect}/${this.aspectTotal}, side_min ${this.side}/${this.sideTotal}`;
    }
}

export function historicalTailPopulation(path, text, seeds) {
    return resolve(path) === oneHall && seeds.length === 20 && new Set(seeds).size === 20
        && seeds.every(seed => Number.isInteger(seed) && seed >= 1 && seed <= 20)
        && createHash("sha256").update(text).digest("hex") === historicalFixture;
}

export function runTailAudit(args, { writeLine = console.log } = {}) {
    const { paths, seeds, labels } = tailArguments(args);
    const split = Math.ceil(seeds.length / 2);
    for (const path of paths) {
        const source = readFileSync(path, "utf8");
        const parsed = parseDSL(source), model = buildInterestModel(parsed);
        const measure = (geom, final) => measureTailStage(model, geom, final);
        const cohorts = [new TailCohort(), new TailCohort()];
        let single = 0, compound = 0, neither = 0, macro = 0;
        writeLine(`\n=== ${path} ===`);
        for (const [index, seed] of seeds.entries()) {
            const label = labels[index];
            let trace;
            try { trace = traceStageRun(parsed, model, seed, {}, measure); }
            catch (error) { throw new Error(`${path}, run ${index + 1}, requested ${label}: ${error.message}`); }
            const final = trace.stages.get("final");
            const reach = probeTailBoard(final.state, final.activeIdxs);
            const winner = Object.is(seed, trace.deliveredSeed) ? label : String(BigInt(trace.deliveredSeed));
            const identity = `run ${index + 1}, requested ${label}, delivered ${winner}, attempt ${trace.attempt}, unsatisfied ${trace.unsatisfied}`;
            writeLine(`${identity}: final misses ${finalMissOrigins(trace.stages).join(", ") || "none"}`);
            writeLine(`  shape evidence ${shapeEvidence(final, reach).join(", ") || "none"}`);
            const conflicts = final.metrics.advisoryGeometry.intrinsic.map(row => row.path);
            writeLine(`  exact requested area conflicts with minimum side for a rectangle: ${conflicts.join(", ") || "none"}`);
            const witness = reach.macro.viable?.members.map(i => final.paths.get(i)).join("+");
            writeLine(`  single-strip witnesses ${reach.single}, returned two-strip witness ${reach.compound ? "yes" : "none"}, macro clusters visited ${reach.macro.clusters}, first macro witness ${witness || "none"}, raw assignments examined ${reach.macro.examined}`);
            cohorts[index < split ? 0 : 1].add(final.metrics);
            if (reach.single) single++;
            if (reach.compound) compound++;
            if (!reach.single && !reach.compound) neither++;
            if (reach.macro.viable) macro++;
        }
        for (const [i, c] of cohorts.entries()) {
            writeLine(`${i ? "Second" : "First"} ${c.runs} requested runs: ${c.format()}`);
        }
        writeLine(`Reachability across requested runs: single strip ${single}/${seeds.length}, returned two-strip witness ${compound}/${seeds.length}, neither observed ${neither}/${seeds.length}`);
        writeLine(`Bounded macro witnesses ${macro}/${seeds.length} across requested runs.`);
        if (historicalTailPopulation(path, source, seeds)) {
            writeLine(`Task R one-hall 8-of-20 gate ${macro >= 8 ? "passes" : "falls below threshold"} for the enumerated cluster and cut policy.`);
        } else writeLine("Diagnostic population. The historical Task R gate applies to the maintained one-hall fixture and its distinct seeds 1–20.");
    }
}

if (import.meta.main) {
    try { runTailAudit(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
