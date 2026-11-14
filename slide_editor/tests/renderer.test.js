const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { createRenderer, textOf, chartSource } = require("./dom-helpers.cjs");

let renderer;
before(() => { renderer = createRenderer(); });
after(() => renderer?.close());

function slide(markdown, urls) {
    const slides = renderer.build(markdown, urls);
    assert.equal(slides.length, 1);
    return slides[0].node;
}

test("real renderer keeps source, speaker notes, title markup, metadata and unique slide identities", () => {
    const source = `<!-- layout: generic | section: Chapter | footer: Author | lang: de -->
# A **bold**<br>title

Body with [a link](https://example.org/) and DG-134.

<!-- notes -->
Only the **speaker** sees this.

---

# A second title

Second body.`;
    const [first, second] = renderer.build(source);
    assert.equal(first.title, "A bold title");
    assert.equal(first.section, "Chapter");
    assert.equal(first.lang, "de");
    assert.equal(first.node.lang, "de");
    assert.equal(first.node.querySelector("h1 strong").textContent, "bold");
    assert.equal(first.node.querySelectorAll("h1 br").length, 1);
    assert.equal(first.node.querySelector(".slide-source").textContent, "Author");
    assert.equal(first.node.querySelector(".slide-counter").textContent, "01 / 02");
    assert.equal(first.node.getAttribute("aria-label"), "1 / 2: A bold title");
    assert.equal(first.notes.querySelector("strong").textContent, "speaker");
    assert.doesNotMatch(first.node.textContent, /Only the speaker/);
    assert.equal(second.node.querySelector(".slide-counter").textContent, "02 / 02");
    assert.notEqual(first.node.querySelector("h1").id, second.node.querySelector("h1").id);
    for (const record of [first, second]) {
        assert.equal(record.node.hidden, true);
        assert.equal(record.node.isConnected, false);
        assert.notEqual(record.node.ownerDocument, renderer.document);
    }
    assert.match(source, /<!-- notes -->/);
    assert.equal(renderer.document.body.childElementCount, 0);
});

test("fenced slide separators and notes markers stay literal through the complete renderer", () => {
    const source = "# Examples\n\n```md\n---\n<!-- notes -->\n# Still code\n```\n\n---\n\n# Real second\n\nBody.";
    const records = renderer.build(source);
    assert.equal(records.length, 2);
    assert.equal(records[0].node.querySelector("pre code").textContent, "---\n<!-- notes -->\n# Still code");
    assert.equal(records[1].title, "Real second");
});

const legacyLayouts = [
    ["generic", "Intro.\n\n### A\n\nFirst.\n\n### B\n\nLast.", ".generic-content", ["Intro.", "A", "First.", "B", "Last."]],
    ["cover", "Intro.\n\n### A\n\nFirst.\n\n### B\n\nLast.", ".cover-columns", ["Intro.", "A", "First.", "B", "Last."]],
    ["caveat", "Intro.\n\n### A\n\nFirst.\n\n### B\n\nLast.", ".caveat-panel", ["Intro.", "A", "First.", "B", "Last."]],
    ["quality", "Intro.\n\n| Name | Value |\n| --- | --- |\n| A | First |\n| B | Last |\n\nTail.", ".quality-table", ["Intro.", "A", "First", "B", "Last", "Tail."]],
    ["result", "Intro.\n\n## 2×\n\n| Stage | Size |\n| --- | --- |\n| Before | 20 MB |\n| After | 10 MB |\n\n### A\n\nFirst.\n\n### B\n\nLast.", ".result-summary", ["Intro.", "2×", "Before", "20", "After", "10", "A", "First.", "B", "Last."]],
];
for (const [layout, body, selector, expected] of legacyLayouts) test(`legacy ${layout} layout keeps authored content in reading order`, () => {
    const root = slide(`<!-- layout: ${layout} -->\n# Title\n\n${body}`);
    assert.ok(root.querySelector(selector));
    const content = textOf(root);
    let offset = content.indexOf("Title") + 5;
    for (const text of expected) {
        const at = content.indexOf(text, offset);
        assert.ok(at >= offset, `${JSON.stringify(text)} follows the previous content in ${content}`);
        offset = at + text.length;
    }
});

test("unknown safe layout names remain available for authored CSS and use generic content", () => {
    const root = slide("<!-- layout: custom-brand -->\n# Custom\n\n**Kept**.");
    assert.ok(root.classList.contains("custom-brand"));
    assert.equal(root.querySelector(".generic-content strong").textContent, "Kept");
});

for (const [layout, selector] of [
    ["columns", ".content-column"], ["cards", ".content-card"],
    ["timeline", ".timeline-event"], ["roadmap", ".roadmap-phase"], ["faq", ".faq-item"],
]) test(`${layout} layout keeps odd block counts, preamble, rich content and source order`, () => {
    const root = slide(`<!-- layout: ${layout} | columns: 2 -->\n# Messages\n\nPreamble.\n\n` +
        ["Later", "Earlier", "Middle", "Next", "Final"].map((name, index) => `### ${name}\n\nBody **${index}** with DG-13${index}.`).join("\n\n"));
    const blocks = [...root.querySelectorAll(selector)];
    assert.equal(blocks.length, 5);
    assert.deepEqual(blocks.map(block => block.querySelector("h3").textContent), ["Later", "Earlier", "Middle", "Next", "Final"]);
    assert.deepEqual(blocks.map(block => block.querySelector("strong").textContent), ["0", "1", "2", "3", "4"]);
    assert.equal(root.querySelectorAll(".protected-token").length, 5);
    assert.equal(root.querySelector(".layout-preface").textContent.trim(), "Preamble.");
});

test("numbered statements keep supporting paragraphs and nested lists in the real Markdown pipeline", () => {
    const root = slide("<!-- layout: numbered-list -->\n# Decisions\n\n3. **Statement one.**\n\n   Support with DG-134.\n\n   - Nested detail\n     - Nested child\n\n4. **Statement two.**\n\n   Second support.");
    const items = [...root.querySelectorAll(".numbered-statement")];
    assert.equal(items.length, 2);
    assert.deepEqual(items.map(item => item.querySelector(".component-badge").textContent), ["3", "4"]);
    assert.equal(items[0].querySelectorAll(".numbered-statement-body > p").length, 2);
    assert.equal(items[0].querySelector("ul ul li").textContent.trim(), "Nested child");
    assert.equal(items[0].querySelector(".protected-token").textContent, "DG-134");
});

test("tree, table and warning components compose without flattening nested Markdown", () => {
    const root = slide("<!-- layout: tree | icons: folders | list: warning -->\n# Structure\n\n- **Parent**\n  - Child DG-134\n    1. Leaf\n  - Sibling\n- Next\n\n| Heading | Value |\n| --- | ---: |\n| A | **10** |\n| B | 20 |\n\nTail.");
    assert.equal(root.querySelectorAll(".tree-item").length, 5);
    assert.equal(root.querySelectorAll("svg.tree-icon").length, 5);
    assert.ok(root.querySelector("ul ul ol"));
    assert.equal(root.querySelector("table thead th.align-right").textContent, "Value");
    assert.equal(root.querySelector("td.align-right strong").textContent, "10");
    assert.equal(root.querySelectorAll(".component-warning-list").length, 1);
    assert.match(textOf(root), /Tail\./);
});

test("only the first ordinary blockquote becomes the slide note; callouts remain in source flow", () => {
    const root = slide("# Callouts\n\n> [!CALLOUT] In flow\n> Keep **rich** detail.\n\nMiddle.\n\n> First ordinary note.\n\nAfter.\n\n> [!WARNING] Never do\n> - Lose content\n\n> Second ordinary note.");
    assert.equal(root.querySelectorAll(":scope > .slide-note").length, 1);
    assert.equal(root.querySelector(".slide-note").textContent.trim(), "First ordinary note.");
    assert.equal(root.querySelector(".generic-content .note:not(.component-callout)").textContent.trim(), "Second ordinary note.");
    assert.equal(root.querySelectorAll(".generic-content .component-callout").length, 2);
    assert.ok([...root.querySelectorAll(".component-callout strong")].some(element => element.textContent === "rich"));
    const body = textOf(root.querySelector(".generic-content"));
    assert.ok(body.indexOf("In flow") < body.indexOf("Middle."));
    assert.ok(body.indexOf("After.") < body.indexOf("Never do"));
});

test("chart rows retain inline markup and protection after their cells are cloned", () => {
    const root = slide(chartSource("metric", [
        ["**DG-134**", "**1.200**", "*Revision DG-135*"],
        ["[Other](https://example.org/)", "600", "`DG-136` stays readable"],
    ]));
    const rows = [...root.querySelectorAll(".chart-row")];
    assert.equal(rows[0].querySelector(".chart-label strong .protected-token").textContent, "DG-134");
    assert.equal(rows[0].querySelector(".chart-value strong").textContent, "1.200");
    assert.equal(rows[0].querySelector(".chart-detail em .protected-token").textContent, "DG-135");
    assert.equal(rows[1].querySelector(".chart-detail code").textContent, "DG-136");
    assert.equal(rows[1].querySelector(".chart-label a").rel, "noopener noreferrer");
    assert.deepEqual(rows.map(row => Number(row.querySelector("rect").getAttribute("width"))), [1000, 500]);
    assert.equal(root.querySelector("table"), null);
});

for (const [unit, values, expected] of [
    ["number", ["1.234,50 €", "617,25 €"], [1000, 500]],
    ["decimal", ["$1,234.50", "$617.25"], [1000, 500]],
    ["duration", ["4 min 03 s", "81 s"], [1000, 1000 / 3]],
]) test(`${unit} charts use numeric proportions and keep the authored display values`, () => {
    const root = slide(chartSource("metric", values.map((value, i) => ["Row " + i, value]), "unit: " + unit));
    const rows = [...root.querySelectorAll(".chart-row")];
    assert.deepEqual(rows.map(row => row.querySelector(".chart-value").textContent), values);
    rows.forEach((row, i) => assert.ok(Math.abs(Number(row.querySelector("rect").getAttribute("width")) - expected[i]) < 1e-9));
});

for (const [unit, value] of [
    ["number", "-1"], ["number", "+1"], ["number", "1–2"], ["number", "1e3"],
    ["number", "1.2.3"], ["number", "1.23"], ["number", "x10"], ["number", "12,"], ["number", "1,,2"], ["number", "1,2.3"],
    ["decimal", "1,2,3"], ["decimal", "12,34"], ["decimal", "1.2,3"], ["decimal", "NaN"], ["decimal", "Infinity"],
    ["duration", ""], ["duration", "3 min -2 s"], ["duration", "3 min 2.5 s"], ["duration", "3 min 2 s extra"],
]) test(`chart rejects ambiguous or invalid ${unit} value ${JSON.stringify(value)}`, () => {
    assert.throws(() => slide(chartSource("metric", [["Bad", value], ["Good", unit === "duration" ? "1 s" : "1"]], "unit: " + unit)), /chart value|Format a duration/);
});

test("zero bars remain valid; zero pie slices retain legend entries and full nonzero circle", () => {
    const bar = slide(chartSource("metric", [["Zero A", "0"], ["Zero B", "0"]]));
    assert.deepEqual([...bar.querySelectorAll(".chart-bar")].map(rect => rect.getAttribute("width")), ["0", "0"]);
    const pie = slide(chartSource("metric-pie", [["Zero", "0", "Keep detail"], ["All", "2", "Total"]]));
    assert.equal(pie.querySelectorAll(".pie-slice").length, 1);
    assert.equal(pie.querySelector(".pie-slice").localName, "circle");
    assert.equal(pie.querySelectorAll(".pie-legend-item").length, 2);
    assert.match(textOf(pie), /Keep detail/);
    assert.throws(() => slide(chartSource("metric-pie", [["A", "0"], ["B", "0"]])), /more than zero/);
});

test("finite large pie values never overflow their total or create NaN geometry", () => {
    const large = "9".repeat(308);
    const root = slide(chartSource("metric-pie", [["A", large], ["B", large], ["C", large]]));
    const paths = [...root.querySelectorAll(".pie-slice")];
    assert.equal(paths.length, 3);
    for (const path of paths) assert.doesNotMatch(path.getAttribute("d"), /NaN|Infinity|undefined/);
    assert.deepEqual([...root.querySelectorAll(".pie-legend-percent")].map(el => el.textContent), ["(33 %)", "(33 %)", "(33 %)"]);
});

test("result layout requires exactly two rows and preserves protected rich values", () => {
    const root = slide(chartSource("result", [["**Before**", "**DG-134**"], ["*After*", "10 MB"]]));
    assert.equal(root.querySelector(".size-step-label strong").textContent, "Before");
    assert.equal(root.querySelector(".size-step-value strong .protected-token").textContent, "DG-134");
    for (const rows of [[["A", "1"]], [["A", "1"], ["B", "2"], ["C", "3"]]]) {
        assert.throws(() => slide(chartSource("result", rows)), /two .*rows|two table rows/);
    }
});

test("chart extraction uses the slide table and retains a diagram's own descriptive table", () => {
    const source = `<!-- layout: metric -->
# Data and diagram

Metric summary.

\`\`\`diagram
node a "Box" at 0,20
  | | Internal | Value |
  | | --- | --- |
  | | Keep | Not numeric |
  | | This | Also text |
\`\`\`

| Measure | Value |
| --- | ---: |
| First | 20 |
| Second | 10 |

After the chart.`;
    const root = slide(source);
    assert.equal(root.querySelectorAll(".chart-row").length, 2);
    assert.equal(root.querySelectorAll(".diagram-node-body table").length, 1);
    assert.deepEqual([...root.querySelectorAll(".diagram-node-body tbody td")].map(cell => cell.textContent), ["Keep", "Not numeric", "This", "Also text"]);
    assert.match(textOf(root.querySelector(".layout-remainder")), /After the chart\./);
    assert.throws(() => slide(source.slice(0, source.indexOf("\n| Measure"))), /needs a Markdown table/);
});

test("chart layouts reject unsupported extra columns instead of dropping authored content", () => {
    for (const layout of ["metric", "metric-pie", "result"]) {
        const columns = layout === "result" ? 3 : 4;
        const row = Array.from({ length: columns }, (_, i) => String(i + 1)).join(" | ");
        const table = `| ${row} |\n| ${Array(columns).fill("---").join(" | ")} |\n| ${row} |\n| ${row} |`;
        assert.throws(() => slide(`<!-- layout: ${layout} -->\n# Too many columns\n\n${table}`), /columns/);
    }
});

test("complete build rejects malformed options, protection and diagrams without changing the prior result", () => {
    const first = slide("# Stable\n\nKept **source** DG-134.");
    const html = first.outerHTML;
    const bad = [
        ["<!-- layout: cards | columns: 0 -->\n# Invalid\n\nBody.", /columns/],
        ["<!-- text-protection: {\"words\": 3} -->\n# Invalid", /Text protection/],
        ["# Invalid\n\n```diagram\nnode a \"A\" at 0,0\nedge a.right -> missing.left\n```", /unknown node/],
        ["# Valid\n\nBody.\n\n---\n\nMissing title.", /needs a title/],
    ];
    for (const [source, error] of bad) {
        assert.throws(() => renderer.build(source), error);
        assert.equal(first.outerHTML, html);
        assert.equal(renderer.document.body.childElementCount, 0);
    }
    assert.equal(slide("# Recovery\n\nAfter errors.").querySelector("h1").textContent, "Recovery");
});

test("the complete sanitizer strips author scripts and SVG while allowing generated diagram graphics", () => {
    const source = `# Safety

<script>window.compromised = true</script>
<svg onload="alert(1)"><path d="M 0 0"></path></svg>
<img src="https://example.org/remote.png" onerror="alert(1)" style="display:none">

[Bad](javascript:alert(1)) [External](https://example.org/) [Local](#details)

\`\`\`diagram
node a "<img onerror='bad'>" at 20,40
  | **Safe** body <script>alert(2)</script> <svg onload="alert(3)"></svg>
node b "DG-134" at 600,40
edge a.right -> b.left label "<svg onload='bad'>"
\`\`\``;
    const root = slide(source);
    assert.equal(root.querySelectorAll("script,iframe,object,embed").length, 0);
    assert.equal(root.querySelectorAll("svg").length, 1);
    assert.equal(root.querySelectorAll("svg.diagram-connectors").length, 1);
    assert.equal(root.querySelector(".diagram-node-title").textContent, "<img onerror='bad'>");
    assert.equal(root.querySelector(".diagram-edge-label").textContent, "<svg onload='bad'>");
    assert.equal(root.querySelector(".diagram-node-body strong").textContent, "Safe");
    assert.equal(root.querySelector("img").hasAttribute("src"), false);
    assert.equal(root.querySelector("img").dataset.missingAsset, "true");
    assert.equal(root.querySelectorAll("[style],[onload],[onerror]").length, 0);
    assert.equal(root.querySelector('a[href^="javascript:"]'), null);
    assert.equal(root.querySelector('a[href="https://example.org/"]').target, "_blank");
    assert.equal(renderer.window.compromised, undefined);
});

test("asset resolution covers body images, logos and notes without changing references in the source", () => {
    const source = "<!-- layout: generic | logo: assets/logo.png | logo-alt: Brand -->\n# Assets\n\n![Body](assets/picture.png)\n\n<!-- notes -->\n![Notes](assets/picture.png)";
    const urls = new Map([["assets/logo.png", "blob:https://slides.invalid/logo"], ["assets/picture.png", "blob:https://slides.invalid/picture"]]);
    const [record] = renderer.build(source, urls);
    assert.equal(record.node.querySelector(".brand").getAttribute("src"), urls.get("assets/logo.png"));
    assert.equal(record.node.querySelector(".brand").alt, "Brand");
    assert.equal(record.node.querySelector(".generic-content img").getAttribute("src"), urls.get("assets/picture.png"));
    assert.equal(record.notes.querySelector("img").getAttribute("src"), urls.get("assets/picture.png"));
    assert.match(source, /assets\/picture\.png/);
    assert.doesNotMatch(source, /blob:/);
});

test("deck-level text rules reach titles, ordinary text, rich labels and diagrams but leave fenced examples literal", () => {
    const source = `<!-- text-protection: {"words":["Product Family"],"patterns":["SKU-#"]} -->
# Product Family

Product Family, SKU-7 and DG-134; ordinary words still wrap.

\`\`\`text
DG-134 Product Family SKU-7
\`\`\`

\`\`\`diagram
node a "Product Family" at 0,20
  | **SKU-7** and DG-134.
\`\`\``;
    const root = slide(source);
    assert.equal(root.querySelector("h1 .protected-token").textContent, "Product Family");
    assert.equal(root.querySelector(".diagram-node-title .protected-token").textContent, "Product Family");
    assert.equal(root.querySelector(".diagram-node-body strong .protected-token").textContent, "SKU-7");
    assert.equal(root.querySelectorAll("pre .protected-token").length, 0);
    assert.equal(root.querySelector("pre code").textContent.trim(), "DG-134 Product Family SKU-7");
    assert.doesNotMatch(textOf(root), /text-protection/);
});

test("empty, oversized and overlong decks fail before constructing content", () => {
    assert.throws(() => renderer.build(" \n "), /Add a slide/);
    assert.throws(() => renderer.build("x".repeat(16 * 1024 * 1024 + 1)), /larger than 16 MiB/);
    assert.throws(() => renderer.build(Array.from({ length: 251 }, (_, i) => "# " + i).join("\n\n---\n\n")), /at most 250/);
    assert.equal(renderer.document.body.childElementCount, 0);
});

test("the complete authored feature tour builds with all slides, layouts, components and diagrams", () => {
    const markdown = readFileSync(path.join(__dirname, "../examples/slides.md"), "utf8");
    const records = renderer.build(markdown);
    assert.equal(records.length, 18);
    for (const layout of ["cover", "columns", "cards", "numbered-list", "timeline", "roadmap", "tree", "faq", "metric-pie"]) {
        assert.ok(records.some(record => record.node.classList.contains(layout)), `tour includes ${layout}`);
    }
    assert.ok(records.reduce((count, record) => count + record.node.querySelectorAll(".source-diagram").length, 0) >= 3);
    assert.ok(records.some(record => record.node.querySelector(".protected-token")));
    for (const [index, record] of records.entries()) {
        assert.ok(record.title.length > 0);
        assert.equal(record.node.id, "slide-" + (index + 1));
        assert.equal(record.node.querySelectorAll("[style],script").length, 0);
    }
});
