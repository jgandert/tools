const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const sa = require("./sa_optimized.js");
const ui = require("./rule_report_ui.js");
const { attachDominanceHints } = require("./orchestrator.js");

let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
function room(id, x, w = 10) { return { id, x, y: 0, w, h: 10, centerX: x + w / 2, centerY: 5 }; }
const line = [room("A", 0), room("M", 10), room("B", 20)];
const bounds = { w: 30, h: 10 };
const grouped = (rule, id = 1) => ({ ...rule, subjectAny: true, subjectGroupId: id });
const relation = (type, target, any = false, weight = 1) => ({ type, target, any, weight, required: true });

function inspect(rules, layout = line, phantoms = [], cwm = 1) {
    const modules = Object.fromEntries(layout.map(r => [r.id, { id: r.id, rules: rules[r.id] ?? [] }]));
    const price = sa.calculateTopologicalPenalties(layout, modules, bounds, {}, cwm, 1, null, phantoms);
    const report = sa.calculateRuleScores(layout, modules, bounds, {}, price, price, phantoms);
    const failures = sa.checkRequiredSatisfied(layout, modules, phantoms);
    if (cwm === 1) equal(report.reportedPenalty, price, "reported and optimized prices agree");
    return { price, entries: report.rules, failures };
}

for (const type of ["close", "connect", "far"]) {
    const base = inspect({ A: [relation(type, "B")] });
    for (const targets of [["A", "absent", "B"], ["B", "absent", "A"]]) {
        const single = inspect({ A: [relation(type, targets, true)] });
        equal([single.price, single.entries[0].satisfied], [base.price, base.entries[0].satisfied],
            "self and missing target alternatives leave the distinct witness's price and truth");
        const subject = inspect({ A: [grouped(relation(type, targets, true))], B: [grouped(relation(type, ["B", "absent"], true))] });
        equal(subject.price, base.price, "a target choice with no witnesses cannot win the subject minimum");
    }
    for (const bad of [["A"], ["absent"], ["M", "absent"], ["M", "A"]]) {
        const pair = inspect({ A: [grouped(relation(type, bad))], B: [grouped(relation(type, "A"))] });
        equal(pair.price, base.price, "a subject's target conjunction requires every distinct resolved operand");
    }
    const empty = inspect({ A: [grouped(relation(type, []))], B: [grouped(relation(type, "A"))] });
    equal([empty.price, empty.entries[0].satisfied], [0, true], "an empty target conjunction is a viable zero-price witness");
    const noWitness = inspect({ A: [grouped(relation(type, [], true))], M: [grouped(relation(type, "absent"))] });
    equal([noWitness.price, noWitness.entries[0].satisfied], [0, false], "a wholly unresolved group has no continuous charge");
    const rawSelf = inspect({ A: [relation(type, "A")] });
    const explicit = inspect({ A: [relation(type, ["A", "B", "absent", "B"])] });
    equal(explicit.price, rawSelf.price + base.price + base.price, "direct ALL keeps explicit self, missing and repeated operand pricing");
    const flipped = inspect({ A: [relation(type, ["A", "M", "B"], true)] }, line, [], -1);
    const near = inspect({ A: [relation(type, "M")] }, line, [], -1);
    const distant = inspect({ A: [relation(type, "B")] }, line, [], -1);
    equal(flipped.price, Math.min(near.price, distant.price), "target choice takes the minimum after applying a signed multiplier");
    const negative = inspect({ A: [grouped(relation(type, "M"))], B: [grouped(relation(type, "A"))] }, line, [], -1);
    equal(negative.price, Math.min(near.price, distant.price), "subject choice also uses the signed final prices");
}
{
    const points = [{ id: "bad", centerX: NaN, centerY: 5 }, { id: "X", centerX: 40, centerY: 5 }];
    const far = (target, weight = 1) => relation("far", target, false, weight);
    for (const [first, second] of [["bad", "X"], ["X", "bad"]]) {
        const observed = inspect({ A: [grouped(far(first)), grouped(far(second))] }, line, points);
        equal([observed.price, observed.entries[0].satisfied, observed.entries[0].farPenaltyDecomposition],
            [inspect({ A: [far("X")] }, line, points).price, false, undefined],
            "a resolved point is continuously priceable and an uncertified viable branch blocks the joint floor");
    }
    for (const order of [["bad", "X", "absent"], ["absent", "X", "bad"]]) {
        const infinity = inspect({ A: order.map(id => grouped(far(id, 1e308))) }, line, points);
        equal(infinity.price, Infinity, "a genuine infinite price wins over a NaN and a missing witness");
        const unpriceable = inspect({ A: order.filter(id => id !== "X").map(id => grouped(far(id))) }, line, points);
        equal(unpriceable.price, NaN, "all viable unpriceable branches retain NaN");
    }
    const all = inspect({ A: [grouped(far(["M", "bad"])), grouped(far("X"))] }, line, points);
    equal(all.price, inspect({ A: [far("X")] }, line, points).price, "a viable unpriceable ALL branch cannot hide a finite price");
    equal(inspect({ A: [grouped(far([])), grouped(far("X"))] }, line, points).entries[0].farPenaltyDecomposition, undefined,
        "the vacuous branch prevents a positive far floor");
}
{
    const l = [room("A", 0, 1), room("M", 1, 28), room("B", 29, 1)];
    const x = { id: "X", centerX: 40, centerY: 5 };
    const far = target => relation("far", target);
    const pair = { A: [grouped(far("B"))], B: [grouped(far("X"))] };
    const current = inspect(pair, l, [x]).entries[0];
    const exchanged = inspect(pair, [room("B", 0, 1), room("M", 1, 28), room("A", 29, 1)], [x]).entries[0];
    const local = inspect({ A: [far("B")] }, l).entries[0];
    const external = inspect({ B: [far("X")] }, l, [x]).entries[0];
    const split = current.farPenaltyDecomposition;
    equal([current.text, current.members.map(m => [m.id, m.subject, m.text])],
        ["(A far B required) or (B far X required)", [["rule:0:0", "A", "A far B required"], ["rule:2:0", "B", "B far X required"]]],
        "a disjunction prints each subject with its own predicate");
    equal([current.penalty, split.irreduciblePenalty, split.floorTerms],
        [local.penalty, external.farPenaltyDecomposition.irreduciblePenalty, external.farPenaltyDecomposition.floorTerms],
        "the current price and the certified floor minimize independently");
    equal([split.irreduciblePenalty + split.reduciblePenalty, split.penaltyWitness.memberId, split.floorWitness.memberId],
        [current.penalty, "rule:0:0", "rule:2:0"], "split reconstructs the price and identifies both source members");
    equal(exchanged.penalty < local.farPenaltyDecomposition.irreduciblePenalty && exchanged.penalty >= split.irreduciblePenalty,
        true, "exchanging the end rooms beats the local member's floor and respects the reported joint floor");
    const targetChoice = inspect({ B: [relation("far", ["B", "A", "X", "absent"], true)] }, l, [x]).entries[0];
    const targetSplit = targetChoice.farPenaltyDecomposition;
    equal([targetSplit.penaltyWitness.target, targetSplit.floorWitness.target, targetSplit.floorTerms.map(t => t.target)],
        ["A", "X", ["A", "X"]], "target alternatives can also supply different price and floor witnesses");
    const advisory = { ...far("X"), required: false };
    equal(inspect({ A: [grouped(far("B"))], B: [grouped(advisory)] }, l, [x]).entries[0].farPenaltyDecomposition,
        undefined, "a viable advisory branch supplies no required far floor");
    const self = inspect({ A: [grouped(far("A"))], B: [grouped(far("X"))] }, l, [x]).entries[0];
    equal(self.farPenaltyDecomposition.irreduciblePenalty, external.farPenaltyDecomposition.irreduciblePenalty,
        "an ineligible self relation cannot invalidate a genuine floor");
    const homogeneous = inspect({ A: [grouped(far("M"))], B: [grouped(far("M"))] }, l, [x]).entries[0];
    equal([homogeneous.text, homogeneous.members], ["any [A, B] far M required", undefined], "homogeneous subject groups stay compact");
    const tied = inspect({ A: [grouped(far("M")), grouped(far("M"))] }, l).entries[0].farPenaltyDecomposition;
    equal([tied.penaltyWitness.memberId, tied.floorWitness.memberId], ["rule:0:0", "rule:0:0"],
        "equal prices and floors retain first source occurrence");
    const scope = { path: "top", totalCost: current.penalty, unreportedTopologicalPenalty: 0, rules: [current, targetChoice] };
    const envelope = { availability: "available", scopes: [scope] };
    const html = ui.renderRuleReportHtml(envelope, String, String);
    equal(html.includes("Current penalty witness: A far B required [rule:0:0]") && html.includes("Floor witness: B far X required [rule:2:0]"),
        true, "HTML distinguishes the source of the price from the source of displayed floor distances");
    let table;
    ui.printRuleReport(envelope, { table(rows) { table = rows; } });
    equal([table[0].currentFarWitness, table[0].farFloorWitness, table[1].farFloorWitness.includes('target "X"')],
        ["A far B required [rule:0:0]", "B far X required [rule:2:0]", true], "console rows disclose both witnesses and the selected target");
}
{
    for (const flip of [false, true]) {
        const rooms = flip ? [room("B", 20), room("A", 0)] : [room("A", 0), room("B", 20)];
        const mixed = inspect({ A: [grouped({ type: "at", dir: "north" })],
            B: [grouped({ type: "not_at", dir: "north", required: true })] }, rooms);
        equal([mixed.entries[0].required, mixed.entries[0].satisfied, mixed.price, mixed.failures.length, mixed.entries[0].type],
            [true, false, 0, 1, "subject-any"], "mixed groups use the hard statement's verdict and all branches' continuous minimum");
    }
    const exempt = inspect({ A: [relation("connect", "M"), grouped(relation("far", "M"))],
        B: [grouped({ type: "at", dir: "north" })] });
    equal(exempt.entries[1].satisfied, null, "a satisfied advisory member cannot overwrite a hard exemption");
    const mapped = inspect({ A: [{ type: "far", target: "7" }], 7: [{ type: "enclosed", weight: 50 }] },
        [room("A", 0), room(7, 10)]);
    const aliased = mapped.entries.find(entry => entry.type === "far");
    equal([aliased.participants, aliased.text], [[7, "A"], "A far 7"], "a target alias resolves to the delivered room ID");
    const hints = attachDominanceHints(mapped.entries, "top");
    equal(hints.find(entry => entry.type === "far").dominanceHints[0].sharedRooms, [7], "dominance hints match aliases on their resolved identities");
    const bracket = inspect({ "[A]": [relation("connect", ["[B]"])], "[B]": [grouped(relation("far", ["[A]", "N"], true))] },
        [room("[A]", 0), room("[B]", 10), room("N", 20)]);
    equal(bracket.entries.map(r => r.text), ['"[A]" connect "[B]" required', 'any ["[B]"] far any ["[A]", N] required'],
        "literal bracketed room names stay distinct from a list of rooms");
    const symbolic = Symbol("[B]");
    const row = inspect({ A: [relation("far", [symbolic, "N"], true)] }, [room("A", 0), room(symbolic, 10), room("N", 20)]).entries[0];
    equal(ui.farPenaltyDecompositionText(row, String).includes("Symbol([B])"), true, "far distance details display primitive symbol target IDs");
    const collective = inspect({ A: [{ type: "far", target: symbolic }], [symbolic]: [{ type: "enclosed", weight: 50 }] },
        [room("A", 0), room(symbolic, 10)]);
    const symbolicHint = attachDominanceHints(collective.entries, "top").find(entry => entry.type === "far");
    equal(ui.dominanceHintText(symbolicHint, String).includes("shared Symbol([B])"), true,
        "rendered shared-room hints accept the resolved symbolic room identity");
}
// The exported leaf receives live dictionaries. A physical failure stops
// before the next lookup, including when the next binding is an accessor.
for (const outer of [false, true]) {
    const a = room("A", 0), adjacent = room("B", 10), separate = room("B", 20);
    const check = (rule, source) => sa.isRuleSatisfied(grouped(rule), a, outer ? {} : source,
        bounds, {}, outer ? source : null);
    for (const width of [undefined, { targets: new Set(["B"]), width: 4 }]) {
        const reads = [];
        const source = { get B() { assert.equal(this, source); reads.push("B"); return reads.length === 1 ? adjacent : undefined; } };
        const rule = relation("connect", ["B"]);
        if (width) rule.externalCwl = width;
        equal([check(rule, source), reads], [true, ["B"]], "a reached connect target is observed once on its original receiver");
    }
    for (const [type, target] of [["connect", separate], ["close", separate], ["far", adjacent]]) {
        const reads = [];
        const source = { get B() { assert.equal(this, source); reads.push("B"); return target; },
            get unused() { throw new Error("unreached hard operand"); } };
        const rule = relation(type, ["B", "unused"]);
        if (type === "connect") rule.externalCwl = { targets: new Set(["B"]), get width() { throw new Error("no physical contact"); } };
        equal([check(rule, source), reads], [false, ["B"]], "the first failed physical predicate ends the conjunction");
    }
    const reads = [];
    const withWidth = { get B() { reads.push("B"); return adjacent; }, get unused() { throw new Error("after a short wall"); } };
    const short = { ...relation("connect", ["B", "unused"]), externalCwl: {
        targets: new Set(["B"]), get width() { reads.push("width"); return 11; },
    } };
    equal([check(short, withWidth), reads], [false, ["B", "width"]], "an insufficient width short-circuits before a later live binding");
    const reached = [];
    const incomplete = { ...relation("connect", ["B", "missing"]), externalCwl: {
        targets: new Set(["B"]), get width() { reached.push("width"); return 4; },
    } };
    equal(check(incomplete, { get B() { reached.push("B"); return adjacent; } }), false,
        "the ordered live predicate fails when it reaches its unbound successor");
    equal(reached, ["B", "width"], "standalone checks consume the first target's applicable width before its missing successor");
    const effects = [];
    let installed = false;
    const changingGeometry = { B: adjacent, C: { ...adjacent, id: "C", get x() {
        if (!installed) {
            installed = true;
            effects.push("C.x");
            changingGeometry.D = { ...adjacent, id: "D" };
        }
        return 10;
    } } };
    equal(check({ ...relation("connect", ["B", "C", "D"]), externalCwl: {
        targets: new Set(["B"]), get width() { effects.push("B width"); return 4; },
    } }, changingGeometry), true, "an intermediate target's geometry can install the final binding");
    equal(effects, ["B width", "C.x"], "hard checks observe geometry and width in physical predicate order");
    const added = { get B() { this.C = { ...adjacent, id: "C" }; return adjacent; } };
    equal(check({ ...relation("connect", ["B", "C"]), externalCwl: { targets: new Set(["B"]), width: 4 } }, added), true,
        "a binding getter can install a later target before its physical turn");
}
{
    let reads = 0;
    const inherited = Object.create({ get B() { assert.equal(this, inherited); reads++; return room("B", 10); } });
    equal(sa.isRuleSatisfied(grouped(relation("connect", ["B"])), room("A", 0), {}, bounds, {}, inherited), true,
        "an inherited external binding keeps its original receiver");
    equal(reads, 1, "an inherited external lookup is observed only at the reached operand");
}
{
    const reads = [], c = room("C", 10);
    const external = new Proxy(Object.create(null), {
        get(target, key, receiver) { reads.push(key); return key === "C" ? c : Reflect.get(target, key, receiver); },
        has() { throw new Error("standalone external lookup must use the actual resolver"); },
        getOwnPropertyDescriptor() { throw new Error("external descriptors do not determine lookup results"); },
    });
    const rule = grouped({ ...relation("connect", ["B", "C"]), externalCwl: { targets: new Set(["B"]), width: 4 } });
    equal(sa.isRuleSatisfied(rule, room("A", 0), { B: room("B", 10) }, bounds, {}, external), true,
        "a descriptor-free external resolver can supply the second physical witness");
    equal(reads, ["C"], "the standalone leaf reaches the external resolver once, after the local target");
}
{
    const layout = [room(7, 0), room("B", 10)];
    let reads = 0;
    const annotation = { targets: new Set(["B"]), get width() { reads++; throw new Error("ineligible captured width"); } };
    const broken = grouped({ ...relation("connect", ["B", "7"]), externalCwl: annotation });
    const valid = grouped(relation("connect", "B"));
    const result = inspect({ 7: [broken, valid] }, layout);
    equal([result.price, result.failures, result.entries[0].satisfied, reads], [0, [], true, 0],
        "captured pricing, hard checks and reports skip the width on a numeric subject's self alias");
    const alias = { ...layout[0], id: "7" };
    const injected = grouped({ ...relation("connect", ["B", "alias"]), externalCwl: annotation });
    const modules = { 7: { id: 7, rules: [injected, valid] }, B: { id: "B" } };
    equal([sa.calculateTopologicalPenalties(layout, modules, bounds, {}, 1, 1, { alias }), reads], [0, 0],
        "a separate target record with the subject's canonical ID is ineligible in a captured scoring view");
    assert.throws(() => sa.isRuleSatisfied(broken, layout[0], { 7: layout[0], B: layout[1] }, bounds), /ineligible captured width/);
    equal(reads, 1, "the live leaf reaches the first width before a later self operand");
}
async function checkSolve() {
    let serial;
    for (const workers of typeof Worker === "function" ? [false, true] : [false]) {
        const unused = { targets: new Set(["A", "B"]), get width() { throw new Error("ineligible width"); } };
        let widthReads = 0;
        const shared = grouped({ ...relation("connect", "A", true), externalCwl: {
            targets: new Set(["A"]), get width() { widthReads++; return 11; },
        } }, 2);
        const rules = { A: [
            grouped({ ...relation("connect", "A", true), externalCwl: unused }),
            grouped({ ...relation("connect", ["B", "absent"]), externalCwl: unused }),
            grouped(relation("connect", "B")), shared,
        ], B: [shared] };
        const modules = ["A", "B"].map(id => ({ id, w: 10, h: 10, rules: rules[id] }));
        const options = { seed: 42, initial_t: 1, min_t: 1, requiredMaxRetries: 0, forceWorkers: workers, disableWorkers: !workers };
        const original = workers ? Worker.prototype.postMessage : null;
        let posts = 0, result;
        if (workers) Worker.prototype.postMessage = function(...args) {
            const value = Reflect.apply(original, this, args);
            posts++;
            return value;
        };
        try { result = await sa.wongLiuSimulatedAnnealing(modules, options); }
        finally { if (workers) Worker.prototype.postMessage = original; }
        equal([widthReads, posts > 0], [1, workers], "worker transfer reads a shared width once on its first eligible subject");
        equal(result.ruleScores.rules.map(entry => [entry.satisfied, entry.penalty > 0]), [[true, false], [false, true]],
            "the delivered result skips invalid branches and preserves the eligible short-wall charge");
        const deliveredBounds = { w: Math.max(...result.layout.map(r => r.x + r.w)), h: Math.max(...result.layout.map(r => r.y + r.h)) };
        const map = Object.fromEntries(modules.map(module => [module.id, module]));
        const price = sa.calculateTopologicalPenalties(result.layout, map, deliveredBounds);
        equal(sa.calculateRuleScores(result.layout, map, deliveredBounds, {}, result.cost, price).rules, result.ruleScores.rules,
            "public pricing and report reprice the delivered existential result");
        if (workers) equal(result, serial, "native and serial existential delivery agree");
        else serial = result;
    }
}
checkSolve().then(() => console.log(`RESULTS: ${passed} passed, 0 failed out of ${passed}`))
    .then(finishTest)
    .catch(error => { console.error(error); process.exitCode = 1; });
