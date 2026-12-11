#!/usr/bin/env bun
// Compare raw outer SA with native recursive SA delivery at every authored scope.
// Usage: bun bench/pipeline_audit.js [seed...]
const { readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { wongLiuSimulatedAnnealing } = require("../sa_optimized.js");
const { optimizeParsed } = require("../orchestrator.js");
const { parseSeedArgs } = require("./seed_args.js");
const { seedLabel, withoutSolverLogs } = require("./sa_bench.js");
const { prepareGeometryScope, measureGeometry, emptyGeometryMetrics, addGeometryMetrics, areaErrorM } = require("./sa_geometry.js");

function requiredMetrics(scope, stats, label) {
    if (!Array.isArray(scope?.rules) || scope.rules.some(row => row.required && row.satisfied !== null && typeof row.satisfied !== "boolean")) {
        throw new Error(`${label}: missing native required verdicts`);
    }
    const { total, satisfied, exempt } = stats({ scopes: [scope] });
    return { requiredUnsat: total - satisfied, requiredTotal: total, requiredExempt: exempt };
}

function emptyMetrics() {
    return { ...emptyGeometryMetrics(), requiredUnsat: 0, requiredTotal: 0, requiredExempt: 0 };
}

function addMetrics(total, local) {
    addGeometryMetrics(total, local);
    total.requiredUnsat += local.requiredUnsat;
    total.requiredTotal += local.requiredTotal;
    total.requiredExempt += local.requiredExempt;
}

function auditPipelineScopes(top, root, stats, seed) {
    const flat = root.ruleReport?.scopes, rows = [], seen = new Set();
    function visit(scope, delivery, label) {
        if (delivery?.algo !== "sa") throw new Error(`${label}: expected SA delivery, got ${delivery?.algo}`);
        const path = delivery.ruleReport?.scopes?.[0]?.path;
        // The native flat report contains each local scope once in delivered
        // preorder. Each child also retains its own report, including descendants.
        const native = flat?.[rows.length];
        if (typeof path !== "string" || seen.has(path) || native?.path !== path || (!rows.length && path !== "top")) {
            throw new Error(`${label}: missing, repeated or inconsistent native report scope '${path}'`);
        }
        seen.add(path);
        const children = [];
        const here = `seed ${seedLabel(seed)} ${path}`;
        const geometry = measureGeometry(scope, delivery.rooms, here, (room, module) => {
            const inside = module.inside;
            if (!inside?.modules?.length) {
                if (room.inside != null) throw new Error(`${here}: unexpected delivered inside scope for '${room.id}'`);
                return;
            }
            if (!room.inside) throw new Error(`${here}: missing delivered inside scope for '${room.id}'`);
            // The parser resolves inherited DSL geometry settings. For partial
            // configs the recursive SA adapter also inherits these two bounds.
            const config = { ...inside.config, areaMin: inside.config?.areaMin ?? scope.config.areaMin,
                sideMax: inside.config?.sideMax ?? scope.config.sideMax, canvasW: room.w, canvasH: room.h };
            children.push({ scope: prepareGeometryScope(inside.modules, config), delivery: room.inside, label: `${here} inside '${room.id}'` });
        });
        rows.push({ path, metrics: { ...geometry, ...requiredMetrics(native, stats, here) } });
        for (const child of children) visit(child.scope, child.delivery, child.label);
    }
    visit(top, root, `seed ${seedLabel(seed)} top`);
    if (flat.length !== rows.length) throw new Error(`Seed ${seedLabel(seed)}: unexpected native report scopes without delivered rooms`);
    return rows;
}

function formatMetrics(m) {
    return `rooms=${m.rooms} aspect=${m.aspectViol} worstAspect=${m.worstAspectExcess.toFixed(2)}`
        + ` side=${m.sideViol} worstSide=${m.worstSideShort.toFixed(1)}cm areaErr=${areaErrorM(m).toFixed(3)}Mcm2`
        + ` required=${m.requiredUnsat}/${m.requiredTotal} exempt=${m.requiredExempt}`
        + ` areaMin=${m.areaMinViol} sideMax=${m.sideMaxViol} geometry=${m.geometryViolations} areaTargets=${m.areaTargets}`;
}

async function main(args) {
    const seeds = parseSeedArgs(args, [42, 43, 44]);
    const { dsl, parsed } = readDefaultExample();
    if ((parsed.config.algo ?? "sa") !== "sa") throw new Error("The SA pipeline audit requires an SA plan");
    if (!parsed.modules.length) throw new Error("The default example contains no rooms to audit");
    const top = prepareGeometryScope(parsed.modules, parsed.config);
    const { saRequiredStats } = await import("./interest_report.js");
    const rawTotal = emptyMetrics(), topTotal = emptyMetrics(), innerTotal = emptyMetrics();
    for (const seed of seeds) {
        const input = parseDSL(dsl);
        const label = `SEED ${seedLabel(seed)}`;
        const raw = await withoutSolverLogs(() => wongLiuSimulatedAnnealing(input.modules, { k: 20, iter: 1, ...input.config, seed }));
        const rawMetrics = { ...measureGeometry(top, raw.layout, `${label} raw`), ...requiredMetrics(raw.ruleScores, saRequiredStats, `${label} raw`) };
        const shippedInput = parseDSL(dsl);
        shippedInput.config.seed = seed;
        const shipped = await withoutSolverLogs(() => optimizeParsed(shippedInput));
        const [outer, ...inner] = auditPipelineScopes(top, shipped, saRequiredStats, seed);
        console.log(`${label} RAW ${formatMetrics(rawMetrics)} | SHIPPED ${formatMetrics(outer.metrics)}`);
        addMetrics(rawTotal, rawMetrics);
        addMetrics(topTotal, outer.metrics);
        for (const { path, metrics } of inner) {
            addMetrics(innerTotal, metrics);
            console.log(`  INNER ${path} ${formatMetrics(metrics)}`);
        }
    }
    console.log(`AGG RAW ${formatMetrics(rawTotal)} | SHIPPED ${formatMetrics(topTotal)}`);
    console.log(`AGG SHIPPED_INNER ${formatMetrics(innerTotal)}`);
}

module.exports = { auditPipelineScopes };
if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
