const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const { optimizeParsed } = require("./orchestrator.js");
const sa = require("./sa_optimized.js");

const internals = vm.runInNewContext(readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\n({ buildTreeFresh, buildTreeIncremental, offendingOperandSwaps, offendingM3Swaps })");
const names = new Map([["H", "Hall"], ["V", "Vestibule"]]);
const renamedId = id => names.get(id) ?? id;
const renamedNpe = npe => Array.from(npe, token => token?.room ? names.get(token.room) : token);
const quick = { seed: 3, initial_t: 2, min_t: 0.4, cooling_rate: 0.5, k: 1, requiredMaxRetries: 0 };
const square = id => ({ id, w: 10, h: 10, curve: [{ w: 10, h: 10 }], rules: [] });
const byId = modules => Object.fromEntries(modules.map(m => [m.id, m]));
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
function rejects(run, pattern) { assert.throws(run, pattern); passed++; }

function checkEvaluation() {
    const map = byId(["A", "B", "H", "V", 42, null, undefined, "__proto__"].map(square));
    for (const expression of [null, 3, "ABH", [], ["A", "B"], ["A", "B", "V", "A"],
        ["A", "H"], ["A", "B", "H", "V"], ["A", "B", "H", "A", "B", "H", "H"], new Array(1)]) {
        equal(sa.isValidNPE(expression), false, "incomplete, underflowing and unnormalized trees fail validation");
        rejects(() => sa.evaluateCost(expression, map), /Invalid NPE/);
    }
    for (const token of [{ room: "A" }, { room: "H", extra: true }, Object.create({ room: "H" }), Object.assign(new Date(), { room: "H" }),
        { get room() { throw new Error("the room escape must carry data"); } }]) {
        rejects(() => sa.evaluateCost([token], map), /NPE/);
    }
    for (const id of [null, undefined, 42, "__proto__"]) {
        equal(sa.evaluateCost([id], map).rootNode.id, id, "single leaves retain their declared primitive ID");
    }
    let inheritedReads = 0;
    const inherited = Object.create(Array.prototype, { 0: { get() { inheritedReads++; return "A"; } } });
    const sparse = Object.setPrototypeOf(new Array(1), inherited);
    equal(sa.isValidNPE(sparse), false, "an inherited leaf cannot fill an empty expression slot");
    rejects(() => sa.evaluateCost(sparse, map), /Invalid NPE/);
    equal([sa.isValidNPE(structuredClone(sparse)), inheritedReads], [false, 0],
        "validation ignores inherited slots before and after transfer");
    const indexed = Object.assign(["A", "A", "V"], { *[Symbol.iterator]() { yield "A"; yield "B"; yield "V"; } });
    rejects(() => sa.evaluateCost(indexed, map), /Duplicate NPE room ID 'A'/);
    let reads = 0;
    const changing = ["A", "B", "V"];
    Object.defineProperty(changing, 1, { get() { return ++reads === 1 ? "B" : "A"; } });
    const captured = sa.evaluateCost(changing, map).rootNode;
    equal([reads, captured.left.id, captured.right.id], [1, "A", "B"], "validation and scoring share one indexed snapshot");
    rejects(() => sa.evaluateCost(["absent"], map), /Unknown NPE room ID 'absent'/);
    rejects(() => sa.evaluateCost(["toString"], map), /Unknown NPE room ID 'toString'/);
    rejects(() => sa.evaluateCost([42, "42", "H"], map), /Duplicate NPE room ID '42'/);
    rejects(() => sa.evaluateCost([{ room: "H" }, { room: "H" }, "V"], map), /Duplicate NPE room ID 'H'/);
    const npe = [{ room: "H" }, { room: "V" }, "H"];
    const scored = sa.evaluateCost(npe, map);
    equal([scored.rootNode.type, scored.rootNode.left.id, scored.rootNode.right.id],
        ["H", "H", "V"], "a fresh tree binds two named leaves and ignores unused modules");
    const bundle = { tree: scored.rootNode, positionMap: scored.positionMap };
    equal(sa.evaluateCost(null, map, {}, 1, bundle), scored, "a supplied tree is authoritative");
    const foreign = vm.runInNewContext('[{ room: "H" }, { room: "V" }, "H"]');
    const nullRecord = [Object.assign(Object.create(null), { room: "H" }), { room: "V" }, "H"];
    for (const cloned of [JSON.parse(JSON.stringify(npe)), structuredClone(npe), foreign, nullRecord]) {
        equal(sa.evaluateCost(cloned, map), scored, "serialized operands retain the same meaning");
    }
}

function checkConstructors() {
    equal(sa.orderedToNpe([]), [], "empty ordered list");
    equal(sa.buildLinearFallback([]), [], "empty fallback");
    equal(sa.buildInitialCandidates([], {}, Math.random), [], "no candidates without rooms");
    for (const id of ["H", "V"]) {
        equal(sa.orderedToNpe([id]), [{ room: id }], "singleton ordered expression");
        equal(sa.buildLinearFallback([square(id)]), [{ room: id }], "singleton fallback");
        equal(sa.buildInitialCandidates([square(id)], {}, Math.random), [[{ room: id }]], "singleton candidate");
    }
    const modules = ["H", "V", "Study", "Kitchen"].map(square);
    const controls = modules.map(m => square(renamedId(m.id)));
    for (const rooms of [modules, controls]) {
        rooms[0].rules.push({ type: "connect", target: rooms.slice(1).map(m => m.id) }, { type: "at", dir: ["north"] });
    }
    equal(renamedNpe(sa.buildLinearFallback(modules)), sa.buildLinearFallback(controls), "linear construction");
    const candidates = rooms => sa.buildInitialCandidates(rooms, byId(rooms), () => 0.25);
    const actual = candidates(modules), expected = candidates(controls);
    equal(actual.map(renamedNpe), expected, "initialization and deduplication match the renamed hub control");
    const rest = sa.orderedToNpe(["Vestibule", "Study", "Kitchen"], 0, "H");
    for (const candidate of [["Hall", ...rest, "V"], [...rest, "Hall", "V"]]) {
        equal(actual.some(c => JSON.stringify(renamedNpe(c)) === JSON.stringify(candidate)), true,
            "a reserved-name hub can occupy either root branch");
    }
}

function checkMovesAndTrees() {
    const npe = ["X", { room: "V" }, { room: "H" }, "H", "V"];
    const map = byId(["X", "V", "H"].map(square));
    const previous = internals.buildTreeFresh(npe, map);
    for (const move of [sa.applyM1, sa.applyM2, sa.applyM3, sa.applyM4]) {
        const actual = structuredClone(npe), control = renamedNpe(npe);
        const changed = move(actual, () => 0);
        equal(changed, move(control, () => 0), "move and dirty positions match the renamed control");
        assert.ok(changed);
        equal(renamedNpe(actual), control, "move changes the intended tokens");
        const fresh = internals.buildTreeFresh(actual, map);
        const incremental = internals.buildTreeIncremental(previous.positionMap, actual, changed.positions, map);
        equal(incremental, fresh, "incremental and fresh shape trees agree after each move");
        const scored = sa.evaluateCost(actual, map);
        equal(sa.evaluateCost(null, map, {}, 1, incremental).cost, scored.cost, "incremental and fresh costs agree");
        equal(sa.assignCoordinates(scored.rootNode, scored.bestShape, 0, 0).map(r => renamedId(r.id)),
            control.filter(t => t !== "H" && t !== "V"), "the tree retains every leaf's actual room name");
    }
    const guided = [{ room: "H" }, "X", "V", "Y", "H", "Z", { room: "V" }, "V", "W", "V", "H"];
    for (const byPole of [false, true]) {
        const guide = (h, v) => sa.buildRuleIndex([
            { id: h, rules: byPole ? [] : [{ type: "connect", target: v }] },
            { id: v, rules: byPole ? [{ type: "at", dir: "north" }] : [] },
        ]);
        const actual = structuredClone(guided), control = renamedNpe(guided);
        const changed = sa.applyGuidedMove(actual, () => 0, guide("H", "V"));
        equal(changed, { type: "M1", positions: [5, 6] }, "the named connect or pole guide actually moves its leaf");
        equal(changed, sa.applyGuidedMove(control, () => 0, guide("Hall", "Vestibule")), "guided move positions");
        equal(renamedNpe(actual), control, "guided room lookup distinguishes the leaf from earlier cut tokens");
    }
    for (const [offender, other] of [["H", "V"], ["V", "H"]]) {
        const original = ["X", { room: other }, { room: offender }, "H", "V"];
        for (const [enumerate, count] of [[internals.offendingOperandSwaps, 2], [internals.offendingM3Swaps, 1]]) {
            const actual = Array.from(enumerate(original, new Set([offender])), renamedNpe);
            const control = Array.from(enumerate(renamedNpe(original), new Set([renamedId(offender)])), c => Array.from(c));
            equal(actual.length, count, "a named offender participates in repair");
            equal(actual, control, "repair enumerates the same ordered moves as the renamed fixture");
        }
    }
}

async function checkSolve() {
    const serialConfig = { ...quick, disableWorkers: true };
    const empty = await sa.wongLiuSimulatedAnnealing([], serialConfig);
    equal([empty.npe, empty.cost, empty.layout], [[], 0, []], "a zero-room solve has no tree");
    for (const id of [null, 42]) {
        const result = await sa.wongLiuSimulatedAnnealing([square(id)], serialConfig);
        equal([result.npe, result.layout[0].id], [[id], id], "primitive room identity survives a public solve");
    }
    for (const id of ["H", "V"]) {
        const parsed = parseDSL(`room ${id} area=10x10`);
        equal(parsed.errors, [], "the DSL accepts the room name");
        const result = await sa.wongLiuSimulatedAnnealing(parsed.modules, serialConfig);
        const control = await sa.wongLiuSimulatedAnnealing([{ ...parsed.modules[0], id: renamedId(id) }], serialConfig);
        equal([result.npe, result.layout[0].id, result.cost], [[{ room: id }], id, control.cost], "singleton solve");
    }
    function plan(h, v) {
        const parsed = parseDSL([`room ${h} area=10x10`, `room ${v} area=10x10`, "room X area=10x10", "room Y area=10x10",
            `${h} connect ${v} cwl=10 required`, `${v} at north`, `${h} close Y`].join("\n"));
        equal(parsed.errors, [], "multi-room fixture parses");
        return parsed.modules;
    }
    const modules = plan("H", "V");
    const control = await sa.wongLiuSimulatedAnnealing(plan("Hall", "Vestibule"), serialConfig);
    const serial = await sa.wongLiuSimulatedAnnealing(modules, serialConfig);
    equal(renamedNpe(serial.npe), control.npe, "seeded search chooses the same slicing tree");
    equal(serial.layout.map(r => ({ ...r, id: renamedId(r.id) })), control.layout, "seeded geometry");
    equal([serial.cost, serial.breakdown, serial.repairAttempted, serial.geometryViolations, serial.unsatisfied],
        [control.cost, control.breakdown, control.repairAttempted, control.geometryViolations, control.unsatisfied], "objective and hard verdicts");
    const reports = r => r.ruleScores.rules.map(rule => [rule.type, rule.satisfied, rule.penalty, rule.participants.map(renamedId)]);
    equal(reports(serial), reports(control), "the rule report uses original room names, participants and penalties");
    const nested = parseDSL(["initial_t 1", "min_t 1", "room H area=10x10", "room V area=10x10",
        "inside H {", "initial_t 1", "min_t 1", "room V area=5x10", "room Child area=5x10", "}"].join("\n"));
    equal(nested.errors, [], "a reserved-name room can own a child scope");
    const delivered = await optimizeParsed(nested);
    equal(delivered.rooms.map(r => [r.id, r.name]), [["H", "H"], ["V", "V"]], "default DSL delivery preserves names");
    equal(delivered.rooms[0].inside.rooms.map(r => r.id), ["V", "Child"], "nested DSL delivery preserves local names");
    if (process.versions.bun || typeof Worker !== "undefined") {
        assert.equal(typeof Worker, "function", "the Bun suite must exercise a native Worker");
        const original = Worker.prototype.postMessage;
        let sends = 0;
        try {
            Worker.prototype.postMessage = function (...args) {
                const result = Reflect.apply(original, this, args);
                sends++;
                return result;
            };
            const worker = await sa.wongLiuSimulatedAnnealing(modules, { ...quick, forceWorkers: true });
            equal(sends > 0, true, "at least one production task reached a native worker");
            equal(worker, serial, "the native worker returns the same complete result as the serial solver");
            const map = byId(modules.map(m => ({ ...m, curve: [{ w: 10, h: 10 }] })));
            equal(sa.evaluateCost(JSON.parse(JSON.stringify(worker.npe)), map).cost, worker.cost,
                "the JSON-round-tripped worker expression can be independently rescored");
        } finally {
            Worker.prototype.postMessage = original;
        }
    }
}

async function main() {
    checkEvaluation();
    checkConstructors();
    checkMovesAndTrees();
    await checkSolve();
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
