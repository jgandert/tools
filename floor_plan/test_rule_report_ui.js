const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const sa = require("./sa_optimized.js");

const apiNames = ["dominanceHintText", "farPenaltyDecompositionText", "printRuleReport",
    "renderRuleReportHtml", "verdictLabel", "weightSemanticsText"];
const beforeImport = apiNames.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
const ui = require("./rule_report_ui.js");

let passed = 0;
function equal(actual, expected, label) { assert.deepEqual(actual, expected, label); passed++; }
function escapeHtml(value) {
    return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function envelope(rules, extra = {}) {
    return { availability: "available", scopes: [{ path: "top", totalCost: 10, unreportedTopologicalPenalty: 0, rules, ...extra }] };
}
function room(id, x) { return { id, x, y: 0, w: 1, h: 1, centerX: x + 0.5, centerY: 0.5 }; }
function scoredFar(targets, fixed, local = []) {
    const layout = [room("A", 0), ...local];
    const rule = { type: "far", target: targets, required: true, any: true };
    const modules = Object.fromEntries(layout.map(r => [r.id, { id: r.id, rules: r.id === "A" ? [rule] : [] }]));
    const bounds = { w: local.length ? 30 : 1, h: 1 }, config = { cwc: 1 };
    const topology = sa.calculateTopologicalPenalties(layout, modules, bounds, config, 1, 1, null, fixed);
    return sa.calculateRuleScores(layout, modules, bounds, config, topology, topology, fixed);
}

function largeFarReport() {
    const count = 160000;
    const scores = scoredFar(Array(count).fill("T"), [room("T", 2)]);
    const report = { ...envelope(scores.rules, scores), weightSemantics: scores.weightSemantics };
    equal(scores.rules[0].farPenaltyDecomposition.floorTerms.length, count, "the solver supplies every repeated target");
    equal(scores.unreportedTopologicalPenalty, 1e6, "the disconnected room supplies the non-rule charge");
    globalThis.gc?.();
    const format = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format;
    let calls = 0;
    const html = ui.renderRuleReportHtml(report, escapeHtml, value => { calls++; return format(value); });
    let terms = 0;
    for (const _ of html.matchAll(/T: current center distance /g)) terms++;
    equal(terms, count, "the bounded-heap render retains every target occurrence");
    equal(calls, 2 * count + 14, "every distance and summary retains its formatter call");
    console.log(JSON.stringify({ terms, calls, characters: html.length }));
}

function checkExports() {
    equal(Object.keys(ui).sort(), apiNames, "CommonJS exposes all six API methods");
    equal(apiNames.map(name => Object.getOwnPropertyDescriptor(globalThis, name)), beforeImport,
        "a real CommonJS import preserves the host namespace");
    const source = readFileSync(require.resolve("./rule_report_ui.js"), "utf8");
    const locked = vm.createContext({ module: { exports: {} } });
    Object.defineProperty(locked, "verdictLabel", { value: "host label", writable: false });
    const script = new vm.Script(source, { filename: "rule_report_ui.js" });
    script.runInContext(locked);
    equal(locked.verdictLabel, "host label", "read-only host property survives module loading");
    equal(Object.keys(locked.module.exports).sort(), apiNames, "read-only host leaves exports available");
    const classic = vm.createContext({});
    script.runInContext(classic);
    equal(Object.keys(classic).sort(), apiNames, "classic script publishes all six report APIs");
    equal(classic.verdictLabel({ satisfied: null }), "conflict exempt", "classic entry point is callable");
}

function checkHtmlNumbers() {
    const rule = { text: "A & B", origin: Symbol("derived-guide"), satisfied: false,
        penalty: Number.MIN_VALUE, percentOfTotal: 0.0003 };
    const report = envelope([rule], { path: "top & suite", totalCost: 71, unreportedTopologicalPenalty: -1e-6 });
    const calls = [];
    const html = ui.renderRuleReportHtml(report, escapeHtml, value => {
        calls.push(value);
        return value.toFixed(2) + " <units> & scale";
    });
    equal(calls, [Number.MIN_VALUE, 0.0003, -1e-6, 71], "the numeric fields preserve formatter order");
    for (const [raw, shown] of [["5e-324", "0.00"], ["0.0003", "0.00"], ["-0.000001", "-0.00"], ["71", "71.00"]]) {
        equal(html.includes('title="' + raw + '">' + shown + " &lt;units&gt; &amp; scale"), true,
            "an exact title accompanies the escaped formatter output for " + raw);
    }
    equal([html.includes("A &amp; B"), html.includes("top &amp; suite"), html.includes("Symbol(derived guide)")],
        [true, true, true], "rule, scope and programmatic origin labels stay printable text");
    const weakEscape = s => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const mixed = ui.renderRuleReportHtml(envelope([], { totalCost: 'named "amount" & units' }), weakEscape, String);
    equal(mixed.includes('title="named &quot;amount&quot; &amp; units"'), true, "raw titles escape attribute quotes");
    const stringOnlyEscape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    let numericCalls = 0;
    const numeric = ui.renderRuleReportHtml(envelope([rule]), stringOnlyEscape, value => {
        numericCalls++;
        return Math.round(value);
    });
    equal([numericCalls, numeric.includes('title="5e-324">0</span>'), numeric.includes('title="10">10</span>')],
        [3, true, true], "numeric-returning formatters reach string-only escapers as text exactly once");
    for (const [value, visible] of [[-1e-6, true], [1e-6, true], [Number.MIN_VALUE, true], [0, false], [-0, false],
        [undefined, false], [NaN, false]]) {
        const single = envelope([], { unreportedTopologicalPenalty: value });
        const lines = [];
        ui.printRuleReport(single, { log(line) { lines.push(line); } });
        equal([ui.renderRuleReportHtml(single, escapeHtml, String).includes("Other topological terms"),
            lines.some(line => typeof line === "string" && line.includes("Other topological terms"))],
        [visible, visible], "HTML and console use the same reported residual for " + value);
    }
}

function checkIdentifiers() {
    const priceTarget = Symbol("T"), sharedTarget = Symbol("T"), literal = "Symbol(T)";
    const far = scoredFar([priceTarget, literal], [room(literal, -4)], [room(priceTarget, 15)]).rules[0];
    const split = far.farPenaltyDecomposition;
    equal([split.penaltyWitness.target, split.floorWitness.target], [priceTarget, literal],
        "the real scorer chooses separate price and floor targets with identical string conversions");
    const hint = { text: "candidate", ruleId: "top::rule:2:0", sharedRooms: [sharedTarget, priceTarget, "7", 7,
        "A, B", "A", "B", "Symbol(T)", Symbol("A), Symbol(B")], penalty: 8, penaltyDifference: 6 };
    const missed = { text: "authored rule", id: "top::rule:1:0", penalty: 2, percentOfTotal: 20,
        satisfied: false, dominanceHints: [hint] };
    const report = envelope([far, missed]);
    let rows;
    ui.printRuleReport(report, { table(table) { rows = table; } });
    const html = ui.renderRuleReportHtml(report, escapeHtml, String);
    const shared = 'shared Symbol(T)#2, Symbol(T), "7", 7, "A, B", A, B, "Symbol(T)", Symbol("A), Symbol(B")';
    equal([rows[0].currentFarWitness.endsWith("target Symbol(T)]"), rows[0].farFloorWitness.endsWith('target "Symbol(T)"]'),
        rows[1].whyNot.endsWith(shared)], [true, true, true], "console preserves witness types and shared-room boundaries");
    equal([html.includes(escapeHtml(rows[0].currentFarWitness)), html.includes(escapeHtml(rows[0].farFloorWitness)),
        html.includes(escapeHtml(shared)), html.includes(escapeHtml(far.text))], [true, true, true, true],
    "HTML uses the same identities and retains the producer's canonical text");
    for (const [id, label] of [[0, "0"], ["", '""']]) {
        const row = scoredFar([id, "X"], [room(id, 15), room("X", 2)]).rules[0];
        equal(ui.farPenaltyDecompositionText(row, String).includes("target " + label + "]"), true,
            "falsy witness target remains explicit");
    }
    for (const description of ["A\uD800B", "A\uDC00B", "A\u0000B", "A\u001bB"]) {
        const first = Symbol(description), replacement = Symbol("A\uFFFDB");
        const row = scoredFar([first, replacement], [room(first, 15), room(replacement, 2)]).rules[0];
        const text = ui.farPenaltyDecompositionText(row, String);
        const label = `Symbol(${JSON.stringify(description)})`;
        const encoded = Buffer.from(text, "utf8").toString("utf8");
        equal([text.includes(label), encoded.includes(label), encoded.includes("Symbol(A\uFFFDB)")],
            [true, true, true], "symbol descriptions preserve distinct UTF-8 labels for " + JSON.stringify(description));
    }
    const astral = Symbol("A\u{1F680}B");
    const astralRow = scoredFar([astral], [room(astral, 2)]).rules[0];
    equal(ui.farPenaltyDecompositionText(astralRow, String).includes("Symbol(A\u{1F680}B)"), true,
        "paired surrogates keep the ordinary printable symbol label");
}

function checkBatches() {
    // Each boundary falls at a different point in a repeated three-target pattern.
    const ids = ["X", "Y", "Z"];
    const targets = Array.from({ length: 515 }, (_, i) => ids[i % ids.length]);
    const row = scoredFar(targets, ids.map((id, i) => room(id, 2 + i))).rules[0];
    const split = row.farPenaltyDecomposition;
    const calls = [];
    const text = ui.farPenaltyDecompositionText(row, value => { calls.push(value); return String(calls.length); });
    const expectedCalls = split.floorTerms.flatMap(term => [term.centerDistance, term.maximumCenterDistance]);
    expectedCalls.push(split.irreduciblePenalty, split.reduciblePenalty, row.penalty, split.requiredWeight, split.penaltyScale,
        split.canvasDiagonal);
    equal(calls, expectedCalls, "all formatter arguments retain current-distance, maximum-distance and summary order");
    const expectedTerms = targets.map((id, i) => id + ": current center distance " + (2 * i + 1) + ", max " + (2 * i + 2)
        + " (farthest scope corner from fixed external target)").join("; ");
    equal(text.endsWith(expectedTerms + "."), true, "two batch boundaries preserve target text and separators");
    equal([text.includes("irreducible floor,"), text.includes("distance-reducible component,"), text.includes("total penalty.")],
        [true, true, true], "rounded floor, component and total are labeled independently");
    const notes = ui.renderRuleReportHtml(envelope([row]), escapeHtml, () => "1 & 2");
    equal([notes.includes("1 &amp; 2 irreducible floor"), notes.includes("&amp;amp;")], [true, false],
        "an explanatory note escapes the complete formatted text exactly once");
}

function checkLoggers() {
    const rule = { text: "A enclosed", satisfied: false, penalty: Number.MIN_VALUE, percentOfTotal: 0.001 };
    const report = envelope([rule]);
    for (const sink of ["log", "info"]) {
        const messages = [];
        const logger = { [sink](message) { assert.equal(this, logger); messages.push(message); } };
        ui.printRuleReport(report, logger);
        ui.printRuleReport({ availability: "unavailable", reason: "grid attribution" }, logger);
        equal([messages[0], messages[1][0].penalty, messages[1][0].percentOfTotal, messages[2]],
            ["top: total 10", Number.MIN_VALUE, 0.001, "Per-rule scores unavailable: grid attribution"],
            sink + " receives text, raw rows and the unavailable reason with its original receiver");
    }
    let depth = 1;
    ui.printRuleReport(report, { groupEnd() { depth--; } });
    equal(depth, 1, "a closing method alone leaves the caller's group open");
    ui.printRuleReport(report, { groupCollapsed() { depth++; } });
    equal(depth, 1, "an opening method alone leaves caller depth alone");
    const failure = Error("table failure"), trace = [];
    const logger = {
        groupCollapsed() { assert.equal(this, logger); trace.push("open"); },
        groupEnd() { assert.equal(this, logger); trace.push("close"); },
        table() { assert.equal(this, logger); trace.push("table"); throw failure; },
    };
    assert.throws(() => ui.printRuleReport(report, logger), error => error === failure);
    equal(trace, ["open", "table", "close"], "a throwing table propagates its error and closes exactly its own group");
}

if (process.argv[2] === "--large-far") {
    largeFarReport();
} else {
    const finishTest = require("./scripts/test-completion.cjs");
    checkExports();
    checkHtmlNumbers();
    checkIdentifiers();
    checkBatches();
    checkLoggers();
    const child = spawnSync("node", ["--expose-gc", "--max-old-space-size=96", __filename, "--large-far"], { encoding: "utf8" });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    equal(JSON.parse(child.stdout).terms, 160000, "the real report renders under a 96 MiB Node old-space cap");
    console.log("RESULTS: " + passed + " passed, 0 failed out of " + passed);
    finishTest();
}
