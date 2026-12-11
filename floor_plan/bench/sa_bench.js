// Common command-line and reporting operations for the raw SA benchmarks.
const { parseDSL } = require("../parser.js");
const { parseSeedArgs } = require("./seed_args.js");

function parseEffortAndSeeds(args, defaultSeeds = [42, 43, 44]) {
    const [effort, ...seedArgs] = args;
    const k = effort === undefined ? undefined : Number(effort);
    if (effort !== undefined && (typeof effort !== "string" || !Number.isFinite(k) || k <= 0
        || parseDSL(`k ${effort}`).errors.length)) {
        throw new Error(`Expected a finite positive decimal effort, got ${JSON.stringify(effort)}`);
    }
    return { k, seeds: parseSeedArgs(seedArgs, defaultSeeds) };
}

// Decimal expansion of an exactly represented integer can differ from Number's
// shortest round-trip spelling; the latter need not be an exact seed literal.
function seedLabel(seed) {
    return Object.is(seed, -0) ? "-0" : BigInt(seed).toString();
}

function checkedCost(cost, label) {
    if (!Number.isFinite(cost) || cost < 0) throw new RangeError(`${label}: expected a finite nonnegative solver cost, got ${cost}`);
    return cost;
}

function hasRequiredRules(modules) {
    return modules.some(room => room.rules?.some(rule => rule.required));
}

function checkedFailures(result, required, label) {
    const failures = result.unsatisfied;
    if (failures === undefined && !required) return [];
    if (!Array.isArray(failures) || Array.from(failures).some(failure => !failure || typeof failure !== "object"
        || typeof failure.roomId !== "string" || typeof failure.type !== "string")) {
        throw new TypeError(`${label}: expected an unsatisfied-rule array for the active hard-rule report`);
    }
    return failures;
}

function meanCosts(costs) {
    let sum = 0, maximum = 0;
    for (const cost of costs) {
        sum += cost;
        maximum = Math.max(maximum, cost);
    }
    if (Number.isFinite(sum)) return sum / costs.length;
    const scaled = costs.reduce((total, cost) => total + cost / maximum, 0);
    return (scaled / costs.length) * maximum;
}

// Standalone CLI adapters own process-wide suppression and always restore it.
async function withoutSolverLogs(run, quietWarnings = false) {
    const log = console.log, warn = console.warn;
    console.log = () => {};
    if (quietWarnings) console.warn = console.log;
    try {
        return await run();
    } finally {
        console.log = log;
        if (quietWarnings) console.warn = warn;
    }
}

module.exports = { parseEffortAndSeeds, seedLabel, checkedCost, hasRequiredRules, checkedFailures, meanCosts, withoutSolverLogs };
