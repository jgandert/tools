const assert = require("node:assert/strict");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");
const { parseMarkdownToHTML } = require("./markdown-helpers.cjs");

function markdown(source) {
    return JSDOM.fragment(parseMarkdownToHTML(source));
}

function children(node, selector) {
    return [...node.children].filter(child => child.matches(selector));
}

function paragraphs(node) {
    return children(node, "p").map(paragraph => paragraph.textContent);
}

test("numbered statements keep each supporting paragraph and its inline markup", () => {
    const root = markdown("4. **Statement one.**\n\n   Support with *emphasis* and [a link](/one).\n\n   Second supporting paragraph.\n\n5. **Statement two.**\n\n   Support two.");
    const list = root.querySelector("ol");
    assert.equal(list.start, 4);
    assert.equal(list.children.length, 2);
    assert.deepEqual(paragraphs(list.children[0]), ["Statement one.", "Support with emphasis and a link.", "Second supporting paragraph."]);
    assert.deepEqual(paragraphs(list.children[1]), ["Statement two.", "Support two."]);
    assert.equal(list.querySelector("p strong").textContent, "Statement one.");
    assert.equal(list.querySelector("p + p em").textContent, "emphasis");
    assert.equal(list.querySelector("p + p a").getAttribute("href"), "/one");
});

test("soft continuations stay in a tight item and can span inline emphasis or a link", () => {
    const root = markdown("1. A **long\n   statement** with [a\n   link](/details).\n2. Next");
    const item = root.querySelector("li");
    assert.equal(item.querySelector("p"), null);
    assert.equal(item.textContent, "A long statement with a link.");
    assert.equal(item.querySelector("strong").textContent, "long statement");
    assert.equal(item.querySelector("a").textContent, "a link");
});

test("hard breaks work in both the statement and its supporting paragraph", () => {
    const root = markdown("1. First line  \n   second line.\n\n   Detail one\\\n   detail two.");
    const item = root.querySelector("li");
    assert.deepEqual(paragraphs(item), ["First line\nsecond line.", "Detail one\ndetail two."]);
    assert.equal(item.querySelectorAll("p > br").length, 2);
});

test("blank lines between items or at the list end never create paragraphs", () => {
    for (const blank of ["\n", "\n\n", "\n  \n\t\n"]) {
        assert.equal(parseMarkdownToHTML(`- First\n${blank}- Second\n${blank}`), "<ul><li>First</li><li>Second</li></ul>");
    }
});

test("many blank lines within an item produce a single paragraph boundary", () => {
    const root = markdown("- Main\n\n  \n\t\n  Support\n  continued\n\n\n  Last");
    assert.deepEqual(paragraphs(root.querySelector("li")), ["Main", "Support continued", "Last"]);
    assert.equal(root.querySelector("p:empty"), null);
});

test("empty list labels do not invent a leading paragraph", () => {
    assert.equal(parseMarkdownToHTML("- \n\n  Support\n- \n"), "<ul><li>Support</li><li></li></ul>");
});

test("parent continuations return to the correct item after a nested list", () => {
    for (const separator of ["\n", "\n\n"]) {
        const root = markdown(`1. Parent\n   - Child\n     Child continuation.${separator}   Parent continuation.\n2. Next`);
        const parent = root.querySelector("ol > li");
        assert.deepEqual([...parent.children].map(node => node.tagName), ["P", "UL", "P"]);
        assert.deepEqual(paragraphs(parent), ["Parent", "Parent continuation."]);
        assert.equal(parent.querySelector("ul > li").textContent, "Child Child continuation.");
        assert.equal(root.querySelectorAll("ol > li").length, 2);
    }
});

test("three nested levels can each resume their own paragraph and then accept new children", () => {
    const root = markdown("- Parent\n  7. Child\n     - Leaf\n\n     Child support.\n     - New leaf\n\n  Parent support.\n  9. New child\n- Sibling");
    const parent = root.querySelector("ul > li");
    assert.deepEqual([...parent.children].map(node => node.tagName), ["P", "OL", "P", "OL"]);
    assert.deepEqual(paragraphs(parent), ["Parent", "Parent support."]);
    const childLists = children(parent, "ol");
    assert.deepEqual(childLists.map(list => list.start), [7, 9]);
    const child = childLists[0].children[0];
    assert.deepEqual(paragraphs(child), ["Child", "Child support."]);
    assert.deepEqual(children(child, "ul").map(list => list.textContent), ["Leaf", "New leaf"]);
    assert.equal(root.firstElementChild.children[1].textContent, "Sibling");
});

test("a child supporting paragraph does not make a single parent label loose", () => {
    const root = markdown("- Parent\n  - Child\n\n    Child support.\n  - Next child\n- Last");
    const parent = root.querySelector("ul > li");
    assert.deepEqual(paragraphs(parent), []);
    assert.deepEqual(paragraphs(parent.querySelector("li")), ["Child", "Child support."]);
    assert.equal(parent.querySelector("ul").children[1].innerHTML, "Next child");
});

test("mixed list types keep their ordered starts and return support to their parent", () => {
    const root = markdown("0) Parent\n\n   Intro.\n   - Bullet child\n   8. Ordered child\n   - Final bullet\n\n   After children.\n1) Next\n- New unordered list");
    const list = root.firstElementChild;
    const parent = list.children[0];
    assert.equal(list.start, 0);
    assert.deepEqual([...parent.children].map(node => node.tagName), ["P", "P", "UL", "OL", "UL", "P"]);
    assert.deepEqual(paragraphs(parent), ["Parent", "Intro.", "After children."]);
    assert.equal(parent.querySelector("ol").start, 8);
    assert.equal(root.lastElementChild.tagName, "UL");
    assert.equal(root.lastElementChild.textContent, "New unordered list");
});

test("continuation indentation follows each ordered marker's actual width", () => {
    const root = markdown("9. Ninth\n\n   Support nine.\n10. Tenth\n\n    Support ten.\n101. Later\n\n     Support later.");
    assert.deepEqual([...root.querySelector("ol").children].map(paragraphs), [
        ["Ninth", "Support nine."], ["Tenth", "Support ten."], ["Later", "Support later."],
    ]);
});

test("text below the content indentation starts outside an item", () => {
    const root = markdown("10. Item\n\n   Outside the item.");
    assert.equal(root.firstElementChild.tagName, "OL");
    assert.equal(root.firstElementChild.textContent, "Item");
    assert.equal(root.lastElementChild.tagName, "P");
    assert.equal(root.lastElementChild.textContent, "Outside the item.");
});

test("tab-aligned paragraphs and nested continuations use visual indentation", () => {
    const root = markdown("1.\tParent\n\n\tSupport.\n\t- Child\n\t  Child line.\n\n\tParent returns.");
    const parent = root.querySelector("ol > li");
    assert.deepEqual(paragraphs(parent), ["Parent", "Support.", "Parent returns."]);
    assert.equal(parent.querySelector("ul > li").textContent, "Child Child line.");
});

test("nested markers on the same line still attach later paragraphs to the right item", () => {
    const root = markdown("- 3. Child\n\n     Child support.\n\n  Parent support.\n- Next");
    const parent = root.querySelector("ul > li");
    const child = parent.querySelector("ol > li");
    assert.deepEqual(paragraphs(child), ["Child", "Child support."]);
    assert.equal(parent.querySelector("ol").start, 3);
    assert.equal(parent.childNodes[parent.childNodes.length - 1].textContent, " Parent support.");
    assert.equal(root.firstElementChild.children[1].textContent, "Next");
});

test("task checkboxes stay inside the initial paragraph and retain accessible labels", () => {
    const root = markdown("- [x] **Done**\n\n  Evidence.\n- [ ] Next\n\n  Plan.");
    const items = [...root.querySelector("ul").children];
    assert.deepEqual(items.map(item => paragraphs(item).length), [2, 2]);
    const checked = items[0].querySelector("p > input");
    const unchecked = items[1].querySelector("p > input");
    assert.ok(checked.checked && checked.disabled);
    assert.ok(!unchecked.checked && unchecked.disabled);
    assert.equal(checked.getAttribute("aria-label"), "**Done**");
    assert.equal(unchecked.getAttribute("aria-label"), "Next");
    assert.equal(items[0].querySelector("p > strong").textContent, "Done");
});

for (const fence of ["```", "~~~"]) {
    test(`${fence} remains a separate block between prose paragraphs`, () => {
        const root = markdown(`1. Statement\n\n   Before code.\n\n   ${fence}html\n   <tag>&amp;</tag>\n   - literal item\n   ${fence}\n\n   After code.\n2. Next`);
        const item = root.querySelector("li");
        assert.deepEqual([...item.children].map(node => node.tagName), ["P", "P", "PRE", "P"]);
        assert.deepEqual(paragraphs(item), ["Statement", "Before code.", "After code."]);
        assert.equal(item.querySelector("code").className, "language-html");
        assert.equal(item.querySelector("code").textContent, "<tag>&amp;</tag>\n- literal item");
        assert.equal(item.querySelectorAll("li").length, 0);
    });

    test(`${fence} at parent indentation closes nested lists before attaching code and support`, () => {
        const root = markdown(`- Parent\n  - Child\n\n  ${fence}js\n  run();\n  ${fence}\n\n  Parent support.\n- Next`);
        const parent = root.querySelector("li");
        assert.deepEqual([...parent.children].map(node => node.tagName), ["P", "UL", "PRE", "P"]);
        assert.equal(parent.querySelector("ul > li").innerHTML, "Child");
        assert.equal(parent.querySelector("pre code").textContent, "run();");
        assert.deepEqual(paragraphs(parent), ["Parent", "Parent support."]);
    });

    test(`unclosed ${fence} cannot consume a following sibling or document paragraph`, () => {
        const root = markdown(`1. Statement\n\n   Support.\n\n   ${fence}text\n   retained\n2. Next\n\nOutside.`);
        const list = root.querySelector("ol");
        assert.equal(list.children.length, 2);
        assert.equal(list.children[0].querySelector("code").textContent, "retained");
        assert.equal(list.children[1].textContent, "Next");
        assert.equal(root.lastElementChild.textContent, "Outside.");
    });
}

test("indented code keeps literal markers, definitions, entities, and its following paragraph", () => {
    const root = markdown("- Statement\n\n  Support.\n\n      - literal item\n      [key]: /literal\n\n        &amp;\n      keep\n\n  After [key].\n\n[key]: /actual");
    const item = root.querySelector("li");
    assert.deepEqual([...item.children].map(node => node.tagName), ["P", "P", "PRE", "P"]);
    assert.equal(item.querySelector("code").textContent, "- literal item\n[key]: /literal\n\n  &amp;\nkeep");
    assert.equal(item.querySelector("p:last-child a").getAttribute("href"), "/actual");
    assert.equal(item.querySelectorAll("li").length, 0);
});

test("paragraphs after code can have further paragraphs without absorbing sibling items", () => {
    const root = markdown("- ```\n  code\n  ```\n\n  First explanation.\n\n  Second explanation.\n- Sibling");
    const item = root.querySelector("li");
    assert.deepEqual([...item.children].map(node => node.tagName), ["PRE", "P", "P"]);
    assert.deepEqual(paragraphs(item), ["First explanation.", "Second explanation."]);
    assert.equal(root.querySelector("ul").children[1].textContent, "Sibling");
});

test("reference definitions retain document scope in all list paragraphs", () => {
    const root = markdown("- [Statement][ref]\n\n  [Support][ref]\n  - [Child][ref]\n\n  [Parent again][ref]\n\n[ref]: /target \"Title\"");
    const links = [...root.querySelectorAll("a")];
    assert.deepEqual(links.map(link => link.textContent), ["Statement", "Support", "Child", "Parent again"]);
    for (const link of links) {
        assert.equal(link.getAttribute("href"), "/target");
        assert.equal(link.getAttribute("title"), "Title");
    }
});

test("footnote numbering and repeated backlinks follow source order across nested lists", () => {
    const root = markdown("- Parent [^parent]\n\n  Support [^support]\n  - Child [^child]\n\n  Again [^parent].\n- Sibling [^last]\n\n[^parent]: First\n[^support]: Second\n[^child]: Third\n[^last]: Fourth");
    assert.deepEqual([...root.querySelectorAll("sup > a[id]")].map(node => node.id), ["fnref-parent", "fnref-support", "fnref-child", "fnref-parent-2", "fnref-last"]);
    assert.deepEqual([...root.querySelectorAll("sup > a")].map(node => node.textContent), ["[1]", "[2]", "[3]", "[1]", "[4]"]);
    assert.deepEqual([...root.querySelector(".footnotes ol").children].map(node => node.id), ["fn-parent", "fn-support", "fn-child", "fn-last"]);
    assert.deepEqual([...root.querySelectorAll("#fn-parent .footnote-backref")].map(node => node.getAttribute("href")), ["#fnref-parent", "#fnref-parent-2"]);
});

test("unsafe inline markup is still sanitized in every paragraph", () => {
    const root = markdown('- Title\n\n  [unsafe](javascript:alert%281%29) <img src="x" onerror="alert(1)">\n\n  <script>alert(1)</script>');
    assert.equal(root.querySelector('a[href^="javascript:"]'), null);
    assert.equal(root.querySelector("[onerror]"), null);
    assert.equal(root.querySelector("script"), null);
    assert.equal(paragraphs(root.querySelector("li")).length, 3);
});

test("document headings, rules, and fenced blocks still end a list cleanly", () => {
    for (const [following, tag] of [["# Heading", "H1"], ["---", "HR"], ["```\noutside\n```", "PRE"]]) {
        const root = markdown(`- Statement\n\n  Support.\n\n${following}\n\n- New list`);
        assert.deepEqual([...root.children].map(node => node.tagName), ["UL", tag, "UL"]);
        assert.deepEqual(paragraphs(root.firstElementChild.children[0]), ["Statement", "Support."]);
        assert.equal(root.lastElementChild.textContent, "New list");
    }
});

test("a numbered statement owns its quotation, consequence, and following sibling", () => {
    const root = markdown("<!-- layout: numbered-list -->\n# Title\n\n1. **First**\n\n   > A quotation.\n\n   Consequence.\n\n2. Second\n\n   Support.");
    assert.deepEqual([...root.children].map(node => node.tagName), ["H1", "OL"]);
    const list = root.querySelector("ol");
    assert.equal(list.start, 1);
    assert.equal(list.children.length, 2);
    const first = list.children[0];
    assert.deepEqual([...first.children].map(node => node.tagName), ["P", "DIV", "P"]);
    assert.deepEqual(paragraphs(first), ["First", "Consequence."]);
    assert.equal(first.querySelector(".note").textContent, "A quotation.");
    assert.deepEqual(paragraphs(list.children[1]), ["Second", "Support."]);
});

test("tables with and without outer pipes stay inside a numbered statement", () => {
    for (const table of [
        "| A | B |\n| --- | ---: |\n| **one** | two |",
        "A | B\n--- | ---:\n**one** | two",
    ]) {
        const root = markdown(`4. First\n\n${table.split("\n").map(line => `   ${line}`).join("\n")}\n\n   Consequence.\n\n5. Second\n\n   Support.`);
        const list = root.querySelector("ol");
        assert.equal(list.start, 4);
        assert.equal(list.children.length, 2);
        const first = list.children[0];
        assert.deepEqual([...first.children].map(node => node.tagName), ["P", "DIV", "P"]);
        assert.deepEqual(paragraphs(first), ["First", "Consequence."]);
        assert.equal(first.querySelector("td strong").textContent, "one");
        assert.equal(first.querySelector("th:last-child").style.textAlign, "right");
        assert.equal(root.querySelectorAll("table").length, 1);
        assert.deepEqual(paragraphs(list.children[1]), ["Second", "Support."]);
    }
});

test("ATX and setext headings stay in the item and preserve globally unique heading IDs", () => {
    for (const heading of ["### Repeated", "Repeated\n--------"]) {
        const source = `# Repeated\n\n1. Statement\n\n${heading.split("\n").map(line => `   ${line}`).join("\n")}\n\n   Consequence.\n2. Next\n\n# Repeated`;
        const root = JSDOM.fragment(parseMarkdownToHTML(source, { headingIdPrefix: "slide-", headingClass: "heading" }));
        assert.deepEqual([...root.querySelectorAll("h1,h2,h3")].map(node => node.id), ["slide-repeated", "slide-repeated-1", "slide-repeated-2"]);
        for (const node of root.querySelectorAll("h1,h2,h3")) assert.equal(node.className, "heading");
        const list = root.querySelector("ol");
        assert.equal(list.children.length, 2);
        assert.deepEqual(paragraphs(list.children[0]), ["Statement", "Consequence."]);
        assert.equal(list.children[0].querySelector("h2,h3").textContent, "Repeated");
        assert.equal(list.children[1].textContent, "Next");
    }
});

test("owned block headings do not require a blank line after the list label", () => {
    const root = markdown("- Statement\n  ## Detail\n\n  Consequence.\n- Next");
    assert.equal(root.children.length, 1);
    const list = root.querySelector("ul");
    assert.equal(list.children.length, 2);
    assert.deepEqual([...list.children[0].children].map(node => node.tagName), ["P", "H2", "P"]);
    assert.deepEqual(paragraphs(list.children[0]), ["Statement", "Consequence."]);
});

test("nested supporting blocks return to their own parent without moving later children", () => {
    const root = markdown("- Parent\n  7. Child\n\n     > Child quote.\n\n     Child consequence.\n\n  > Parent quote.\n\n  Parent consequence.\n  - Later child\n- Next");
    const list = root.firstElementChild;
    const parent = list.children[0];
    assert.equal(list.children.length, 2);
    assert.deepEqual([...parent.children].map(node => node.tagName), ["P", "OL", "DIV", "P", "UL"]);
    assert.equal(parent.querySelector("ol").start, 7);
    const child = parent.querySelector("ol > li");
    assert.deepEqual(paragraphs(child), ["Child", "Child consequence."]);
    assert.equal(child.querySelector(".note").textContent, "Child quote.");
    assert.deepEqual(paragraphs(parent), ["Parent", "Parent consequence."]);
    assert.equal(children(parent, ".note")[0].textContent, "Parent quote.");
    assert.equal(children(parent, "ul")[0].textContent, "Later child");
    assert.equal(list.children[1].textContent, "Next");
});

test("references and footnotes keep document scope and source order through recursive blocks", () => {
    const root = markdown("1. First [^first]\n\n   > Quote [^quote]\n   >\n   > [Reference][target].\n\n   Consequence [^last].\n\n   | Evidence | Link |\n   | --- | --- |\n   | [^quote] | [Target][target] |\n\n2. Next\n\n[target]: /shared\n[^first]: First note\n[^quote]: Quote note\n[^last]: Last note");
    const list = root.querySelector("ol");
    assert.equal(list.children.length, 2);
    assert.deepEqual([...list.querySelectorAll("sup a")].map(node => node.textContent), ["[1]", "[2]", "[3]", "[2]"]);
    assert.deepEqual([...list.querySelectorAll('a[href="/shared"]')].map(node => node.textContent), ["Reference", "Target"]);
    assert.equal(root.querySelectorAll(".footnotes").length, 1);
    assert.equal(root.lastElementChild.className, "footnotes");
    assert.deepEqual([...root.querySelector(".footnotes ol").children].map(node => node.id), ["fn-first", "fn-quote", "fn-last"]);
    assert.equal(root.querySelectorAll("#fn-quote .footnote-backref").length, 2);
    assert.equal(list.querySelector(".footnotes"), null);
});

test("an owned block preserves following fenced code and literal definitions", () => {
    const root = markdown("1. Statement\n\n   > Quote\n\n   ```text\n   [key]: /literal\n   [^note]: literal note\n   <!-- hidden-looking literal -->\n   [TOC]\n   ```\n\n   Consequence [key].\n\n2. Next\n\n[key]: /actual");
    const list = root.querySelector("ol");
    assert.equal(list.children.length, 2);
    assert.deepEqual([...list.children[0].children].map(node => node.tagName), ["P", "DIV", "PRE", "P"]);
    assert.equal(list.querySelector("code").textContent, "[key]: /literal\n[^note]: literal note\n<!-- hidden-looking literal -->\n[TOC]");
    assert.equal(list.querySelector('a[href="/actual"]').textContent, "key");
    assert.equal(root.querySelector(".footnotes"), null);
});

test("owned raw HTML and nested details use the same sanitizer and heading state", () => {
    const root = markdown('# Repeated\n\n1. Statement\n\n   <details onclick="alert(1)">\n   <summary onmouseover="alert(1)">More</summary>\n\n   ## Repeated\n\n   [Support][ref] <img src="x" onerror="alert(1)">\n\n   </details>\n\n   Consequence.\n2. Next\n\n# Repeated\n\n[ref]: /shared');
    const item = root.querySelector("ol > li");
    assert.equal(item.querySelector("details > summary").textContent, "More");
    assert.equal(item.querySelector("details h2").id, "repeated-1");
    assert.equal(root.lastElementChild.id, "repeated-2");
    assert.equal(item.querySelector('a[href="/shared"]').textContent, "Support");
    assert.equal(root.querySelector("[onclick],[onmouseover],[onerror]"), null);
    assert.deepEqual(paragraphs(item), ["Statement", "Consequence."]);
});

test("unsafe Markdown inside owned quotes and tables cannot inject executable markup", () => {
    const root = markdown('1. Statement\n\n   > [unsafe](javascript:alert%281%29) <img src="x" onerror="alert(1)">\n\n   | Unsafe | Script |\n   | --- | --- |\n   | [link](javascript:alert%281%29) | <script>alert(1)</script> |\n\n   Consequence.\n2. Next');
    const list = root.querySelector("ol");
    assert.equal(list.children.length, 2);
    assert.equal(list.querySelectorAll(".note,table").length, 2);
    assert.equal(root.querySelector('a[href^="javascript:"],[onerror],script'), null);
    assert.deepEqual(paragraphs(list.children[0]), ["Statement", "Consequence."]);
});

test("unindented quotes and tables remain outside the preceding list", () => {
    for (const [block, selector] of [["> Outside", ".note"], ["| A | B |\n| --- | --- |\n| one | two |", "table"]]) {
        const root = markdown(`1. Statement\n\n   Support.\n\n${block}\n\n2. New list`);
        const lists = [...root.children].filter(node => node.tagName === "OL");
        assert.equal(lists.length, 2);
        assert.equal(lists[0].children.length, 1);
        assert.equal(lists[1].start, 2);
        assert.equal(lists[0].querySelector(selector), null);
        assert.ok(root.querySelector(selector));
    }
});
