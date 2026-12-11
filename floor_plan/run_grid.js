// Usage: bun run_grid.js [dslFile] [--seed N] [--thorough]
// --thorough widens the coarse satisfied-attempt lookahead.
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { parseDSL } = require("./parser.js");
const { optimizeGrid } = require("./grid_optimizer.js");
const { parseSeedArgs } = require("./bench/seed_args.js");

function main(args) {
    let dslFile, seed, lookahead;
    let options = true;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (options && arg === "--") {
            options = false;
        } else if (options && arg === "--seed") {
            if (++i === args.length) throw new Error("--seed requires an integer");
            [seed] = parseSeedArgs([args[i]]);
        } else if (options && arg === "--thorough") {
            lookahead = 999;
        } else if (options && arg.startsWith("-")) {
            throw new Error(`Unknown option: ${arg}`);
        } else if (dslFile !== undefined) {
            throw new Error("Expected at most one DSL file");
        } else {
            dslFile = arg;
        }
    }

    const dsl = readFileSync(dslFile ?? path.join(__dirname, "bench", "user.dsl"), "utf8");
    // The final root directive selects grid diagnostics without shifting source lines.
    const parsed = parseDSL(dsl + "\nalgo grid");
    if (parsed.errors.length) {
        // An unfinished scope can capture the appended directive. Diagnose authored text only.
        const { errors } = parseDSL(dsl);
        throw new Error("DSL errors:\n" + errors.join("\n"));
    }
    for (const warning of parsed.warnings) console.warn("DSL warning: " + warning);

    const start = performance.now();
    const result = optimizeGrid(parsed, { seed, lookahead });
    for (const warning of result.warnings) console.warn("grid warning: " + warning);
    if (result.error) throw new Error(result.error);

    console.log(result.ascii);
    console.log(`\nCoarse attempt used: ${result.attempt}, seed ${BigInt(result.seed)}, runtime ${(performance.now() - start).toFixed(0)} ms`);
    if (result.unsatisfied.length) console.log("UNSATISFIED: " + result.unsatisfied.join("; "));
}

try {
    main(process.argv.slice(2));
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
}
