// Per-stage quality of the stream delivered by the public grid optimizer.
// Usage: bun bench/stage_quality.js [--dsl <file>] [--thorough] [seed...]
import { readFileSync } from "node:fs";
import { parseDSL } from "../parser.js";
import { optimizeGrid } from "../grid_optimizer.js";
import { bindGridRooms, buildInterestModel, createStageMetrics, GridGeom } from "./interest_report.js";
import { parseSeedArgs } from "./seed_args.js";

const earlyStages = ["growth", "repair", "rectify"];
const countFields = ["aspectViol", "aspectTotal", "sideViol", "sideTotal", "enclosedSat", "enclosedTotal", "farSat", "farTotal"];
const fmt = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : "n/a";

function captureStream(parsed, model, seed, settings, measure, solve) {
    const candidates = new Map(), stages = new Map();
    const result = solve(parsed, { ...settings, seed, stageHook(stage, attempt, state, _active, parentIndex) {
        if (earlyStages.includes(stage)) {
            if (!candidates.has(attempt)) candidates.set(attempt, new Map());
            candidates.get(attempt).set(stage, state.cells.slice());
            return;
        }
        if (stage === "coarse-best") {
            // Width, height, physical scale, and room quotas are still those of
            // this winning coarse attempt. Subdivision mutates them afterwards.
            const winning = candidates.get(attempt);
            for (const early of earlyStages) {
                const cells = winning?.get(early);
                if (!cells) throw new Error(`missing ${early} snapshot for coarse attempt ${attempt}`);
                stages.set(early, measure(new GridGeom(model, { ...state, cells }), false));
            }
            candidates.clear();
        }
        if (parentIndex !== undefined) {
            const parent = bindGridRooms(model, state.rooms)[parentIndex];
            if (!parent) throw new Error(`unknown subdivision parent ${parentIndex}`);
            stage = `inside-${parent.path}`;
        }
        stages.set(stage, measure(new GridGeom(model, state), stage === "final"));
    } });
    return { result, stages };
}

export function traceStageRun(parsed, model, seed, settings, measure, solve = optimizeGrid) {
    // Production computes each stream as the requested seed plus its offset,
    // including offset zero. This converts a requested -0 to stream +0.
    const initialStream = seed + 0;
    let deliveredSeed = initialStream;
    let trace = captureStream(parsed, model, initialStream, settings, measure, solve);
    if (trace.result.error || trace.result.unsatisfied.length) {
        // A hook intentionally disables retries. Let production select among
        // its streams; a failed initial stream may still be the best delivery.
        const winner = solve(parsed, { ...settings, seed });
        if (winner.error) throw new Error(winner.error);
        deliveredSeed = winner.seed;
        if (deliveredSeed !== initialStream) trace = captureStream(parsed, model, deliveredSeed, settings, measure, solve);
        if (trace.result.error || trace.result.attempt !== winner.attempt || trace.result.ascii !== winner.ascii) {
            throw new Error(`stage replay disagrees with delivered seed ${BigInt(deliveredSeed)}, attempt ${winner.attempt}`);
        }
    }
    if (!trace.stages.has("final")) throw new Error("delivered grid has no final stage observation");
    return { requestedSeed: seed, deliveredSeed, attempt: trace.result.attempt,
        unsatisfied: trace.result.unsatisfied.length, stages: trace.stages };
}

function addSamples(summary, values) {
    for (const value of values) {
        // Ordinary sums retain observation order. These nonnegative metrics
        // can have a representable mean even when their sum exceeds MAX_VALUE.
        if (!summary.scaled && !Number.isFinite(summary.sum + value)) {
            summary.sum /= Number.MAX_VALUE;
            summary.scaled = true;
        }
        summary.sum += summary.scaled ? value / Number.MAX_VALUE : value;
        summary.count++;
        if (summary.worst === null || value > summary.worst) summary.worst = value;
    }
}

export function summarizeStages(runs) {
    const totals = new Map();
    for (const run of runs) {
        if (!run.stages) continue;
        for (const [stage, row] of run.stages) {
            let total = totals.get(stage);
            if (!total) {
                const samples = () => ({ sum: 0, count: 0, worst: null, scaled: false });
                total = { runs: 0, area: samples(), bloat: samples() };
                for (const key of countFields) total[key] = 0;
                totals.set(stage, total);
            }
            total.runs++;
            addSamples(total.area, row.area);
            addSamples(total.bloat, row.bloat);
            for (const key of countFields) total[key] += row[key];
        }
    }
    const stages = [...totals.keys()];
    const first = [...earlyStages, "coarse-best"];
    const last = ["final-polish", "final"];
    const refinements = stages.filter(s => s.startsWith("refine-")).sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
    const other = stages.filter(s => !first.includes(s) && !s.startsWith("refine-") && !last.includes(s));
    const order = [...first.filter(s => totals.has(s)), ...refinements, ...other, ...last.filter(s => totals.has(s))];
    for (const row of totals.values()) {
        for (const samples of [row.area, row.bloat]) {
            samples.mean = samples.count ? (samples.sum / samples.count) * (samples.scaled ? Number.MAX_VALUE : 1) : null;
        }
    }
    return { totals, order };
}

function printAdvisory(runs, writeLine) {
    const complete = runs.filter(run => run.stages);
    if (!complete.length) return;
    writeLine("\nAdvisory geometry infeasibility and final delivery limitations:");
    const intrinsic = complete[0].stages.get("final").advisoryGeometry.intrinsic;
    if (!intrinsic.length) writeLine("  Intrinsic DSL exact-area conflicts: none detected.");
    for (const item of intrinsic) {
        writeLine(`  Intrinsic DSL exact-area conflict: ${item.path}; area ${fmt(item.area, 0)}cm², side_min ${fmt(item.sideMin, 1)}cm, ratio_max ${item.ratioMax ? fmt(item.ratioMax) : "none"}; `
            + `minimum area ${fmt(item.minimumArea, 0)}cm², short by ${fmt(item.areaShortfall, 0)}cm² (${fmt(item.squareSideShortfall, 1)}cm per square side). Blocker: ${item.reason}.`);
    }
    const byPath = new Map();
    for (const run of complete) {
        for (const item of run.stages.get("final").advisoryGeometry.delivered) {
            let group = byPath.get(item.path);
            if (!group) {
                group = { count: 0, worst: item, run };
                byPath.set(item.path, group);
            }
            group.count++;
            if (item.shortfall > group.worst.shortfall) { group.worst = item; group.run = run; }
        }
    }
    if (!byPath.size) writeLine("  Final delivered-layout side_min limitations: none.");
    for (const [path, { count, worst, run }] of byPath) {
        const blocker = worst.kind === "delivered-containing-geometry"
            ? `delivered parent ${worst.parent} min side ${fmt(worst.parentMinSide, 1)}cm is below request` : worst.reason;
        const area = worst.area === undefined ? "unspecified" : `${fmt(worst.area, 0)}cm²`;
        writeLine(`  Final delivered limitation: ${path} misses side_min in ${count}/${complete.length} runs; request area ${area}, side_min ${fmt(worst.sideMin, 1)}cm, ratio_max ${worst.ratioMax ? fmt(worst.ratioMax) : "none"}; `
            + `worst min side ${fmt(worst.minSide, 1)}cm, short by ${fmt(worst.shortfall, 1)}cm (run ${run.ordinal}, requested ${run.label}, delivered ${run.deliveredLabel}, attempt ${run.attempt}). Blocker: ${blocker}.`);
    }
}

export function runStageQuality(args, {
    readDsl = path => readFileSync(path, "utf8"), solve = optimizeGrid, writeLine = console.log, writeError = console.error,
} = {}) {
    /** @type {string | URL} */
    let dslPath = new URL("./user.dsl", import.meta.url);
    const tokens = [], settings = {};
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--thorough") settings.lookahead = 999;
        else if (args[i] === "--dsl") {
            if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error("--dsl requires a file path");
            dslPath = args[++i];
        } else tokens.push(args[i]);
    }
    const seeds = parseSeedArgs(tokens, Array.from({ length: 10 }, (_, i) => i + 1));
    const parsed = parseDSL(readDsl(dslPath)), model = buildInterestModel(parsed), measure = createStageMetrics(model);
    const runs = [];
    writeLine(`DSL: ${dslPath}`);
    for (const [index, seed] of seeds.entries()) {
        const ordinal = index + 1, label = tokens[index] ?? String(seed);
        try {
            const run = traceStageRun(parsed, model, seed, settings, measure, solve);
            const deliveredLabel = Object.is(run.deliveredSeed, seed) ? label : String(BigInt(run.deliveredSeed));
            runs.push({ ...run, ordinal, label, deliveredLabel });
            writeLine(`Run ${ordinal}: requested ${label}, delivered ${deliveredLabel}, attempt ${run.attempt}, unsatisfied ${run.unsatisfied}`);
        } catch (e) {
            const error = e instanceof Error ? e.message : String(e);
            runs.push({ ordinal, label, requestedSeed: seed, error });
            writeError(`Run ${ordinal}: requested ${label}, ERROR ${error}`);
        }
    }
    const summary = summarizeStages(runs);
    writeLine("stage          runs  area mean/worst  bloat mean/worst  aspect       side_min     enclosed     far");
    for (const stage of summary.order) {
        const r = summary.totals.get(stage);
        writeLine([
            stage.padEnd(14), `${r.runs}/${runs.length}`.padEnd(5),
            `${fmt(r.area.mean)}/${fmt(r.area.worst)}`.padEnd(15), `${fmt(r.bloat.mean)}/${fmt(r.bloat.worst)}`.padEnd(17),
            `${r.aspectViol}/${r.aspectTotal}`.padEnd(12), `${r.sideViol}/${r.sideTotal}`.padEnd(12),
            `${r.enclosedSat}/${r.enclosedTotal}`.padEnd(12), `${r.farSat}/${r.farTotal}`,
        ].join(" "));
    }
    printAdvisory(runs, writeLine);
    return { ok: runs.every(run => !!run.stages), runs, summary };
}

if (import.meta.main) {
    try { process.exitCode = runStageQuality(process.argv.slice(2)).ok ? 0 : 1; }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
