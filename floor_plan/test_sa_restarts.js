const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");

let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
const config = { seed: 1, k: 0.1, iter: 1, initial_t: 2, min_t: 1, cooling_rate: 0.5, requiredMaxRetries: 0 };
const source = readFileSync(require.resolve("./sa_optimized.js"), "utf8");

function sevenRooms() {
    const rooms = [..."ABCDEFG"].map((id, i) => ({ id, w: 10 + 2 * i, h: 10 + 3 * i, rules: [] }));
    function rule(id, type, operand, weight) {
        rooms.find(r => r.id === id).rules.push({ type, required: true, weight,
            ...(type === "not_at" ? { dir: [operand] } : { target: [operand] }) });
    }
    rule("C", "connect", "B", 0.001);
    rule("C", "connect", "D", 5);
    rule("C", "far", "F", 5);
    rule("C", "not_at", "east", 1);
    rule("C", "far", "A", 1);
    rule("D", "connect", "B", 0.001);
    rule("D", "connect", "C", 0.001);
    rule("E", "far", "D", 0.001);
    rule("F", "far", "D", 5);
    rule("G", "not_at", "south", 0.001);
    return rooms;
}

function rectangle(id, x, y) {
    return { id, x, y, w: 10, h: 10, centerX: x + 5, centerY: y + 5 };
}
function trial(tag, ay, by, cy, cost, geometryViolations = 0) {
    return { tag, layout: [rectangle("A", 0, ay), rectangle("B", 10, by), rectangle("C", 20, cy)], cost, geometryViolations };
}

// Supply a fixed ordered set of completed restarts while retaining the real
// width, physical-verdict, conflict, rank and serial/worker replay logic.
async function replay(modules, candidates, phantoms, settings, workers) {
    const calls = [];
    const run = settings => { calls.push([settings.seed, settings.iter]); return candidates[calls.length - 1]; };
    const api = vm.runInNewContext(source + `
        _runSingleSA = async (_, config) => run(config);
        _runTasksInWorkers = async tasks => tasks.map(t => run(t.config));
        ({ _runWithRestarts });
    `, { module: { exports: {} }, performance, setTimeout, DOMException,
        navigator: { hardwareConcurrency: 2 }, run });
    const result = await api._runWithRestarts(modules, { ...config, ...settings, seed: 3, restarts: candidates.length,
        iter: 2 * candidates.length, forceWorkers: workers, disableWorkers: !workers }, null, phantoms);
    const expectedSeeds = candidates.map((_, i) => [(3 + Math.imul(i, 0x9E3779B1)) >>> 0, 2]);
    equal(calls, expectedSeeds, "every requested restart uses its original seed and divided effort");
    return result.tag;
}

async function main() {
    const rooms = sevenRooms();
    const map = Object.fromEntries(rooms.map(r => [r.id, r]));
    const first = await sa._runSingleSA(rooms, { ...config, disableWorkers: true });
    const second = await sa._runSingleSA(rooms, { ...config, seed: 0x9E3779B2, disableWorkers: true });
    equal([sa.checkRequiredSatisfied(first.layout, map).length, sa.checkRequiredSatisfied(second.layout, map).length, second.cost < first.cost],
        [0, 1, true], "seven genuine rooms reproduce the cheaper failed second restart");
    const winner = await sa._runWithRestarts(rooms, { ...config, restarts: 2, disableWorkers: true });
    equal(winner, first, "the complete required-satisfied restart survives inner selection");
    const serial = await sa.wongLiuSimulatedAnnealing(rooms, { ...config, restarts: 2, disableWorkers: true });
    equal([serial.npe, serial.cost, serial.unsatisfied], [first.npe, first.cost, []], "zero outer retries still deliver the satisfied restart");
    if (typeof Worker === "function") {
        equal(await sa._runWithRestarts(rooms, { ...config, restarts: 2, forceWorkers: true }), first, "native inner workers preserve the required winner");
        equal(await sa.wongLiuSimulatedAnnealing(rooms, { ...config, restarts: 2, forceWorkers: true }), serial,
            "a real outer worker ranks all of its inner restarts by the same hard verdict");
    }

    const pair = [
        { id: "A", w: 10, h: 10, rules: [{ type: "not_at", dir: "west", required: true, weight: 5 }] },
        { id: "B", w: 10, h: 20, rules: [{ type: "close", target: "P", required: true },
            { type: "at", dir: "north", required: true, weight: 0.001 }] },
    ];
    const pairPhantoms = [{ id: "P", x: -16, y: 6, w: 16, h: 23, centerX: -8, centerY: 17.5 }];
    const pairSolve = settings => sa.wongLiuSimulatedAnnealing(pair, { ...config, ...settings }, null, pairPhantoms);
    const pairFirst = await pairSolve({ disableWorkers: true });
    const pairSecond = await pairSolve({ disableWorkers: true, seed: 0x9E3779B2 });
    equal([pairFirst.unsatisfied.map(r => r.type), pairSecond.unsatisfied], [["not_at"], []],
        "two real rooms can give seed-dependent required verdicts");
    equal(await pairSolve({ disableWorkers: true, restarts: 2 }), pairSecond, "two-room scopes consider the requested second restart");
    if (typeof Worker === "function") {
        equal(await pairSolve({ forceWorkers: true, restarts: 2 }), pairSecond, "native workers consider the second two-room restart");
    }

    const external = [rectangle("P", -10, 0)];
    const modules = [
        { id: "A", rules: [{ type: "connect", target: "P", required: true }, { type: "far", target: "P", required: true }] },
        { id: "B", rules: [{ type: "at", dir: "north", required: true }] },
        { id: "C", rules: [{ type: "at", dir: "north", required: true }] },
    ];
    for (const workers of [false, true]) {
        const short = trial("short", 3, 0, 0, 1);
        const whole = trial("whole", 0, 2, 2, 100);
        equal(await replay(modules, [short, whole], external, { cwl: 8 }, workers), "whole",
            "a required protected external seam beats two ordinary failures using the actual global width");
        equal(await replay(modules, [short, whole], external, { cwl: 7 }, workers), "short",
            "the same seven-unit external seam satisfies its effective minimum");
        const geometry = trial("geometry", 0, 0, 0, 200, 0);
        const fewer = trial("fewer", 0, 0, 2, 100, 1);
        const more = trial("more", 0, 2, 2, 10, 0);
        equal(await replay(modules, [more, fewer], external, {}, workers), "fewer", "logical failure count precedes returned geometry and cost");
        equal(await replay(modules, [trial("cheap", 0, 0, 0, 1, 1), geometry], external, {}, workers), "geometry",
            "geometry count precedes cost in a required scope");
        const prices = [50, 40, 30, 20, 10, 1, 1].map((cost, i) => trial(i, 0, 0, 0, cost));
        equal(await replay(modules, prices, external, {}, workers), 5, "inner selection considers late restarts and keeps the earliest exact tie");
        const advisory = modules.map(m => ({ ...m, rules: m.rules.map(r => ({ ...r, required: false })) }));
        equal(await replay(advisory, [geometry, trial("cheap", 3, 2, 2, 1, 2)], external, { cwl: 8 }, workers), "cheap",
            "advisory-only restarts keep cost-only selection");
    }
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
