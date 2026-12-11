// Report every required retry attempt on the default DSL from index.html.
// Usage: bun bench/notat_probe.js [k] [seed...]      (defaults k=20, seeds 42 43 44)
const { parseDefaultExampleHtml, readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { parseEffortAndSeeds, seedLabel, checkedCost, meanCosts, withoutSolverLogs } = require("./sa_bench.js");
const {
    DEFAULT_REQUIRED_RETRIES, requiredAttemptConfig, wongLiuSimulatedAnnealing, _selectRequiredBest, deliveredWallClearance,
} = require("../sa_optimized.js");

function targetRuleId(modules) {
    const moduleIndex = modules.findIndex(module => module.id === "parents");
    const rules = modules[moduleIndex]?.rules ?? [];
    const matches = rules.filter(rule => {
        if (rule.type !== "not_at" || !rule.required || rule.subjectAny) return false;
        return Array.isArray(rule.dir)
            ? rule.dir.length > 0 && rule.dir.every(dir => dir === "south")
            : rule.dir === "south";
    });
    if (matches.length !== 1) {
        throw new Error(`Expected one required 'parents not at south' rule, found ${matches.length}`);
    }
    // Scored ordinary rules carry their parsed module and rule indices.
    return `rule:${moduleIndex}:${rules.indexOf(matches[0])}`;
}

function copyFailures(failures) {
    // The native selector counts distinct protected pairs, including symbol IDs.
    // Keep only the identifiers and flags it uses, independently of later attempts.
    const pairId = id => typeof id === "symbol" ? id : String(id);
    return failures.map(({ roomId, type, connectFarConflict, failedConnectFarPairs }) => ({
        roomId: String(roomId), type: String(type), connectFarConflict: Boolean(connectFarConflict),
        failedConnectFarPairs: failedConnectFarPairs ? Array.from(failedConnectFarPairs, ([a, b]) => [pairId(a), pairId(b)]) : null,
    }));
}

function failureLabels(unsatisfied) {
    return unsatisfied.map(failure => `${failure.roomId}.${failure.type}`);
}

async function runProbe(args, {
    readHtml = null,
    solve = wongLiuSimulatedAnnealing,
    writeLine = console.log,
} = {}) {
    const { k = 20, seeds } = parseEffortAndSeeds(args);
    const { dsl, parsed: { config, modules } } = readHtml ? parseDefaultExampleHtml(readHtml()) : readDefaultExample();
    const ruleId = targetRuleId(modules);
    const maxRetries = config.requiredMaxRetries ?? DEFAULT_REQUIRED_RETRIES;
    let totalNotAtUnsat = 0;
    let totalAnyUnsat = 0;
    let totalAttempts = 0;
    const keptCosts = [];
    for (const seed of seeds) {
        const rows = [];
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            const input = parseDSL(dsl);
            const attemptBase = { ...input.config, k, seed, requiredMaxRetries: 0, disableWorkers: true };
            const { cost, unsatisfied, repairAttempted, geometryViolations, parentFrontageShortfall, layout, ruleScores } =
                await solve(input.modules, requiredAttemptConfig(attemptBase, attempt));
            const label = `seed ${seedLabel(seed)}, attempt ${attempt}`;
            checkedCost(cost, label);
            if (!Array.isArray(unsatisfied)) throw new Error(`Missing required verdicts on ${label}`);
            const room = layout.find(room => room.id === "parents");
            const score = ruleScores.rules.find(rule => rule.id === ruleId);
            if (!room || typeof score?.satisfied !== "boolean") {
                throw new Error(`Missing delivered room or report for 'parents not at south' on ${label}`);
            }
            const southClearance = deliveredWallClearance(layout, room, "south");
            if (typeof southClearance !== "number" || !Number.isFinite(southClearance)) throw new Error(`Invalid south clearance on ${label}`);
            rows.push({
                result: { attempt, cost, repairAttempted, geometryViolations, parentFrontageShortfall },
                unsatisfied: copyFailures(unsatisfied),
                southSatisfied: score.satisfied,
                southClearance,
                southPenalty: score.penalty,
            });
        }

        const kept = _selectRequiredBest(rows);
        const notAtUnsatAttempts = rows.filter(row => !row.southSatisfied).length;
        const anyUnsatAttempts = rows.filter(row => row.unsatisfied.length > 0).length;
        const naturallySatisfied = rows.filter(row => !row.unsatisfied.length && !row.result.repairAttempted && !row.result.parentFrontageShortfall).length;
        const firstNotAtOkAttempt = rows.findIndex(row => row.southSatisfied);

        writeLine(`\n### seed ${seedLabel(seed)}  k=${k}`);
        for (const { result, unsatisfied, southClearance, southPenalty } of rows) {
            writeLine(`  attempt ${String(result.attempt).padStart(2)}`
                + `  cost=${Math.round(result.cost).toLocaleString().padStart(12)}`
                + `  unsat=${unsatisfied.length}${result.repairAttempted ? " (rep)" : "     "}`
                + `  dS=${String(Number(southClearance.toFixed(1))).padStart(7)}`
                + `  notAtPen=${Math.round(southPenalty).toLocaleString().padStart(11)}`
                + `  ${failureLabels(unsatisfied).join(",")}`);
        }
        writeLine(`  PROBE ${JSON.stringify({
            seed, k,
            kept: Math.round(kept.cost), keptAttempt: kept.attempt, keptUnsat: failureLabels(kept.unsatisfied),
            notAtUnsatAttempts, anyUnsatAttempts, attempts: rows.length,
            firstNotAtOkAttempt, naturallySatisfied,
        })}`);
        totalNotAtUnsat += notAtUnsatAttempts;
        totalAnyUnsat += anyUnsatAttempts;
        totalAttempts += rows.length;
        keptCosts.push(kept.cost);
    }

    writeLine(`\nAGGREGATE ${JSON.stringify({
        k,
        seeds: seeds.map(seedLabel).join("/"),
        notAtUnsat: `${totalNotAtUnsat}/${totalAttempts}`,
        anyUnsat: `${totalAnyUnsat}/${totalAttempts}`,
        avgKeptCost: Math.round(meanCosts(keptCosts)),
    })}`);
}

if (require.main === module) {
    const writeLine = console.log;
    withoutSolverLogs(() => runProbe(process.argv.slice(2), { writeLine }), true).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { runProbe };
