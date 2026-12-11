// Measure the children of loud after the recursive SA solve.
// Usage: [LO_PATH=<snapshot>] bun bench/bench_geom.js [k] [seed...]
const { readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { parseEffortAndSeeds, seedLabel, checkedCost, withoutSolverLogs } = require("./sa_bench.js");
const { visitDeliveredRooms } = require("./sa_geometry.js");

async function main(args) {
    const { k: override, seeds } = parseEffortAndSeeds(args);
    const { dsl, parsed } = readDefaultExample();
    const outer = new Map(parsed.modules.map(module => [module.id, module]));
    const childModules = outer.get("loud")?.inside?.modules;
    if (!childModules?.length) throw new Error("The geometry benchmark requires a nonempty inside scope for 'loud'");
    const children = new Map(childModules.map(module => [module.id, module]));
    const k = override ?? parsed.config.k ?? 2;
    globalThis.wongLiuSimulatedAnnealing = require(process.env.LO_PATH || "../sa_optimized.js").wongLiuSimulatedAnnealing;
    const { optimizeRecursive } = require("../orchestrator.js");
    const rows = [];
    for (const seed of seeds) {
        const { modules, config } = parseDSL(dsl);
        const settings = { iter: 1, ...config, k, algo: "sa", seed };
        const result = await withoutSolverLogs(() => optimizeRecursive(modules, settings));
        const label = `SEED ${seedLabel(seed)}`;
        const cost = checkedCost(result.cost, label);
        let loud;
        visitDeliveredRooms(result.rooms, outer, label, room => { if (room.id === "loud") loud = room; });
        let maxAspect = 0, minSide = Infinity;
        const lines = [];
        visitDeliveredRooms(loud.inside?.rooms, children, `${label} inside loud`, room => {
            const aspect = Math.max(room.w / room.h, room.h / room.w), side = Math.min(room.w, room.h);
            if (!Number.isFinite(aspect)) throw new RangeError(`${label}: aspect exceeds the numeric range for '${room.id}'`);
            maxAspect = Math.max(maxAspect, aspect);
            minSide = Math.min(minSide, side);
            lines.push(`  ${room.id}: ${room.w.toFixed(1)} x ${room.h.toFixed(1)}  aspect=${aspect.toFixed(2)}  minSide=${side.toFixed(1)}`);
        });
        console.log(`${label} k=${k} outerCost=${Math.round(cost).toLocaleString()}  loud=${loud.w.toFixed(1)}x${loud.h.toFixed(1)}`);
        for (const line of lines) console.log(line);
        rows.push({ seed, maxAspect: +maxAspect.toFixed(2), minSide: +minSide.toFixed(1) });
    }
    console.log(`GEOM_AGG ${JSON.stringify(rows)}`);
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
