// Time raw SA on the default editor; LO_PATH can select a solver snapshot.
// Usage: [LO_PATH=<snapshot>] bun bench/bench_seeds.js [k] [--workers] [seed...]
const { readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { parseEffortAndSeeds, seedLabel, checkedCost, hasRequiredRules, checkedFailures, meanCosts, withoutSolverLogs } = require("./sa_bench.js");

async function main(args) {
    const forceWorkers = args.includes("--workers");
    const { k: override, seeds } = parseEffortAndSeeds(args.filter(arg => arg !== "--workers"));
    const { dsl, parsed } = readDefaultExample();
    const { wongLiuSimulatedAnnealing } = require(process.env.LO_PATH || "../sa_optimized.js");
    const requiredRulesActive = hasRequiredRules(parsed.modules);
    const k = override ?? parsed.config.k ?? 2;
    const costs = [];
    let satisfied = 0, unsatTotal = 0;
    for (const seed of seeds) {
        const { modules, config } = parseDSL(dsl);
        const settings = { iter: 1, ...config, k, seed, forceWorkers };
        const { result, ms } = await withoutSolverLogs(async () => {
            const start = performance.now();
            const result = await wongLiuSimulatedAnnealing(modules, settings);
            return { result, ms: Math.round(performance.now() - start) };
        });
        const label = seedLabel(seed);
        const cost = checkedCost(result.cost, `Seed ${label}`);
        const misses = checkedFailures(result, requiredRulesActive, `Seed ${label}`).map(failure => `${failure.roomId}.${failure.type}`);
        costs.push(cost);
        if (!misses.length) satisfied++;
        unsatTotal += misses.length;
        console.log(`seed ${label}  cost=${Math.round(cost).toLocaleString().padStart(12)}`
            + `  ${String(ms).padStart(6)}ms  unsat=${requiredRulesActive ? misses.length : "n/a"}  ${misses.join(",")}`);
    }
    console.log(`AGG ${JSON.stringify({
        k, workers: forceWorkers, seeds: seeds.map(seedLabel).join("/"), avgCost: Math.round(meanCosts(costs)),
        requiredRulesActive, satisfiedSeeds: requiredRulesActive ? `${satisfied}/${costs.length}` : null,
        unsatTotal: requiredRulesActive ? unsatTotal : null, costs,
    })}`);
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
