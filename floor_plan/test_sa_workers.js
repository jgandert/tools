const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const production = require("./sa_optimized.js");

const source = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
let passed = 0;
function equal(actual, expected, message) {
    assert.deepEqual(actual, expected, message);
    passed++;
}
async function rejects(promise, predicate) {
    await assert.rejects(promise, predicate);
    passed++;
}

function environment(failedConstructor = 0) {
    const workers = [], allocated = [], revoked = [], listeners = new Set();
    let constructors = 0;
    const failure = new DOMException("Worker construction blocked", "SecurityError");
    const signal = {
        aborted: false,
        addEventListener(type, callback) { assert.equal(type, "abort"); listeners.add(callback); },
        removeEventListener(type, callback) { assert.equal(type, "abort"); listeners.delete(callback); },
        abort() { this.aborted = true; for (const callback of [...listeners]) callback(); },
    };
    class ControlledWorker {
        constructor(url) {
            if (++constructors === failedConstructor) throw failure;
            this.url = url;
            this.terminations = 0;
            this.posts = [];
            workers.push(this);
        }
        postMessage(payload) { structuredClone(payload); this.posts.push(payload); }
        terminate() { this.terminations++; }
    }
    class ControlledURL extends URL {}
    ControlledURL.createObjectURL = () => {
        const url = `blob:controlled-${allocated.length}`;
        allocated.push(url);
        return url;
    };
    ControlledURL.revokeObjectURL = url => { revoked.push(url); };
    const api = vm.runInNewContext(source + "\n({ _runTasksInWorkers, WORKER_SOURCE });", {
        navigator: { hardwareConcurrency: 2 }, Worker: ControlledWorker,
        URL: ControlledURL, Blob, DOMException, console,
        __filename: require.resolve("./sa_optimized.js"),
    });
    const run = tasks => api._runTasksInWorkers(tasks, signal);
    const reply = (index, data) => workers[index].onmessage({ data });
    function cleaned(expectedWorkers, expectedUrls = 1) {
        equal(workers.length, expectedWorkers, "all successfully constructed workers are tracked");
        equal(workers.map(worker => worker.terminations), new Array(expectedWorkers).fill(1),
            "each worker terminates exactly once");
        equal(allocated.length, expectedUrls, "one bootstrap URL belongs to the pool");
        equal(revoked, allocated, "every allocated URL is revoked exactly once");
        equal(listeners.size, 0, "settlement removes the abort listener");
    }
    return { api, workers, signal, failure, run, reply, cleaned };
}
const task = (seed, poison = false) => ({
    modules: [{ id: "Study" }, { id: "Kitchen" }, { id: "K" }],
    config: { seed, ...(poison ? { unclonable: () => {} } : {}) },
    phantoms: [{ id: "outside" }],
});

async function main() {
    for (const tasks of [[], [task(0)]]) {
        const env = environment();
        env.signal.abort();
        await rejects(env.run(tasks), error => error.name === "AbortError");
        env.cleaned(0, 0);
    }
    {
        const env = environment();
        equal(Array.from(await env.run([])), [], "empty work resolves without resources");
        env.cleaned(0, 0);
    }
    for (const constructor of [1, 2]) {
        const env = environment(constructor);
        await rejects(env.run([task(0), task(1)]), error => error === env.failure);
        env.cleaned(constructor - 1);
    }
    for (const poisonedTask of [0, 1, 2]) {
        const env = environment();
        const pending = env.run([task(0, poisonedTask === 0), task(1, poisonedTask === 1), task(2, poisonedTask === 2)]);
        const rejected = rejects(pending, error => error.name === "DataCloneError");
        if (poisonedTask === 2) env.reply(0, { ok: true, result: 0 });
        await rejected;
        env.reply(1, { ok: true, result: "late" });
        env.cleaned(2);
    }
    for (const event of ["onerror", "onmessageerror"]) {
        const env = environment();
        const pending = env.run([task(0), task(1)]);
        const rejected = rejects(pending, /SA worker/);
        env.workers[0][event]({ message: "communication failed" });
        await rejected;
        env.reply(1, { ok: true, result: "late" });
        env.cleaned(2);
    }
    for (const message of [undefined, { ok: false, error: "task failed" }]) {
        const env = environment();
        const pending = env.run([task(0)]);
        const rejected = rejects(pending, /SA worker failed/);
        env.reply(0, message);
        await rejected;
        env.cleaned(1);
    }
    {
        const env = environment();
        const pending = env.run([task(0), task(1), task(2)]);
        const rejected = rejects(pending, error => error.name === "AbortError");
        env.signal.abort();
        await rejected;
        env.reply(0, { ok: true, result: "late" });
        env.cleaned(2);
    }
    {
        const env = environment();
        const pending = env.run([task(0), task(1), task(2), task(3)]);
        for (const index of [1, 1, 0, 1]) {
            const sent = env.workers[index].posts.at(-1);
            equal([sent.config.forceWorkers, sent.config.disableWorkers], [false, true], "no nested worker fan-out");
            equal(sent.phantoms[0].id, "outside", "phantoms cross the worker boundary");
            env.reply(index, { ok: true, result: sent.config.seed });
        }
        equal(Array.from(await pending), [0, 1, 2, 3], "completion order does not change result order");
        env.cleaned(2);
    }
    {
        const replies = [];
        class Receiver extends EventTarget {
            postMessage(message) { replies.push(message); }
        }
        const receiver = new Receiver();
        vm.runInNewContext(environment().api.WORKER_SOURCE, { self: receiver });
        receiver.dispatchEvent(new Event("messageerror"));
        equal(replies.length, 1, "task decoding failures produce a worker failure reply");
        equal(replies[0].ok, false, "task decoding uses the normal failure protocol");
    }
    {
        let consumed = 0;
        function* entries(repaired = false, unsatisfied = false) {
            for (let i = 0; i < 11; i++) {
                consumed++;
                yield { result: { cost: 100 - i, repairAttempted: repaired, tag: i },
                    unsatisfied: unsatisfied ? [{ roomId: "Study", type: "connect" }] : [] };
            }
        }
        equal(production._selectRequiredBest(entries()).tag, 3, "the inclusive natural lookahead selects attempt three");
        equal(consumed, 4, "later worker verdicts are not evaluated");
        consumed = 0;
        equal(production._selectRequiredBest(entries(true)).tag, 10, "repaired successes do not start a deadline");
        equal(consumed, 11, "every repaired-only attempt is examined");
        consumed = 0;
        equal(production._selectRequiredBest(entries(false, true)).tag, 10, "all-unsatisfied attempts remain eligible");
        equal(consumed, 11, "every unsatisfied attempt is examined");
        const costs = [100, 200, 300, 400, 90, 80, 70, 70, 1];
        const fixture = costs.map((cost, tag) => ({ result: { cost, tag, repairAttempted: tag === 0 },
            unsatisfied: tag > 0 && tag < 4 ? [{ roomId: "Study", type: "at" }] : [] }));
        equal(production._selectRequiredBest(fixture).tag, 6,
            "a later natural success starts its own window and exact ties keep the earlier attempt");
    }
    if (typeof Worker !== "undefined") {
        const config = { seed: 7, initial_t: 2, min_t: 0.1, cooling_rate: 0.5,
            iter: 1, k: 1, requiredMaxRetries: 1 };
        for (const dsl of [
            "room Study area=100\nroom Kitchen area=100\nroom K area=100\nStudy connect Kitchen cwl=1000 required\nStudy far Kitchen\nStudy at north",
            "room Study area=100\nStudy not at north required",
        ]) {
            const parsed = parseDSL(dsl);
            equal(parsed.errors, [], "native parity fixture is valid parser input");
            const original = JSON.stringify(parsed.modules);
            const serial = await production.wongLiuSimulatedAnnealing(parsed.modules, { ...config, disableWorkers: true });
            const parallel = await production.wongLiuSimulatedAnnealing(parsed.modules, { ...config, forceWorkers: true });
            equal(parallel, serial, "native production worker and serial paths return identical complete results");
            equal(JSON.stringify(parsed.modules), original, "normalization does not mutate caller rules");
        }
    }
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
