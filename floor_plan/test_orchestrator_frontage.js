const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { parseDSL } = require("./parser.js");
const { optimizeParsed } = require("./orchestrator.js");
const context = { require, module: { exports: {} } };
vm.runInNewContext(fs.readFileSync(require.resolve("./orchestrator.js"), "utf8")
    + "\nmodule.exports = { applyInsideFrontageDemand, resolveCrossBoundaryConnects };", context);
const { applyInsideFrontageDemand: frontage, resolveCrossBoundaryConnects: resolve } = context.module.exports;
let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function near(actual, expected, label) { assert(Math.abs(actual - expected) < 1e-8, `${label}: ${actual} versus ${expected}`); passed++; }
function rect(id, x, y, w, h) { return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 }; }
function connect(target, cwl, extra = {}) { return { type: "connect", target, cwl, required: true, crossBoundary: true, ...extra }; }
function child(id, rules, sideMin) { return { id, rules, ...(sideMin === undefined ? {} : { sideMin }) }; }
function parents(children, rules = [connect("X", 1)], outside = ["X", "Y"], config = {}) {
    return [{ id: "P", rules, inside: { modules: children, config } }, ...outside.map(id => ({ id, rules: [] }))];
}
function width(rule, target, fallback = 0) { return Math.max(rule.cwl ?? fallback, rule.cwlByTarget?.get(String(target)) ?? 0, rule.externalCwl?.targets.has(String(target)) ? rule.externalCwl.width : 0); }
function reserve(children, rules, outside, config) { return frontage(parents(children, rules, outside, config), config ?? {}); }

async function main() {
    const advisory = reserve([child("A", [connect("X", 12, { required: false })])]);
    equal(width(advisory[0].rules[0], "X"), 1, "advisory children cannot raise a required parent width");
    const duplicate = reserve([child("A", [connect("X", 8), connect("X", 9)])]);
    near(width(duplicate[0].rules[0], "X"), 9, "duplicate demands by one child reserve their maximum");
    const choices = [child("A", [connect("X", 1, { subjectAny: true, subjectGroupId: 7 })], 12),
        child("B", [connect("X", 1, { subjectAny: true, subjectGroupId: 7 })], 4)];
    near(width(reserve(choices)[0].rules[0], "X"), 4, "an existential group uses its cheapest possible subject");
    near(width(reserve([...choices].reverse())[0].rules[0], "X"), 4, "subject declaration order does not change a reservation");
    const overlapping = reserve([
        child("A", [connect("X", 10), connect("X", 6, { subjectAny: true, subjectGroupId: 1 }),
            connect("X", 7, { subjectAny: true, subjectGroupId: 2 })]),
        child("B", [connect("X", 6, { subjectAny: true, subjectGroupId: 1 })]),
        child("C", [connect("X", 7, { subjectAny: true, subjectGroupId: 2 })]),
    ]);
    near(width(overlapping[0].rules[0], "X"), 10, "overlapping subject choices can reuse mandatory child frontage");
    const multi = reserve([child("A", [connect(["X", "Y"], 4)]), child("B", [connect("X", 6)])], [connect(["X", "Y"], 1)]);
    near(width(multi[0].rules[0], "X"), 6, "a hard shared-wall bound retains the largest necessary individual demand");
    near(width(multi[0].rules[0], "Y"), 4, "a target-specific bound does not widen another wall");
    near(width(reserve([child("A", [connect(["X", "X"], 8, { any: true })])])[0].rules[0], "X"), 8,
        "duplicate alternatives form one compulsory external target");
    const literal = reserve([child("C", [connect(["A", "B"], 8)])], [connect("A|B", 1)], ["A", "B", "A|B"]);
    equal(width(literal[0].rules[0], "A|B"), 1, "target-set identity cannot collide with a literal delimiter-bearing name");
    const localAlternative = reserve([child("A", [connect(["B", "X"], 8, { any: true })]), child("B", [])]);
    equal(width(localAlternative[0].rules[0], "X"), 1, "a local alternative establishes no exterior bound");
    const differingBranches = reserve([child("A", [connect("X", 8, { subjectAny: true, subjectGroupId: 0 })]),
        child("B", [connect("Y", 8, { subjectAny: true, subjectGroupId: 0 })])]);
    equal(width(differingBranches[0].rules[0], "X"), 1, "different existential branches do not impose one branch's target");
    const incomingSource = parents([child("A", [connect("X", 8)]), child("B", [connect("X", 8)])], []);
    incomingSource[1].rules.push(connect("P", 1));
    const incoming = frontage(incomingSource, {});
    near(width(incoming[1].rules[0], "P"), 8, "an incoming parent connection receives the same individual seam bound");
    equal([incoming[0].sideMin, incoming[1].rules[0].insideFrontage], [undefined, undefined],
        "one-wall reservations create neither a two-axis size constraint nor a full-side hard rule");
    const tolerantLayout = [rect("P", 0, 0, 10, 15.85), rect("X", 10, 0, 10, 15.85)];
    equal(sa.checkRequiredSatisfied(tolerantLayout, Object.fromEntries(incoming.map(module => [module.id, module]))).length, 0,
        "aggregation preserves the tolerance already allowed to each child");
    const exactSpan = 4.1 - 0.1;
    const exactChildren = [child("A", [connect("X", 4.1)]), child("B", [connect("X", 4.1)])];
    const exactParent = reserve(exactChildren);
    const exactOutside = rect("X", 10, 0, 10, exactSpan * 2);
    equal(sa.checkRequiredSatisfied([rect("A", 0, 0, 10, exactSpan), rect("B", 0, exactSpan, 10, exactSpan)],
        Object.fromEntries(exactChildren.map(module => [module.id, module])), [exactOutside]).length, 0,
    "both exact child tolerance thresholds satisfy their real physical predicates");
    equal(sa.checkRequiredSatisfied([rect("P", 0, 0, 10, exactSpan * 2), exactOutside],
        Object.fromEntries(exactParent.map(module => [module.id, module]))).length, 0,
    "encoding a parent tolerance cannot round an accepted partition into a hard failure");
    const layered = [child("A", [connect("X", 8)]), child("B", [connect("X", 8)])];
    const layeredSource = reserve(layered);
    const layeredOutside = rect("X", 10, 0, 10, 10);
    equal(sa.checkRequiredSatisfied([rect("A", 0, 0, 9.95, 10), rect("B", 9.95, 0, .05, 10)],
        Object.fromEntries(layered.map(module => [module.id, module])), [layeredOutside]).length, 0,
    "the current position tolerance accepts both contacts through a sub-tolerance layer");
    equal(sa.checkRequiredSatisfied([rect("P", 0, 0, 10, 10), layeredOutside],
        Object.fromEntries(layeredSource.map(module => [module.id, module]))).length, 0,
    "overlapping tolerated contacts cannot create an invalid aggregate hard parent requirement");
    const translatedChild = child("A", [connect("X", 4)]);
    const translatedSource = reserve([translatedChild]);
    equal(sa.checkRequiredSatisfied([rect("A", 0, 0, 10, 3.9)], { A: translatedChild }, [rect("X", 10, 0, 10, 3.9)]).length, 0,
        "the child reaches the exact local width threshold");
    equal(sa.checkRequiredSatisfied([rect("P", 0, 1000.3, 10, 3.9), rect("X", 10, 1000.3, 10, 3.9)],
        Object.fromEntries(translatedSource.map(module => [module.id, module]))).length, 0,
    "coordinate-scale rounding in a derived parent bound preserves a passing local child");
    const authoredTranslated = parents([translatedChild], [connect("X", 4)]);
    equal(sa.checkRequiredSatisfied([rect("P", 0, 1000.3, 10, 3.9), rect("X", 10, 1000.3, 10, 3.9)],
        Object.fromEntries(frontage(authoredTranslated, {}).map(module => [module.id, module]))).length, 1,
    "a derived rounding allowance never weakens an independently authored parent width");
    const smallTranslated = child("A", [connect("X", .26)]);
    const smallParent = reserve([smallTranslated], [connect("X", .11)]);
    equal(sa.checkRequiredSatisfied([rect("A", 0, 0, 10, .16)], { A: smallTranslated }, [rect("X", 10, 0, 10, .16)]).length, 0,
        "the fractional child width passes at its exact local tolerance boundary");
    equal(sa.checkRequiredSatisfied([rect("P", 0, .2, 10, .16), rect("X", 10, .2, 10, .16)],
        Object.fromEntries(smallParent.map(module => [module.id, module]))).length, 0,
    "a measured overlap correction cannot round away before subtracting tolerance");
    for (const [x, externalWidth, externalHeight] of [[0, 10, 10], [1e16, 10, 10], [0, 1e16, 10], [0, 10, 1e16]]) {
        const own = child("A", [connect("X", 2)], 13);
        const parentBox = rect("P", x, 0, 10, 10), outsideBox = rect("X", x + 10, 0, externalWidth, externalHeight);
        const resolved = resolve([own], [outsideBox], parentBox);
        equal(sa.checkRequiredSatisfied([rect("A", x, 0, 10, 10)], { A: resolved[0] }, [outsideBox]).length, 1,
            "unrelated translations and exterior extents cannot relax a child's effective physical width");
        const parentSource = reserve([own], [connect("X", 2)]);
        equal(sa.checkRequiredSatisfied([parentBox, outsideBox],
            Object.fromEntries(parentSource.map(module => [module.id, module]))).length, 1,
        "only lost intersection precision can relax an inferred parent bound");
    }
    const cappedChild = child("A", [connect("X", 4)]);
    const cappedSource = reserve([cappedChild], [connect("X", 1)]);
    for (const outside of [rect("X", 10, 0, 10, 4), rect("X", 10, -1e16, 10, 1e16 + 4)]) {
        equal(sa.checkRequiredSatisfied([rect("P", 0, 0, 10, 3), outside],
            Object.fromEntries(cappedSource.map(module => [module.id, module]))).length, 1,
        "rebasing at a distant endpoint cannot invent overlap longer than the smaller room side");
    }
    const longRoom = reserve([child("A", [connect("X", 1)], 45), child("B", [connect("X", 1)], 45)]);
    equal(longRoom[0].sideMin, undefined, "a long useful wall does not impose its length on the perpendicular side");

    const distributed = reserve([child("A", [connect(["X", "Y"], 8, { any: true })]),
        child("B", [connect(["X", "Y"], 8, { any: true })])], [connect(["X", "Y"], 1, { any: true })]);
    equal(width(distributed[0].rules[0], "X"), 1, "distributed alternatives do not become a hard single-wall sum");
    const guide = distributed[0].rules.find(rule => rule.reportOrigin === "derived-inside-frontage-guide");
    equal([guide.required, guide.insideFrontage], [false, true], "optional broad-face construction guidance is explicitly advisory");
    const distributedLayout = [rect("P", 10, 0, 20, 10), rect("X", 0, 0, 10, 10), rect("Y", 30, 0, 10, 10)];
    equal(sa.checkRequiredSatisfied(distributedLayout, Object.fromEntries(distributed.map(module => [module.id, module]))).length, 0,
        "a valid two-wall distribution cannot become a hard parent failure");
    equal(guide.weight, 2 ** 24, "the construction preference uses the existing capped advisory weight");
    const sharedSingle = reserve([child("A", [connect("X", 8)]), child("B", [connect("X", 8)])]);
    const singleGuide = sharedSingle[0].rules.find(rule => rule.reportOrigin === "derived-inside-frontage-guide");
    equal([singleGuide.required, singleGuide.cwl], [false, 15.9],
        "an existing matching singleton connection gets the same advisory aggregate preference");
    near(width(sharedSingle[0].rules[0], "X"), 8, "the singleton aggregate leaves the hard individual bound intact");
    const sharedAlternatives = ["X", "Y"];
    const mixedQuantifiers = [child("All", [connect(sharedAlternatives, 50)]),
        child("Any1", [connect(sharedAlternatives, 8, { any: true })]),
        child("Any2", [connect(sharedAlternatives, 8, { any: true })])];
    for (const orderedChildren of [mixedQuantifiers, [...mixedQuantifiers].reverse()]) {
        const mixedGuides = reserve(orderedChildren, [connect(sharedAlternatives, 1, { any: true })])[0].rules
            .filter(rule => rule.reportOrigin === "derived-inside-frontage-guide");
        equal(mixedGuides.length, 1, "mixed quantifiers sharing a named operand retain the eligible alternative guide in either order");
        near(mixedGuides[0].cwl, 15.9, "a multi-target ALL child cannot contaminate the alternative children's advisory demand");
    }
    const oneAlternativeChild = reserve([child("A", [connect(["X", "Y"], 8, { any: true })])],
        [connect(["X", "Y"], 1, { any: true })]);
    equal(oneAlternativeChild[0].rules.length, 1, "one child does not receive an aggressive shared-frontage preference");
    const noParentAlternative = reserve([child("A", [connect(["X", "Y"], 8, { any: true })]),
        child("B", [connect(["X", "Y"], 8, { any: true })])], []);
    equal(noParentAlternative[0].rules.length, 0, "shared-frontage steering requires a matching authored parent connection");

    const parent = rect("P", 0, 0, 20, 15), external = rect("X", 20, 0, 10, 15);
    const mixed = resolve([child("A", [connect(["B", "X"], 4)], 15), child("B", [])], [external], parent, {});
    equal([width(mixed[0].rules[0], "B"), width(mixed[0].rules[0], "X")], [4, 15],
        "local and exterior targets retain their distinct required widths");
    equal(sa.checkRequiredSatisfied([rect("A", 15, 0, 5, 15), rect("B", 5, 0, 10, 5)],
        Object.fromEntries(mixed.map(module => [module.id, module])), [external]).length, 0,
    "a mixed ALL statement uses its original local seam and larger exterior seam");
    const unreachable = resolve([child("A", [connect("X", 4)])], [rect("X", 40, 0, 10, 15)], parent);
    equal([unreachable[0].rules.length, unreachable[0].rules[0].type, unreachable[0].rules[0].required], [1, "connect", true],
        "an unreachable rectangle remains one physical required connection");
    equal(sa.checkRequiredSatisfied([rect("A", 10, 0, 10, 15)], { A: unreachable[0] }, [rect("X", 40, 0, 10, 15)]).length, 1,
        "touching the facing parent wall is not evidence of a missing external contact");
    const nearOuter = rect("X", -10, 0, 10, 15), farOuter = rect("X", 20, 0, 10, 15);
    const nearest = resolve([child("A", [connect("X", 4)])], [nearOuter, farOuter], parent);
    equal(nearest[0].rules.find(rule => rule.type === "at").dir[0], "west", "the first nearest-scope exterior binding supplies guidance");
    const shadowed = resolve([child("A", [connect("B", 4)]), child("B", [])], [rect("B", 20, 0, 10, 15)], parent);
    equal(shadowed[0].rules.length, 1, "a local declaration hides the exterior namesake");
    const grouped = resolve([child("A", [connect("X", 4, { subjectAny: true, subjectGroupId: 8 })]),
        child("B", [connect("X", 4, { subjectAny: true, subjectGroupId: 8 })])], [external], parent);
    equal(grouped.every(module => module.rules.length === 1), true, "subject-any statements gain no compulsory member pins");
    equal(sa.checkRequiredSatisfied([rect("A", 10, 0, 10, 15), rect("B", 0, 0, 10, 15)],
        Object.fromEntries(grouped.map(module => [module.id, module])), [external]).length, 0, "one grouped physical witness remains sufficient");
    const opposite = resolve([child("A", [connect(["L", "R"], 4, { any: true })])],
        [rect("L", -10, 0, 10, 15), rect("R", 20, 0, 10, 15)], parent);
    equal(opposite[0].rules.length, 1, "opposite-wall alternatives do not get one arbitrarily chosen pin");
    const points = resolve([child("A", [connect("Point", 4, { subjectAny: true, subjectGroupId: 9 })])],
        [{ id: "Point", centerX: 100, centerY: 5 }], parent);
    equal([points[0].rules[0].type, points[0].rules[0].required, points[0].rules[0].subjectGroupId], ["at", true, 9],
        "point-only approximation retains its original logical subject group");
    const mixedPoint = resolve([child("A", [connect(["Point", "X"], 4, { any: true })])],
        [{ id: "Point", centerX: -10, centerY: 5 }, external], parent);
    equal(mixedPoint[0].rules[0].type, "connect", "a point cannot erase a real rectangular alternative");
    equal(sa.checkRequiredSatisfied([rect("A", 10, 0, 10, 15)], { A: mixedPoint[0] },
        [{ id: "Point", centerX: -10, centerY: 5 }, external]).length, 0, "the real rectangular OR witness still satisfies the rule");
    for (const [minimum, expected] of [[8, 8], [0, 2], [undefined, 2]]) {
        const result = resolve([child("A", [connect("X", 2)], minimum)], [external], parent, { sideMin: 20, sideMinFlexible: true });
        equal(width(result[0].rules[0], "X"), expected, "explicit local minimum precedes a flexible global minimum");
    }
    let reads = 0;
    class InheritedRule {
        get type() { return "connect"; }
        get target() { reads++; return reads === 1 ? "X" : "Y"; }
        get required() { return true; }
        get crossBoundary() { return true; }
        get cwl() { return 4; }
    }
    const inheritedChild = child("A", [new InheritedRule()], 8);
    const snapshots = { ruleSnapshots: new WeakMap() };
    frontage(parents([inheritedChild]), {}, [], snapshots);
    const captured = resolve([inheritedChild], [external], parent, {}, snapshots);
    equal([reads, captured[0].rules[0].target, captured[0].rules[0].type, captured[0].rules[0].required],
        [1, "X", "connect", true], "parent reservation and child resolution share one semantic accessor snapshot");
    equal(resolve([{ id: "A" }], [], parent)[0].rules.length, 0, "rule-less direct child inputs remain valid");

    const sharedTargets = Array.from({ length: 256 }, (_, i) => `External${i}`);
    const outsideMany = sharedTargets.map(id => rect(id, 20, 0, 10, 15));
    const many = resolve(Array.from({ length: 512 }, (_, i) => child(`C${i}`,
        [connect(sharedTargets, 1)], i + 2)), outsideMany, parent);
    const minima = many.map(module => module.rules[0].externalCwl);
    equal(new Set(minima.map(minimum => minimum.targets)).size, 1,
        "different child minima share one exterior operand set instead of retaining a child-by-target matrix");
    equal(minima.map(minimum => minimum.targets.size).every(size => size === 256), true,
        "the compressed operand still includes every distinct physical target");
    equal(many.every(module => module.rules[0].cwlByTarget === undefined), true,
        "uniform child minima need no per-target width maps");
    equal([width(many[0].rules[0], "External0"), width(many[511].rules[0], "External255")], [2, 513],
        "shared target storage keeps each child's own width");
    const alreadyWide = resolve([child("A", [connect(sharedTargets, 900)])], outsideMany, parent)[0].rules[0];
    equal([alreadyWide.externalCwl, alreadyWide.cwlByTarget], [undefined, undefined],
        "an already sufficient authored width needs no derived width annotation");
    const missingTarget = resolve([child("A", [connect(undefined, 4)])], outsideMany, parent)[0].rules[0];
    equal(missingTarget.target, undefined, "a missing target is not rebound to a literal undefined room name");
    const unnamedDemand = reserve([child("A", [connect(undefined, 8)])], [connect("undefined", 1)], ["undefined"]);
    equal(width(unnamedDemand[0].rules[0], "undefined"), 1,
        "a child with no target contributes no frontage to a room literally named undefined");
    near(width(reserve([child("A", [connect("undefined", 8)])], [connect("undefined", 1)], ["undefined"])[0].rules[0], "undefined"), 8,
        "an explicit literal undefined room name still receives its physical reservation");

    const parsed = parseDSL("canvas 30x10\nseed 7\nk 1\ninitial_t 10\nmin_t 1\ncooling_rate .5\n"
        + "room Suite area=10x10\nroom Spacer area=10x10\nroom External area=10x10\n"
        + "Suite at west north south required\nExternal at east north south required\ninside Suite {\n"
        + "initial_t 1\nmin_t 1\nroom A area=5x10\nroom B area=5x10\nA connect External cwl=4 required\n}");
    const log = console.log;
    let result;
    try { console.log = () => {}; result = await optimizeParsed(parsed); } finally { console.log = log; }
    const inner = result.rooms.find(room => room.id === "Suite").inside;
    equal([inner.unsatisfied.length, inner.ruleReport.scopes[0].rules.filter(rule => rule.required).length], [1, 1],
        "public recursive delivery reports the authored unreachable connection exactly once");
    equal(inner.ruleReport.scopes[0].rules.find(rule => rule.required).satisfied, false, "public report cannot certify a disconnected external rectangle");
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
