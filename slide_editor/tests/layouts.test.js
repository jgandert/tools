const assert = require("node:assert/strict");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");
const { parseMarkdownToHTML } = require("./markdown-helpers.cjs");
const layouts = require("../layouts.js");

function html(source = "") {
    const doc = new JSDOM("<!doctype html><html><body></body></html>").window.document;
    const root = doc.createElement("div");
    root.innerHTML = source;
    return root;
}

function markdown(source) {
    return html(parseMarkdownToHTML(source));
}

function authoredText(root) {
    const copy = root.cloneNode(true);
    for (const node of copy.querySelectorAll('[aria-hidden="true"]')) node.remove();
    return copy.textContent;
}

test("metadata has precise defaults and rejects unsupported values before changing DOM", () => {
    assert.deepEqual(layouts.options({}), { columns: null, numbered: false, bubbles: false, icons: "none", list: "plain" });
    for (const columns of ["1", "2", "3", "4"]) assert.equal(layouts.options({ columns }).columns, Number(columns));
    assert.equal(layouts.options({ numbered: true }).numbered, true);
    for (const [key, values] of Object.entries({
        columns: ["0", "5", "2.5", "2px", "", "01", Infinity, null],
        numbered: ["yes", "TRUE", "1", ""], bubbles: ["yes", "0"],
        icons: ["folder", "files"], list: ["never-do", "warn"],
    })) for (const value of values) {
        const root = html("<h3>Kept</h3><p>Source</p>");
        const before = root.innerHTML;
        assert.throws(() => layouts.enhance(root, { [key]: value }), new RegExp(key));
        assert.equal(root.innerHTML, before);
        assert.throws(() => layouts.render(root, { layout: "cards", [key]: value }), new RegExp(key));
        assert.equal(root.innerHTML, before);
    }
});

test("unhandled legacy layouts leave every source node in place", () => {
    for (const layout of ["generic", "cover", "result", "quality", "metric", "unknown", undefined]) {
        const root = html("before<h2>Title</h2>after<!-- trailing -->");
        const nodes = [...root.childNodes];
        assert.equal(layouts.render(root, { layout }), null);
        assert.deepEqual([...root.childNodes], nodes);
    }
});

test("grouped layouts preserve every original node and ordering for zero, odd, and even block counts", () => {
    for (const layout of ["columns", "cards", "timeline", "roadmap", "faq"]) {
        for (const count of [0, 1, 2, 3, 4, 5, 8]) {
            const root = html(Array.from({ length: count }, (_, index) => `<h3>Block ${index}</h3>\n<p>Body <em>${index}</em>.</p>\n`).join(""));
            const before = root.textContent;
            const originals = [...root.querySelectorAll("*")];
            const body = layouts.render(root, { layout });
            assert.equal(authoredText(body), before, `${layout}: ${count} blocks`);
            assert.equal(root.childNodes.length, 0);
            for (const original of originals) assert.ok(body.contains(original), "moves existing elements instead of flattening markup");
            assert.equal(body.querySelector(`.${layout}-blocks`).children.length, count);
        }
    }
});

test("preamble, stray text, comments, and trailing content are retained in source order", () => {
    const root = html("Start <strong>preface</strong><!-- comment -->\n<h3>A</h3><p>one</p>between<h3>B</h3><p>two</p>tail<!-- end -->");
    const nodes = [...root.childNodes];
    const before = root.textContent;
    const body = layouts.render(root, { layout: "columns" });
    assert.equal(body.textContent, before);
    assert.equal(body.firstElementChild.className, "layout-preface");
    assert.equal(body.querySelectorAll(".content-column").length, 2);
    for (const original of nodes) assert.ok(body.contains(original));
});

test("shallowest direct heading level starts blocks; nested and deeper headings remain in their body", () => {
    const root = html("<h2>A</h2><h3>Detail</h3><div><h2>Nested</h2><p>Nested content</p></div><h4>Smaller</h4><h2>B</h2><p>Rest</p>");
    const body = layouts.render(root, { layout: "cards" });
    const cards = [...body.querySelectorAll(".content-card")];
    assert.equal(cards.length, 2);
    assert.deepEqual([...cards[0].querySelectorAll("h2,h3,h4")].map(node => node.textContent), ["A", "Detail", "Nested", "Smaller"]);
    assert.equal(cards[0].querySelectorAll(".content-title").length, 1);
    assert.equal(cards[1].querySelector(".content-title").textContent, "B");
});

test("heading-free content forms one readable block, including nested headings", () => {
    const root = html("<p>Unheaded <strong>content</strong>.</p><div><h3>Nested title</h3><p>More</p></div>");
    const before = root.textContent;
    const body = layouts.render(root, { layout: "faq" });
    assert.equal(body.querySelectorAll(".faq-item").length, 1);
    assert.equal(body.textContent, before);
    assert.equal(body.querySelector(".faq-answer strong").textContent, "content");
});

test("empty headings form empty-body blocks without stealing following titles", () => {
    const root = html("<h3>One</h3><h3>Two</h3><h3>Three</h3>");
    const body = layouts.render(root, { layout: "cards", numbered: "true" });
    assert.deepEqual([...body.querySelectorAll(".content-card")].map(card => card.querySelector("h3").textContent), ["One", "Two", "Three"]);
    assert.deepEqual([...body.querySelectorAll(".component-badge")].map(node => node.textContent), ["1", "2", "3"]);
});

test("cards share one layout for three messages, multirow grids, and generated numbered decisions", () => {
    for (const [count, columns, expected] of [[3, undefined, 3], [7, undefined, 3], [7, "2", 2], [2, "4", 2], [1, "4", 1]]) {
        const root = html(Array.from({ length: count }, (_, index) => `<h3><em>Decision ${index}</em></h3><p>Body</p>`).join(""));
        const body = layouts.render(root, { layout: "cards", numbered: "true", ...(columns ? { columns } : {}) });
        assert.ok(body.querySelector(".cards-blocks").classList.contains(`layout-cols-${expected}`));
        assert.equal(body.querySelectorAll(".content-card").length, count);
        assert.deepEqual([...body.querySelectorAll(".component-badge")].map(node => node.textContent), Array.from({ length: count }, (_, i) => String(i + 1)));
        assert.equal(body.querySelectorAll("h3 em").length, count);
    }
});

test("roadmap keeps all phases past the configured row width and never infers a chronological sort", () => {
    const root = markdown("### Later\n\nLast chronologically, first in source.\n\n### Earlier\n\n- Keep this list\n\n### Middle\n\nThree\n\n### Next\n\nFour\n\n### Final\n\nFive");
    const before = root.textContent;
    const body = layouts.render(root, { layout: "roadmap", columns: "2" });
    assert.ok(body.querySelector(".roadmap-blocks").classList.contains("layout-cols-2"));
    assert.equal(body.querySelectorAll(".roadmap-phase").length, 5);
    assert.equal(authoredText(body), before);
    assert.deepEqual([...body.querySelectorAll("h3")].map(node => node.textContent), ["Later", "Earlier", "Middle", "Next", "Final"]);
    assert.ok(body.querySelector(".roadmap-phase ul li"));
});

test("timeline date labels work inside headings and first paragraphs without removing inline formatting", () => {
    const root = markdown("### [Q2](#date) **Launch**\n\nDescription\n\n### Review\n\n[*Q1*](#date) Supporting detail\n\n- Preserve list");
    const before = root.textContent;
    layouts.enhance(root);
    const body = layouts.render(root, { layout: "timeline" });
    assert.equal(authoredText(body), before);
    assert.equal(body.querySelectorAll(".timeline-marker").length, 2);
    assert.equal(body.querySelector("h3 .component-date").textContent, "Q2");
    assert.equal(body.querySelector("p .component-date em").textContent, "Q1");
    assert.equal(body.querySelector("h3 strong").textContent, "Launch");
});

test("numbered list preserves OL semantics, start values, nested lists, and supporting blocks", () => {
    const root = html("<p>Before.</p><ol start=4><li><p><strong>Statement</strong></p><p>Support <em>copy</em>.</p><ul><li>Nested</li></ul></li><li><p>Second</p><blockquote>Evidence</blockquote></li></ol><p>After.</p>");
    const list = root.querySelector("ol"), nested = root.querySelector("ul");
    const before = root.textContent;
    const body = layouts.render(root, { layout: "numbered-list" });
    assert.equal(body.querySelector("ol"), list);
    assert.equal(list.getAttribute("start"), "4");
    assert.equal(list.getAttribute("role"), "list");
    assert.deepEqual([...body.querySelectorAll(".component-badge")].map(node => node.textContent), ["4", "5"]);
    assert.equal(body.querySelector("ul"), nested);
    assert.equal(nested.querySelector(".component-badge"), null);
    assert.equal(body.querySelectorAll(".numbered-statement-body > p").length, 3);
    assert.equal(authoredText(body), before);
});

test("numbered list supports native reversed/value semantics when supplied by a trusted DOM", () => {
    const root = html("<ol reversed><li>A</li><li value=9>B</li><li>C</li></ol><ol start=0><li>D</li></ol>");
    const body = layouts.render(root, { layout: "numbered-list" });
    assert.deepEqual([...body.querySelectorAll(".component-badge")].map(node => node.textContent), ["3", "9", "8", "0"]);
});

test("numbered list leaves unordered lists and headings in place", () => {
    const root = html("<h2>Context</h2><ul><li>Top<ul><li>Nested</li></ul><ol><li>Nested ordered</li></ol></li></ul><p>Tail</p>");
    const before = root.innerHTML;
    const body = layouts.render(root, { layout: "numbered-list" });
    assert.equal(body.innerHTML, before);
});

test("ordinary Markdown numbered statements retain separate supporting paragraphs", () => {
    const root = markdown("1. **Statement one.**\n\n   Consequence one with *emphasis*.\n\n2. **Statement two.**\n\n   Consequence two.\n");
    const body = layouts.render(root, { layout: "numbered-list" });
    assert.equal(body.querySelectorAll(".numbered-statement").length, 2);
    for (const item of body.querySelectorAll(".numbered-statement-body")) assert.equal(item.querySelectorAll(":scope > p").length, 2);
    assert.equal(body.querySelector(".numbered-statement-body p + p em").textContent, "emphasis");
});

test("tree preserves multilevel UL/OL nesting, rich labels, all siblings, and all non-list content", () => {
    for (const icons of ["none", "folders"]) {
        const root = html("<p>Before</p><ul><li><strong>Parent</strong><ul><li><em>Child</em><ol><li><code>Leaf-12</code></li></ol></li><li>Sibling</li></ul></li><li>Next</li></ul><p>After</p>");
        const before = root.textContent;
        const lists = [...root.querySelectorAll("ul,ol")];
        const body = layouts.render(root, { layout: "tree", icons });
        assert.equal(body.textContent, before);
        assert.equal(body.querySelectorAll(".tree-root").length, 1);
        assert.equal(body.querySelectorAll(".tree-branches").length, 2);
        assert.equal(body.querySelectorAll(".tree-item").length, 5);
        assert.equal(body.querySelectorAll("svg.tree-icon").length, icons === "folders" ? 5 : 0);
        assert.equal(body.querySelector("ul > li > ul > li > ol > li code").textContent, "Leaf-12");
        for (const list of lists) assert.ok(body.contains(list));
    }
});

test("FAQ plain and bubble treatments use identical answer content and semantics", () => {
    for (const bubbles of ["false", "true"]) {
        const root = markdown("Introduction.\n\n### **Question one?**\n\nFull answer.\n\n- First\n- Second\n\n### Question two?\n\nAnswer with [a link](https://example.org).\n\n#### Detail\n\nMore answer.");
        const before = root.textContent;
        const body = layouts.render(root, { layout: "faq", bubbles });
        assert.equal(body.textContent, before);
        assert.equal(body.querySelectorAll(".faq-item").length, 2);
        assert.equal(body.querySelectorAll(".faq-item.component-bubble").length, bubbles === "true" ? 2 : 0);
        assert.equal(body.querySelectorAll(".faq-answer li").length, 2);
        assert.equal(body.querySelector(".faq-answer h4").textContent, "Detail");
        assert.equal(body.querySelector(".faq-question strong").textContent, "Question one?");
    }
});

test("inline components keep labels and inline markup while producing only fixed SVG artwork", () => {
    const root = markdown("[3](#badge) [**Ready**](#dot-accent) [Series](#dot-series-6) [Cycle](#circle) [*Check*](#icon-check) [Q1](#date)");
    const before = root.textContent;
    layouts.enhance(root);
    assert.equal(root.textContent, before);
    assert.equal(root.querySelector(".component-badge").textContent, "3");
    assert.equal(root.querySelector(".component-label strong").textContent, "Ready");
    assert.ok(root.querySelector(".component-dot.series-6"));
    assert.equal(root.querySelector(".component-circle").textContent, "Cycle");
    assert.equal(root.querySelector(".icon-check").namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(root.querySelector(".icon-check").getAttribute("aria-hidden"), "true");
    assert.equal(root.querySelector(".component-label em").textContent, "Check");
    assert.equal(root.querySelectorAll("a").length, 0);
    assert.equal(root.querySelectorAll("svg path").length, 1);
});

test("component enhancement is idempotent and leaves unknown fragments, code, and external links intact", () => {
    const root = html('<p><a href="#icon-check">Check</a> <a href="#icon-custom">Unknown</a> <a href="#dot-red">Color</a> <a href="#section">Section</a> <a href="https://example.org/#badge">Web</a></p><pre><a href="#badge">Literal</a></pre><code><a href="#circle">Code</a></code>');
    layouts.enhance(root);
    const before = root.innerHTML;
    layouts.enhance(root);
    assert.equal(root.innerHTML, before);
    assert.equal(root.querySelectorAll("svg").length, 1);
    assert.equal(root.querySelectorAll("a").length, 6);
    assert.equal(root.querySelector("pre a").getAttribute("href"), "#badge");
});

test("callouts and bubbles stay in normal flow while ordinary Markdown notes retain their class", () => {
    const root = markdown("> [!CALLOUT] Keep in flow\n> Body **copy**.\n>\n> - Detail\n\n> [!BUBBLE] Said aloud\n> An answer.\n\n> [!WARNING] Never do\n> - Lose the source\n\n> Ordinary footnote.");
    const before = root.textContent;
    layouts.enhance(root);
    assert.equal(root.textContent, before);
    assert.equal(root.querySelectorAll(".component-callout").length, 3);
    assert.equal(root.querySelectorAll(".component-bubble").length, 1);
    assert.equal(root.querySelectorAll(".component-warning svg.icon-warning").length, 1);
    assert.equal(root.querySelectorAll(".note").length, 1);
    assert.equal(root.querySelector(".note").textContent, "Ordinary footnote.");
    assert.equal(root.querySelectorAll(".component-callout li").length, 2);
    const enhanced = root.innerHTML;
    layouts.enhance(root);
    assert.equal(root.innerHTML, enhanced);
});

test("warning treatment keeps list semantics and only marks outer lists", () => {
    const root = markdown("### Never do\n\n- Lose the source\n  - Or the nested detail\n- Hide an error\n\n1. First ordered warning\n2. Second ordered warning");
    const before = root.textContent;
    layouts.enhance(root, { list: "warning" });
    assert.equal(root.textContent, before);
    assert.equal(root.querySelectorAll(".component-warning-list").length, 2);
    assert.equal(root.querySelector("ul ul").classList.contains("component-warning-list"), false);
    assert.equal(root.querySelectorAll("li").length, 5);
});

test("raw SVG remains rejected by the Markdown sanitizer while generated icons are permitted", () => {
    const root = markdown('<svg onload="alert(1)"><script>alert(2)</script></svg>\n\n[Safe](#icon-info)');
    assert.equal(root.querySelector("svg"), null);
    assert.equal(root.querySelector("script"), null);
    layouts.enhance(root);
    assert.equal(root.querySelectorAll("svg").length, 1);
    assert.ok(root.querySelector("svg.icon-info path"));
    assert.equal(root.querySelector("[onload]"), null);
});

test("generated nodes use the source document without any global document dependency", () => {
    const root = markdown("### [Check](#icon-check)\n\n[1](#badge)");
    const doc = root.ownerDocument;
    layouts.enhance(root);
    const body = layouts.render(root, { layout: "cards", numbered: "true" });
    assert.equal(body.ownerDocument, doc);
    for (const node of body.querySelectorAll("*")) assert.equal(node.ownerDocument, doc);
    assert.equal(layouts.icon(doc, "folder").ownerDocument, doc);
    assert.throws(() => layouts.icon(doc, "<svg>"), /Unknown component icon/);
    assert.throws(() => layouts.dot(doc, "red;position:absolute"), /Unknown component dot/);
});
