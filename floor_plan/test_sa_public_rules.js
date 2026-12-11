const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");
const { attachDominanceHints } = require("./orchestrator.js");

let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function rect(id, i) {
    return { id, x: i * 10, y: 0, w: 10, h: 10, centerX: i * 10 + 5, centerY: 5 };
}
function square(id, rules = []) { return { id, rules, area: 100, curve: [{ w: 10, h: 10 }] }; }
const layout = ["A", "M", "B"].map(rect);
const rooms = Object.fromEntries(layout.map(room => [room.id, room]));
const bounds = { w: 30, h: 10 };
const topology = (modules, config = {}) => sa.calculateTopologicalPenalties(layout, modules, bounds, config);
const report = (modules, config = {}) => sa.calculateRuleScores(layout, modules, bounds, config);
const modulesFor = rule => ({ A: square("A", [rule]), M: square("M"), B: square("B") });

{
    let reads = 0;
    class ChangingTarget {
        #targets = [["M"], ["B"]];
        type = "connect";
        required = true;
        get target() { return this.#targets[reads++ % 2]; }
        get editorOnly() { throw new Error("unused metadata"); }
    }
    const rule = new ChangingTarget(), modules = modulesFor(rule);
    for (const price of [0, 25e6]) {
        const entry = report(modules).rules[0];
        const target = price ? "B" : "M";
        equal([entry.text, entry.participants, entry.satisfied, entry.penalty],
            ["A connect " + target + " required", ["A", target], !price, price], "one target observation describes the entire entry");
    }
    equal(reads, 2, "two reports take two fresh target snapshots");
    equal([topology(modules), topology(modules), reads], [0, 25e6, 4], "topology observes source edits on each invocation");
    equal([sa.isRuleSatisfied(rule, rooms.A, rooms, bounds), sa.isRuleSatisfied(rule, rooms.A, rooms, bounds), reads],
        [true, false, 6], "leaf verdict snapshots array-valued inherited operands");
    const first = sa.checkRequiredSatisfied(layout, modules);
    const second = sa.checkRequiredSatisfied(layout, modules);
    equal([first, second[0].target, reads], [[], ["B"], 8], "the violation names the same observed target as the failed check");
}
{
    let requiredReads = 0;
    const modules = modulesFor({ type: "close", target: "B", get required() { return requiredReads++ % 2 === 1; } });
    equal(report(modules).rules.map(r => [r.required, r.penalty]), [[false, 400000]], "first report sees an advisory rule throughout");
    equal(report(modules).rules.map(r => [r.required, r.penalty]), [[true, 20e6]], "next report sees a required rule throughout");
    equal(requiredReads, 2, "scope preparation and report share hard status");

    let countReads = 0;
    const count = () => countReads++ % 2 ? 2 : 0;
    const local = { A: { get cwc() { return count(); } } };
    equal([topology(local), topology(local), countReads], [0, 1e6, 2], "the CWC prescan and charge share each local observation");
    countReads = 0;
    const global = { get cwc() { return count(); } };
    equal([topology({}, global), topology({}, global), countReads], [0, 2e6, 2], "one global CWC value applies to all rooms in the call");
}
{
    const mapped = Object.create(null);
    let bindingReads = 0;
    const hidden = square(7, [{ type: "connect", target: "A", cwl: 20, required: true }]);
    Object.defineProperty(mapped, "7", { get() { bindingReads++; return hidden; } });
    Object.defineProperty(mapped, "unused", { enumerable: true, get() { throw new Error("unselected binding"); } });
    mapped.A = square("A", [{ type: "at", dir: "north", required: true }]);
    Object.defineProperty(mapped.A, "editorNotes", { get() { throw new Error("unrelated module field"); } });
    const pair = [rect(7, 1), rect("A", 0)], scope = { w: 20, h: 10 };
    const t = sa.calculateTopologicalPenalties(pair, mapped, scope);
    equal([t > 0, bindingReads], [true, 1], "score reads each active own binding once");
    const r = sa.calculateRuleScores(pair, mapped, scope, {}, t, t);
    equal([r.rules.map(x => [x.id, x.subjects[0], x.satisfied]), r.reportedPenalty, bindingReads],
        [[["rule:1:0", "A", true], ["rule:2:0", 7, false]], t, 2], "hidden numeric binding follows ordinary source ordinals");
    equal([sa.checkRequiredSatisfied(pair, mapped).map(x => [x.roomId, x.target]), bindingReads],
        [[[7, "A"]], 3], "hard diagnostics retain the original scalar target");
    const e = sa.evaluateCost(["A", 7, "V"], mapped);
    equal([Number.isFinite(e.cost), bindingReads], [true, 4], "fresh NPE binds the selected modules once");
    Object.defineProperty(hidden, "curve", { get() { throw new Error("authoritative tree owns its geometry"); } });
    const cached = sa.evaluateCost(null, mapped, {}, 1, { tree: e.rootNode, positionMap: e.positionMap });
    equal([cached.cost, bindingReads], [e.cost, 5], "authoritative tree uses its leaves without touching a source curve");
}
{
    const a = { type: "close", target: "B", required: true, subjectAny: true, subjectGroupId: 1 };
    const m = modulesFor(a);
    let nestedCalls = 0;
    m.M.rules.push({ type: "close", target: "B", get weight() {
        nestedCalls++;
        return 1 + topology({});
    } });
    equal([topology(m), nestedCalls], [20.1e6, 1], "a nested independent evaluation cannot clear a previous group minimum");
}

{
    const map = { A: square("A"), get unused() { throw new Error("inactive cache"); } };
    const base = sa.evaluateCost(["A"], map);
    const unusedArray = [rect("unused", 0)];
    equal(sa.evaluateCost(["A"], map, {}, 1, null, 1, true, [], unusedArray, null), base,
        "a layout array without its map contributes no bindings");
    equal(sa.evaluateCost(["A"], map, {}, 1, null, 1, true, [], null, map), base,
        "a layout map without its array contributes no bindings");
    let w = 0, h = 0;
    const changing = { get w() { return ++w === 1 ? 10 : 100; }, get h() { return ++h === 1 ? 10 : 100; } };
    const rule = { type: "at", dir: ["east", "south"], required: true };
    const entry = sa.calculateRuleScores([rect("A", 0)], modulesFor(rule), changing).rules[0];
    equal([entry.satisfied, entry.penalty, w, h], [true, 0, 1, 1], "price and hard verdict use one observation of the scope bounds");
}
{
    const a = Symbol("room"), b = Symbol("room"), literal = "Symbol(room)";
    const layout = [rect(a, 0), rect(b, 1), rect(literal, 2)];
    const group = { type: "connect", target: [b, literal], any: true, required: true,
        subjectAny: true, subjectGroupId: Symbol("choice") };
    const modules = { [a]: square(a, [{ type: "connect", target: b, required: true }, group]),
        [b]: square(b, [{ type: "far", target: literal, required: true }, group]), [literal]: square(literal) };
    const entries = sa.calculateRuleScores(layout, modules, bounds).rules;
    const connect = entries.find(r => r.text === "Symbol(room) connect Symbol(room) required");
    const any = entries.find(r => r.id === "group-member:1:1");
    equal([connect.satisfied, connect.subjects, connect.participants], [true, [a], [a, b]],
        "distinct symbols with equal descriptions retain identity and share their real wall");
    equal([any.satisfied, any.subjects, any.participants], [true, [a, b], [a, b, literal]],
        "group text and sorting preserve the original symbolic participants");
    equal(sa.checkRequiredSatisfied(layout, modules).map(f => [f.roomId, f.type]), [[b, "far"]],
        "an independent string-form room does not acquire a required-pair exemption");
}
{
    const symbol = Symbol("g"), other = Symbol("g");
    const object = { toString() { throw new Error("group identity was coerced"); } };
    const keys = [1, "1", symbol, other, "Symbol(g)", object, {}, NaN, Infinity, -Infinity, -0, 0, object, symbol, NaN];
    const rules = keys.map(subjectGroupId => ({ type: "at", dir: "east", subjectAny: true, subjectGroupId }));
    const modules = { absent: square("absent", [rules[1]]), A: square("A", rules) };
    equal(report(modules).rules.map(rule => rule.id), ["group:1", "group-member:1:1", "group-member:1:2",
        "group-member:1:3", "group-member:1:4", "group-member:1:5", "group-member:1:6", "group:NaN",
        "group:Infinity", "group:-Infinity", "group:0"],
        "group IDs preserve Map identity and use the first delivered member's source ordinal for nonnumeric keys");

    const overlapping = report({ A: square("A", [rules[0], { ...rules[1], weight: 4 }]) });
    const hinted = attachDominanceHints(overlapping.rules, "top");
    equal(hinted[0].dominanceHints.map(hint => [hint.ruleId, hint.sharedRooms]), [[hinted[1].id, ["A"]]],
        "hints can reference a distinct overlapping group whose key has the same display string");
}
{
    const never = { targets: new Set(["B"]), get width() { throw new Error("unmatched external width"); } };
    const local = { type: "connect", target: "M", required: true, externalCwl: never };
    const modules = modulesFor(local);
    equal([sa.isRuleSatisfied(local, rooms.A, rooms, bounds), topology(modules),
        sa.checkRequiredSatisfied(layout, modules), report(modules).rules.map(r => [r.satisfied, r.penalty])],
        [true, 0, [], [[true, 0]]], "a visible room outside this rule's operands cannot activate its width");
    const npe = ["A", "M", "V", "B", "V"];
    equal(sa.evaluateCost(npe, modules).cost, sa.evaluateCost(npe, modulesFor({ ...local, externalCwl: null })).cost,
        "fresh tree scoring skips a width that does not apply to its target");

    let widths = 0, matchingOperandRead = false;
    const shared = { targets: new Set(["B"]), get width() {
        assert(matchingOperandRead, "reading an inapplicable first rule must leave the width unobserved");
        assert.equal(++widths, 1);
        return 11;
    } };
    const rule = id => ({ type: "connect", get target() { if (id === "B") matchingOperandRead = true; return id; }, externalCwl: shared });
    const next = report({ M: square("M", [rule("A"), rule("B"), rule("B")]) });
    equal([next.rules.map(r => [r.satisfied, r.penalty > 0]), widths], [[[true, false], [false, true], [false, true]], 1],
        "a shared annotation first used for a local target reads one width across later matching rules");
}

async function checkSolveCapture() {
    const quick = { seed: 42, initial_t: 1, min_t: 1, requiredMaxRetries: 0 };
    const named = Symbol("single");
    const symbolic = await sa.wongLiuSimulatedAnnealing([square(named, [{ type: "not_at", dir: "north", required: true }])],
        { ...quick, disableWorkers: true });
    equal([symbolic.unsatisfied[0].roomId, symbolic.ruleScores.rules[0].subjects[0],
        symbolic.ruleScores.rules[0].text], [named, named, "Symbol(single) not at north required"],
        "serial solver retains a symbol subject in its delivered violation and report");
    const plain = await sa.wongLiuSimulatedAnnealing([square("A", [{ type: "at", dir: "north", required: true }])],
        { ...quick, cwc: 2, disableWorkers: true });
    for (const workers of typeof Worker === "function" ? [false, true] : [false]) {
        let cwcReads = 0;
        const config = { ...quick, forceWorkers: workers, disableWorkers: !workers, get cwc() { return cwcReads++ ? 0 : 2; } };
        const result = await sa.wongLiuSimulatedAnnealing([square("A", [{ type: "at", dir: "north", required: true }])], config);
        equal([result, cwcReads], [plain, 1], "search, retry and final report share the original global count");
    }
    function fixture(workers) {
        const reads = { target: 0, rules: 0, count: 0, cwl: 0, width: 0, targets: 0, sets: 0 };
        const ids = new Set(["X"]);
        const iterate = ids[Symbol.iterator].bind(ids);
        ids[Symbol.iterator] = function() { reads.sets++; return iterate(); };
        class ExteriorWidth {
            #ids = ids;
            get width() { assert.equal(reads.target, 1); reads.width++; return 11; }
            get targets() { reads.targets++; return this.#ids; }
        }
        const sharedWidth = new ExteriorWidth();
        const shared = { type: "connect", required: true, get target() { return reads.target++ ? ["missing"] : ["X"]; },
            externalCwl: sharedWidth };
        const rule2 = { type: "connect", required: true, target: "X", externalCwl: new ExteriorWidth() };
        const unused = { targets: new Set(["A", "absent"]), get width() { throw new Error("worker serialized unused width"); } };
        class Room {
            #rules = [{ type: "connect", target: "M", externalCwl: sharedWidth }, shared, rule2,
                { type: "connect", target: ["M", "absent"], externalCwl: unused }];
            id = "A"; w = 10; h = 10;
            get rules() { reads.rules++; return this.#rules; }
            get cwc() { reads.count++; return 2; }
        }
        class Settings {
            #minimum = 12;
            get cwl() { reads.cwl++; return this.#minimum; }
        }
        const config = Object.assign(new Settings(), quick, { forceWorkers: workers, disableWorkers: !workers });
        Object.defineProperty(config, "editorNotes", { enumerable: true, get() { throw new Error("unused configuration metadata"); } });
        return { reads, config, modules: [new Room(), square("M", [shared])], external: [rect("X", 2)] };
    }
    let serial;
    for (const workers of typeof Worker === "function" ? [false, true] : [false]) {
        const { reads, config, modules, external } = fixture(workers);
        let posts = 0;
        const original = workers ? Worker.prototype.postMessage : null;
        if (workers) Worker.prototype.postMessage = function(...args) {
            const result = Reflect.apply(original, this, args);
            posts++;
            return result;
        };
        let result;
        try {
            result = await sa.wongLiuSimulatedAnnealing(modules, config, null, external);
        } finally {
            if (workers) Worker.prototype.postMessage = original;
        }
        equal(posts > 0, workers, "the forced-worker accessor check actually dispatches a native task");
        equal(reads, { target: 1, rules: 1, count: 1, cwl: 1, width: 2, targets: 2, sets: 1 },
            "shared source rule, shared external ID set, inherited module fields and private config accessors are captured once");
        equal([result.ruleScores.rules[1].text, result.ruleScores.rules[4].text,
            Math.abs(result.ruleScores.unreportedTopologicalPenalty - 1e6) < 1e-6],
            ["A connect X required", "M connect X required", true], "solver and report preserve captured operands and inherited CWC");
        if (workers) equal(result, serial, "native transfer preserves the complete accessor-backed solve");
        else serial = result;
    }
    let widthReads = 0, targetReads = 0;
    const exterior = { get width() { return widthReads++ ? 1 : 11; }, get targets() { targetReads++; return new Set(["M"]); } };
    const modules = modulesFor({ type: "connect", target: "M", required: true, externalCwl: exterior });
    const entry = report(modules).rules[0];
    equal([entry.satisfied, entry.penalty > 0, widthReads, targetReads], [false, true, 1, 1],
        "the continuous price and binary verdict share the same captured width annotation");
    const next = report(modules).rules[0];
    equal([next.satisfied, next.penalty, widthReads, targetReads], [true, 0, 2, 2], "the next invocation observes the edited width");
}

async function checkCutoff() {
    const connect = { type: "connect", target: "M" }, far = { type: "far", target: "B" };
    const modules = modulesFor(connect);
    modules.A.rules.push(far);
    equal([topology(modules), report(modules).rules[1].penalty], [0, 0], "authored advisory connect selects the half-diagonal cutoff");
    const overridden = topology(modules, { _farCutoffFraction: 1 });
    equal(overridden > 0, true, "explicit full-diagonal cutoff takes precedence");
    const guide = modulesFor({ ...connect, reportOrigin: "derived-inside-frontage-guide" });
    guide.A.rules.push(far);
    equal([topology(guide), report(guide).rules[1].penalty], [overridden, overridden], "a frontage guide preserves the ordinary far curve");
    for (const extra of [{}, { _farCutoffFraction: 1 }]) {
        const config = { seed: 42, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true, ...extra };
        const result = await sa.wongLiuSimulatedAnnealing(Object.values(modules), config);
        const layout = result.layout;
        const scope = { w: Math.max(...layout.map(r => r.x + r.w)), h: Math.max(...layout.map(r => r.y + r.h)) };
        const t = sa.calculateTopologicalPenalties(layout, modules, scope, config);
        const r = sa.calculateRuleScores(layout, modules, scope, config, result.cost, t);
        const e = sa.evaluateCost(result.npe, modules, config);
        equal([t, r.reportedPenalty, r.rules, e.cost],
            [result.breakdown.topologicalPenalty, t, result.ruleScores.rules, result.cost], "returned layout reprices identically at every public entry point");
    }
}

checkCutoff().then(checkSolveCapture).then(() => console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`))
    .then(finishTest)
    .catch(error => { console.error(error); process.exitCode = 1; });
