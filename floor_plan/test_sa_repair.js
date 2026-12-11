const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const source = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
const quiet = { log() {}, warn() {} };
const load = code => vm.runInNewContext(code + `\n({
    applyM3, offendingOperandSwaps, offendingM3Swaps, repairRequiredLayout,
    orderedToNpe, cloneSaModules, wongLiuSimulatedAnnealing
});`, { console: quiet, performance, setTimeout, DOMException });
const api = load(source);
let passed = 0;
function equal(actual, expected, message) {
    assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);
    passed++;
}
function check(condition, message) { assert(condition, message); passed++; }
const isOperand = token => token !== "H" && token !== "V";

// Independent complete-expression validator, used after actually applying each
// proposed swap rather than repeating the production local legality predicate.
function valid(npe) {
    let balance = 0;
    for (let i = 0; i < npe.length; i++) {
        const operand = isOperand(npe[i]);
        balance += operand ? 1 : -1;
        if (balance <= 0 || (!operand && npe[i] === npe[i - 1])) return false;
    }
    return balance === 1;
}
function* expressions(ids, prefix = [], operands = 0, operators = 0) {
    if (operands === ids.length && operators === ids.length - 1) { yield prefix; return; }
    if (operands < ids.length) yield* expressions(ids, [...prefix, ids[operands]], operands + 1, operators);
    if (operands - operators > 1) {
        for (const operator of ["H", "V"]) {
            if (prefix.at(-1) !== operator) yield* expressions(ids, [...prefix, operator], operands, operators + 1);
        }
    }
}
function swapped(npe, a, b) {
    const copy = [...npe];
    [copy[a], copy[b]] = [copy[b], copy[a]];
    return copy;
}

async function main() {
    for (let n = 2; n <= 6; n++) {
        const ids = Array.from({ length: n }, (_, i) => `r${i}`);
        for (const npe of expressions(ids)) {
            const m3 = [];
            for (let i = 0; i < npe.length - 1; i++) {
                if (isOperand(npe[i]) === isOperand(npe[i + 1])) continue;
                const candidate = swapped(npe, i, i + 1);
                if (valid(candidate)) m3.push({ candidate, index: i, operand: isOperand(npe[i]) ? npe[i] : npe[i + 1] });
            }
            for (let mask = 0; mask < 1 << n; mask++) {
                const offenders = new Set(ids.filter((_, i) => (mask >> i) & 1));
                const operands = [];
                for (let a = 0; a < npe.length; a++) {
                    if (!isOperand(npe[a])) continue;
                    for (let b = a + 1; b < npe.length; b++) {
                        if (isOperand(npe[b]) && npe[a] !== npe[b]
                            && (offenders.has(npe[a]) || offenders.has(npe[b]))) operands.push(swapped(npe, a, b));
                    }
                }
                equal([...api.offendingOperandSwaps(npe, offenders)], operands, "operand moves preserve endpoint order");
                equal([...api.offendingM3Swaps(npe, offenders)], m3.filter(move => offenders.has(move.operand)).map(move => move.candidate), "repair M3 matches full-expression legality");
            }
            for (const draws of [[0], [0.999], [0.24, 0.75, 0.2, 0.55]]) {
                let expectedIndex = -1, expectedCalls = 0;
                for (let i = 0; i < m3.length; i++) {
                    if (i === 0 || draws[expectedCalls++ % draws.length] * (i + 1) < 1) expectedIndex = m3[i].index;
                }
                let calls = 0;
                const actual = [...npe];
                const move = api.applyM3(actual, () => draws[calls++ % draws.length]);
                equal({ actual, move, calls }, {
                    actual: expectedIndex < 0 ? npe : swapped(npe, expectedIndex, expectedIndex + 1),
                    move: expectedIndex < 0 ? null : { type: "M3", positions: [expectedIndex, expectedIndex + 1] },
                    calls: expectedCalls,
                }, "annealing M3 preserves reservoir choices and random draw count");
            }
        }
    }
    {
        const ids = Array.from({ length: 512 }, (_, i) => `r${i}`);
        const modules = Object.fromEntries(ids.map(id => [id, { id, rules: id === "r511" ? [{ type: "at", dir: "north", required: true }] : [] }]));
        const npe = api.orderedToNpe(ids);
        let copies = 0, finalized = 0;
        const observed = new Proxy(npe, { get(target, key, receiver) {
            if (key === Symbol.iterator) return function* () { copies++; yield* target; };
            return Reflect.get(target, key, receiver);
        } });
        const layout = ids.map((id, i) => ({ id, x: i * 10, y: 10, w: 10, h: 10 }));
        const before = JSON.stringify(npe);
        const result = api.repairRequiredLayout({ npe: observed, layout, cost: 100 }, candidate => {
            finalized++;
            check(valid(candidate), "bounded repair finalizes valid NPEs");
            return null;
        }, modules, 300);
        equal({ copies, finalized }, { copies: 300, finalized: 300 }, "null results consume budget without constructing unused candidates");
        check(result.npe === observed && result.layout === layout, "no improvement retains the input record references");
        equal(JSON.stringify(npe), before, "repair does not mutate its NPE");
    }
    {
        const npe = ["A", "B", "C", "H", "V"];
        const modules = { A: { id: "A", rules: [{ type: "at", dir: "north", required: true }] }, B: { id: "B" }, C: { id: "C" } };
        const bad = ["A", "B", "C"].map((id, i) => ({ id, x: i * 10, y: 10, w: 10, h: 10 }));
        const good = bad.map(room => ({ ...room, y: 0 }));
        const trace = [];
        const expected = [...api.offendingOperandSwaps(npe, new Set(["A"]))];
        const winner = api.repairRequiredLayout({ npe, layout: bad, cost: 100 }, candidate => {
            trace.push(candidate);
            return { npe: ["stale"], layout: good, cost: 10, breakdown: { total: 10 }, marker: trace.length };
        }, modules, 2);
        equal(trace, expected.slice(0, 2), "a satisfying candidate does not truncate its admitted round");
        equal(winner.npe, expected[0], "the first exact tie wins and owns the enumerated NPE");
        equal({ marker: winner.marker, breakdown: winner.breakdown }, { marker: 1, breakdown: { total: 10 } }, "winner metadata remains attached to its geometry");
        const satisfied = api.repairRequiredLayout(winner, () => { throw new Error("unexpected finalization"); }, modules);
        check(!satisfied.attempted && satisfied.npe === winner.npe, "already satisfied repair is a no-op");
        equal([...api.offendingM3Swaps(npe, new Set(["C"]))], [["A", "B", "H", "C", "V"]], "inclusive ballot balance admits the boundary M3 move");
    }
    {
        const target = Object.freeze(["B", "C"]), independent = ["B", "C"], direction = ["north"];
        const input = [{ id: "A", rules: [{ type: "close", target }, { type: "far", target },
            { type: "connect", target: independent }, { type: "at", dir: direction }, { type: "close", target: "Hallway" }] }];
        const first = api.cloneSaModules(input);
        const second = api.cloneSaModules(input);
        const rules = first[0].rules;
        check(rules[0].target === rules[1].target && rules[0].target !== target, "named vectors share one private detached copy");
        check(rules[0].target !== rules[2].target && rules[0].target !== second[0].rules[0].target, "independent vectors and calls keep separate ownership");
        check(rules[3].dir !== direction && rules[0] !== input[0].rules[0], "rule and direction records are private");
        equal(rules[4].target, ["Hallway"], "scalar normalization remains intact");
    }
    {
        let reads = 0;
        const target = new Proxy(Array.from({ length: 512 }, (_, i) => `t${i}`), { get(array, key, receiver) {
            if (typeof key === "string" && /^\d+$/.test(key)) reads++;
            return Reflect.get(array, key, receiver);
        } });
        const input = Array.from({ length: 512 }, (_, i) => ({ id: `s${i}`, rules: [{ type: "close", target }] }));
        const cloned = api.cloneSaModules(input);
        equal(reads, 512, "a shared named target is read once per invocation");
        equal(new Set(cloned.map(room => room.rules[0].target)).size, 1, "private retention is linear for a shared group");
    }
    {
        let reads = 0;
        const input = [
            { id: "A", area: 100, w: 10, h: 10, rules: [{ type: "connect", required: true, cwl: 1000,
                get target() { reads++; return ["B"]; } }] },
            { id: "B", area: 100, w: 10, h: 10, rules: [] },
        ];
        const result = await api.wongLiuSimulatedAnnealing(input, { initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true });
        equal(reads, 1, "a caller operand getter is snapshotted once before normalization and memoization");
        equal(result.unsatisfied.map(item => item.target), [["B"]], "fresh getter arrays retain the actual required target");
        equal(result.ruleScores.rules[0].satisfied, false, "an impossible getter-provided door is not replaced by a vacuous rule");
    }
    for (const operand of ["B", ["B"]]) {
        let reads = 0;
        class ConnectRule {
            type = "connect";
            required = true;
            cwl = 1000;
            get target() { reads++; return operand; }
        }
        const input = [
            { id: "A", area: 100, w: 10, h: 10, rules: [new ConnectRule()] },
            { id: "B", area: 100, w: 10, h: 10, rules: [] },
        ];
        const result = await api.wongLiuSimulatedAnnealing(input, { initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true });
        equal(reads, 1, "an inherited operand getter is read once");
        equal(result.unsatisfied.map(item => item.target), [["B"]], "class getter operands retain their physical requirement");
    }
    {
        let targetReads = 0, dirReads = 0;
        const connect = Object.defineProperty({ type: "connect" }, "target", { get() { targetReads++; return ["B"]; } });
        const wall = Object.defineProperty({ type: "not_at" }, "dir", { get() { dirReads++; return "north east"; } });
        const copied = api.cloneSaModules([{ id: "A", rules: [connect, wall] }]);
        equal({ targetReads, dirReads }, { targetReads: 1, dirReads: 1 }, "non-enumerable operand getters are read once");
        equal(copied[0].rules.map(rule => [rule.target, rule.dir]), [[["B"], undefined], [undefined, ["north", "east"]]], "non-enumerable operands survive normalization");
    }
    {
        const parsed = parseDSL("canvas 20x20\nroom s area=100\nroom v area=100\nroom x area=100\nroom y area=100\nsubjects = [s,v]\ntargets = [y,x]\nsubjects connect targets required cwl=10000");
        equal(parsed.errors, [], "ownership fixture is valid DSL");
        const before = JSON.stringify(parsed.modules);
        const result = await api.wongLiuSimulatedAnnealing(parsed.modules, { ...parsed.config, seed: 2, initial_t: 1, min_t: 2, requiredMaxRetries: 0, disableWorkers: true });
        equal(result.unsatisfied.length, 2, "both subjects expose independent failed constraints");
        const [a, b] = result.unsatisfied;
        check(a.target !== b.target, "public violation vectors do not share private solver ownership");
        a.target.push("changed");
        check(!b.target.includes("changed"), "mutating one violation leaves another intact");
        equal(JSON.stringify(parsed.modules), before, "public solve and output mutation leave caller data intact");
    }
    console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
