const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const engine = require("./sa_optimized.js");
const source = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
const rooms = ["A", "B", "C"].map(id => ({ id, area: 100, w: 10, h: 10, rules: [] }));
const fast = { initial_t: 2, min_t: 0.1, cooling_rate: 0.5, k: 0.125, iter: 0.125, requiredMaxRetries: 0, disableWorkers: true };
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
async function rejects(promise, predicate) { await assert.rejects(promise, predicate); passed++; }

function context(extra = {}) {
    /** @type {import("node:vm").Context} */
    const scope = { console: { log() {}, warn() {} }, performance, setTimeout, DOMException,
        navigator: { hardwareConcurrency: 2 }, ...extra };
    const api = vm.runInNewContext(source + `\n({
        wongLiuSimulatedAnnealing, _runSingleSA, _runWithRestarts, mulberry32,
        deriveSaSeed, WORKER_TASK_WINDOW,
        setWorkerRunner: runner => { _runTasksInWorkers = runner; },
        wrapVerdict: wrapper => { checkRequiredSatisfied = wrapper(checkRequiredSatisfied); }
    });`, scope);
    return { scope, api };
}

async function main() {
    const invalid = {
        k: [0, -1, NaN, Infinity, null], iter: [0, -1, NaN, Infinity, null],
        initial_t: [0, -1, NaN, Infinity, null], min_t: [0, -1, NaN, Infinity, null],
        cooling_rate: [0, -1, 1, 1.1, NaN, Infinity, null],
        requiredMaxRetries: [-1, 1.5, NaN, Infinity, null, Number.MAX_SAFE_INTEGER],
        restarts: [-1, 1.5, NaN, Infinity, null, Number.MAX_SAFE_INTEGER + 1],
        seed: [1.5, NaN, Infinity, null],
    };
    const runners = [engine.wongLiuSimulatedAnnealing, engine._runWithRestarts, engine._runSingleSA];
    for (const runner of runners) {
        for (const [name, values] of Object.entries(invalid)) {
            for (const value of values) {
                await rejects(runner(rooms, { ...fast, [name]: value }), error => error instanceof RangeError && error.message.includes(name));
            }
        }
        for (const count of [0, 1, 2, 3]) {
            const controller = new AbortController();
            controller.abort("custom reason");
            await rejects(runner(rooms.slice(0, count), fast, controller.signal), error => error.name === "AbortError");
        }
        for (const effort of [
            { k: 1e308, iter: 2 }, { k: 3e15, iter: 2 },
            { k: Number.MIN_VALUE, iter: Number.MIN_VALUE },
        ]) {
            await rejects(runner(rooms, { ...fast, ...effort }), error => /effective moves/.test(error.message));
        }
        await rejects(runner(rooms, { ...fast, initial_t: 1e300, cooling_rate: 1 - Number.EPSILON }),
            error => /recovery count/.test(error.message));
    }
    {
        const quiet = context().api;
        const ordinary = await quiet.wongLiuSimulatedAnnealing(rooms, fast);
        const zeroRestarts = await quiet.wongLiuSimulatedAnnealing(rooms, { ...fast, restarts: 0 });
        equal(JSON.stringify(ordinary), JSON.stringify(zeroRestarts), "zero restarts retains one run");
        const skipped = await quiet._runSingleSA(rooms, { ...fast, initial_t: 0.1 });
        equal(skipped.layout.length, 3, "equal positive start and minimum temperatures allow zero plateaus");
        const tiny = await quiet._runSingleSA(rooms, { ...fast, initial_t: 2 * Number.MIN_VALUE, min_t: Number.MIN_VALUE, cooling_rate: 0.85 });
        equal(tiny.layout.length, 3, "a subnormal temperature that cannot decrease terminates");
        equal(Number.isFinite(tiny.cost), true, "subnormal cooling still returns finite geometry cost");
    }
    {
        const api = context().api;
        function reference(seed) {
            let state = BigInt(seed) & 0xffffffffn;
            return () => {
                state = (state + 0x6d2b79f5n) & 0xffffffffn;
                let value = Number(state);
                value = Math.imul(value ^ value >>> 15, value | 1);
                value ^= value + Math.imul(value ^ value >>> 7, value | 61);
                return (value ^ value >>> 14) >>> 0;
            };
        }
        for (const seed of [0, -1, 42, 2 ** 100]) {
            const actual = api.mulberry32(seed), expected = reference(seed);
            for (let i = 0; i < 8; i++) equal(actual() * 4294967296, expected(), "seed words follow exact modulo-32-bit state");
        }
        const long = api.mulberry32(42);
        let word;
        for (let i = 0; i < 4917759; i++) word = long() * 4294967296;
        equal(word, 2345769536, "the state does not lose low bits after millions of draws");
        for (const increment of [0x9E3779B1, 0x17A4B3C1]) {
            const derived = [0, 1, 2, 3].map(index => api.deriveSaSeed(2 ** 100, index, increment));
            equal(new Set(derived).size, 4, "large integral base seeds retain independent adjacent streams");
            for (const index of [0, 1, 0xffffffff, Number.MAX_SAFE_INTEGER - 1]) {
                const expected = Number((BigInt(-17) + BigInt(index) * BigInt(increment)) & 0xffffffffn);
                equal(api.deriveSaSeed(-17, index, increment), expected, "large run indices use modular offsets without floating rounding");
            }
        }
    }
    // Advance a controlled clock by one millisecond per read. A real task yield
    // delivers cancellation; resolved promises alone cannot satisfy this gate.
    for (const scenario of ["plateaus", "attempts", "restarts"]) {
        const controller = new AbortController();
        let ticks = 0, yields = 0;
        const { api } = context({ performance: { now: () => ticks++ }, setTimeout(callback) {
            yields++;
            controller.abort();
            queueMicrotask(callback);
            return 0;
        } });
        let pending;
        if (scenario === "plateaus") {
            pending = api._runSingleSA(rooms.slice(0, 2), { ...fast, initial_t: 10, min_t: 5, cooling_rate: 0.99997 }, controller.signal);
        } else if (scenario === "attempts") {
            const one = [{ ...rooms[0], rules: [{ type: "not_at", dir: "north", required: true }] }];
            pending = api.wongLiuSimulatedAnnealing(one, { ...fast, requiredMaxRetries: 4096 }, controller.signal);
        } else {
            pending = api._runWithRestarts(rooms, { ...fast, initial_t: 0.1, restarts: 512 }, controller.signal);
        }
        await rejects(pending, error => error.name === "AbortError");
        equal(yields, 1, `${scenario} shares one cancellation deadline across short work units`);
    }
    for (const required of [false, true]) {
        const controller = new AbortController();
        const { api } = context();
        const windows = [];
        api.setWorkerRunner(async tasks => {
            windows.push(tasks.length);
            controller.abort();
            throw new DOMException("Cancelled", "AbortError");
        });
        const config = { ...fast, disableWorkers: false, forceWorkers: true,
            ...(required ? { requiredMaxRetries: Number.MAX_SAFE_INTEGER - 1 } : { restarts: Number.MAX_SAFE_INTEGER }) };
        const modules = required ? [{ ...rooms[0], rules: [{ type: "at", dir: "north", required: true }] }] : rooms;
        const pending = required ? api.wongLiuSimulatedAnnealing(modules, config, controller.signal)
            : api._runWithRestarts(modules, config, controller.signal);
        await rejects(pending, error => error.name === "AbortError");
        equal(windows, [api.WORKER_TASK_WINDOW], "huge run counts allocate only the first bounded task window");
    }
    {
        const { api } = context();
        const indices = new Map(Array.from({ length: 33 }, (_, index) => [api.deriveSaSeed(7, index, 0x17A4B3C1), index]));
        const windows = [];
        let checked = 0;
        api.wrapVerdict(verdict => (...args) => { checked++; return verdict(...args); });
        api.setWorkerRunner(async tasks => {
            windows.push(tasks.length);
            return tasks.map(task => {
                const tag = indices.get(task.config.seed);
                return { tag, cost: tag === 12 || tag === 13 ? 70 : tag > 13 ? 1 : 200 - tag,
                    layout: [{ id: "A", x: 0, y: tag < 10 ? 1 : 0, w: 10, h: 10, centerX: 5, centerY: 5 }] };
            });
        });
        const modules = [{ ...rooms[0], rules: [{ type: "at", dir: "north", required: true }] }];
        const result = await api.wongLiuSimulatedAnnealing(modules, { ...fast, seed: 7, requiredMaxRetries: 32,
            disableWorkers: false, forceWorkers: true });
        equal(result.tag, 12, "a lookahead crossing windows keeps the earliest exact tie");
        equal(checked, 14, "absolute attempt indices preserve the inclusive natural-success deadline");
        equal(windows, [11, 11], "completed lookahead avoids constructing future windows");
    }
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
