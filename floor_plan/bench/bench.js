// Time a single raw SA solve of the default editor's outer rooms.
// Usage: bun bench/bench.js [seed]
const { wongLiuSimulatedAnnealing } = require("../sa_optimized.js");
const { readDefaultExample } = require("../default_example_cli.js");
const { parseSeedArgs } = require("./seed_args.js");
const { checkedCost, seedLabel } = require("./sa_bench.js");

async function main(args) {
    if (args.length > 1) throw new Error("Usage: bench.js [seed]");
    const [seed] = parseSeedArgs(args, [42]);
    const { parsed: { config, modules } } = readDefaultExample();
    const settings = { k: 2, iter: 1, ...config, seed };
    const t0 = performance.now();
    const result = await wongLiuSimulatedAnnealing(modules, settings);
    const ms = Math.round(performance.now() - t0);
    console.log("BENCH_RESULT " + JSON.stringify({
        seed,
        seedLiteral: seedLabel(seed),
        cost: checkedCost(result.cost, `Seed ${seedLabel(seed)}`),
        ms,
        unsatisfied: (result.unsatisfied ?? []).map(u => `${u.roomId}.${u.type}`),
        breakdown: result.breakdown,
    }));
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
