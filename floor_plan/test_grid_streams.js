"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, gridResultToLayout } = require("./grid_optimizer.js");
const parse = text => {
    const parsed = parseDSL(text);
    assert.deepEqual(parsed.errors, []);
    return parsed;
};
const plan = parse("algo grid\nroom a area=3\nroom b area=7\nroom c area=5");
const reference = optimizeGrid(plan, { seed: 0, lookahead: 0 });
assert.ok(!reference.error);
const inherited = Object.assign(Object.create({ lookahead: 0 }), { seed: 0 });
const hidden = { seed: 0 };
Object.defineProperty(hidden, "lookahead", { value: 0 });
for (const options of [inherited, hidden]) {
    const result = optimizeGrid(plan, options);
    assert.equal(result.attempt, reference.attempt);
    assert.equal(result.seed, 0);
    assert.deepEqual(result.state.cells, reference.state.cells);
}
let seedReads = 0;
const options = {
    get seed() { assert.strictEqual(this, options); assert.equal(++seedReads, 1); return 0; },
    get lookahead() { assert.strictEqual(this, options); return 0; },
    get unrelated() { throw new Error("unrelated option must not be observed"); },
};
assert.deepEqual(optimizeGrid(plan, options).state.cells, reference.state.cells);
assert.equal(seedReads, 1);

for (const { name, disabled } of [
    { name: "debug", disabled: false }, { name: "debugDump", disabled: undefined }, { name: "stageHook", disabled: undefined },
]) {
    let reads = 0;
    const controls = { seed: 0, lookahead: 0 };
    Object.defineProperty(controls, name, { enumerable: true, get() {
        assert.strictEqual(this, controls);
        assert.equal(++reads, 1, "inactive instrumentation is selected once, outside ordinary search");
        return disabled;
    } });
    const result = optimizeGrid(plan, controls);
    assert.deepEqual(result.state.cells, reference.state.cells);
    assert.equal(reads, 1);
}

const stages = [];
class ObservedOptions {
    #seed = 0;
    get seed() { return this.#seed; }
    get lookahead() { return this.#seed; }
    stageHook(stage) { assert.equal(this.#seed, 0); stages.push(stage); }
}
const observed = optimizeGrid(plan, new ObservedOptions());
assert.deepEqual(observed.state.cells, reference.state.cells);
assert.equal(observed.seed, 0);
assert.equal(gridResultToLayout(observed).seed, 0);
assert.deepEqual(stages, ["growth", "repair", "rectify", "coarse-best", "refine-0", "refine-1", "final-polish", "final"]);
const debug = optimizeGrid(plan, { seed: 0, lookahead: 0, debugDump: -1 });
assert.equal(debug.seed, 0);
assert.deepEqual(debug.state.cells, reference.state.cells);

// A deep-child capacity failure needs a different retry stream. The large
// authored integer has the same low word as zero, including every offset.
const body = ["algo grid", "room wing area=3", "room rest area=100", "inside wing {",
    ...Array.from({ length: 17 }, (_, i) => "room child" + i), "}"].join("\n");
const low = optimizeGrid(parse(body), { seed: 0, lookahead: 0 });
const large = optimizeGrid(parse("seed 1208925819614629174706176\n" + body), { lookahead: 0 });
assert.ok(!low.error && !large.error);
assert.equal(low.seed, 2);
assert.equal(large.seed, low.seed);
assert.equal(large.activeIdxs.length, 18);
assert.deepEqual(large.unsatisfied, []);
assert.deepEqual(large.state.cells, low.state.cells);
const replay = optimizeGrid(parse(body), { seed: large.seed, lookahead: 0, stageHook() {} });
assert.deepEqual(replay.state.cells, large.state.cells);

// Observe the actual affine words consumed by the random generator. Expected
// low bits are calculated independently with exact integer arithmetic.
const source = fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8");
const words = [];
const api = new Function("module", "word", source.replace("function mulberry32(seed) {",
    "function mulberry32(seed) { word(seed);") + "\nreturn module.exports;")({ exports: {} }, value => words.push(value));
const impossible = parse("algo grid\nroom a area=1\nroom b area=1\na far b required");
let streamChecks = 0;
for (const seed of [0, -1, 42, 2 ** 32 - 1, 2 ** 53, 2 ** 80, -(2 ** 100)]) {
    words.length = 0;
    const result = api.optimizeGrid(impossible, { seed, lookahead: 0, stageHook() {} });
    assert.ok(!result.error);
    assert.equal(result.seed, seed);
    assert.equal(words.length, 80);
    assert.equal(new Set(words).size, words.length);
    for (let attempt = 0; attempt < words.length; attempt++) {
        const expected = Number((BigInt(seed) * 9301n + BigInt(attempt) * 49297n) & 0xffffffffn);
        assert.equal(words[attempt], expected);
        streamChecks++;
    }
}
const nested = parse("algo grid\nroom wing area=1\ninside wing {\nroom a area=1\nroom b area=1\n}");
for (const seed of [0, 42, 2 ** 80]) {
    words.length = 0;
    assert.ok(!api.optimizeGrid(nested, { seed, lookahead: 0, stageHook() {} }).error);
    assert.ok(words.length > 2);
    assert.equal(words[0], Number((BigInt(seed) * 9301n) & 0xffffffffn));
    for (let attempt = 0; attempt + 1 < words.length; attempt++) {
        assert.equal(words[attempt + 1], Number((BigInt(seed) * 7349n + BigInt(attempt)) & 0xffffffffn));
        streamChecks++;
    }
}

// Selection still uses the first cheapest equal-hard stream. No option copy
// is needed to evaluate each attempt with the same supported preferences.
const tied = parse("algo grid\nroom a area=1\nroom b area=4\na far b required");
const attempts = [];
for (let seed = 4; seed <= 8; seed++) {
    const result = optimizeGrid(tied, { seed, lookahead: 0, stageHook() {} });
    attempts.push({ result, cost: gridResultToLayout(result).cost });
}
const expected = attempts.slice().sort((a, b) => a.result.shapeUnsatisfied - b.result.shapeUnsatisfied ||
    a.result.unsatisfied.length - b.result.unsatisfied.length || a.cost - b.cost)[0];
const selected = optimizeGrid(tied, { seed: 4, lookahead: 0 });
assert.equal(selected.seed, expected.result.seed);
assert.equal(selected.seed, 6);
assert.equal(gridResultToLayout(selected).cost, expected.cost);

const tooMany = { config: {}, modules: Array.from({ length: 57 }, (_, i) => ({ id: "r" + i, area: 1 })) };
let capacityNameReads = 0;
Object.defineProperty(tooMany.modules[0], "id", { get() { capacityNameReads++; return "r0"; } });
for (const config of [{ seed: 17 }, { seed: 17, stageHook() {} }]) {
    capacityNameReads = 0;
    const result = optimizeGrid(tooMany, config);
    assert.equal(capacityNameReads, 1, "a provable capacity failure is compiled and reported once");
    assert.match(result.error, /57 root rooms exceed the coarse capacity of 56 cells/);
    assert.equal(result.seed, 17);
}
assert.ok(Object.is(optimizeGrid(tooMany, { seed: -0 }).seed, 0), "ordinary offset zero normalizes signed zero");
assert.ok(Object.is(optimizeGrid(tooMany, { seed: -0, stageHook() {} }).seed, -0),
    "an observed single stream retains its explicitly selected seed");
const invalid = { config: {}, modules: [{ id: "invalid", area: 0 }] };
assert.match(optimizeGrid(invalid, { get seed() { throw new Error("preflight must run first"); } }).error, /area must be finite/);
console.log(`Grid options receivers, retry recovery, observed metadata and ${streamChecks} exact random words passed.`);
finishTest();
