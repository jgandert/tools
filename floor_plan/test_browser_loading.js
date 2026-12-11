import finishTest from "./scripts/test-completion.cjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parse } from "parse5";
import { parseDSL } from "./parser.js";
import { optimizeGrid, gridResultToLayout, _internals } from "./grid_optimizer.js";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8");
const expectedScripts = [
    "../one.js", "parser.js", "sa_optimized.js", "grid_optimizer.js", "orchestrator.js", "rule_report_ui.js",
];

function pageScripts(html) {
    const document = parse(html, { scriptingEnabled: true });
    const scripts = [];
    function visit(node) {
        if (!("tagName" in node)) return;
        if (node.namespaceURI === "http://www.w3.org/1999/xhtml") {
            const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
            if (node.tagName === "base") assert.ok(!("href" in attrs), "expected page-relative script URLs");
            if (node.tagName === "script") {
                if (attrs.id === "default-result-cache") {
                    assert.equal(attrs.type, "application/json");
                    assert.ok(!("src" in attrs));
                    return;
                }
                for (const attr of ["async", "defer", "type", "language", "nomodule", "for", "event"]) {
                    assert.ok(!(attr in attrs), "expected a plain classic script: " + attr);
                }
                scripts.push({
                    src: attrs.src,
                    source: node.childNodes.map(child => "value" in child ? child.value : "").join(""),
                });
            }
        }
        node.childNodes.forEach(visit);
    }
    document.childNodes.forEach(visit);
    assert.deepEqual(scripts.map(script => script.src), [...expectedScripts, undefined],
        "expected the shared script, local dependencies and inline application in order");
    return scripts;
}

function registerApplication(script, context) {
    // Only observe startup registration. DOMContentLoaded is never dispatched.
    const target = { addEventListener() {}, querySelector() { return target; }, textContent: "null" };
    let onReady;
    context.document = {
        readyState: "loading",
        getElementById() { return target; },
        addEventListener(type, callback) { if (type === "DOMContentLoaded") onReady = callback; },
    };
    context.window = context;
    context.addEventListener = target.addEventListener;
    new vm.Script(script.source, { filename: "index.html" }).runInContext(context);
    assert.equal(typeof onReady, "function", "inline application must register DOMContentLoaded");
}

// An ordinary realm global retains classic function/var declaration properties in both runtimes.
const context = vm.createContext(vm.constants.DONT_CONTEXTIFY);
Object.assign(context, { console, setTimeout, clearTimeout });
const scripts = pageScripts(read("index.html"));
let saRandom;
// Skip one.js: the inline script only registers handlers in this test.
for (const { src } of scripts.slice(1, -1)) {
    vm.runInContext(read(src), context, { filename: src });
    if (src === "sa_optimized.js") saRandom = vm.runInContext("mulberry32", context);
    if (src === "grid_optimizer.js") {
        assert.equal(vm.runInContext("mulberry32", context), saRandom, "grid preserves the SA random-number factory");
        assert.equal(vm.runInContext("typeof compileRooms", context), "undefined", "grid helpers remain private");
        assert.equal(vm.runInContext("typeof _internals.compileRooms", context), "function");
    }
}
registerApplication(scripts.at(-1), context);

assert.equal(typeof _internals.compileRooms, "function", "named module imports retain the test hook");
assert.ok(!Object.hasOwn(globalThis, "optimizeGrid"), "module loading does not publish grid globals");

const parsed = parseDSL("algo grid\nseed 7\nroom A area=100\nroom B area=100\nA connect B required");
const expected = JSON.stringify(gridResultToLayout(optimizeGrid(parsed), parsed.warnings));
context.parsed = parsed;
const direct = await vm.runInContext("optimizeParsed(parsed)", context);
assert.equal(JSON.stringify(direct), expected, "classic-script dispatch matches the module result");
finishTest();
