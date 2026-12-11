const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const context = { module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\nmodule.exports = { calculateRoomGeometryPenalty, saRoundedFraction };", context);
const { calculateRoomGeometryPenalty: price, saRoundedFraction } = context.module.exports;
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }

async function main() {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "test_fixtures/sa_room_prices.json"), "utf8"));
    for (const sample of fixture.cases) {
        const expected = sample.expected === "inf" ? Infinity : sample.expected === "-inf" ? -Infinity : sample.expected;
        equal(price(sample.room, sample.module, {}, sample.cwm), expected, sample.label);
    }
    equal(price({ w: 1e308, h: Number.MIN_VALUE }, { ratio: 1 }), 0, "a fixed ratio disables the soft aspect limit even for an infinite computed aspect");
    equal(price({ w: 1e308, h: 1e308 }, { area: 1 }, {}, 0), 0, "a zero multiplier contributes no geometry charge");
    equal(price({ w: 2, h: 5 }, { area: 12, ratioMax: 2, sideMin: 3 }),
        (1 + (.5 + .25) * 2500000 + (1 / 3 + (1 / 3) ** 2) * 10000000), "ordinary finite geometry retains the existing arithmetic order");

    // Exact midpoint controls for the rare fraction conversion, independent
    // of the room formulas and of the floating estimate that triggered it.
    const unit = 1n << 1074n;
    equal(saRoundedFraction(1n, 2n * unit), 0, "the half-minimum tie rounds to the even zero");
    equal(saRoundedFraction(3n, 2n * unit), 2 * Number.MIN_VALUE, "the next subnormal midpoint rounds to the even endpoint");
    equal(saRoundedFraction(5n, 2n * unit), 2 * Number.MIN_VALUE, "the following subnormal midpoint rounds down to even");
    const overflowMidpoint = (1n << 1024n) - (1n << 970n);
    equal(saRoundedFraction(overflowMidpoint - 1n, 1n), Number.MAX_VALUE, "the final finite interval survives");
    equal(saRoundedFraction(overflowMidpoint, 1n), Infinity, "the overflow midpoint rounds to infinity");

    const modules = [
        { id: "A", area: Number.MIN_VALUE, ratio: Number.MIN_VALUE, rules: [{ type: "at", dir: ["north"], required: true }] },
        { id: "B", area: 1, ratio: 1 },
    ];
    const config = { canvasW: 1, canvasH: 1, initial_t: 1, min_t: 1, seed: 42, requiredMaxRetries: 0, disableWorkers: true };
    const serial = await sa.wongLiuSimulatedAnnealing(modules, config);
    equal(serial.cost, 1, "a legal subnormal fixed-ratio room no longer poisons a finite public solve");
    equal(serial.breakdown.roomPenalty, 0, "the finite delivered geometry has no fictitious aspect charge");
    if (typeof Worker === "function") {
        const post = Worker.prototype.postMessage; let calls = 0;
        try {
            Worker.prototype.postMessage = function (...args) { calls++; return Reflect.apply(post, this, args); };
            const parallel = await sa.wongLiuSimulatedAnnealing(modules, { ...config, disableWorkers: false, forceWorkers: true });
            equal(parallel, serial, "native workers return the same repaired exceptional geometry result");
            equal(calls, 1, "the numerical worker check posts an actual task");
        } finally { Worker.prototype.postMessage = post; }
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
