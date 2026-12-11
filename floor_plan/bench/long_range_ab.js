#!/usr/bin/env bun
// Paired zero-retry comparison of two raw SA solvers on identical outer declarations.
// Usage: BASE_PATH=<snapshot> [CANDIDATE_PATH=<optimizer>] bun bench/long_range_ab.js [seed...]
const path = require("node:path");
const { readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { parseSeedArgs } = require("./seed_args.js");
const { seedLabel, checkedCost, hasRequiredRules, checkedFailures, meanCosts, withoutSolverLogs } = require("./sa_bench.js");

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    if (sorted.length % 2) return sorted[middle];
    const low = sorted[middle - 1], high = sorted[middle];
    const sum = low + high;
    return Number.isFinite(sum) ? sum / 2 : low / 2 + high / 2;
}

function percentageChange(baseCosts, candidateCosts, baseAverage, candidateAverage) {
    // Equal sample counts cancel. When a mean is subnormal, division by the
    // count can hide a real difference or round a positive denominator to zero.
    if (Math.min(baseAverage, candidateAverage) < 2 ** -1022) {
        const maximum = values => values.reduce((largest, cost) => Math.max(largest, cost), 0);
        const scale = Math.max(maximum(baseCosts), maximum(candidateCosts));
        if (scale === 0) return 0;
        const scaledTotal = values => values.reduce((total, cost) => total + cost / scale, 0);
        baseAverage = scaledTotal(baseCosts);
        candidateAverage = scaledTotal(candidateCosts);
    }
    return candidateAverage === baseAverage ? 0 : (candidateAverage / baseAverage - 1) * 100;
}

async function measure(optimizer, role, dsl, scenario, soften, seed) {
    // Reparse outside the clock. A snapshot can modify its room graph and can
    // rely on the parser's own within-input object identities and prototypes.
    const { modules, config } = parseDSL(dsl);
    if (soften) for (const module of modules) {
        for (const rule of module.rules ?? []) rule.required = false;
    }
    const settings = { ...config, seed, k: 2, iter: 1, requiredMaxRetries: 0, disableWorkers: true };
    const requiredRulesActive = hasRequiredRules(modules);
    return withoutSolverLogs(async () => {
        const started = performance.now();
        const result = await optimizer.wongLiuSimulatedAnnealing(modules, settings);
        const ms = performance.now() - started;
        return { cost: checkedCost(result.cost, `${scenario} ${role} seed ${seedLabel(seed)}`), ms,
            unsatisfied: checkedFailures(result, requiredRulesActive, `${scenario} ${role} seed ${seedLabel(seed)}`).length };
    }, true);
}

function summarize(scenario, seeds, rows, requiredRulesActive) {
    const baseCosts = rows.map(row => row.base.cost), candidateCosts = rows.map(row => row.candidate.cost);
    const baseAverage = meanCosts(baseCosts), candidateAverage = meanCosts(candidateCosts);
    const delta = percentageChange(baseCosts, candidateCosts, baseAverage, candidateAverage);
    const sum = values => values.reduce((total, value) => total + value, 0);
    const result = {
        scenario, seeds: seeds.map(seedLabel).join("/"), runs: rows.length, requiredRulesActive,
        baseAverage: Math.round(baseAverage), candidateAverage: Math.round(candidateAverage),
        averageDeltaPct: Number.isFinite(delta) ? Number(delta.toFixed(2)) : null,
        baseMedian: Math.round(median(baseCosts)), candidateMedian: Math.round(median(candidateCosts)),
        wins: rows.filter(row => row.candidate.cost < row.base.cost).length,
        ties: rows.filter(row => row.candidate.cost === row.base.cost).length,
        losses: rows.filter(row => row.candidate.cost > row.base.cost).length,
        baseSatisfied: requiredRulesActive ? rows.filter(row => row.base.unsatisfied === 0).length : null,
        candidateSatisfied: requiredRulesActive ? rows.filter(row => row.candidate.unsatisfied === 0).length : null,
        baseUnsatisfiedTotal: requiredRulesActive ? sum(rows.map(row => row.base.unsatisfied)) : null,
        candidateUnsatisfiedTotal: requiredRulesActive ? sum(rows.map(row => row.candidate.unsatisfied)) : null,
        baseMs: Math.round(sum(rows.map(row => row.base.ms))), candidateMs: Math.round(sum(rows.map(row => row.candidate.ms))),
    };
    if (!Number.isFinite(delta)) result.averageDeltaReason = baseCosts.some(cost => cost > 0) ? "percentage exceeds numeric range" : "zero baseline";
    console.log(`AGG ${JSON.stringify(result)}`);
}

async function main(args) {
    const seeds = parseSeedArgs(args, [42, 43, 44, 45, 46, 47, 48, 49]);
    if (!process.env.BASE_PATH) throw new Error("BASE_PATH must point to a pre-change optimizer snapshot");
    const baseline = require(path.resolve(process.env.BASE_PATH));
    const candidate = require(path.resolve(process.env.CANDIDATE_PATH || require.resolve("../sa_optimized.js")));
    const { dsl, parsed } = readDefaultExample();
    const required = hasRequiredRules(parsed.modules);
    for (const soften of [false, true]) {
        const scenario = soften ? "default-softened" : "default-required";
        const requiredRulesActive = !soften && required;
        const rows = [];
        for (const [index, seed] of seeds.entries()) {
            const baseRun = () => measure(baseline, "baseline", dsl, scenario, soften, seed);
            const candidateRun = () => measure(candidate, "candidate", dsl, scenario, soften, seed);
            // Alternate order while keeping each measurement serial.
            let base, challenger;
            if (index % 2 === 0) { base = await baseRun(); challenger = await candidateRun(); }
            else { challenger = await candidateRun(); base = await baseRun(); }
            rows.push({ base, candidate: challenger });
            const misses = requiredRulesActive ? `${base.unsatisfied}/${challenger.unsatisfied}` : "n/a";
            console.log(`PAIR ${scenario} seed=${seedLabel(seed)} base=${base.cost} candidate=${challenger.cost} unsat=${misses}`);
        }
        summarize(scenario, seeds, rows, requiredRulesActive);
    }
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
