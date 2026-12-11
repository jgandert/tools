const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { getEventListeners } = require("node:events");
const fs = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const { optimizeParsed } = require("./orchestrator.js");

function script(file, expression = "") {
    const source = fs.readFileSync(require.resolve("./" + file), "utf8");
    return new vm.Script(source + "\n" + expression, { filename: file });
}
const hostScript = script("orchestrator.js", "optimizeParsed");
const workerScript = script("grid_worker.js");
const gridScript = script("grid_optimizer.js");
const sample = parseDSL("algo grid\nroom Study area=100");
let passed = 0;

// Run both production message handlers in separate realms. Tests deliver
// queued events explicitly, including callbacks captured before termination.
/** @param {(controller: AbortController) => void} [onConstruct] */
function environment(onConstruct = () => {}) {
    const controller = new AbortController();
    const workers = [];
    let attempts = 0;
    class ControlledWorker {
        onmessage = null;
        onerror = null;
        onmessageerror = null;
        terminations = 0;
        posts = 0;
        replies = [];
        receiver = vm.createContext({});

        constructor(url) {
            attempts++;
            assert.equal(url.href, "https://example.test/floor/grid_worker.js");
            onConstruct(controller);
            workers.push(this);
            const receiver = this.receiver;
            receiver.self = receiver;
            receiver.importScripts = file => {
                assert.equal(file, "grid_optimizer.js");
                gridScript.runInContext(receiver);
            };
            receiver.postMessage = message => {
                const data = structuredClone(message);
                this.replies.push(data);
                this.onmessage?.({ data });
            };
            workerScript.runInContext(receiver);
        }
        postMessage(parsed) {
            this.posts++;
            this.handlers = { message: this.onmessage, error: this.onerror, messageerror: this.onmessageerror };
            try {
                this.request = structuredClone(parsed);
            } catch (error) {
                this.dispatchError = error;
                throw error;
            }
        }
        deliver() { this.receiver.onmessage({ data: this.request }); }
        terminate() { this.terminations++; }
    }
    const run = hostScript.runInNewContext({
        require, Worker: ControlledWorker, URL, DOMException, performance,
        document: { baseURI: "https://example.test/floor/index.html" },
    });
    function cleaned() {
        assert.equal(getEventListeners(controller.signal, "abort").length, 0, "settlement releases the abort listener");
        for (const worker of workers) {
            assert.deepEqual([worker.onmessage, worker.onerror, worker.onmessageerror], [null, null, null]);
            if (worker.handlers) {
                worker.handlers.message({ data: { result: { late: true } } });
                worker.handlers.error({ message: "late error" });
                worker.handlers.messageerror(new Event("messageerror"));
            }
        }
        controller.abort();
        assert.ok(workers.every(worker => worker.terminations === 1), "late callbacks cannot terminate twice");
        passed++;
    }
    return {
        controller, workers, cleaned,
        run: (parsed = sample) => run(parsed, controller.signal),
        get attempts() { return attempts; },
    };
}

// Every controlled event has already been delivered. A broken handler that
// leaves its promise pending must fail the test even with an empty event loop.
function settled(pending) {
    return Promise.race([pending, new Promise((_, reject) => {
        setImmediate(() => reject(new Error("Test reached the next turn without promise settlement")));
    })]);
}

async function main() {
    for (const seed of [undefined, 0, 7]) {
        const parsed = parseDSL("algo grid\n" + (seed === undefined ? "" : `seed ${seed}\n`) + "room Study area=100");
        parsed.warnings.push("sample parser warning");
        const expected = await optimizeParsed(parsed);
        const env = environment();
        const pending = env.run(parsed);
        const [worker] = env.workers;
        assert.equal(getEventListeners(env.controller.signal, "abort").length, 1);
        assert.notEqual(worker.request, parsed);
        worker.deliver();
        assert.deepEqual(await settled(pending), expected);
        assert.deepEqual(worker.replies, [{ result: expected }]);
        assert.equal(expected.seed, seed ?? 42);
        assert.ok(expected.warnings.includes("sample parser warning"));
        env.cleaned();
    }
    {
        const env = environment();
        env.controller.abort();
        await assert.rejects(settled(env.run()), { name: "AbortError" });
        assert.equal(env.attempts, 0);
        env.cleaned();
    }
    {
        const original = new DOMException("Worker construction blocked", "SecurityError");
        const env = environment(() => { throw original; });
        await assert.rejects(settled(env.run()), error => error === original);
        assert.equal(env.attempts, 1);
        assert.equal(env.workers.length, 0);
        env.cleaned();
    }
    {
        const env = environment(controller => controller.abort());
        await assert.rejects(settled(env.run()), { name: "AbortError" });
        assert.equal(env.workers[0].posts, 0);
        env.cleaned();
    }
    {
        const env = environment();
        const parsed = { ...sample, modules: [{ ...sample.modules[0], unclonable() {} }] };
        const pending = env.run(parsed);
        const original = env.workers[0].dispatchError;
        assert.equal(original.name, "DataCloneError");
        await assert.rejects(settled(pending), error => error === original);
        env.cleaned();
    }
    {
        const env = environment();
        const parsed = { ...sample, modules: [{ ...sample.modules[0],
            get duringClone() { env.controller.abort(); return true; },
        }] };
        const pending = env.run(parsed);
        assert.equal(env.workers[0].request.modules[0].duringClone, true);
        env.workers[0].handlers.message({ data: { result: {} } });
        await assert.rejects(settled(pending), { name: "AbortError" });
        env.cleaned();
    }
    {
        const env = environment();
        const pending = env.run();
        env.controller.abort();
        env.workers[0].handlers.error({ message: "error queued before abort" });
        await assert.rejects(settled(pending), { name: "AbortError" });
        env.cleaned();
    }
    {
        const env = environment();
        const pending = env.run();
        env.workers[0].onerror({ message: "worker script failed to load" });
        await assert.rejects(settled(pending), /worker script failed to load/);
        env.cleaned();
    }
    {
        const env = environment();
        const pending = env.run();
        env.workers[0].onmessageerror(new Event("messageerror"));
        await assert.rejects(settled(pending), /result could not be decoded/);
        env.cleaned();
    }
    {
        const env = environment();
        const pending = env.run();
        const [worker] = env.workers;
        worker.receiver.onmessageerror(new Event("messageerror"));
        await assert.rejects(settled(pending), /could not decode its request/);
        assert.deepEqual(worker.replies, [{ error: "Grid worker could not decode its request" }]);
        env.cleaned();
    }
    for (const data of [null, undefined, "bad", {}, { result: null }, { result: 0 }, { result: undefined },
        { result: {}, error: "both fields" }, Object.create({ result: {} }), Object.create({ error: "inherited" })]) {
        const env = environment();
        const pending = env.run();
        // Inject inherited fields at the host: structuredClone itself erases them.
        env.workers[0].onmessage({ data });
        await assert.rejects(settled(pending), /Invalid grid worker response/);
        env.cleaned();
    }
    for (const error of ["", null, 0]) {
        const env = environment();
        const pending = env.run();
        env.workers[0].receiver.postMessage({ error });
        await assert.rejects(settled(pending), /Grid worker failed/);
        env.cleaned();
    }
    for (const [thrown, message] of [
        ["solver threw a string", "solver threw a string"], [new Error("solver failed"), "solver failed"],
        [null, "Grid worker failed"], [0, "0"], [Object.create(null), "Grid worker failed"],
    ]) {
        const env = environment();
        const pending = env.run();
        const [worker] = env.workers;
        worker.receiver.optimizeGrid = () => { throw thrown; };
        worker.deliver();
        await assert.rejects(settled(pending), { message });
        assert.deepEqual(worker.replies, [{ error: message }]);
        env.cleaned();
    }
    {
        const env = environment();
        const pending = env.run({ ...sample, modules: [{ ...sample.modules[0], area: 0 }] });
        env.workers[0].deliver();
        await assert.rejects(settled(pending), /area must be finite and greater than zero/);
        env.cleaned();
    }
    {
        const env = environment();
        const pending = env.run();
        const [worker] = env.workers;
        worker.receiver.optimizeGrid = () => ({});
        worker.receiver.gridResultToLayout = () => ({ unclonable() {} });
        worker.deliver();
        assert.equal(worker.replies.length, 1);
        const message = worker.replies[0].error;
        assert.ok(typeof message === "string" && message.length > 0);
        await assert.rejects(settled(pending), { message });
        env.cleaned();
    }
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
