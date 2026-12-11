// Aggregate delivered grid constraints, quota deviation, rectangularity and runtime.
// Usage: bun bench/grid_seeds.js [seed...] (default seeds 1..20)
import { parseDSL } from "../parser.js";
import { optimizeGrid, _internals } from "../grid_optimizer.js";
import { readFileSync } from "node:fs";
import { parseSeedArgs } from "./seed_args.js";

export function runGridSeeds(args = [], {
    readDsl = () => readFileSync(new URL("./user.dsl", import.meta.url), "utf8"),
    solve = optimizeGrid,
    writeLine = console.log,
    now = () => performance.now(),
} = {}) {
    const seeds = parseSeedArgs(args, Array.from({ length: 20 }, (_, i) => i + 1));
    const parsed = parseDSL(readDsl());
    if (parsed.errors.length) throw new Error("DSL errors:\n  " + parsed.errors.join("\n  "));

    let reqSat = 0, reqTotal = 0, quotaSum = 0, quotaWorst = 0, quotaCount = 0;
    let nonRect = 0, rectTotal = 0, timeSum = 0;
    const failures = [];
    for (const [run, seed] of seeds.entries()) {
        const label = args.length ? args[run] : String(seed);
        const t0 = now();
        let result;
        try {
            result = solve(parsed, { seed });
        } catch (error) {
            failures.push(`seed ${label}: ${error instanceof Error ? error.message : String(error)}`);
            continue;
        } finally {
            timeSum += now() - t0;
        }
        if (result.error) {
            failures.push(`seed ${label}: ${result.error}`);
            continue;
        }

        const { state, activeIdxs } = result;
        const stats = _internals.collectStats(state);
        const verdicts = _internals.deliveredRequirements(state, activeIdxs, stats, true);
        reqTotal += verdicts.ruleRows.length + verdicts.shapeRows.length;
        reqSat += verdicts.ruleRows.length + verdicts.shapeRows.length - verdicts.failedRules - verdicts.failedShapes;
        for (const row of [...verdicts.ruleRows, ...verdicts.shapeRows]) {
            if (!row.ok) failures.push(`seed ${label}: unsat ${row.text}`);
        }
        for (const r of activeIdxs) {
            const room = state.rooms[r];
            const deviation = Math.abs(stats.sizes[r] - room.quota) / room.quota;
            quotaSum += deviation;
            quotaCount++;
            if (deviation > quotaWorst) quotaWorst = deviation;
            if (!room.rect) continue;
            rectTotal++;
            if (!_internals.isRectangleInStats(stats, r)) {
                nonRect++;
                const bounds = stats.bbox[r];
                const area = stats.sizes[r] ? (bounds.x1 - bounds.x0 + 1) * (bounds.y1 - bounds.y0 + 1) : 0;
                failures.push(`seed ${label}: ${room.id} not rect (${stats.sizes[r]}/${area})`);
            }
        }
    }

    const quotaMean = quotaCount ? quotaSum / quotaCount : NaN;
    const quotaMaximum = quotaCount ? quotaWorst : NaN;
    const format = value => Number.isFinite(value) ? value.toFixed(3) : "n/a";
    writeLine(`seeds: ${seeds.length}`);
    writeLine(`required: ${reqSat}/${reqTotal}`);
    writeLine(`avg quota dev: ${format(quotaMean)}  worst: ${format(quotaMaximum)}`);
    writeLine(`non-rect rect-rooms: ${nonRect}/${rectTotal}`);
    writeLine(`avg runtime: ${(timeSum / seeds.length).toFixed(0)} ms`);
    for (const failure of failures) writeLine("  " + failure);
    return {
        ok: failures.length === 0,
        seeds,
        required: { satisfied: reqSat, total: reqTotal },
        quota: { mean: quotaMean, worst: quotaMaximum, count: quotaCount },
        rectangles: { nonRect, total: rectTotal },
        runtimeMean: timeSum / seeds.length,
        failures,
    };
}

if (import.meta.main) {
    try { process.exitCode = runGridSeeds(process.argv.slice(2)).ok ? 0 : 1; }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
