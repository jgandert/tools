const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { runParity } = require("./bench/parity_check.js");
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
const html = '<textarea id="unrelated"></textarea><textarea id="rules-input">k 11\niter 7\n'
    + 'room A area=100\nroom B area=100\nA connect B required</textarea>';
const base = () => ({ cost: 5, npe: ["A", "B", "V"], layout: [{ id: "A", x: 0, y: 0, w: 10, h: 10 }],
    unsatisfied: [{ roomId: "A", type: "connect", target: ["B"] }], geometryViolations: 0, repairAttempted: false });

async function main() {
    await assert.rejects(runParity(), /requires an explicit solver/); passed++;
    const calls = [], output = [];
    equal(await runParity(["100e-2", "-17"], { readHtml: () => html,
        solve: async (modules, config) => { calls.push({ modules, config }); return base(); }, writeLine: line => output.push(line) }), true,
    "complete equal results match");
    equal(calls.map(({ config }) => [config.k, config.iter, config.seed, config.forceWorkers, config.disableWorkers]),
        [[1, 7, -17, false, true], [1, 7, -17, true, false]], "full exponent effort overrides DSL k; iter remains configured and both worker switches are explicit");
    equal(calls[0].modules.map(module => module.id), ["A", "B"], "the named textarea is selected despite an earlier empty textarea");
    equal(output[0], "seed -17 k=1 MATCH", "displayed effort equals effective effort");

    for (const args of [["2junk"], [""], ["0"], ["-1"], ["Infinity"], ["0x10"], ["1e-400"],
        ...["bad", "", "1.5", "9007199254740993", "1.0000000000000001", "1e-400"].map(seed => [".25", "42", seed])]) {
        let reads = 0, solves = 0;
        await assert.rejects(runParity(args, { readHtml: () => { reads++; return html; },
            solve: async () => { solves++; return base(); }, writeLine() {} })); passed++;
        equal([reads, solves], [0, 0], "all malformed or rounded literals fail before input I/O or any solve");
    }
    for (const seed of ["-0", "1267650600228229401496703205376"]) {
        const seen = [];
        await runParity([".25", seed], { readHtml: () => html,
            solve: async (_, config) => { seen.push([config.k, config.seed]); return base(); }, writeLine() {} });
        equal(seen, [[.25, Number(seed)], [.25, Number(seed)]], "fractional effort and exact large or signed-zero seeds survive unchanged");
    }
    for (const badHtml of ["<textarea></textarea>", '<textarea id="rules-input">not_a_directive</textarea>',
        '<textarea id="rules-input"></textarea>']) {
        let solves = 0;
        await assert.rejects(runParity([], { readHtml: () => badHtml, solve: async () => { solves++; return base(); }, writeLine() {} })); passed++;
        equal(solves, 0, "missing, invalid or empty examples fail before solving");
    }
    for (const { field, mutate } of [
        { field: "layout", mutate: result => { result.layout[0].x = 1; } },
        { field: "unsatisfied", mutate: result => { result.unsatisfied[0].target = ["C"]; } },
        { field: "repairAttempted", mutate: result => { result.repairAttempted = true; } },
        { field: "geometryViolations", mutate: result => { result.geometryViolations = 1; } },
        { field: "extra", mutate: result => { result.extra = undefined; } },
    ]) {
        const lines = [];
        const matched = await runParity([".25", "42", "43"], { readHtml: () => html, writeLine: line => lines.push(line),
            solve: async (_, config) => { const result = base(); if (config.forceWorkers && config.seed === 42) mutate(result); return result; } });
        equal(matched, false, "an earlier detailed mismatch remains a failure after a later matching pair");
        equal(lines.includes(`  differing fields: ${field}`), true, "a mismatch names its differing public field");
        equal(lines.at(-1), "PARITY FAILED", "the aggregate summary retains the mismatch");
    }
    const configs = [];
    await runParity([], { readHtml: () => html, solve: async (_, config) => { configs.push([config.k, config.seed]); return base(); }, writeLine() {} });
    equal(configs, [[2, 42], [2, 42], [2, 43], [2, 43]], "default effort and both default seeds are unchanged");
    const sharedResult = base(), sharedOutput = [];
    equal(await runParity(["1", "42"], { readHtml: () => html, writeLine: line => sharedOutput.push(line),
        solve: async (_, config) => {
            if (config.forceWorkers) { sharedResult.cost = 6; sharedResult.layout[0].x = 2; }
            return sharedResult;
        } }), false, "a solver reusing its result object cannot overwrite the completed serial observation");
    equal(sharedOutput.includes("  seq cost=5 unsat=[A.connect]"), true, "the retained serial value precedes buffer reuse");
    equal(sharedOutput.includes("  differing fields: cost, layout"), true, "deep buffer mutations remain visible to parity comparison");
    let cloneSolves = 0;
    await assert.rejects(runParity(["1", "42"], { readHtml: () => html, writeLine() {}, solve: async () => {
        cloneSolves++;
        return { ...base(), records: Object.assign(Object.create(null), { a: 1 }) };
    } }), /changes under structured cloning/); passed++;
    equal(cloneSolves, 1, "a lossy serial snapshot fails before it can erase a worker transport difference");
    for (const cost of [NaN, -1]) {
        await assert.rejects(runParity(["1", "42"], { readHtml: () => html, solve: async () => ({ ...base(), cost }), writeLine() {} }), /Invalid solver result/); passed++;
    }
    let invalidCalls = 0;
    await assert.rejects(runParity(["1", "42"], { readHtml: () => html, writeLine() {}, solve: async () => {
        if (++invalidCalls === 2) throw new Error("unexpected worker solve");
        return { ...base(), cost: NaN };
    } }), /Invalid solver result/);
    equal(invalidCalls, 1, "an invalid serial arm cannot launch a worker");
    for (const unsatisfied of [undefined, 17, [null], new Array(1)]) {
        let calls = 0;
        await assert.rejects(runParity(["1", "42"], { readHtml: () => html, writeLine() {}, solve: async () => {
            calls++;
            return { ...base(), unsatisfied };
        } }), /unsatisfied-rule array/);
        equal(calls, 1, "missing or malformed hard verdict evidence fails before the worker arm");
    }
    const shared = new SharedArrayBuffer(32);
    for (const extra of [shared, new Uint32Array(shared, 4, 2), new Map([[new DataView(shared, 3, 5), "key"]]),
        new Set([new Uint8Array(shared)]), new Error("nested", { cause: new Uint8Array(shared) })]) {
        let calls = 0;
        await assert.rejects(runParity(["1", "42"], { readHtml: () => html, writeLine() {}, solve: async () => {
            calls++;
            return { ...base(), extra };
        } }), /shared memory|cannot retain an exact parity reference/i);
        equal(calls, 1, "a serial shared-memory observation fails explicitly before reuse");
    }
    const largeSeed = (2n ** 90n).toString(), owned = [];
    const liveHtml = '<!-- <textarea id="rules-input">room decoy</textarea> --><TEXTAREA id=rules-input>room R&#101;al area=100</textarea>';
    equal(await runParity(["1", largeSeed, "-0"], { readHtml: () => liveHtml, writeLine: line => owned.push(line),
        solve: async (modules, config) => {
            const room = modules[0];
            assert.equal(room.id, "Real");
            const cost = room.area;
            room.area++;
            return { ...base(), cost: config.forceWorkers ? cost - 1 : cost };
        } }), false, "mutating serial inputs cannot erase a genuine per-mode difference");
    equal(owned.filter(line => line.includes("k=1 MISMATCH")), [`seed ${largeSeed} k=1 MISMATCH`, "seed -0 k=1 MISMATCH"],
        "every input graph is fresh and every seed heading is an exact replay literal");
    const savedLog = console.log, savedWarn = console.warn, failure = new Error("injected solve failure");
    await assert.rejects(runParity(["1", "42"], { readHtml: () => html, solve: async () => { throw failure; }, writeLine() {} }), error => error === failure); passed++;
    equal([console.log, console.warn], [savedLog, savedWarn], "the injected runner never mutates process logging");

    const tempRoot = path.join(__dirname, "temp");
    fs.mkdirSync(tempRoot, { recursive: true });
    const directory = fs.mkdtempSync(path.join(tempRoot, "parity-test-"));
    const cli = path.join(__dirname, "bench", "parity_check.js");
    const preload = path.join(directory, "preload.cjs"), mock = path.join(directory, "solver.cjs");
    const restoreCheck = `const assert = require("node:assert/strict");
const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage");
const savedLog = console.log, savedWarn = console.warn;
process.on("exit", () => {
    try { assert.deepEqual(Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage"), descriptor);
        assert.equal(console.log, savedLog); assert.equal(console.warn, savedWarn);
        process.stderr.write("RESTORE_OK\\n");
    } catch (error) { process.stderr.write(String(error)); process.exitCode = 91; }
});\n`;
    try {
        fs.writeFileSync(preload, `global.Worker = class Worker extends EventTarget {
    postMessage(packet) {
        if (!packet?.modules) return;
        const data = process.env.PARITY_TEST_MODE === "echo" ? packet : { ok: true,
            result: { cost: 1, npe: ["A", "B", "V"], layout: packet.modules.map(({ id }) => ({ id })) } };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    }
};\n${restoreCheck}
const fs = require("node:fs"), originalRead = fs.readFileSync;
fs.readFileSync = function (file, ...args) { return String(file).endsWith("/index.html")
    ? (args[0] ? ${JSON.stringify(html)} : Buffer.from(${JSON.stringify(html)})) : Reflect.apply(originalRead, this, [file, ...args]); };\n`);
        fs.writeFileSync(mock, `const WorkerCtor = Worker, post = Worker.prototype.postMessage;
exports.wongLiuSimulatedAnnealing = async (modules, config) => {
    const mode = process.env.PARITY_TEST_MODE;
    if (mode === "reject") throw new Error("injected CLI rejection");
    if (mode === "disable") { config.forceWorkers = false; config.disableWorkers = true; }
    const packet = { scriptUrl: __filename, modules, phantoms: [], config: { ...config, disableWorkers: true, forceWorkers: false } };
    if (config.forceWorkers || mode === "serial-worker") {
        const worker = new WorkerCtor();
        Reflect.apply(post, worker, ["ready?"]);
        if (mode === "foreign-task") Reflect.apply(post, worker, [{ ...packet, modules: [{ id: "another plan" }] }]);
        else if (mode === "foreign-seed") Reflect.apply(post, worker, [{ ...packet, config: { ...packet.config, seed: 129 } }]);
        else if (mode === "foreign-area") Reflect.apply(post, worker, [{ ...packet, modules: modules.map(room => ({ ...room, area: room.area * 17 })) }]);
        else if (mode === "foreign-rule") Reflect.apply(post, worker, [{ ...packet, modules: modules.map(room => ({ ...room,
            rules: room.rules.map(rule => ({ ...rule, weight: 17 })) })) }]);
        else if (mode === "foreign-temperature") Reflect.apply(post, worker, [{ ...packet, config: { ...packet.config, initial_t: 17 } }]);
        else if (mode === "foreign-phantom") Reflect.apply(post, worker, [{ ...packet, phantoms: [{ id: "outside", x: 0, y: 0, w: 1, h: 1 }] }]);
        else if (mode !== "no-worker") Reflect.apply(post, worker, [packet]);
    }
    return { cost: 1, npe: ["A", "B", "V"], layout: [{ id: "A", x: config.forceWorkers && mode === "mismatch" ? 1 : 0 }], unsatisfied: [] };
};\n`);
        for (const { mode, expectedExit, text } of [
            { mode: "match", expectedExit: 0, text: "PARITY OK" },
            { mode: "mismatch", expectedExit: 1, text: "PARITY FAILED" },
            { mode: "reject", expectedExit: 1, text: "injected CLI rejection" },
            { mode: "no-worker", expectedExit: 1, text: "dispatched no task" },
            { mode: "foreign-task", expectedExit: 1, text: "dispatched no task" },
            { mode: "foreign-seed", expectedExit: 1, text: "dispatched no task" },
            ...["foreign-area", "foreign-rule", "foreign-temperature", "foreign-phantom"].map(mode =>
                ({ mode, expectedExit: 1, text: "dispatched no task" })),
            { mode: "disable", expectedExit: 1, text: "dispatched no task" },
            { mode: "echo", expectedExit: 1, text: "returned no optimization result" },
            { mode: "serial-worker", expectedExit: 1, text: "unexpectedly dispatched" },
        ]) {
            const child = spawnSync("node", ["--require", preload, cli, ".25", "42"], {
                encoding: "utf8", timeout: 30000, env: { ...process.env, LO_PATH: mock, PARITY_TEST_MODE: mode } });
            equal(child.status, expectedExit, `actual CLI ${mode} propagates its status`);
            equal((child.stdout + child.stderr).includes(text), true, `actual CLI ${mode} reports its outcome`);
            equal(child.stderr.includes("RESTORE_OK"), true, `actual CLI ${mode} restores worker descriptor and loggers`);
        }
        const imported = spawnSync("node", ["-e", `require(${JSON.stringify(cli)});process.stdout.write("IMPORTED");`], { encoding: "utf8", timeout: 30000 });
        equal([imported.status, imported.stdout, imported.stderr], [0, "IMPORTED", ""], "importing the runner has no solving, logging or fixture I/O side effects");
        if (typeof Bun !== "undefined") {
            const nativePreload = path.join(directory, "native.cjs");
            fs.writeFileSync(nativePreload, restoreCheck);
            const env = { ...process.env }; delete env.LO_PATH;
            const native = spawnSync(process.execPath, ["--require", nativePreload, cli, ".001", "42"], { encoding: "utf8", timeout: 60000, env });
            equal(native.status, 0, `real Bun workers pass full result parity: ${native.stderr}`);
            equal(native.stdout.includes("PARITY OK"), true, "a native worker task was observed and full results matched");
            equal(native.stderr.trim(), "RESTORE_OK", "native worker method and loggers are restored after successful CLI completion");
            const plan = "room A area=100\nroom B area=144\nA connect B required";
            const page = require.resolve("./test_fixtures/sa_bench_input.cjs");
            const adapter = require.resolve("./test_fixtures/sa_parity_transport.cjs");
            for (const { mode, dsl, status, message } of [
                ...["shapes rect", "shape rect required"].map(shape => ({ mode: "native", dsl: shape + "\n" + plan, status: 0, message: "PARITY OK" })),
                ...["read-once", "empty-list", "empty-options", "unrelated-transfer", "transfer-list", "transfer-options",
                    "transfer-iterator", "transfer-errors"].map(mode => ({ mode, dsl: plan, status: 0, message: "PARITY OK" })),
                ...["stale", "stale-transfer"].map(mode => ({ mode, dsl: plan, status: 1, message: "dispatched no task for this plan" })),
            ]) {
                const input = `<textarea id=rules-input>initial_t 1\nmin_t 1\n${dsl}</textarea>`;
                const fixture = { ...env, SA_BENCH_TEST_HTML: input, PARITY_TEST_TRANSPORT: mode, ...(mode === "native" ? {} : { LO_PATH: adapter }) };
                const child = spawnSync(process.execPath, ["--require", nativePreload, "--require", page, cli, ".125", "42"],
                    { encoding: "utf8", timeout: 30000, env: fixture });
                assert.ifError(child.error);
                equal(child.status, status, `real worker ${mode} exited as expected: ${child.stderr}`);
                equal((child.stdout + child.stderr).includes(message), true, `real worker ${mode} returned its expected diagnostic`);
                equal(child.stderr.includes("RESTORE_OK"), true, `real worker ${mode} restored the worker method and loggers`);
            }
        }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
