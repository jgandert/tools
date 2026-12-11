const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { parseDSL } = require("./parser.js");
const sa = require("./sa_optimized.js");

let passed = 0;
function equal(actual, expected, message) {
    assert.deepEqual(actual, expected, message);
    passed++;
}
function rectangle(id, x, y, w = 10, h = 10) {
    return { id, x, y, w, h, centerX: x + w / 2, centerY: y + h / 2 };
}
function row(order) {
    return [...order].map((id, i) => rectangle(id, i * 10, 0));
}
function parse(ids, statements) {
    const parsed = parseDSL([...ids.map(id => "room " + id + " area=10x10"), ...statements].join("\n"));
    assert.deepEqual(parsed.errors, []);
    return parsed.modules;
}
function mapOf(modules) {
    return Object.fromEntries(modules.map(room => [room.id, room]));
}
function inspect(layout, modules, config = {}, phantoms = []) {
    const map = mapOf(modules);
    const bounds = { w: 0, h: 0 };
    for (const room of layout) {
        bounds.w = Math.max(bounds.w, room.x + room.w);
        bounds.h = Math.max(bounds.h, room.y + room.h);
    }
    const topology = sa.calculateTopologicalPenalties(layout, map, bounds, config, 1, 1, null, phantoms);
    const report = sa.calculateRuleScores(layout, map, bounds, config, topology, topology, phantoms);
    const failures = sa.checkRequiredSatisfied(layout, map, phantoms, config);
    const priority = sa.requiredAttemptSelectionKey({ cost: 1 }, failures)[0];
    return { report, failures, priority, topology };
}

// Independent four-vertex truth table. Every six-bit mask describes a graph of
// symmetric pairs that have the requested relationship. A missing or self
// endpoint is never present. This oracle does not compile candidate branches.
const names = ["A", "B", "C", "D"];
const edges = ["AB", "AC", "AD", "BC", "BD", "CD"];
function bit(a, b) {
    const i = edges.indexOf([a, b].sort().join(""));
    return i < 0 ? 0 : 1 << i;
}
function family(subjects, targets, any = false) {
    const group = [...subjects];
    const choices = [...targets];
    const masks = [];
    for (let mask = 0; mask < 64; mask++) {
        if (group.some(s => {
            const holds = t => !!(mask & bit(s, t));
            return any ? choices.some(holds) : choices.every(holds);
        })) masks.push(mask);
    }
    const compulsory = masks.length ? masks.reduce((common, mask) => common & mask, 63) : 0;
    return { group, choices, any, masks, compulsory };
}
function attach(modules, family, type, groupId) {
    for (const id of family.group) {
        modules.find(m => m.id === id).rules.push({ type, target: family.choices, any: family.any,
            required: true, subjectAny: true, subjectGroupId: groupId });
    }
}
function checkTruthTables() {
    const families = [
        family("A", "B"), family("A", "BC"), family("A", "BC", true),
        family("AC", "BD"), family("AC", "BD", true), family("AB", "AB", true),
        family("AB", "BC"), family("A", "ABB", true), family("AC", "BDX"),
        family("A", "BX", true), family("A", ""), family("AC", "A"),
    ];
    for (const connect of families) {
        for (const far of families) {
            const modules = names.map(id => ({ id, rules: [] }));
            attach(modules, connect, "connect", 0);
            attach(modules, far, "far", 1);
            const compatible = far.masks.some(mask => !(mask & connect.compulsory));
            const residual = far.compulsory & ~connect.compulsory;
            for (const order of ["ABCD", "ACBD", "ABDC", "ACDB", "ADBC", "ADCB"]) {
                let mask = 0;
                for (let i = 1; i < order.length; i++) mask |= bit(order[i - 1], order[i]);
                const separated = 63 ^ mask;
                const connectOK = connect.masks.includes(mask);
                const farOK = !far.masks.length ? false : compatible ? far.masks.includes(separated)
                    : residual ? (residual & separated) === residual : null;
                const expectedPriority = edges.filter((_, i) => (connect.compulsory & far.compulsory & separated) & (1 << i)).length;
                const { report, failures, priority } = inspect(row(order), modules);
                equal([report.rules.find(r => r.type === "connect").satisfied,
                    report.rules.find(r => r.type === "far").satisfied, failures.length, priority],
                [connectOK, farOK, Number(!connectOK) + Number(farOK === false), expectedPriority],
                "graph oracle for " + JSON.stringify([connect.group, connect.choices, connect.any, far.group, far.choices, far.any, order]));
            }
        }
    }
}

async function main() {
    {
        const ids = [1, 234, 12, 34];
        const layout = ids.map((id, i) => rectangle(id, i * 10, 0));
        const modules = ids.map(id => ({ id, w: 10, h: 10, rules: [] }));
        modules[0].rules.push({ type: "connect", target: 234, required: true });
        modules[2].rules.push({ type: "far", target: 34, required: true });
        const measured = inspect(layout, modules);
        equal(measured.report.rules.map(r => [r.type, r.satisfied]), [["connect", true], ["far", false]],
            "distinct numeric pairs do not acquire each other's exemptions");
        equal(measured.failures.map(f => [f.roomId, f.type]), [[12, "far"]], "numeric subjects retain their declared identity");
        const numeric = await sa.wongLiuSimulatedAnnealing(modules, { seed: 1, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true });
        equal(numeric.ruleScores.rules.every(r => r.satisfied !== null), true, "independent numeric pairs retain a hard verdict in public solves");
        const keyOnly = { 1: { rules: [{ type: "connect", target: 234, required: true, cwl: 11 }] }, 234: { rules: [] } };
        equal(sa.checkRequiredSatisfied(layout.slice(0, 2), keyOnly).map(f => f.roomId), [1],
            "a key-only diagnostic module retains its delivered numeric room ID");
        const mix = [42, "Hall"].map((id, i) => ({ id, rules: [
            { type: "connect", target: [42, "Hall"][1 - i], required: true, cwl: 20 },
            { type: "far", target: [42, "Hall"][1 - i], required: true },
        ] }));
        const mixed = inspect([rectangle(42, 0, 0), rectangle("Hall", 10, 0)], mix);
        equal(mixed.failures.map(f => f.failedConnectFarPairs), [[[42, "Hall"]], [[42, "Hall"]]],
            "ordered conflict tuples retain their IDs across reciprocal mixed-type declaration");
    }
    {
        const left = { x: 0, y: 0, w: 10, h: 10 };
        const right = { x: 10, y: 0, w: 10, h: 10 };
        const bounds = { w: 40, h: 10 }, rule = { type: "connect", target: "B" };
        equal(sa.isRuleSatisfied(rule, left, { B: right }, bounds), true, "distinct anonymous rectangles share their actual wall");
        equal(sa.isRuleSatisfied({ type: "far", target: "B" }, left, { B: { ...right, x: 20 } }, bounds), true,
            "separate anonymous rectangles can satisfy far");
        equal(sa.isRuleSatisfied({ type: "far", target: "B" }, left, { B: left }, bounds), false,
            "an aliased anonymous rectangle cannot satisfy far with itself");
        equal(sa.isRuleSatisfied(rule, { ...left, id: "X" }, { B: { ...right, id: "X" } }, bounds), false,
            "distinct snapshots of the same named room cannot satisfy self-contact");
        equal(sa.isRuleSatisfied({ type: "far", target: "7" }, { ...left, id: 7 }, { 7: { ...right, x: 30 } }, bounds), false,
            "object lookup identifies a numeric room and its string-form key as one room");
    }
    {
        let reads = 0;
        class ProgrammaticRule {
            #kind = "connect";
            get type() { return this.#kind; }
            get weight() { return 2; }
            get cwl() { return 11; }
            get required() { return true; }
            get target() { reads++; return "B"; }
        }
        const rule = new ProgrammaticRule();
        const map = { A: rectangle("A", 0, 0), B: rectangle("B", 10, 0) };
        equal(sa.isRuleSatisfied(rule, map.A, map, { w: 20, h: 10 }), false, "scalar normalization reads inherited fields on their original receiver");
        equal(reads, 1, "the leaf reads a scalar operand getter once");
        const annotated = { type: "connect", target: "B", cwl: 11, get editorNotes() { throw new Error("unrelated getter"); } };
        equal(sa.isRuleSatisfied(annotated, map.A, map, { w: 20, h: 10 }), false, "a semantic leaf query reads only rule fields");
        const modules = [{ id: "A", w: 10, h: 10, rules: [rule] }, { id: "B", w: 10, h: 10, rules: [] }];
        const measured = inspect([map.A, map.B], modules);
        equal([measured.failures.length, measured.report.rules[0].satisfied, measured.report.rules[0].penalty > 0],
            [1, false, true], "inherited metadata reaches the checker, topology scorer and report");
        reads = 0;
        const solved = await sa.wongLiuSimulatedAnnealing(modules, { seed: 1, initial_t: 1, min_t: 1, requiredMaxRetries: 0, disableWorkers: true });
        equal([reads, solved.unsatisfied.length, solved.ruleScores.rules[0].text], [1, 1, "A connect B weight=2 cwl=11 required"],
            "the public solver snapshots each source operand once and serializes inherited semantics");
    }
    checkTruthTables();
    const fixture = (statements, order) => inspect(row(order), parse([...order], statements));
    for (const connection of ["A connect B", "A connect any [B,B]", "any [A] connect B", "any [A,B] connect any [A,B]"]) {
        const result = fixture([connection + " required", "A far B required"], "ABCD");
        const far = result.report.rules.find(r => r.type === "far");
        equal([result.failures.length, far.satisfied, far.penalty > 0], [0, null, true], "an unavoidable physical seam preserves the far price");
        equal(far.farPenaltyDecomposition.irreduciblePenalty + far.farPenaltyDecomposition.reduciblePenalty,
            far.penalty, "an exempt far statement still has an additive decomposition");
    }
    {
        const optionalWidth = fixture(["A connect B cwl=0 required", "A connect any [B,C] cwl=20 required", "A far B required"], "ABCD");
        equal([optionalWidth.failures.length, optionalWidth.priority], [1, 0], "optional stronger width does not own the protected seam");
        const m = ["A connect [B,C] required", "A far B required"];
        equal([fixture(m, "ABC").priority, fixture(m, "ACB").priority], [0, 1], "only the actually failed mandatory target is protected");
        equal(fixture(["A connect [B,C] required", "A far [B,C] required"], "ADBC").priority, 2, "one statement can break two protected seams");
        equal(fixture(["A connect B required", "B connect A required", "A far B required"], "ACB").priority, 1, "reciprocal statements share one broken pair identity");
        const blocked = fixture(["A connect B required", "C connect D required", "any [A,C] far [B,D] required"], "ABCD");
        equal(blocked.report.rules.find(r => r.type === "far").satisfied, null, "different compulsory seams block every subject branch");
        const active = fixture(["A connect B required", "any [A,C] far [B,D] required"], "ABCD");
        equal(active.failures.map(r => [r.type, r.roomIds]), [["far", ["A", "C"]]], "an intact branch preserves the full quantifier and all repair subjects");
        const realWitness = fixture(["A connect B required", "A far any [B,C] required"], "ACB");
        equal(realWitness.failures.map(r => r.type), ["connect"], "a failed connection can supply a physical witness for a genuine far disjunction");
        const partial = fixture(["A connect B required", "A far [B,C] required"], "BAC");
        equal(partial.failures.map(r => [r.type, r.target]), [["far", ["C"]]], "a mandatory nonconflicting far term stays hard");
        const impossible = fixture(["A connect B required", "A far [A,B] required"], "AB");
        equal(impossible.report.rules.find(r => r.type === "far").satisfied, false, "an originally impossible branch has no exemption");
    }
    {
        const id1 = "a", id2 = "b\0c", id3 = "a\0b", id4 = "c";
        for (const [a, b, c, d] of [[id1, id2, id3, id4], [id2, id1, id4, id3]]) {
            const layout = row([a, b, c, d]);
            const modules = parse([a, b, c, d], [a + " connect " + b + " required", c + " far " + d + " required"]);
            equal(inspect(layout, modules).failures.map(r => r.type), ["far"], "unordered pair identity accepts embedded NULs");
        }
    }
    {
        const rooms = [rectangle("A", 0, 0, 5, 10), rectangle("B", 5, 0, 10, 20)];
        const modules = parse(["A", "B"], ["any [A,B] connect any [A,B] required", "A far B required"]);
        for (const mod of modules) mod.rules[0].insideFrontage = true;
        equal(inspect(rooms, modules).failures.length, 0, "either direction can witness a compulsory group seam");
        modules[1].rules.push({ type: "connect", target: "A", insideFrontage: true, required: true });
        const stricter = inspect(rooms, modules);
        equal([stricter.priority, stricter.failures.map(r => r.roomId)], [1, ["B"]], "a second directed full-side obligation can fail the same seam");
        const m = parse(["A", "B"], ["A connect B required"]);
        equal(inspect(rooms, m, { cwl: 11 }).report.rules[0].satisfied, false, "delivered global width reaches the report");
        equal(inspect(rooms, m, { cwl: 11 }).failures.length, 1, "delivered global width reaches the hard checker");
        m[0].rules[0].cwl = 0;
        equal(inspect(rooms, m, { cwl: 11 }).failures.length, 0, "rule width zero overrides a global width");
        const keyed = { A: { rules: [{ type: "connect", target: "B", cwl: 11, required: true }] }, B: { rules: [] } };
        equal(sa.checkRequiredSatisfied(rooms, keyed).map(r => r.roomId), ["A"], "standalone checker accepts a room ID supplied by the module dictionary key");
    }
    {
        const subject = rectangle("A", 0, 0, 0.05, 10);
        const bounds = { w: 20, h: 10 };
        for (const type of ["connect", "close", "far"]) {
            for (const [id, target] of Object.entries({ A: { ...subject }, P: { id: "P", centerX: 10, centerY: 5 },
                Z: { id: "Z", x: 20, y: 0, w: 0, h: 10 }, Missing: undefined })) {
                equal(sa.isRuleSatisfied({ type, target: id }, subject, { [id]: target }, bounds), false, "physical predicates require a distinct rectangle");
            }
        }
        for (const id of ["toString", "__proto__", "constructor"]) {
            const modules = [{ id: "A", rules: [{ type: "connect", target: id, required: true }] }];
            const near = rectangle(id, 10, 0), distant = rectangle(id, 100, 0);
            const win = inspect(row("A"), modules, {}, [near, distant]);
            equal([win.topology, win.failures.length, win.report.rules[0].satisfied], [0, 0, true], "nearest external special-name target wins");
            equal(inspect(row("A"), modules, {}, [distant, near]).failures.length, 1, "farther external cannot replace the nearer binding");
            equal(inspect(row("A"), modules, {}, [{ id, centerX: 15, centerY: 5 }, near]).failures.length, 1, "a nearest fixed point shadows a farther rectangle");
        }
        const r = { type: "connect", target: "External", required: true };
        equal(sa.isRuleSatisfied(r, rectangle("A", 0, 0), Object.create({ External: rectangle("External", 10, 0) }), bounds),
            false, "standalone geometry ignores inherited object members");
    }
    {
        const modules = parse(["A", "B", "Hallway"], ["A connect Hallway required", "A not at west required"]);
        const raw = JSON.stringify(modules);
        const result = inspect(row(["A", "B", "Hallway"]), modules);
        equal([result.report.rules.every(r => r.penalty > 0), result.topology, result.report.unreportedTopologicalPenalty],
            [true, result.report.reportedPenalty, 0], "raw scalar operands produce exact total/report accounting");
        equal(JSON.stringify(modules), raw, "exported scorer keeps parser operands intact");
        const local = parse(["A", "B"], ["A far B required", "B at north required"]);
        const a = rectangle("A", 0, 0), farB = rectangle("B", 100, 0);
        const shadowed = inspect(row("AB"), local, {}, [farB]).report.rules[0];
        equal(shadowed.farPenaltyDecomposition.floorTerms[0].maximumDistanceBasis, "scope-canvas-diagonal", "local binding owns the far floor");
        const partial = inspect([a], local, {}, [farB]);
        equal([partial.failures.map(r => r.type), partial.report.rules.map(r => [r.type, r.satisfied])],
            [["far"], [["far", false]]], "missing local is not borrowed from external geometry and omitted subjects remain diagnostic-only");
        const external = inspect([a], [local[0]], {}, [farB]).report.rules[0];
        equal([external.satisfied, external.farPenaltyDecomposition.floorTerms[0].maximumDistanceBasis],
            [true, "farthest-scope-corner-from-fixed-external-target"], "actual external provenance selects its bound");
        const special = { id: "__proto__", x: 10, y: 0, w: 10, h: 10, centerX: 15, centerY: 5 };
        const candidates = [{ id: "A", curve: [{ w: 10, h: 10 }], rules: [{ type: "connect", target: "__proto__", required: true }] }];
        const modulesMap = mapOf(candidates);
        const direct = sa.evaluateCost(["A"], modulesMap, {}, 1, null, 1, false, [special]);
        const cache = { A: rectangle("A", 30, 30) };
        const cached = sa.evaluateCost(["A"], modulesMap, {}, 1, null, 1, false, [special], [cache.A], cache);
        equal([cached.cost, cache.A.x, Object.hasOwn(cache, "__proto__")], [direct.cost, 0, false], "exported cached evaluation resolves a fixed target without replacing the caller's local coordinates");
        const variants = parse(names, []);
        variants[0].rules.push({ type: "connect", target: "C", required: true, subjectAny: true, subjectGroupId: 1 });
        variants[1].rules.push({ type: "connect", target: "D", required: true, subjectAny: true, subjectGroupId: 1 });
        const group = inspect(row("ABCD"), variants);
        equal([group.failures[0].target, group.report.rules[0].participants], [["C", "D"], ["A", "B", "C", "D"]], "each member's own targets reach repair and final participants");
        variants[0].rules[0].target = "B";
        equal(inspect(row("ABCD"), variants).failures.length, 0, "standalone evaluation sees caller rule changes on its next call");
    }
    {
        const engine = fs.readFileSync(require.resolve("./sa_optimized.js"), "utf8");
        const repair = vm.runInNewContext(engine + "\nrepairRequiredLayout", { console, performance, setTimeout });
        const modules = parse(["A", "B", "C"], ["A at north required", "any [A,B] not at north required"]);
        for (const m of modules) m.curve = [{ w: 10, h: 10 }];
        const map = mapOf(modules);
        const finalize = npe => {
            const result = sa.evaluateCost(npe, map);
            if (!result.valid || !result.bestShape) return null;
            return { layout: sa.assignCoordinates(result.rootNode, result.bestShape, 0, 0), cost: result.cost, shape: result.bestShape };
        };
        const npe = ["A", "B", "V", "C", "H"];
        const initial = finalize(npe);
        equal(sa.checkRequiredSatisfied(initial.layout, map)[0].roomIds, ["A", "B"], "repair receives both grouped subjects");
        const seen = [];
        const fixed = repair({ ...initial, npe }, candidate => { seen.push(candidate.join(" ")); return finalize(candidate); }, map);
        equal([seen.includes("A C V B H"), fixed.unsatisfiedAfter], [true, 0], "repair actually tries the other subject's successful NPE swap");
        let scans = 0, candidates = 0;
        const phantoms = { *[Symbol.iterator]() { scans++; yield rectangle("Outside", 40, 0); } };
        repair({ ...initial, npe }, () => { candidates++; return initial; }, map, 4, phantoms);
        equal([scans, candidates > 1], [1, true], "one repair prepares its fixed targets across scored candidates");
    }
    {
        const quiet = { initial_t: 1, min_t: 1, requiredMaxRetries: 0, seed: 1 };
        const modules = parse(["A", "B", "C", "D"], ["A far B required", "B not at west required"]);
        const ordinary = await sa.wongLiuSimulatedAnnealing(modules, quiet);
        const phantom = Object.freeze(rectangle("B", 100, 0));
        const shadowed = await sa.wongLiuSimulatedAnnealing(modules, quiet, undefined, [phantom]);
        equal(shadowed, ordinary, "shadowed phantom cannot replace a local in-place rectangle or change the solved result");
        equal([shadowed.layout.length, Number.isFinite(shadowed.cost)], [4, true], "regular local solve returns all its rooms");
        const { optimizeParsed } = require("./orchestrator.js");
        const parsed = parseDSL("room P area=20x20\nroom B area=10x10\ninitial_t 1\nmin_t 1\ninside P {\nroom A area=10x10\nroom B area=10x10\nroom C area=10x10\nroom D area=10x10\ninitial_t 1\nmin_t 1\nA far B required\nB not at west required\n}");
        const nested = await optimizeParsed(parsed);
        const child = nested.rooms.find(room => room.id === "P").inside;
        equal([child.rooms.map(room => room.id).sort(), Number.isFinite(child.cost)], [["A", "B", "C", "D"], true], "recursive projection preserves a shadowing child's actual rooms");
        const door = parse(["A", "B"], ["A connect B required"]);
        const serial = await sa.wongLiuSimulatedAnnealing(door, { ...quiet, cwl: 20 });
        equal([serial.unsatisfied.length, serial.repairAttempted, serial.ruleScores.rules[0].satisfied], [1, true, false], "global width drives actual repair and retry selection");
        if (typeof Worker === "function") {
            const workers = await sa.wongLiuSimulatedAnnealing(door, { ...quiet, cwl: 20, forceWorkers: true });
            equal(workers, serial, "forced worker and sequential delivered judgments match");
        }
    }
    console.log("RESULTS: " + passed + " passed, 0 failed out of " + passed);
    finishTest();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
