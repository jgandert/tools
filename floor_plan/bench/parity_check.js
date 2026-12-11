// Compare complete delivered results from serial and observed worker execution.
// Usage: [LO_PATH=<snapshot>] bun bench/parity_check.js [k] [seed...]
const { isDeepStrictEqual, types } = require("node:util");
const { parseDefaultExampleHtml, readDefaultExample } = require("../default_example_cli.js");
const { parseDSL } = require("../parser.js");
const { parseEffortAndSeeds, seedLabel, checkedFailures, hasRequiredRules, withoutSolverLogs } = require("./sa_bench.js");

function snapshotSerialResult(result) {
    const snapshot = structuredClone(result);
    if (!isDeepStrictEqual(result, snapshot)) throw new Error("Serial solver result changes under structured cloning; cannot retain an exact parity reference");
    // A structured clone of shared memory still aliases the solver's bytes.
    // Reject it before the worker runs. Map keys, views and Error causes can
    // retain shared memory even when the enclosing object has no enumerable data.
    const pending = [snapshot], seen = new Set();
    while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== "object" || seen.has(value)) continue;
        seen.add(value);
        if (types.isSharedArrayBuffer(value) || ((ArrayBuffer.isView(value) || value instanceof WebAssembly.Memory)
            && types.isSharedArrayBuffer(value.buffer))) {
            throw new Error("Cannot retain an independent parity snapshot of solver results containing shared memory");
        }
        if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) continue;
        if (value instanceof Map) for (const [key, entry] of value) pending.push(key, entry);
        else if (value instanceof Set) for (const entry of value) pending.push(entry);
        else for (const key of Object.getOwnPropertyNames(value)) pending.push(Object.getOwnPropertyDescriptor(value, key).value);
    }
    return snapshot;
}

function checkResult(result, seed, required) {
    if (!result || !Number.isFinite(result.cost) || result.cost < 0 || !Array.isArray(result.npe) || !Array.isArray(result.layout)) {
        throw new Error(`Invalid solver result for seed ${seedLabel(seed)}`);
    }
    checkedFailures(result, required, `Seed ${seedLabel(seed)}`);
}

async function runParity(args = [], { readHtml = null, solve = null, writeLine = console.log } = {}) {
    if (typeof solve !== "function") throw new Error("runParity requires an explicit solver; use the CLI for observed worker parity");
    const { k = 2, seeds } = parseEffortAndSeeds(args, [42, 43]);
    const { dsl, parsed } = readHtml ? parseDefaultExampleHtml(readHtml()) : readDefaultExample();
    if (!parsed.modules.length) throw new Error("The default example contains no rooms to compare");

    let allMatch = true;
    for (const seed of seeds) {
        const run = async forceWorkers => {
            const { modules, config } = parseDSL(dsl);
            const required = hasRequiredRules(modules);
            const result = await solve(modules, { iter: 1, ...config, k, seed, forceWorkers, disableWorkers: !forceWorkers });
            checkResult(result, seed, required);
            return result;
        };
        const sequential = snapshotSerialResult(await run(false));
        const worker = await run(true);
        const same = isDeepStrictEqual(sequential, worker);
        allMatch &&= same;
        const labels = result => (result.unsatisfied ?? []).map(failure => `${failure.roomId}.${failure.type}`).join(",");
        writeLine(`seed ${seedLabel(seed)} k=${k} ${same ? "MATCH" : "MISMATCH"}`);
        writeLine(`  seq cost=${sequential.cost} unsat=[${labels(sequential)}]`);
        writeLine(`  par cost=${worker.cost} unsat=[${labels(worker)}]`);
        if (!same) {
            const keys = new Set([...Object.keys(sequential), ...Object.keys(worker)]);
            const differing = [...keys].filter(key => Object.hasOwn(sequential, key) !== Object.hasOwn(worker, key)
                || !isDeepStrictEqual(sequential[key], worker[key]));
            writeLine(`  differing fields: ${differing.join(", ")}`);
            writeLine(`  seq npe=${sequential.npe.join(" ")}`);
            writeLine(`  par npe=${worker.npe.join(" ")}`);
        }
    }
    writeLine(`PARITY ${allMatch ? "OK" : "FAILED"}`);
    return allMatch;
}

function hasTaskFields(packet) {
    return packet !== null && typeof packet === "object" && !types.isProxy(packet)
        && ["scriptUrl", "modules", "config", "phantoms"].every(field => Object.hasOwn(packet, field));
}

function captureSubmission(args) {
    const options = args[1];
    if (options == null) {
        args[0] = structuredClone(args[0]);
        return;
    }
    // Web Worker accepts either a sequence or a dictionary. Observe its
    // transfer getter or iterator once, before any packet getters run.
    const iterator = options[Symbol.iterator];
    const asList = iterator != null;
    const sequence = asList ? { [Symbol.iterator]: () => Reflect.apply(iterator, options, []) } : options.transfer;
    const handles = [];
    if (sequence !== undefined) for (const handle of sequence) {
        // The native sequence conversion stops at its first primitive entry.
        if (Object(handle) !== handle) throw new TypeError("Worker transfer entries must be objects");
        handles.push(handle);
    }
    // Capturing both together preserves aliases between the packet and every
    // transferred handle, including handles reachable only through a view.
    const [packet, forwarded] = structuredClone([args[0], handles], { transfer: handles });
    args[0] = packet;
    args[1] = asList ? forwarded : { transfer: forwarded };
}

function isOptimizerTask(packet) {
    return typeof packet?.scriptUrl === "string" && packet.scriptUrl.length > 0
        && Array.isArray(packet.phantoms) && packet.config?.disableWorkers === true && packet.config.forceWorkers === false
        && Array.isArray(packet.modules);
}

// The CLI starts with parsed plain data. Compare every optimizer-facing room
// and rule value, omitting only nested/grid declarations outside raw SA.
function workerPlan(modules) {
    return modules.map(module => {
        const room = { ...module };
        delete room.inside; delete room.shape; delete room.shapeRequired;
        if (room.rules) room.rules = room.rules.map(rule => {
            const copy = { ...rule };
            if (copy.target !== undefined && !Array.isArray(copy.target)) copy.target = [copy.target];
            if (copy.dir !== undefined && !Array.isArray(copy.dir)) {
                const text = typeof copy.dir === "string" ? copy.dir.trim() : "";
                copy.dir = text ? text.split(/\s+/) : [];
            }
            return copy;
        });
        return room;
    });
}

function workerSettings(config) {
    const settings = { ...config };
    for (const field of ["algo", "shapes", "shapeRequired", "forceWorkers", "disableWorkers", "seed"]) delete settings[field];
    return settings;
}

function matchesPlan(packet, run) {
    // Attempt zero keeps the requested seed. Restart zero uses its uint32
    // stream label. Later retries can legitimately have other seeds.
    if ((packet.config.seed !== run.seed && packet.config.seed !== (run.seed >>> 0)) || packet.phantoms.length
        || !isDeepStrictEqual(workerPlan(packet.modules), run.modules)) return false;
    const settings = workerSettings(packet.config);
    return run.settings.some(expected => isDeepStrictEqual(settings, expected));
}

function observeCompletion(worker, run) {
    const ids = new Set(run.ids);
    const receive = ({ data }) => {
        const result = data?.result;
        // A startup or echo worker can accept arbitrary packets. A completed
        // native optimization replies with cost, expression and delivered rooms.
        if (data?.ok === true && Number.isFinite(result?.cost) && Array.isArray(result.npe) && Array.isArray(result.layout)
            && result.layout.length === ids.size && result.layout.every(room => ids.has(room?.id))
            && new Set(result.layout.map(room => room.id)).size === ids.size) run.completed = true;
    };
    worker.addEventListener("message", receive);
    run.stopListening = () => worker.removeEventListener("message", receive);
}

async function main() {
    if (typeof globalThis.Worker !== "function") throw new Error("Worker parity requires a native Worker runtime; run this command with Bun");
    const prototype = globalThis.Worker.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "postMessage");
    const originalPost = prototype.postMessage, writeLine = console.log;
    const receiverGetter = Object.getOwnPropertyDescriptor(prototype, "onmessage")?.get;
    let active = null;
    try {
        // Install before loading a snapshot that may retain the native method.
        prototype.postMessage = function (...args) {
            const run = active;
            if (!run || !hasTaskFields(args[0])
                || (args[1] != null && Object(args[1]) !== args[1])) return Reflect.apply(originalPost, this, args);
            // The native method rejects a borrowed receiver before touching any
            // arguments. Preserve that error before moving caller-owned handles.
            if (receiverGetter) {
                try { Reflect.apply(receiverGetter, this, []); }
                catch { return Reflect.apply(originalPost, this, args); }
            }
            captureSubmission(args);
            const task = isOptimizerTask(args[0]);
            // A native send detaches private transfer handles. Compare while
            // they are still readable, then record only a successful send.
            const matches = task && run.forced && !run.stopListening && matchesPlan(args[0], run);
            const result = Reflect.apply(originalPost, this, args);
            if (task) run.dispatched = true;
            if (matches) observeCompletion(this, run);
            return result;
        };
        const { wongLiuSimulatedAnnealing: solve } = require(process.env.LO_PATH || "../sa_optimized.js");
        const matched = await runParity(process.argv.slice(2), {
            writeLine,
            solve: async (modules, config) => {
                // A snapshot owns its input and can change both worker switches.
                const expected = workerSettings(config);
                const settings = [expected];
                // A no-hard-rule restart task performs one slice of the authored
                // iteration budget. Required attempt zero keeps the outer config.
                if ((config.restarts ?? 1) > 1) settings.push({ ...expected, restarts: 1,
                    iter: Math.max(1, (config.iter ?? 1) / config.restarts) });
                const run = { ids: modules.map(room => room.id), modules: structuredClone(workerPlan(modules)),
                    settings: structuredClone(settings), seed: config.seed, forced: config.forceWorkers,
                    dispatched: false, completed: false, stopListening: null };
                active = run;
                try {
                    const result = await withoutSolverLogs(() => solve(modules, config), true);
                    if (!run.forced && run.dispatched) throw new Error("The serial reference unexpectedly dispatched worker tasks");
                    if (run.forced && !run.stopListening) throw new Error("Worker parity was not exercised: the forced-worker solve dispatched no task for this plan");
                    if (run.forced && !run.completed) throw new Error("Worker parity was not exercised: the worker returned no optimization result for this plan");
                    return result;
                } finally {
                    active = null;
                    run.stopListening?.();
                }
            },
        });
        if (!matched) process.exitCode = 1;
    } finally {
        if (descriptor) Object.defineProperty(prototype, "postMessage", descriptor);
        else delete prototype.postMessage;
    }
}

module.exports = { runParity };
if (require.main === module) main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
