const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");
const { parseDSL } = require("./parser.js");
const { optimizeRecursive } = require("./orchestrator.js");
const internals = vm.runInNewContext(fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8")
    + "\n({ materializeSaCandidate, saPhysicalBoundaryValid, saObservedBoundaryValid, saWallBounds });", {});
const rect = (id, x, y, w, h) => ({ id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 });
const parent = { canvasW: 100, canvasH: 100, _physicalParentWalls: true, sideMin: 0 };
const quick = { seed: 7, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true };
let passed = 0;
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); passed++; }
function near(actual, expected, message) {
    assert.ok(Math.abs(actual - expected) <= Math.max(1e-12, Math.abs(expected) * 2e-15), message);
    passed++;
}
function rule(type, dir, required = true) { return { type, dir: [dir], required }; }

const small = [rect("A", 0, 0, 10, 10)];
const map = { A: { id: "A", sideMin: 0, ratio: 1,
    rules: [rule("at", "east"), rule("at", "south"), rule("not_at", "south")] } };
const rootScores = sa.calculateRuleScores(small, map, null, { canvasW: 100, canvasH: 100 });
const childScores = sa.calculateRuleScores(small, map, null, parent);
equal(rootScores.rules.map(row => row.satisfied), [true, true, false], "an unmarked root keeps its observed walls");
equal(childScores.rules.map(row => row.satisfied), [false, false, true], "a child uses the physical parent walls");
near(childScores.rules[0].penalty, 90 / Math.hypot(100, 100) * 50000000, "east price uses the parent diagonal");
equal(childScores.rules[0].penalty, childScores.rules[1].penalty, "east and south use the same parent scale");
equal(childScores.rules[2].penalty, 0, "south avoidance has no shortfall with a zero requested buffer");
equal(sa.checkRequiredSatisfied(small, map, [], parent).map(row => row.type), ["at", "at"],
    "hard checking agrees with the parent-frame report");
equal(sa.isRuleSatisfied(map.A.rules[0], small[0], { A: small[0] }, { w: 10, h: 10 }, parent), false,
    "the standalone verdict carries the child frame");

// Price and decompose relations with the existing delivered frame, even when
// another rule in the same scope needs the larger parent frame.
const pair = [rect("A", 0, 0, 4, 4), rect("B", 4, 0, 4, 4)];
const mixed = { A: { id: "A", rules: [{ type: "far", target: ["B"], required: true },
    { type: "close", target: ["B"] }] }, B: { id: "B", rules: [rule("at", "east")] } };
const oldPair = sa.calculateRuleScores(pair, mixed, null);
const childPair = sa.calculateRuleScores(pair, mixed, null, { ...parent, canvasW: 40, canvasH: 40 });
equal(childPair.rules.slice(0, 2), oldPair.rules.slice(0, 2), "relation prices, verdicts and far decomposition retain their own frame");
near(childPair.rules[2].penalty, 32 / Math.hypot(40, 40) * 50000000, "only the wall price uses the parent frame");
near(sa.calculateTopologicalPenalties(pair, mixed, { w: 8, h: 4 }, { ...parent, canvasW: 40, canvasH: 40 }),
    childPair.reportedPenalty, "search scoring and report dispatch use identical frame choices");

const enclosed = [rect("A", 5, 5, 10, 10)];
const enclosedMap = { A: { id: "A", sideMin: 1, rules: [{ type: "enclosed", required: true }] } };
equal(sa.calculateRuleScores(enclosed, enclosedMap, null, parent).rules[0].satisfied, true,
    "an underfilled interior child is enclosed by its parent");
equal(sa.calculateRuleScores(enclosed, enclosedMap, null).rules[0].satisfied, false,
    "root enclosure still uses the observed outer envelope");
const grouped = { A: { id: "A", rules: [{ ...rule("at", "east"), subjectAny: true, subjectGroupId: 1 }] },
    B: { id: "B", rules: [{ ...rule("at", "east"), subjectAny: true, subjectGroupId: 1 }] } };
equal(sa.calculateRuleScores(pair, grouped, null, parent).rules.map(row => row.satisfied), [false],
    "subject alternatives share the fixed child wall");
const advisory = { A: { id: "A", rules: [{ ...rule("at", "east", false), reportOrigin: "derived-test-guide" }] } };
equal(sa.calculateRuleScores(small, advisory, null, parent).rules[0].satisfied, false,
    "advisory and derived wall rows use the same physical frame");

// A costly physical success wins admission over a cheaper underfilled miss.
const leafMap = { A: { id: "A", ratio: 1, sideMin: 0, curve: [{ w: 10, h: 10 }, { w: 100, h: 10 }],
    rules: [rule("at", "east")] } };
for (const cached of [false, true]) {
    const destinations = [rect("A", 0, 0, 1, 1)], lookup = { A: destinations[0] };
    const admitted = sa.evaluateCost(["A"], leafMap, parent, 1, null, 1, true, [],
        cached ? destinations : null, cached ? lookup : null);
    equal([admitted.bestShape.w, admitted.valid], [100, true], "each assigned candidate is checked against the parent");
    const delivered = internals.materializeSaCandidate(["A"], admitted, leafMap, parent, {}, 1, true);
    equal([delivered.layout[0].w, delivered.layout[0].h], [100, 10], "delivery keeps an available physically admissible shape");
}
const onlySmall = { A: { ...leafMap.A, curve: [{ w: 10, h: 10 }] } };
const rejected = sa.evaluateCost(["A"], onlySmall, parent);
equal([rejected.valid, rejected.bestShape.w], [false, 10], "an all-invalid search retains a finite fallback");
equal(internals.materializeSaCandidate(["A"], rejected, onlySmall, parent, {}, 1, true), null,
    "a required-valid repair challenger cannot use the invalid fallback");
equal(internals.materializeSaCandidate(["A"], rejected, onlySmall, parent, {}, 1).layout[0].w, 10,
    "ordinary delivery can report the finite underfilled miss");
for (const canvasFlexible of [false, true]) {
    const large = { A: { ...leafMap.A, curve: [{ w: 200, h: 10 }] } };
    const config = { ...parent, canvasFlexible };
    const result = sa.evaluateCost(["A"], large, config);
    const delivered = internals.materializeSaCandidate(["A"], result, large, config, {}, 1, true);
    equal([delivered.layout[0].w, delivered.layout[0].h], [100, 100],
        "free and compressed modes receive independent physical parent checks");
}

// Supplying a known wall must not bypass validation of an unpinned sibling.
const north = rule("at", "north");
const invalidRooms = { A: rect("A", 0, 0, 1, 1), B: rect("B", 1, 0, 0, 1) };
const pins = { ids: ["A", "B"], checks: [{ id: "A", rule: north }] };
equal(internals.saPhysicalBoundaryValid(pins, invalidRooms, internals.saWallBounds(100, 100)), false,
    "a known parent cannot admit an invalid assigned leaf");
equal(internals.saObservedBoundaryValid(Object.values(invalidRooms).map(room => ({ id: room.id, room })),
    { A: { rules: [north] }, B: {} }, internals.saWallBounds(100, 100)).valid, false,
    "the live-leaf observer keeps the same validity check");
const underflow = { A: { id: "A", ratio: 1, curve: [{ w: Number.MIN_VALUE, h: 1 }] },
    B: { id: "B", ratio: 1, curve: [{ w: 3, h: 1 }], rules: [north] } };
const tinyParent = { canvasW: 1, canvasH: 1, _physicalParentWalls: true };
const fresh = sa.evaluateCost(["A", "B", "V"], underflow, tinyParent);
equal(fresh.valid, false, "strict compression cannot hide an invalid unpinned leaf");
const cachedB = rect("B", 0, 0, 1, 1);
equal(sa.evaluateCost(null, underflow, tinyParent, 1, { tree: fresh.rootNode, positionMap: fresh.positionMap },
    1, true, [], [cachedB], { B: cachedB }).valid, false,
    "an omitted cache destination still contributes its actually assigned leaf");

// Diagnostic source fields are observed on first use. Unused parent settings
// must not run a getter that changes the connection width being tested.
const seam = [rect("a", 0, 0, 5, 4), rect("b", 5, 0, 5, 4)];
const connect = { type: "connect", target: ["b"], required: true };
const seamModules = { a: { id: "a", rules: [connect] }, b: { id: "b", rules: [] } };
const seamBounds = { w: 10, h: 4 };
const diagnosticCalls = [
    config => sa.isRuleSatisfied(connect, seam[0], { a: seam[0], b: seam[1] }, seamBounds, config),
    config => sa.checkRequiredSatisfied(seam, seamModules, [], config),
    config => sa.calculateTopologicalPenalties(seam, seamModules, seamBounds, config),
    config => sa.calculateRuleScores(seam, seamModules, null, config),
];
for (const invoke of diagnosticCalls) {
    let parentReads = 0;
    const config = { cwl: 8, get _physicalParentWalls() { parentReads++; return true; },
        get canvasW() { parentReads++; this.cwl = 1; return 30; }, canvasH: 30 };
    equal(invoke(config), invoke({ cwl: 8 }), "unused wall getters cannot change an unrelated relation verdict or price");
    equal(parentReads, 0, "relation-only diagnostics never read private parent fields");
}
const mixedLayout = [rect("A", 0, 0, 10, 4), rect("B", 10, 0, 10, 4)];
const firstConnect = { type: "connect", target: ["B"], required: true };
const laterWall = rule("at", "east");
const firstUseModules = { A: { id: "A", rules: [firstConnect, laterWall] }, B: { id: "B", rules: [] } };
const firstUseTrace = [];
let parentWidth = 20;
const firstUseConfig = { _physicalParentWalls: true,
    get cwl() { firstUseTrace.push("cwl"); parentWidth = 100; return 3; },
    get canvasW() { firstUseTrace.push("width"); return parentWidth; },
    get canvasH() { firstUseTrace.push("height"); return 30; } };
const firstUse = sa.calculateRuleScores(mixedLayout, firstUseModules, null, firstUseConfig);
equal(firstUseTrace, ["cwl", "width", "height"], "the first actual directional rule captures the parent after earlier relation fields");
near(firstUse.rules[1].penalty, 90 / Math.hypot(100, 30) * 50000000, "the later pin uses the first-use parent dimensions");
const shortCircuit = { A: { id: "A", rules: [{ ...firstConnect, subjectAny: true, subjectGroupId: 9 }] },
    B: { id: "B", rules: [{ ...laterWall, subjectAny: true, subjectGroupId: 9 }] } };
let skippedReads = 0;
equal(sa.checkRequiredSatisfied(mixedLayout, shortCircuit, [], { cwl: 3, _physicalParentWalls: true,
    get canvasW() { skippedReads++; return 100; }, canvasH: 30 }), [], "a passing relation short-circuits its grouped wall alternative");
equal(skippedReads, 0, "an unvisited grouped wall cannot read the parent canvas");
const mutableParent = { canvasW: 20, canvasH: 30, _physicalParentWalls: true };
equal(sa.isRuleSatisfied(laterWall, mixedLayout[1], { A: mixedLayout[0], B: mixedLayout[1] }, seamBounds, mutableParent), true,
    "the first public invocation observes its current parent");
mutableParent.canvasW = 100;
equal(sa.isRuleSatisfied(laterWall, mixedLayout[1], { A: mixedLayout[0], B: mixedLayout[1] }, seamBounds, mutableParent), false,
    "private frame caching never freezes a caller's later public invocation");

function configure(plan, workers = false) {
    Object.assign(plan.config, quick, workers ? { forceWorkers: true, disableWorkers: false } : {});
    for (const module of plan.modules) if (module.inside) configure(module.inside, workers);
}
const nestedDsl = `canvas 80 80
room P area=40x40
P at east required
inside P {
    room C area=12x12
    C at east required
    C not at south required
    inside C {
        room G area=3x3
        G at south required
        G not at north required
    }
}`;

async function main() {
    const { buildInterestModel, SaGeom, saRequiredStats } = await import("./bench/interest_report.js");
    const parsed = parseDSL(nestedDsl);
    equal(parsed.errors, [], "the recursive fixture parses");
    configure(parsed);
    const delivered = await optimizeRecursive(parsed.modules, parsed.config);
    const child = delivered.rooms[0].inside, grandchild = child.rooms[0].inside;
    equal([delivered.breakdown.area, child.breakdown.area, grandchild.breakdown.area], [1600, 144, 9],
        "the wall reference never forces a compact scope to stretch");
    equal(delivered.ruleReport.scopes.map(scope => scope.rules.map(row => row.satisfied)),
        [[true], [false, true], [false, false]], "every level uses its immediate physical parent");
    const stats = saRequiredStats(delivered.ruleReport);
    equal([stats.total, stats.satisfied, stats.exempt], [5, 2, 0], "native counts include all recursive scoped statements");
    equal(stats.unsatisfiedList.map(row => row.scope), ["top / P", "top / P / C", "top / P / C"],
        "failed examples retain the actual nested scope");
    const model = buildInterestModel(parsed), geom = new SaGeom(model, delivered.rooms);
    equal(model.rooms.map(room => geom.wallTouch(room, "east")), [true, false, false],
        "directional interest metrics use the physical parent");
    equal(model.rooms.map(room => geom.planDiagCm(room.scope)), [Math.hypot(40, 40), Math.hypot(12, 12), Math.hypot(3, 3)],
        "relation metrics retain delivered per-scope diagonals");

    const full = parseDSL("room P area=40x40\ninside P {\nroom C area=12x12\ninside C {\nroom G area=12x12\nG at east south required\n}\n}");
    configure(full);
    const filled = await optimizeRecursive(full.modules, full.config);
    equal(filled.ruleReport.scopes[2].rules[0].satisfied, true, "a grandchild can reach its own parent while short of the grandparent");

    const groups = parseDSL("room a area=10x10\nroom b area=10x10\nroom c area=10x10\nany [a,b] connect c cwl=1000 required");
    configure(groups);
    const groupResult = await optimizeRecursive(groups.modules, groups.config);
    const groupStats = saRequiredStats(groupResult.ruleReport);
    equal([groupStats.total, groupStats.satisfied], [1, 0], "one impossible subject-any statement is one native failure");
    const conflicts = parseDSL("room a area=10x10\nroom b area=10x10\na connect b required\na far b required");
    configure(conflicts);
    const conflictResult = await optimizeRecursive(conflicts.modules, conflicts.config);
    const conflictStats = saRequiredStats(conflictResult.ruleReport);
    equal([conflictStats.total, conflictStats.satisfied, conflictStats.exempt], [1, 1, 1],
        "a required-far exemption is neither a failure nor a satisfied hard check");

    // The production CLI must not compare parser-expanded member rows with
    // the native grouped boolean denominator or count exemptions as omissions.
    const tempRoot = path.join(__dirname, "temp");
    fs.mkdirSync(tempRoot, { recursive: true });
    const directory = fs.mkdtempSync(path.join(tempRoot, "parent-wall-report-"));
    try {
        const fixture = path.join(directory, "counts.dsl");
        fs.writeFileSync(fixture, "initial_t 1\nmin_t 1\nroom a area=10x10\nroom b area=10x10\nroom c area=10x10\n"
            + "any [a,b] connect c cwl=1000 required\na connect b required\na far b required\n");
        const cli = spawnSync(process.execPath, [path.join(__dirname, "bench/interest_report.js"), "--sa", "--dsl", fixture, "7"],
            { encoding: "utf8", timeout: 30000 });
        equal(cli.status, 0, cli.stderr);
        const saOutput = cli.stdout.split("=== SA aggregate")[1] ?? "";
        equal(saOutput.includes("E. Required constraints: 1/2 satisfied"), true, "CLI reports the two native boolean statements");
        equal(saOutput.includes("Required hard-check exemptions: 1"), true, "CLI reports the exemption separately");
        equal(saOutput.includes("required rules exist in the DSL"), false, "expanded declarations do not produce a false tracking warning");
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }

    if (typeof Worker === "function") {
        const post = Worker.prototype.postMessage, childFrames = [];
        try {
            Worker.prototype.postMessage = function(...args) {
                const config = args[0].config;
                if (config?._physicalParentWalls) childFrames.push([config.canvasW, config.canvasH]);
                return Reflect.apply(post, this, args);
            };
            const workerPlan = parseDSL(nestedDsl);
            configure(workerPlan, true);
            const workerResult = await optimizeRecursive(workerPlan.modules, workerPlan.config);
            equal(workerResult, delivered, "real worker dispatch preserves physical child walls and full recursive results");
            equal(childFrames, [[40, 40], [12, 12]], "each child task transfers only its own parent dimensions and marker");
        } finally { Worker.prototype.postMessage = post; }
    }
    console.log(`RESULTS: ${passed} passed, 0 failed`);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
