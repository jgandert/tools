// Delivered outer room geometry against native area targets and effective limits.
// Usage: [LO_PATH=<snapshot>] bun bench/geom_audit.js [k] [seed...]
const { readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { parseEffortAndSeeds, seedLabel, checkedCost, hasRequiredRules, checkedFailures, withoutSolverLogs } = require("./sa_bench.js");
const { prepareGeometryScope, measureGeometry, areaErrorM } = require("./sa_geometry.js");

async function main(args) {
    const { k: override, seeds } = parseEffortAndSeeds(args);
    const { dsl, parsed } = readDefaultExample();
    if (!parsed.modules.length) throw new Error("The default example contains no rooms to audit");
    const solve = require(process.env.LO_PATH || "../sa_optimized.js").wongLiuSimulatedAnnealing;
    const k = override ?? parsed.config.k ?? 2;
    const required = hasRequiredRules(parsed.modules);
    const scope = prepareGeometryScope(parsed.modules, parsed.config);
    const aggregate = [];
    for (const seed of seeds) {
        const { modules, config } = parseDSL(dsl);
        const label = `SEED ${seedLabel(seed)}`;
        const result = await withoutSolverLogs(() => solve(modules, { iter: 1, ...config, k, seed }));
        const cost = checkedCost(result.cost, label);
        const failures = checkedFailures(result, required, label);
        const lines = [];
        const m = measureGeometry(scope, result.layout, label, (room, module, target, d, area) => {
            const targetText = target.area === null ? "none" : Math.round(target.area);
            lines.push(`  ${room.id.padEnd(12)} ${room.w.toFixed(0).padStart(5)}x${room.h.toFixed(0).padStart(5)}`
                + ` aspect=${d.aspect.toFixed(2)}/${target.ratioMax.toFixed(2)}${d.violatesAspect ? " ASPECT!" : ""}`
                + ` side=${d.side.toFixed(0)}/${target.sideMin}${d.violatesSideMin ? " SIDE!" : ""}`
                + ` area=${Math.round(area)}/${targetText}${d.violatesAreaMin ? " AREA_MIN!" : ""}${d.violatesSideMax ? " SIDE_MAX!" : ""}`);
        });
        console.log(`${label} k=${k} cost=${Math.round(cost).toLocaleString()} unsat=${required ? failures.length : "n/a"}`);
        for (const line of lines) console.log(line);
        aggregate.push({ seed, aspectViol: m.aspectViol, sideViol: m.sideViol, areaMinViol: m.areaMinViol, sideMaxViol: m.sideMaxViol,
            geometryViolations: m.geometryViolations, areaTargets: m.areaTargets,
            worstAspectExcess: +m.worstAspectExcess.toFixed(2), worstSideShort: +m.worstSideShort.toFixed(1), areaErrM: +areaErrorM(m).toFixed(3) });
    }
    console.log(`AUDIT_AGG ${JSON.stringify(aggregate)}`);
}
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
