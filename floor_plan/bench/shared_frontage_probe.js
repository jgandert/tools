// Read-only depth-three root-wall exchanges, followed by native child solves.
// Usage: bun bench/shared_frontage_probe.js [--dsl file] [seed...]
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { parseDSL } from "../parser.js";
import { optimizeGrid, _internals as I } from "../grid_optimizer.js";
import { buildInterestModel, createStageMetrics, GridGeom } from "./interest_report.js";
import { parseSeedArgs } from "./seed_args.js";

const DEFAULT_DSL_PATHS = ["user.dsl", "user_one_hall.dsl"].map(name => fileURLToPath(new URL(name, import.meta.url)));
const DEFAULT_SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const DIRS = ["north", "south", "east", "west"];
const MAX_DEPTH = 3;

// Native registries put parents before descendants. Root indices remain the
// unchanged prefix when replacing a subtree; local compiled rules use indices.
function rootOwners(rooms) {
    const roots = new Int32Array(rooms.length);
    for (const room of rooms) roots[room.index] = room.parent < 0 ? room.index : roots[room.parent];
    return roots;
}

function copyRegistry(rooms, retained) {
    const remap = new Map(retained.map((old, index) => [old, index]));
    // Authored inside specs are read-only native inputs, not compiled mutable
    // state. Leave their deep scope graph out of the platform clone traversal.
    const copy = structuredClone(retained.map(index => {
        const { inside, ...compiled } = rooms[index];
        return compiled;
    }));
    for (let i = 0; i < copy.length; i++) copy[i].inside = rooms[retained[i]].inside;
    const rules = new Set(), guides = new Set();
    const mapGuide = guide => {
        if (guides.has(guide)) return;
        guides.add(guide);
        guide.targets = new Set([...guide.targets].map(index => remap.get(index)));
    };
    const mapRule = rule => {
        if (rules.has(rule)) return;
        rules.add(rule);
        rule.subject = remap.get(rule.subject);
        if (rule.targets) rule.targets = rule.targets.map(index => remap.get(index));
        if (rule.targetCwls) rule.targetCwls = new Map([...rule.targetCwls].map(([index, width]) => [remap.get(index), width]));
        if (rule.frontageByTarget) rule.frontageByTarget = new Map([...rule.frontageByTarget].map(([index, guide]) => {
            mapGuide(guide);
            return [remap.get(index), guide];
        }));
        if (rule.src) mapRule(rule.src);
    };
    for (const room of copy) {
        room.index = remap.get(room.index);
        if (room.parent >= 0) room.parent = remap.get(room.parent);
        if (room.childIdxs) room.childIdxs = room.childIdxs.filter(index => remap.has(index)).map(index => remap.get(index));
        if (!room.childIdxs?.length) delete room.childIdxs;
        for (const rule of room.rules) mapRule(rule);
        for (const guide of room.frontageGuides ?? []) mapGuide(guide);
    }
    return { rooms: copy, remap };
}

export function projectRootFootprints(state) {
    const rootOf = rootOwners(state.rooms);
    const retained = state.rooms.filter(room => room.parent < 0).map(room => room.index);
    const { rooms } = copyRegistry(state.rooms, retained);
    return { ...state, rooms, cells: Int32Array.from(state.cells, owner => rootOf[owner]) };
}

// Rebuild every exchanged subtree, including a donor's, through the same quota,
// partition and recursive ownership rules as delivery. Unaffected trees retain
// their exact geometry. No orphaned old child is left in the live registry.
export function reconstructRootCandidate(delivered, rootCells, seed) {
    const rootOf = rootOwners(delivered.rooms), changed = new Set();
    for (let i = 0; i < rootCells.length; i++) {
        const before = rootOf[delivered.cells[i]], after = rootCells[i];
        if (before !== after) { changed.add(before); changed.add(after); }
    }
    const retained = delivered.rooms.filter(room => room.parent < 0 || !changed.has(rootOf[room.index])).map(room => room.index);
    const { rooms, remap } = copyRegistry(delivered.rooms, retained);
    const state = { ...delivered, rooms, cells: delivered.cells.slice() };
    for (let i = 0; i < rootCells.length; i++) {
        state.cells[i] = changed.has(rootCells[i]) ? remap.get(rootCells[i]) : remap.get(delivered.cells[i]);
    }
    const warnings = [], warn = I.makeWarningSink(warnings);
    const queue = [...changed].sort((a, b) => a - b).map(index => remap.get(index));
    for (let cursor = 0; cursor < queue.length; cursor++) {
        const index = queue[cursor];
        if (!state.rooms[index].inside) continue;
        const error = I.solveInside(state, index, warnings, seed, warn);
        if (error) return { error, warnings };
        queue.push(...state.rooms[index].childIdxs ?? []);
    }
    const activeIdxs = state.rooms.filter(room => !room.childIdxs?.length).map(room => room.index);
    const mask = new Set(state.cells.keys());
    if (!I.validChildPartition(state, activeIdxs, mask, state.cells)) {
        return { error: "candidate is not a complete connected active-leaf partition", warnings };
    }
    return { state, activeIdxs, warnings };
}

// A required ALL rule supplies separate families; an ANY supplies one choice.
// A genuine local alternative removes the need to reserve exterior frontage.
function frontageFamilies(delivered, parentIdx) {
    const rootIds = new Map(delivered.rooms.filter(room => room.parent < 0).map(room => [room.id, room.index]));
    const families = new Map();
    for (const childIdx of delivered.rooms[parentIdx].childIdxs ?? []) {
        for (const rule of delivered.rooms[childIdx].rules) {
            if (rule.kind !== "connect" || !rule.required || !rule.externalTargets?.length
                || (rule.any && rule.targets.some(target => target !== rule.subject))) continue;
            const targets = [...new Set(rule.externalTargets.map(name => rootIds.get(name)))]
                .filter(index => index !== undefined && index !== parentIdx).sort((a, b) => a - b);
            for (const members of rule.any ? [targets] : targets.map(index => [index])) {
                if (!members.length) continue;
                const key = members.join(",");
                families.set(key, { targets: new Set(members), names: members.map(index => delivered.rooms[index].id) });
            }
        }
    }
    return [...families.values()];
}

export function childQuality(state, childIdxs) {
    const regions = I.collectStats(state).regions();
    let aspect = 0, side = 0, nonRect = 0, deviation = 0, low = Infinity, high = 0;
    for (const index of childIdxs) {
        const room = state.rooms[index], box = regions.bounds(index);
        const ratio = regions.size(index) / room.quota;
        deviation += Math.abs(ratio - 1);
        low = Math.min(low, ratio); high = Math.max(high, ratio);
        const width = (box.x1 - box.x0 + 1) * state.cellW;
        const height = (box.y1 - box.y0 + 1) * state.cellH;
        if (room.ratioMax > 0 && Math.max(width, height) / Math.min(width, height) - room.ratioMax > 1e-6) aspect++;
        if (room.sideMin > 0 && room.sideMin - Math.min(width, height) > 1e-6) side++;
        if (room.rect && !regions.rectangle(index)) nonRect++;
    }
    return { deviation: deviation / childIdxs.length, siblingRatio: high / low, aspect, side, nonRect };
}

function compareChildQuality(a, b) {
    return a.nonRect - b.nonRect || a.aspect - b.aspect || a.side - b.side
        || a.deviation - b.deviation || a.siblingRatio - b.siblingRatio;
}

function* certifiedStates(delivered, parentIdx, families, search) {
    const state = projectRootFootprints(delivered);
    const active = state.rooms.map(room => room.index);
    const rules = state.rooms.flatMap(room => room.rules).filter(rule => rule.required);
    const runs = () => families.map(family => I.straightFrontageRun(state, parentIdx, family.targets));
    search.baselineRuns = runs();
    const queue = [{ cells: state.cells.slice(), depth: 0, moves: [] }];
    const seen = new Set([state.cells.join(",")]);
    const label = delivered.rooms[parentIdx].id.replaceAll("~", "~0").replaceAll("/", "~1");
    for (let cursor = 0; cursor < queue.length; cursor++) {
        const entry = queue[cursor];
        state.cells.set(entry.cells);
        let stats;
        if (entry.depth > 0) {
            const candidateRuns = runs();
            if (candidateRuns.some((run, i) => run > search.baselineRuns[i])
                && I.deliveredRequiredViolationCount(state, active, stats = I.collectStats(state)) === 0) {
                search.certified++;
                yield { cells: entry.cells, runs: candidateRuns, moves: entry.moves };
            }
        }
        if (entry.depth === MAX_DEPTH) continue;
        stats ??= I.collectStats(state);
        // All eight moves start from the same immutable queued observation.
        const satisfaction = new Map();
        for (const dir of DIRS) for (const grow of [true, false]) {
            state.cells.set(entry.cells);
            if (I.trySlide(state, parentIdx, dir, grow, active, undefined, () => true,
                { feasibilityOnly: true, initialStats: stats, initialSatisfaction: satisfaction, rules }) === null) continue;
            const key = state.cells.join(",");
            if (seen.has(key)) continue;
            seen.add(key);
            queue.push({ cells: state.cells.slice(), depth: entry.depth + 1,
                moves: entry.moves.concat(`${label}:${grow ? "grow" : "shrink"}:${dir}`) });
        }
    }
    search.explored = seen.size;
}

function mean(values) {
    if (!values.length) return null;
    let scale = 0, sum = 0;
    for (const value of values) { scale = Math.max(scale, value); sum += value; }
    if (Number.isFinite(sum)) return sum / values.length;
    if (!Number.isFinite(scale)) return scale;
    return values.reduce((sum, value) => sum + value / scale, 0) / values.length * scale;
}

export function probeFrontageResult(result, model) {
    if (result.error) throw new Error(result.error);
    const delivered = result.state, measure = createStageMetrics(model);
    const area = state => mean(measure(new GridGeom(model, state)).area);
    const baselineArea = area(delivered), baselineFull = I.finalPolishQuality(delivered, result.activeIdxs);
    const scopes = [];
    for (const parent of delivered.rooms) {
        if (parent.parent >= 0 || !parent.childIdxs?.length) continue;
        const families = frontageFamilies(delivered, parent.index);
        if (!families.length) continue;
        const baseline = childQuality(delivered, parent.childIdxs);
        const search = { explored: 0, certified: 0, baselineRuns: [] };
        const scope = { parent: parent.id, families: families.map(family => family.names), baseline,
            baselineArea, baselineFull, search, valid: 0, eligible: [], best: null, rejectedPartitions: 0 };
        for (const certificate of certifiedStates(delivered, parent.index, families, search)) {
            const candidate = reconstructRootCandidate(delivered, certificate.cells, result.seed);
            if (candidate.error) { scope.rejectedPartitions++; continue; }
            const { state, activeIdxs } = candidate;
            if (I.deliveredRequiredViolationCount(state, activeIdxs) !== 0) continue;
            scope.valid++;
            const quality = childQuality(state, state.rooms[parent.index].childIdxs);
            if (quality.nonRect > baseline.nonRect || quality.aspect > baseline.aspect || quality.side > baseline.side) continue;
            if (quality.deviation >= baseline.deviation - 1e-9 && quality.siblingRatio >= baseline.siblingRatio - 1e-9) continue;
            const option = { moves: certificate.moves, runs: certificate.runs, quality,
                area: area(state), full: I.finalPolishQuality(state, activeIdxs), warnings: candidate.warnings };
            scope.eligible.push(option);
            if (!scope.best || compareChildQuality(quality, scope.best.quality) < 0) scope.best = { ...option, state, activeIdxs };
        }
        scopes.push(scope);
    }
    return { scopes, baselineArea, baselineFull };
}

const fmt = value => value === null ? "n/a" : value !== 0 && Math.abs(value) < 0.001 ? value.toExponential(6) : value.toFixed(3);
const bloat = (full, field) => full.hallwayCount ? full[field] : null;

export function runFrontageProbe(argv = process.argv.slice(2), log = console.log) {
    let selected;
    const seedArgs = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] !== "--dsl") { seedArgs.push(argv[i]); continue; }
        if (selected !== undefined || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("Expected one --dsl <file> selector");
        selected = argv[++i];
    }
    const seeds = parseSeedArgs(seedArgs, DEFAULT_SEEDS);
    for (const dslPath of selected === undefined ? DEFAULT_DSL_PATHS : [selected]) {
        const parsed = parseDSL(readFileSync(dslPath, "utf8"));
        const model = buildInterestModel(parsed);
        const runs = [];
        log(`\n=== ${dslPath} ===`);
        for (const [ordinal, seed] of seeds.entries()) {
            const result = optimizeGrid(parsed, { seed });
            if (result.error) throw new Error(`${dslPath} seed ${seed}: ${result.error}`);
            log(`run ${ordinal + 1}, requested ${seed}, delivered ${result.seed}, attempt ${result.attempt}, baseline unsatisfied ${result.unsatisfied.length}`);
            for (const warning of new Set([...(parsed.warnings ?? []), ...result.warnings])) log(`  warning: ${warning}`);
            const run = probeFrontageResult(result, model);
            if (!run.scopes.length) log("  no root scope with a mandatory child exterior connection; experiment inapplicable");
            for (const scope of run.scopes) {
                const best = scope.best;
                const families = scope.families.map((names, i) => `${names.join(" OR ")}: ${fmt(scope.search.baselineRuns[i])} -> ${best ? fmt(best.runs[i]) : "none"}`).join("; ");
                log(`  scope ${JSON.stringify(scope.parent)}, frontage cm [${families}], explored ${scope.search.explored}, certified ${scope.search.certified}, native hard-valid ${scope.valid}, quality-eligible ${scope.eligible.length}, partition failures ${scope.rejectedPartitions}`);
                log(`    observed area-share deviation ${fmt(scope.baselineArea)} -> ${best ? fmt(best.area) : "none"}; child quota deviation ${fmt(scope.baseline.deviation)} -> ${best ? fmt(best.quality.deviation) : "none"}; quota-normalized sibling ratio ${fmt(scope.baseline.siblingRatio)} -> ${best ? fmt(best.quality.siblingRatio) : "none"}; moves ${best ? best.moves.join(" + ") : "none"}`);
                log(`    full shape side/aspect/nonrect ${scope.baselineFull.sideViolations}/${scope.baselineFull.aspectViolations}/${scope.baselineFull.nonRect} -> ${best ? `${best.full.sideViolations}/${best.full.aspectViolations}/${best.full.nonRect}` : "none"}; hallway bloat mean/worst ${fmt(bloat(scope.baselineFull, "hallwayBloat"))}/${fmt(bloat(scope.baselineFull, "hallwayBloatWorst"))} -> ${best ? `${fmt(bloat(best.full, "hallwayBloat"))}/${fmt(bloat(best.full, "hallwayBloatWorst"))}` : "none"}`);
                if (seeds.length === 1) for (const candidate of scope.eligible) {
                    log(`    option area-share ${fmt(candidate.area)}, hallway bloat ${fmt(bloat(candidate.full, "hallwayBloat"))}/${fmt(bloat(candidate.full, "hallwayBloatWorst"))}, child ${fmt(candidate.quality.deviation)}/${fmt(candidate.quality.siblingRatio)}, native full shape side/aspect/nonrect ${candidate.full.sideViolations}/${candidate.full.aspectViolations}/${candidate.full.nonRect}: ${candidate.moves.join(" + ")}`);
                }
                for (const warning of best?.warnings ?? []) log(`    candidate warning: ${warning}`);
            }
            // No ownership grids or completed BFS queues enter cohort storage.
            runs.push({ scopes: run.scopes.map(scope => ({ parent: scope.parent,
                baseline: scope.baseline, candidate: scope.best?.quality ?? scope.baseline,
                baselineArea: scope.baselineArea, candidateArea: scope.best?.area ?? scope.baselineArea,
                baselineFull: scope.baselineFull, candidateFull: scope.best?.full ?? scope.baselineFull })),
                valid: run.scopes.filter(scope => scope.valid).length, eligible: run.scopes.filter(scope => scope.best).length });
        }
        const scopes = runs.reduce((sum, run) => sum + run.scopes.length, 0);
        log(`native hard-valid availability: ${runs.filter(run => run.valid).length}/${runs.length} requested runs, ${runs.reduce((sum, run) => sum + run.valid, 0)}/${scopes} applicable scopes`);
        log(`quality-eligible: ${runs.filter(run => run.eligible).length}/${runs.length} requested runs, ${runs.reduce((sum, run) => sum + run.eligible, 0)}/${scopes} applicable scopes`);
        const cohorts = new Map();
        for (const run of runs) for (const scope of run.scopes) {
            if (!cohorts.has(scope.parent)) cohorts.set(scope.parent, []);
            cohorts.get(scope.parent).push(scope);
        }
        for (const [parent, rows] of cohorts) {
            const average = (which, field) => mean(rows.map(row => row[which][field]));
            const averageBloat = which => mean(rows.filter(row => row[which].hallwayCount).map(row => row[which].hallwayBloat));
            const total = (which, field) => rows.reduce((sum, row) => sum + row[which][field], 0);
            log(`scope ${JSON.stringify(parent)} cohort (${rows.length} observations, baseline fallback when no eligible proposal): child quota deviation ${fmt(average("baseline", "deviation"))} -> ${fmt(average("candidate", "deviation"))}, quota-normalized sibling ratio ${fmt(average("baseline", "siblingRatio"))} -> ${fmt(average("candidate", "siblingRatio"))}, aspect ${total("baseline", "aspect")} -> ${total("candidate", "aspect")}, side ${total("baseline", "side")} -> ${total("candidate", "side")}, nonrect ${total("baseline", "nonRect")} -> ${total("candidate", "nonRect")}`);
            log(`  area-share deviation ${fmt(mean(rows.map(row => row.baselineArea).filter(value => value !== null)))} -> ${fmt(mean(rows.map(row => row.candidateArea).filter(value => value !== null)))}, hallway bloat mean ${fmt(averageBloat("baselineFull"))} -> ${fmt(averageBloat("candidateFull"))}; full side/aspect/nonrect ${total("baselineFull", "sideViolations")}/${total("baselineFull", "aspectViolations")}/${total("baselineFull", "nonRect")} -> ${total("candidateFull", "sideViolations")}/${total("candidateFull", "aspectViolations")}/${total("candidateFull", "nonRect")}`);
        }
        log("Scope proposals are independent; evidence is bounded root-wall exchange plus native reconstruction, not an exhaustive feasibility result.");
    }
}

if (import.meta.main) runFrontageProbe();
