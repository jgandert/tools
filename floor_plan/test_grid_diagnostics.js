const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseDSL } = require("./parser.js");
const { optimizeGrid, _internals } = require("./grid_optimizer.js");
const { parseSeedArgs } = require("./bench/seed_args.js");
const { runGridSeeds } = require("./bench/grid_seeds.js");
const { runStageQualityBoth } = require("./bench/stage_quality_both.js");
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
function rejects(fn, pattern, message) { assert.throws(fn, pattern, message); passed++; }
const silent = () => {};
const ordinaryDsl = "room A area=37\nroom B area=83\nroom C area=19";

for (const token of ["bad", "--unknown", "", " ", "Infinity", "NaN", "1.5", "0x10", "9007199254740993", "1.0000000000000001", "1e-400"]) {
    let reads = 0, solves = 0, spawns = 0;
    rejects(() => runGridSeeds(["42", token], { readDsl: () => { reads++; return ordinaryDsl; },
        solve: () => { solves++; throw new Error("must not run"); }, writeLine: silent }), /exactly representable/,
    "all seed arguments are validated before any file read or solve");
    rejects(() => runStageQualityBoth(["42", token], { spawn: () => { spawns++; throw new Error("must not run"); },
        writeLine: silent, writeError: silent }), /exactly representable/, "wrapper rejects every malformed argument");
    equal([reads, solves, spawns], [0, 0, 0], "invalid arguments have no work side effects");
}
const exactLarge = "1267650600228229401496703205376";
equal(parseSeedArgs(["-0", "-17", "100e-2", exactLarge, "-17"]), [-0, -17, 1, 2 ** 100, -17],
    "signed zero, exact decimal exponent, large integer and repeated seeds are retained");
const defaults = [1, 2];
const selectedDefaults = parseSeedArgs([], defaults); selectedDefaults.push(3);
equal(defaults, [1, 2], "defaults are copied");
let invalidSolves = 0;
rejects(() => runGridSeeds(["1"], { readDsl: () => "room a area=100 shape=rect:required\nthis is invalid",
    solve: () => { invalidSolves++; throw new Error("must not run"); }, writeLine: silent }), /DSL errors:.*\n.*Line 2/,
"a partially parsed DSL fails before solving");
equal(invalidSolves, 0, "parser errors cannot silently drop required interests");

function fixedResult(dsl, cells, W, H) {
    const parsed = parseDSL(dsl);
    equal(parsed.errors, [], "test DSL is valid");
    const rooms = _internals.compileRooms(parsed.modules, parsed.config, []);
    for (const room of rooms) room.quota = cells.filter(cell => cell === room.index).length || 1;
    const state = _internals.makeState(W, H, 1, 1, rooms);
    state.cells.set(cells);
    return { state, activeIdxs: rooms.map(room => room.index), unsatisfied: [], warnings: [] };
}
const hardRectangle = fixedResult("room A area=4 shape=rect:required", [0, 0, 0, 0], 2, 2);
const good = runGridSeeds(["1"], { readDsl: () => "room A area=4 shape=rect:required", solve: () => hardRectangle, writeLine: silent });
equal(good.required, { satisfied: 1, total: 1 }, "a hard shape is counted as one delivered requirement");
equal(good.ok, true, "satisfied hard rectangle passes");
const ragged = fixedResult("room A area=3 shape=rect:required", [0, 0, 0, -1], 2, 2);
const bad = runGridSeeds(["1"], { readDsl: () => "room A area=3 shape=rect:required", solve: () => ragged, writeLine: silent });
equal(bad.required, { satisfied: 0, total: 1 }, "hard-shape failure cannot create a negative denominator");
equal([bad.ok, bad.rectangles], [false, { nonRect: 1, total: 1 }], "required and designated rectangularity gates fail on delivered geometry");
const advisoryRagged = fixedResult("room A area=3 shape=rect", [0, 0, 0, -1], 2, 2);
equal(runGridSeeds(["1"], { readDsl: () => "room A area=3 shape=rect", solve: () => advisoryRagged, writeLine: silent }).ok,
    false, "designated rectangularity is independently a gate");
const missing = fixedResult("room A area=1 shape=rect", [-1], 1, 1);
equal(runGridSeeds(["1"], { readDsl: () => "room A area=1 shape=rect", solve: () => missing, writeLine: silent }).rectangles,
    { nonRect: 1, total: 1 }, "an empty designated room is not a rectangle");

const nestedDsl = "room P area=1 shape=rect:required\nroom C area=1 shape=rect:required\nroom T area=1\nP connect T required";
const nested = fixedResult(nestedDsl, [1, 2], 2, 1);
nested.state.rooms[0].childIdxs = [1]; nested.state.rooms[1].parent = 0; nested.activeIdxs = [1, 2];
const nestedSummary = runGridSeeds(["1"], { readDsl: () => nestedDsl, solve: () => nested, writeLine: silent });
equal(nestedSummary.required, { satisfied: 3, total: 3 }, "logical parent rule and shape plus active child shape are each counted once");
equal(nestedSummary.quota.count, 2, "quota samples include active leaves, not logical parent rows");

const parsed = parseDSL(ordinaryDsl), original = parseDSL(ordinaryDsl);
const actual = optimizeGrid(parsed, { seed: 1 });
assert(!actual.error); passed++;
equal(parsed, original, "production solve preserves the parsed input used across seeds");
const counts = actual.state.rooms.map(() => 0);
for (const cell of actual.state.cells) if (cell >= 0) counts[cell]++;
const deviations = actual.activeIdxs.map(index => Math.abs(counts[index] - actual.state.rooms[index].quota) / actual.state.rooms[index].quota);
const summaries = [];
let reads = 0, clock = 0;
const mixed = runGridSeeds(["1", "2", "1", "3"], { readDsl: () => { reads++; return ordinaryDsl; },
    solve: (_, { seed }) => {
        if (seed === 2) return { error: "construction failed", warnings: [] };
        if (seed === 3) throw new Error("injected solver failure");
        return actual;
    }, writeLine: line => summaries.push(line), now: () => clock++ });
equal([reads, mixed.seeds, mixed.quota.count, mixed.runtimeMean, mixed.ok], [1, [1, 2, 1, 3], 6, 1, false],
    "one input read, repeated successful observations and every attempted runtime are retained");
let expectedSum = 0; for (const deviation of [...deviations, ...deviations]) expectedSum += deviation;
equal([mixed.quota.mean, mixed.quota.worst], [expectedSum / 6, Math.max(...deviations)], "quota averages use actual measured room count");
equal(mixed.failures.length, 2, "all solver failures are reported after processing every requested seed");
equal(summaries.some(line => line.includes("injected solver failure")), true, "thrown solver errors retain seed context");
const unavailableLines = [];
const unavailable = runGridSeeds(["1"], { readDsl: () => ordinaryDsl, solve: () => ({ error: "no layout", warnings: [] }), writeLine: line => unavailableLines.push(line) });
equal([Number.isNaN(unavailable.quota.mean), Number.isNaN(unavailable.quota.worst), unavailable.quota.count], [true, true, 0], "no successful geometry has no quota sample");
equal(unavailableLines.includes("avg quota dev: n/a  worst: n/a"), true, "empty samples print unavailable");

const calls = [];
equal(runStageQualityBoth(["-0", exactLarge, "4", "4"], { spawn: (command, options) => {
    calls.push({ command, options }); return { success: true, exitCode: 0, signalCode: null };
}, writeLine: silent, writeError: silent }), 0, "successful wrapper runs both maintained fixtures");
equal(calls.map(call => call.command.slice(4)), [["-0", exactLarge, "4", "4"], ["-0", exactLarge, "4", "4"]], "wrapper forwards exact original seed spellings and duplicates");
equal(calls.map(call => call.command[3]), ["bench/user.dsl", "bench/user_one_hall.dsl"], "both maintained inputs are selected");
equal(calls.map(call => call.options.cwd), [__dirname + path.sep, __dirname + path.sep], "working directory is the decoded project directory");
const noArgs = [];
runStageQualityBoth([], { spawn: command => { noArgs.push(command); return { success: true, exitCode: 0, signalCode: null }; }, writeLine: silent, writeError: silent });
equal(noArgs.map(command => command.length), [4, 4], "wrapper leaves default seeds with the child");
for (const failure of [{ success: false, exitCode: 7, signalCode: null }, { success: false, exitCode: null, signalCode: "SIGTERM" }, { success: false, exitCode: 0, signalCode: null }]) {
    let attempts = 0; const errors = [];
    const code = runStageQualityBoth(["1"], { spawn: () => { attempts++; return failure; }, writeLine: silent, writeError: line => errors.push(line) });
    equal([code, attempts, errors.length], [failure.exitCode || 1, 1, 1], "child failure stops the wrapper with a nonzero status");
    if (failure.signalCode) equal(errors[0].includes("SIGTERM"), true, "signal termination is described");
}

const tempRoot = path.join(__dirname, "temp"); fs.mkdirSync(tempRoot, { recursive: true });
const directory = fs.mkdtempSync(path.join(tempRoot, "diagnostic-path %20-"));
try {
    const bench = path.join(directory, "bench"); fs.mkdirSync(bench);
    fs.copyFileSync(path.join(__dirname, "bench/stage_quality_both.js"), path.join(bench, "stage_quality_both.js"));
    fs.copyFileSync(path.join(__dirname, "bench/seed_args.js"), path.join(bench, "seed_args.js"));
    fs.copyFileSync(path.join(__dirname, "parser.js"), path.join(directory, "parser.js"));
    fs.writeFileSync(path.join(bench, "stage_quality.js"), 'console.log("CHILD " + process.cwd());\n');
    const wrapper = path.join(bench, "stage_quality_both.js");
    const run = spawnSync(process.execPath, [wrapper, "1"], { encoding: "utf8", timeout: 10000 });
    equal([run.status, run.stderr], [0, ""], "actual wrapper runs from a checkout path containing spaces and percent characters");
    equal(run.stdout.match(/CHILD /g)?.length, 2, "both actual child processes ran in the decoded directory");
    fs.writeFileSync(path.join(bench, "stage_quality.js"), 'process.kill(process.pid, "SIGTERM");\n');
    const killed = spawnSync(process.execPath, [wrapper, "1"], { encoding: "utf8", timeout: 10000 });
    equal([killed.status, killed.stderr.includes("SIGTERM")], [1, true], "a genuinely signalled child fails the real wrapper process");
    fs.copyFileSync(path.join(__dirname, "bench/grid_seeds.js"), path.join(bench, "grid_seeds.js"));
    fs.copyFileSync(path.join(__dirname, "grid_optimizer.js"), path.join(directory, "grid_optimizer.js"));
    fs.writeFileSync(path.join(bench, "user.dsl"), "room A area=10\nroom B area=10\nA connect B cwl=1000000 required\n");
    const printedSeed = "1152921504606846976";
    const gate = spawnSync(process.execPath, [path.join(bench, "grid_seeds.js"), "-0", printedSeed, "-0"], { encoding: "utf8", timeout: 30000 });
    equal(gate.status, 1, "actual CLI propagates a delivered gate failure");
    equal(gate.stdout.includes("required: 0/3"), true, "actual CLI prints every failure before exiting");
    equal(gate.stdout.match(/seed ([^:]+): unsat/g), ["seed -0: unsat", `seed ${printedSeed}: unsat`, "seed -0: unsat"],
        "actual failure labels retain accepted seed spellings for exact reruns");
    fs.writeFileSync(path.join(bench, "user.dsl"), "room A area=10\ninvalid\n");
    const invalid = spawnSync(process.execPath, [path.join(bench, "grid_seeds.js"), "1"], { encoding: "utf8", timeout: 10000 });
    equal([invalid.status, invalid.stderr.includes("DSL errors")], [1, true], "actual CLI rejects malformed DSL");
    const imported = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(bench, "grid_seeds.js"))});require(${JSON.stringify(wrapper)});console.log("IMPORTED");`], { encoding: "utf8", timeout: 10000 });
    equal([imported.status, imported.stdout, imported.stderr], [0, "IMPORTED\n", ""], "importing runners does not read the invalid fixture or launch solvers/children");
} finally { fs.rmSync(directory, { recursive: true, force: true }); }
console.log(`RESULTS: ${passed} passed, 0 failed`);
finishTest();
