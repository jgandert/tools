// Redirect only the default page read. The ordinary mode uses the native solver.
const fs = require("node:fs");
const page = require.resolve("../index.html");
const read = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
    if (file !== page) return Reflect.apply(read, this, [file, ...args]);
    process.stderr.write("PAGE_READ\n");
    const html = process.env.SA_BENCH_TEST_HTML;
    return args[0] ? html : Buffer.from(html);
};

const sa = require("../sa_optimized.js"), native = sa.wongLiuSimulatedAnnealing;
let calls = 0;
sa.wongLiuSimulatedAnnealing = async function (modules, config, ...rest) {
    calls++;
    const ids = modules.map(room => room.id);
    const seed = Object.is(config.seed, -0) ? "-0" : config.seed === undefined ? undefined : BigInt(config.seed).toString();
    process.stderr.write("SOLVE " + JSON.stringify({ ids, seed, k: config.k, iter: config.iter, forceWorkers: config.forceWorkers,
        disableWorkers: config.disableWorkers, retries: config.requiredMaxRetries, area: modules[0]?.area,
        required: modules.some(room => room.rules?.some(rule => rule.required)) }) + "\n");
    switch (process.env.SA_BENCH_TEST_MODE) {
        case "mutate":
            return { cost: modules[0].area++, unsatisfied: [] };
        case "invalid":
            return { cost: calls === 2 ? NaN : 1, unsatisfied: [] };
        case "subnormal":
            // Two seeds, alternating arms. Each scenario receives costs
            // [MIN_VALUE, 0] and [2 * MIN_VALUE, 0].
            return { cost: [Number.MIN_VALUE, 2 * Number.MIN_VALUE, 0, 0][(calls - 1) % 4], unsatisfied: [] };
        case "zero-baseline":
            return { cost: [0, 1, 1, 0][(calls - 1) % 4], unsatisfied: [] };
        case "missing-failures": {
            const result = await native(modules, config, ...rest);
            delete result.unsatisfied;
            return result;
        }
        case "invalid-failures": return { cost: 1, unsatisfied: 17 };
        case "drop-child": {
            const result = await native(modules, config, ...rest);
            if (ids.includes("child")) result.layout.pop();
            return result;
        }
        default: return native(modules, config, ...rest);
    }
};
