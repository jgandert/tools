const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { createRenderer, textOf } = require("./dom-helpers.cjs");
const diagrams = require("../diagram.js");

let renderer;
before(() => { renderer = createRenderer(); });
after(() => renderer?.close());

for (const [layout, selector] of [
    ["columns", ".content-column"],
    ["cards", ".content-card"],
    ["timeline", ".timeline-event"],
    ["roadmap", ".roadmap-phase"],
    ["faq", ".faq-item"],
]) test(`review: ${layout} retains a quotation in its original content block`, () => {
    const [record] = renderer.build(`<!-- layout: ${layout} -->
# Questions

### First question

Before the quotation.

> A **quoted answer** with ABC-123.

After the quotation.

### Second question

Second answer.`);
    const blocks = [...record.node.querySelectorAll(selector)];
    assert.equal(blocks.length, 2);
    assert.match(textOf(blocks[0]), /First question Before the quotation\. A quoted answer with ABC-123\. After the quotation\./);
    assert.ok(blocks[0].querySelector(".note strong"));
    assert.equal(blocks[0].querySelector(".note .protected-token").textContent, "ABC-123");
    assert.equal(record.node.querySelector(":scope > .slide-note"), null);
    if (layout === "faq") assert.ok(blocks[0].querySelector(".faq-answer > .note"));
});

for (const layout of ["numbered-list", "tree"]) test(`review: ${layout} keeps leading quotation and supporting content in source order`, () => {
    const [record] = renderer.build(`<!-- layout: ${layout} -->
# Items

Before.

> Keep this quotation here.

After.

1. First item
2. Second item`);
    const body = record.node.querySelector(".layout-content");
    assert.match(textOf(body), /Before\. Keep this quotation here\. After\./);
    assert.ok(body.querySelector(":scope > .note"));
    assert.equal(record.node.querySelector(":scope > .slide-note"), null);
});

for (const layout of ["generic", "cover"]) test(`review: legacy ${layout} still promotes its first ordinary quotation to a slide note`, () => {
    const [record] = renderer.build(`<!-- layout: ${layout} -->
# Legacy

Intro.

> A lower-edge note.

### Section

Body.`);
    assert.equal(record.node.querySelector(":scope > .slide-note").textContent.trim(), "A lower-edge note.");
    assert.equal(record.node.querySelectorAll(".note").length, 1);
});

test("review: indented HTML comment examples stay literal inside the code block", () => {
    const [record] = renderer.build("# Comment examples\n\n    <!-- example -->\n    <!-- notes -->\n    [TOC]\n    ABC-123");
    assert.equal(record.node.querySelector("pre code").textContent, "<!-- example -->\n<!-- notes -->\n[TOC]\nABC-123");
    assert.equal(record.node.querySelector("pre .protected-token"), null);
    assert.equal(record.notes.textContent, "No speaker notes for this slide.");
});

test("review: numbered statements retain indented quotations and the consequence in their own item", () => {
    const [record] = renderer.build(`<!-- layout: numbered-list -->
# Statements

1. **First statement.**

   > A quoted explanation.

   Its consequence stays with the first statement.

2. Second statement.

   Second consequence.`);
    const lists = record.node.querySelectorAll(".numbered-statements");
    assert.equal(lists.length, 1);
    const items = [...lists[0].children];
    assert.equal(items.length, 2);
    const firstBody = items[0].querySelector(".numbered-statement-body");
    assert.ok(firstBody.querySelector(".note"));
    assert.deepEqual([...firstBody.children].map(textOf), [
        "First statement.", "A quoted explanation.", "Its consequence stays with the first statement.",
    ]);
    assert.deepEqual([...items[1].querySelector(".numbered-statement-body").children].map(textOf), [
        "Second statement.", "Second consequence.",
    ]);
});

test("review: zero-clearance top attachments approach the top border from outside", () => {
    const result = diagrams.route({
        from: { node: "a", side: "top", position: 0.5 },
        to: { node: "b", side: "top", position: 0.5 },
    }, {
        a: { x: 0, y: 0, width: 200, height: 100 },
        b: { x: -300, y: -200, width: 200, height: 100 },
    }, { gap: 0 });
    const [before, end] = result.points.slice(-2);
    assert.deepEqual(end, { x: -200, y: -200 });
    assert.equal(before.x, end.x);
    assert.ok(before.y < end.y, "A top arrow must point down into its node, rather than along its top border.");
});

test("review: zero-clearance routes preserve every attachment direction and requested bundle line", () => {
    const normals = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };
    const rectangles = {
        a: { x: 0, y: 0, width: 200, height: 100 },
        b: { x: 500, y: 200, width: 200, height: 100 },
    };
    for (const from of Object.keys(normals)) for (const to of Object.keys(normals)) {
        for (const via of [undefined, { axis: "x", value: 350 }, { axis: "y", value: -100 }]) {
            const result = diagrams.route({ from: { node: "a", side: from }, to: { node: "b", side: to }, via }, rectangles, { gap: 0 });
            const [start, next] = result.points;
            const [before, end] = result.points.slice(-2);
            const sourceNormal = normals[from], targetNormal = normals[to];
            assert.ok((next.x - start.x) * sourceNormal[0] + (next.y - start.y) * sourceNormal[1] > 0, `${from} departure goes outward.`);
            assert.ok((end.x - before.x) * targetNormal[0] + (end.y - before.y) * targetNormal[1] < 0, `${to} arrival goes inward.`);
            if (via) assert.ok(result.points.some((point, index) => index > 0 && point[via.axis] === via.value && result.points[index - 1][via.axis] === via.value), "The requested shared bundle line remains in the route.");
        }
    }
});
