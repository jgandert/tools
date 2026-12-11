const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const temp = path.join(__dirname, "temp");
fs.mkdirSync(temp, { recursive: true });
const fixture = fs.mkdtempSync(path.join(temp, "completion-"));
const finish = "require('./scripts/test-completion.cjs')()";
const pending = "await new Promise(() => {})";
const receiveWorkerReply = `
    const assert = require("node:assert/strict");
    const { Worker } = require("node:worker_threads");
    const { once } = require("node:events");
    module.exports = async function receiveWorkerReply() {
        const worker = new Worker(require.resolve("./aux-worker.cjs"));
        try {
            assert.deepEqual(await once(worker, "message"), [19]);
        } finally {
            await worker.terminate();
        }
    };
`;
const jsonProgram = `
    const assert = require("node:assert/strict");
    if (process.argv[2] === "--json") {
        console.log(JSON.stringify({ terms: 3 }));
    } else {
        const { spawnSync } = require("node:child_process");
        const child = spawnSync(process.execPath, [__filename, "--json"], { encoding: "utf8" });
        assert.equal(child.status, 0);
        assert.equal(JSON.parse(child.stdout).terms, 3);
        require("./scripts/test-completion.cjs")();
    }
`;

const cases = [
    { name: "cjs", source: "Promise.resolve().then(() => " + finish + ")", status: 0 },
    { name: "esm", source: "import finishTest from './scripts/test-completion.cjs'; await Promise.resolve(); finishTest();", status: 0 },
    { name: "unadopted", source: "console.log('all assertions passed')", status: 1 },
    { name: "early_exit", source: "process.exit(0)", status: 1 },
    { name: "detached", source: "(async () => { " + pending + "; " + finish + " })()", status: 1 },
    { name: "intermediate", source: "console.log('RESULTS: 3 passed, 0 failed'); console.log('RESULTS: 2 passed, 0 failed');"
        + "(async () => { " + pending + "; " + finish + " })()", status: 1 },
    { name: "failed_exit", source: "process.exitCode = 9;" + finish, status: 9 },
    { name: "failed_summary", source: "console.log('RESULTS: 2 passed, 1 failed');" + finish, status: 0, failedSummary: true },
    { name: "signal", source: finish + "; process.kill(process.pid, 'SIGTERM')", status: null, signal: "SIGTERM" },
    { name: "json", source: jsonProgram, status: 0 },
    { name: "worker", source: "require('./receive.cjs')().then(() => " + finish + ")", status: 0 },
    { name: "worker_only", source: "(async () => { await require('./receive.cjs')(); " + pending + "; " + finish + "; })()", status: 1 },
];

function run(args) {
    const child = spawnSync(process.execPath, args, { cwd: fixture, encoding: "utf8", timeout: 30_000 });
    assert.ifError(child.error);
    return child;
}

try {
    for (const dir of ["scripts", "bench"]) fs.mkdirSync(path.join(fixture, dir));
    for (const script of ["test.cjs", "test-completion.cjs"]) {
        fs.copyFileSync(path.join(__dirname, "scripts", script), path.join(fixture, "scripts", script));
    }
    fs.writeFileSync(path.join(fixture, "bench/test_advisory_geometry.js"), "require('../scripts/test-completion.cjs')();");
    fs.writeFileSync(path.join(fixture, "receive.cjs"), receiveWorkerReply);
    fs.writeFileSync(path.join(fixture, "aux-worker.cjs"), finish + "; require('node:worker_threads').parentPort.postMessage(19)");
    for (const entry of cases) fs.writeFileSync(path.join(fixture, "test_" + entry.name + ".js"), entry.source);
    const guard = path.join(fixture, "scripts/test-completion.cjs");
    if (process.versions.bun) {
        const gate = run(["scripts/test.cjs"]);
        assert.equal(gate.status, 1);
        const rows = new Map([...gate.stdout.matchAll(/^(PASS|FAIL) ([^:]+):/gm)].map(m => [m[2], m[1]]));
        assert.equal(rows.size, cases.length + 1);
        for (const entry of cases) {
            assert.equal(rows.get("test_" + entry.name + ".js"),
                entry.status === 0 && !entry.failedSummary ? "PASS" : "FAIL", entry.name);
        }
        assert.equal(rows.get("bench/test_advisory_geometry.js"), "PASS");
        assert.match(gate.stderr, /Test exited before reaching its completion point/);
        assert.match(gate.stderr, /Terminated by SIGTERM/);
        assert.equal(run(["--preload", guard, "test_failed_exit.js"]).status, 9);
    } else {
        for (const entry of cases) {
            const child = run(["--require", guard, "test_" + entry.name + ".js"]);
            assert.equal(child.status, entry.status, entry.name + ": " + child.stderr);
            assert.equal(child.signal, entry.signal ?? null);
        }
    }
} finally {
    fs.rmSync(fixture, { recursive: true, force: true });
}
console.log("Test runner completion, isolated workers, JSON stdout and failure propagation passed.");
finishTest();
