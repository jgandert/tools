"use strict";
const finishTest = require("./scripts/test-completion.cjs");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const { optimizeGrid, _internals: grid } = require("./grid_optimizer.js");

const config = Object.freeze({});
function scope(...rooms) {
    return Object.freeze({ config, modules: Object.freeze(rooms.map(room => Object.freeze(room))) });
}
function nested(leaf, depth) {
    let plan = scope(leaf);
    for (let i = 0; i < depth; i++) plan = scope({ id: "parent", area: 1, inside: plan });
    return plan;
}
const areaError = id => ({ error: `grid: room '${id}' area must be finite and greater than zero`, warnings: [] });
const never = () => { throw new Error("unreached declaration was observed"); };

// Each of the three preflight walks can traverse the full chain. A frozen
// declaration can be reused freely, including the config shared by all scopes.
{
    const plan = nested({ id: "deep", area: 0, shapeRequired: true, ratio: 2, h: 2, cwc: 1 }, 40000);
    assert.deepEqual(optimizeGrid(plan, { get seed() { return never(); } }), areaError("deep"));
    assert.equal(grid.hasRequiredShape(config, plan.modules), true);
    const keys = [];
    grid.warnIgnoredConfig(plan, key => keys.push(key));
    assert.deepEqual(keys, ["config:ratio", "config:dimensions", "config:cwc"]);
    const valid = nested({ id: "deep", area: 1 }, 40000);
    assert.equal(grid.hasRequiredShape(config, valid.modules), false);
    const sentinel = new Error("completed area preflight");
    assert.throws(() => optimizeGrid(valid, { get debug() { throw sentinel; } }), error => error === sentinel);
}

// The first area error wins before options or config are read. Descending
// uses the source receiver on each read and unwinds live iterators inside out.
{
    const seen = [];
    function watched(rooms, label) {
        Object.defineProperty(rooms, Symbol.iterator, { value: function* () {
            try { yield* Array.prototype.values.call(this); }
            finally { seen.push(label + " closed"); }
        } });
        return rooms;
    }
    const leaf = {
        get area() { assert.equal(this, leaf); seen.push("leaf area"); return 0; },
        get id() { seen.push("leaf id"); return "first"; },
        get inside() { return never(); },
    };
    const inside = {
        get config() { return never(); },
        get modules() { assert.equal(this, inside); seen.push("children"); return watched([leaf], "children"); },
    };
    const outer = {
        get area() { assert.equal(this, outer); seen.push("parent area"); return 1; },
        get inside() { assert.equal(this, outer); seen.push("parent inside"); return inside; },
    };
    const rooms = watched([outer], "root");
    Object.defineProperty(rooms, 1, { get: never });
    const plan = { get config() { return never(); }, modules: rooms };
    assert.deepEqual(optimizeGrid(plan, { get debug() { return never(); } }), areaError("first"));
    assert.deepEqual(seen, ["parent area", "parent area", "parent area", "parent inside", "parent inside",
        "children", "leaf area", "leaf area", "leaf area", "leaf id", "children closed", "root closed"]);
}

// Each occurrence of a shared acyclic subtree participates. The second parent
// sees the new area and its own required-shape default.
{
    let reads = 0;
    const shared = { config, modules: [{ id: "shared", get area() { return ++reads <= 3 ? 1 : 0; } }] };
    const parents = [{ inside: shared }, { inside: shared }];
    Object.defineProperty(parents, 2, { get: never });
    assert.deepEqual(optimizeGrid({ config, modules: parents }), areaError("shared"));
    assert.equal(reads, 6);

    const seen = [];
    const children = [{ get shape() { seen.push("child"); return undefined; } }];
    function parent(label, required) {
        const inner = { get config() { seen.push(label + " config"); return { shapeRequired: required }; },
            get modules() { seen.push(label + " modules"); return children; } };
        return { shape: "free", get inside() { seen.push(label + " inside"); return inner; } };
    }
    const shapeRooms = [parent("a", false), parent("b", true)];
    Object.defineProperty(shapeRooms, 2, { get: never });
    assert.equal(grid.hasRequiredShape(config, shapeRooms), true);
    assert.deepEqual(seen, ["a inside", "a inside", "a config", "a inside", "a modules", "child",
        "b inside", "b inside", "b config", "b inside", "b modules", "child"]);
}

// The shape scan snapshots each scope's length. A hole can become an
// inherited declaration during descent, and appended declarations wait.
{
    const rooms = [];
    const inherited = Object.create(Array.prototype);
    Object.setPrototypeOf(rooms, inherited);
    const child = { get shape() {
        rooms.push({ shapeRequired: true });
        Object.defineProperty(inherited, 1, { configurable: true, get() { return { shapeRequired: true }; } });
        return undefined;
    } };
    rooms.push({ inside: { config, modules: [child] } });
    rooms.length = 2;
    assert.equal(grid.hasRequiredShape(config, rooms), true);
    delete inherited[1];
    const appended = [];
    appended.push({ get shape() { appended.push({ shapeRequired: true }); return undefined; } });
    assert.equal(grid.hasRequiredShape(config, appended), false);

    const observed = [{ id: "leaf", shapeRequired: false }];
    let methodReads = 0;
    Object.defineProperty(observed, "some", { get() {
        assert.strictEqual(this, observed);
        methodReads++;
        observed[0].shapeRequired = true;
        return Array.prototype.some;
    } });
    assert.equal(grid.hasRequiredShape(config, observed), true);
    assert.equal(methodReads, 1);
    const custom = [{ get shape() { return never(); } }, { inside: { config, modules: observed } }];
    Object.defineProperty(custom, "some", { value(predicate) {
        assert.strictEqual(this, custom);
        return predicate(this[1], 1, this);
    } });
    assert.equal(grid.hasRequiredShape(config, custom), true);
    assert.equal(methodReads, 2);
    for (const raw of [undefined, null, false, 0, "required", { required: true }]) {
        const children = [];
        Object.defineProperty(children, "some", { value() { return raw; } });
        assert.strictEqual(grid.hasRequiredShape(config, children), raw);
        const parents = [{ inside: { config, modules: children } }];
        assert.strictEqual(grid.hasRequiredShape(config, parents), !!raw);
        Object.defineProperty(parents, "some", { value(predicate) { return predicate(this[0], 0, this); } });
        assert.strictEqual(grid.hasRequiredShape(config, parents), raw);
    }

    let conversions = 0;
    const fractional = new Proxy([{ id: "absent" }, { shapeRequired: true }], { get(target, key, receiver) {
        if (key === "length") return { valueOf() { conversions++; return 1.5; } };
        return Reflect.get(target, key, receiver);
    } });
    assert.equal(grid.hasRequiredShape(config, fractional), false);
    assert.equal(conversions, 1);
    const foreign = require("node:vm").runInNewContext(`
        let modules = [{ shapeRequired: true }];
        for (let i = 0; i < 12000; i++) modules = [{ inside: { config: {}, modules } }];
        modules;
    `);
    assert.equal(grid.hasRequiredShape(config, foreign), true);
    const wrongReceiver = [{ shapeRequired: true }];
    Object.defineProperty(wrongReceiver, "some", { value: Uint8Array.prototype.some });
    assert.throws(() => grid.hasRequiredShape(config, wrongReceiver), TypeError);
}

// Each scope emits its own warning categories before visiting children.
// The public sink still deduplicates messages; a raw callback sees both visits.
{
    const seen = [];
    const shared = [{ get ratio() { seen.push("shared ratio"); return 2; }, w: 1 }];
    function parent(label, childConfig) {
        const inner = {
            get config() { seen.push(label + " config"); return childConfig; },
            get modules() { seen.push(label + " modules"); return shared; },
        };
        return { get inside() { seen.push(label + " inside"); return inner; } };
    }
    const first = parent("a", { canvasW: 1 });
    const second = parent("b", { cwc: 1 });
    Object.defineProperty(second, "ratio", { get() { seen.push("root ratio"); return 2; } });
    const plan = { config: { cwc: 1 }, modules: [first, second] };
    grid.warnIgnoredConfig(plan, key => seen.push(key));
    assert.deepEqual(seen, ["root ratio", "config:ratio", "config:cwc",
        "a inside", "a inside", "a config", "a inside", "a modules", "config:canvas",
        "shared ratio", "config:ratio", "config:dimensions",
        "b inside", "b inside", "b config", "b inside", "b modules",
        "shared ratio", "config:ratio", "config:dimensions", "config:cwc"]);
    const warnings = [];
    grid.warnIgnoredConfig(plan, grid.makeWarningSink(warnings));
    assert.deepEqual(warnings, ["grid: fixed room ratio is ignored; ratio_max remains supported", "grid: cwc is ignored",
        "grid: canvas is ignored", "grid: requested room dimensions are ignored; use area for relative room size"]);
}

// Repeated cyclic branches retain the native synchronous RangeError, including
// a stable room with fresh wrappers. Earlier decisive rooms still short-circuit.
{
    const direct = { config, modules: [] };
    direct.modules.push({ id: "loop", inside: direct });
    const room = { id: "loop", get inside() { return { config, modules: [room] }; } };
    for (const plan of [direct, { config, modules: [room] }]) {
        for (const run of [() => optimizeGrid(plan), () => grid.hasRequiredShape(config, plan.modules),
            () => grid.warnIgnoredConfig(plan, never)]) {
            assert.throws(run, RangeError);
        }
    }
    assert.deepEqual(optimizeGrid({ config, modules: [{ id: "first", area: -1 }, ...direct.modules] }), areaError("first"));
    assert.equal(grid.hasRequiredShape(config, [{ shapeRequired: true, get inside() { return never(); } }, ...direct.modules]), true);
}

// Registration and hook arguments stay breadth first across two parent branches.
{
    const branch = id => ({ id, area: 1, inside: scope({ id: id + "1", area: 1,
        inside: scope({ id: id + "2", area: 1 }) }) });
    const plan = scope(branch("A"), branch("B"));
    const stages = [];
    const result = optimizeGrid(plan, { seed: 0, lookahead: 0, stageHook(stage, _attempt, _state, active, parent) {
        if (stage.startsWith("inside-")) stages.push([stage, parent, active.slice()]);
    } });
    assert.ok(!result.error, result.error);
    assert.deepEqual(stages, [["inside-A", 0, [1, 2]], ["inside-B", 1, [2, 3]],
        ["inside-A1", 2, [3, 4]], ["inside-B1", 3, [4, 5]]]);
    assert.deepEqual(result.state.rooms.map(room => [room.id, room.parent]),
        [["A", -1], ["B", -1], ["A1", 0], ["B1", 1], ["A2", 2], ["B2", 3]]);
    assert.deepEqual(result.activeIdxs, [4, 5]);
    assert.deepEqual(new Set(result.state.cells), new Set([4, 5]));
}

// Repeated identities can be terminating live scopes. These are valid actual
// solves as well as preflight checks; the repeated branch retains its original
// synchronous behavior while ordinary long scope chains stay iterative.
{
function redirectLiveRoom(area, seen) {
    const config = {};
    const leaf = { id: "leaf", area, ratio: 2, shapeRequired: true };
    const remaining = { config, modules: [leaf] };
    const parent = { id: "parent", area: 1 };
    parent.inside = { config, get modules() {
        seen.push("redirect");
        parent.inside = remaining;
        return [parent];
    } };
    return { config, modules: [parent] };
}

// With these frozen descriptors the root array also supplies metadata for
// the nested scope. The only two lists walked are the root and its leaf list.
function dualRoleArray(area) {
    const config = Object.freeze({});
    const leaves = Object.freeze([Object.freeze({ id: "leaf", area, ratio: 2, shapeRequired: true })]);
    const rootRooms = [];
    Object.defineProperties(rootRooms, { config: { value: config }, modules: { value: leaves } });
    rootRooms.push(Object.freeze({ id: "parent", area: 1, inside: rootRooms }));
    return Object.freeze({ config, modules: Object.freeze(rootRooms) });
}

function reusedBlock(area, seen) {
    const config = {};
    const leaf = { id: "leaf", area, ratio: 2, shapeRequired: true };
    const block = { config, get modules() {
        seen.push("resolve block");
        return seen.length === 1 ? [{ id: "mid", area: 1, inside: block }] : [leaf];
    } };
    return { config, modules: [{ id: "parent", area: 1, inside: block }] };
}

function editedList(area, seen) {
    const config = {};
    const leaf = { id: "leaf", area, ratio: 2, shapeRequired: true };
    const parent = { id: "parent", area: 1 };
    const modules = [parent];
    parent.inside = { config, get modules() {
        seen.push("replace parent");
        modules[0] = leaf;
        return modules;
    } };
    return { config, modules };
}

function finiteRepeatedEdge(area, seen) {
    const config = {};
    const leaf = { id: "leaf", area, ratio: 2, shapeRequired: true };
    const parent = { id: "parent", area: 1 };
    const modules = [parent];
    parent.inside = { config, get modules() {
        seen.push("same edge");
        if (seen.length === 4) modules[0] = leaf;
        return modules;
    } };
    return { config, modules };
}


    for (const makePlan of [redirectLiveRoom, dualRoleArray, reusedBlock, editedList, finiteRepeatedEdge]) {
        assert.deepEqual(optimizeGrid(makePlan(0, [])), areaError("leaf"));
        const shape = makePlan(1, []);
        assert.equal(grid.hasRequiredShape(shape.config, shape.modules), true);
        const warnings = [];
        grid.warnIgnoredConfig(makePlan(1, []), key => warnings.push(key));
        assert.deepEqual(warnings, ["config:ratio"]);
        const result = optimizeGrid(makePlan(1, []), { seed: 0, lookahead: 0 });
        assert.ok(!result.error, result.error);
        assert.ok(result.state.rooms.some(room => room.id === "leaf"));
    }
}

// A host-installed method is a caller-defined method even when it was already
// present on Array.prototype as this module loaded. Preserve its raw result.
{
    const realm = vm.createContext({ module: { exports: {} }, console });
    vm.runInContext(`
        const savedSome = Array.prototype.some;
        let reads = 0;
        function chosen() { reads++; return "custom sentinel"; }
        Array.prototype.some = chosen;
    `, realm);
    vm.runInContext(fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8"), realm);
    const result = vm.runInContext(`
        Array.prototype.some = savedSome;
        const rows = [{ shapeRequired: true }];
        Object.defineProperty(rows, "some", { value: chosen });
        ({ value: module.exports._internals.hasRequiredShape({}, rows), reads });
    `, realm);
    assert.equal(result.value, "custom sentinel");
    assert.equal(result.reads, 1);
}

// Invalid areas are handled before a shape scan and therefore need no
// Array#some at import or during that earlier validation path.
for (const setup of [
    "Array.prototype.some = undefined;",
    "Object.defineProperty(Array.prototype, 'some', { configurable: true, get() { throw new Error('unneeded some getter'); } });",
]) {
    const realm = vm.createContext({ module: { exports: {} }, console });
    vm.runInContext(setup, realm);
    vm.runInContext(fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8"), realm);
    const value = vm.runInContext("module.exports.optimizeGrid({config:{},modules:[{id:'bad',area:0}]})", realm);
    assert.equal(value.error, areaError("bad").error);
}

// Native some boxes primitive receivers. Test it in an isolated realm so
// the project does not add a method to the actual String prototype.
{
    const realm = vm.createContext({ module: { exports: {} }, console });
    vm.runInContext(fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8"), realm);
    assert.equal(vm.runInContext("String.prototype.some = Array.prototype.some; module.exports._internals.hasRequiredShape({}, 'ab')", realm), false);
}

// The area walk asks the declared list for its iterator before the first
// invalid room returns. An observing host sees that list as the receiver.
{
    const realm = vm.createContext({ module: { exports: {} }, console });
    vm.runInContext(fs.readFileSync(require.resolve("./grid_optimizer.js"), "utf8"), realm);
    const result = vm.runInContext(`
        const rooms = [{ id: "early", area: 0 }];
        const iterate = Array.prototype[Symbol.iterator];
        let declarationReads = 0;
        Array.prototype[Symbol.iterator] = function () {
            if (this !== rooms) throw new Error("unexpected array iterator receiver");
            declarationReads++;
            return iterate.call(this);
        };
        const outcome = module.exports.optimizeGrid({ config: {}, modules: rooms });
        ({ error: outcome.error, declarationReads });
    `, realm);
    assert.equal(result.error, areaError("early").error);
    assert.equal(result.declarationReads, 1);
}

// A warmed traversal can hide a stack-overflow cleanup loop. Each isolated
// cold process must throw the original cyclic RangeError and terminate.
{
    const { spawnSync } = require("node:child_process");
    const optimizer = JSON.stringify(require.resolve("./grid_optimizer.js"));
    const phases = ["api.optimizeGrid(plan)", "api._internals.hasRequiredShape(plan.config, plan.modules)",
        "api._internals.warnIgnoredConfig(plan, () => undefined)"];
    for (const [i, expression] of phases.entries()) {
        const script = `const api = require(${optimizer}); const plan = {config:{},modules:[]};
            plan.modules.push({id:'loop',inside:plan});
            try { ${expression}; process.exit(2); }
            catch(error) { if(error.name !== 'RangeError') throw error; }`;
        const flags = !process.versions.bun && i === 0 ? ["--stack_size=256"] : [];
        const result = spawnSync(process.execPath, [...flags, "-e", script], { encoding: "utf8", timeout: 5000 });
        assert.equal(result.error, undefined, "cold cyclic preflight must not hang");
        assert.equal(result.status, 0, result.stderr);
    }
}

console.log("Grid depth-40000 preflight, cycle diagnostics, live declaration order and breadth-first registration passed.");
finishTest();
