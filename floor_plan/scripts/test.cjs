const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const completionGuard = path.join(__dirname, "test-completion.cjs");

if (!process.versions.bun) {
    throw new Error("Run this suite with Bun: bun scripts/test.cjs (native Worker cases require Bun).");
}
const tests = fs.readdirSync(root).filter(name => /^test_.*\.js$/.test(name)).sort();
tests.push("bench/test_advisory_geometry.js");
let failed = 0;
for (const test of tests) {
    process.stdout.write(`Running ${test} ...\n`);
    const start = performance.now();
    const result = spawnSync(process.execPath, ["--preload", completionGuard, test], {
        cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    const output = (result.stdout || "") + (result.stderr || "");
    const summaries = [...output.matchAll(/RESULTS:\s*(\d+) passed,\s*(\d+) failed/g)];
    const assertionFailure = summaries.some(match => Number(match[2]) > 0);
    const ok = result.status === 0 && !result.signal && !result.error && !assertionFailure;
    const summary = summaries.map(match => match[0]).join("; ") || (ok ? "completed" : "no assertion summary");
    console.log(`${ok ? "PASS" : "FAIL"} ${test}: ${summary} (${((performance.now() - start) / 1000).toFixed(2)}s)`);
    if (!ok) {
        failed++;
        if (result.error) console.error(result.error);
        if (output) process.stderr.write(output);
        if (result.signal) console.error(`Terminated by ${result.signal}`);
    }
}
console.log(`${tests.length - failed}/${tests.length} test programs passed.`);
if (failed) process.exitCode = 1;
