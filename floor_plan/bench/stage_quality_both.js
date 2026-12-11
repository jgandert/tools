// Runs stage-quality reporting for both maintained benchmark DSLs.
// Usage: bun bench/stage_quality_both.js [seed...] (child defaults: seeds 1..10)
import { fileURLToPath } from "node:url";
import { parseSeedArgs } from "./seed_args.js";

/**
 * @param {string[]} args
 * @param {{spawn?: (command: string[], options: {cwd: string, stdout: "inherit", stderr: "inherit"}) =>
 * {success: boolean, exitCode: number | null, signalCode?: string | number | null},
 * writeLine?: (line: string) => void, writeError?: (line: string) => void}} options
 */
export function runStageQualityBoth(args = [], {
    spawn = (command, options) => Bun.spawnSync(command, options),
    writeLine = console.log,
    writeError = console.error,
} = {}) {
    parseSeedArgs(args);
    // Forward the original literals: Number.toString can turn an exactly
    // represented large integer into an inexact decimal spelling. Defaults
    // belong to the child, so both maintained inputs always use the same list.
    for (const dsl of ["bench/user.dsl", "bench/user_one_hall.dsl"]) {
        const result = spawn([process.execPath, "bench/stage_quality.js", "--dsl", dsl, ...args], {
            cwd: fileURLToPath(new URL("..", import.meta.url)),
            stdout: "inherit",
            stderr: "inherit",
        });
        if (!result.success || result.exitCode !== 0) {
            const reason = result.signalCode ? `signal ${result.signalCode}` : `exit ${result.exitCode ?? "unknown"}`;
            writeError(`Stage report for ${dsl} failed (${reason}).`);
            return result.exitCode || 1;
        }
        writeLine("");
    }
    return 0;
}

if (import.meta.main) {
    try { process.exitCode = runStageQualityBoth(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
