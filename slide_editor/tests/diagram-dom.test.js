const { test } = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { parseMarkdownToHTML } = require("./markdown-helpers.cjs");
const diagrams = require("../diagram-dom.js");

const source = `node a "Collect" at 40,80 variant dark
  | **Research** first.
node b "Review" at 600,180 variant accent
group work "Delivery" members a,b
edge a.right@0.25 -> b.left@0.75 arrows both dashed label "Draft"`;
const fence = text => `\`\`\`diagram\n${text}\n\`\`\``;

function setup() {
    const page = new JSDOM("<!doctype html><html><head></head><body></body></html>", { pretendToBeVisual: true });
    const doc = page.window.document;
    const renderMarkdown = (markdown, prefix = "") => {
        const root = doc.createElement("div");
        root.innerHTML = parseMarkdownToHTML(markdown, { headingIdPrefix: prefix });
        return root;
    };
    return { page, doc, renderMarkdown };
}

// These explicit metrics test DOM orchestration and document cloning. They do
// not replace the real browser geometry checks in presentation.browser.test.js.
function measure(figure, state = {}) {
    state.a ||= { x: 40, y: 80, width: 260, height: 120 };
    state.b ||= { x: 600, y: 180, width: 260, height: 120 };
    state.radius ??= 10;
    state.gap ??= 24;
    const canvas = figure.querySelector(".diagram-canvas");
    Object.defineProperties(canvas, { offsetWidth: { get: () => state.hidden ? 0 : 1360 }, offsetHeight: { get: () => state.hidden ? 0 : 480 } });
    for (const box of canvas.querySelectorAll(".diagram-node")) {
        const id = box.getAttribute("data-node-id");
        Object.defineProperties(box, {
            offsetParent: { get: () => canvas },
            offsetLeft: { get: () => state[id].x }, offsetTop: { get: () => state[id].y },
            offsetWidth: { get: () => state[id].width }, offsetHeight: { get: () => state[id].height },
        });
    }
    for (const title of canvas.querySelectorAll(".diagram-group-title")) Object.defineProperty(title, "offsetHeight", { get: () => 30 });
    Object.defineProperties(canvas.querySelector(".diagram-route-metrics"), { offsetWidth: { get: () => state.radius }, offsetHeight: { get: () => state.gap } });
    return state;
}

test("replacement keeps HTML text safe, delegates body Markdown and generates connector markup", t => {
    const { page, doc, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const root = renderMarkdown(fence(source.replace('"Collect"', '"<img src=x onerror=alert(1)>"').replace('"Draft"', '"<svg/onload=alert(1)>"')));
    const prefixes = [];
    const figures = diagrams.replace(root, { prefix: 'unsafe"prefix', renderMarkdown: (text, prefix) => { prefixes.push(prefix); return renderMarkdown(text, prefix); } });
    assert.equal(figures.length, 1);
    assert.equal(root.querySelectorAll("pre > code.language-diagram").length, 0);
    assert.equal(root.querySelector(".diagram-node-title").textContent, "<img src=x onerror=alert(1)>");
    assert.equal(root.querySelector(".diagram-edge-label").textContent, "<svg/onload=alert(1)>");
    assert.equal(root.querySelectorAll("img,script,[onload],[onerror],[style]").length, 0);
    assert.equal(root.querySelector(".diagram-node-body strong").textContent, "Research");
    assert.match(prefixes[0], /^diagram-unsafe-prefix-\d+-a-$/);
    const path = root.querySelector(".diagram-edge");
    assert.equal(path.namespaceURI, "http://www.w3.org/2000/svg");
    assert.equal(path.getAttribute("d"), null, "Building never measures detached content.");
    assert.ok(path.classList.contains("diagram-edge-dashed"));
    assert.ok(path.hasAttribute("marker-start") && path.hasAttribute("marker-end"));
    assert.equal(root.querySelector("marker").getAttribute("orient"), "auto-start-reverse");
    assert.match(root.querySelector(".diagram-connections").textContent, /connects both ways to/);
    assert.match(root.querySelector("style[data-diagram-source]").textContent, /--diagram-x:40px/);
    assert.equal(root.ownerDocument, doc);
});

test("sanitizer callback keeps malicious body markup inert", t => {
    const { page, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const root = renderMarkdown(fence('node safe "Safe" at 0,0\n| **Kept** <script>alert(1)</script>\n| <svg onload="alert(1)"><path d="M 0 0"/></svg>\n| [Link](javascript:alert(1))'));
    diagrams.replace(root, { renderMarkdown });
    const body = root.querySelector(".diagram-node-body");
    assert.equal(body.querySelector("strong").textContent, "Kept");
    assert.equal(body.querySelectorAll("script,svg,path,[onload]").length, 0);
    assert.equal(body.querySelectorAll('a[href^="javascript:"]').length, 0);
});

test("malformed later blocks leave every original source block and surrounding content intact", t => {
    const { page, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const root = renderMarkdown(`# Heading\n\n${fence(source)}\n\nSupporting **text**.\n\n${fence('node broken')}`);
    const before = root.innerHTML;
    assert.throws(() => diagrams.replace(root, { renderMarkdown }), /Diagram/);
    assert.equal(root.innerHTML, before);
    assert.equal(root.querySelectorAll("pre").length, 2);
});

test("a body-rendering failure is also atomic and unrelated code blocks remain code", t => {
    const { page, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const root = renderMarkdown(`${fence(source)}\n\n${fence(source)}\n\n\`\`\`js\nnode a\n\`\`\``);
    const before = root.innerHTML;
    let calls = 0;
    assert.throws(() => diagrams.replace(root, { renderMarkdown: (...args) => { if (++calls === 2) throw new Error("Body failed"); return renderMarkdown(...args); } }), /Body failed/);
    assert.equal(root.innerHTML, before);
    diagrams.replace(root, { renderMarkdown });
    assert.equal(root.querySelectorAll(".source-diagram").length, 2);
    assert.equal(root.querySelector("pre > code.language-js").textContent, "node a");
    const valid = root.innerHTML;
    assert.deepEqual(diagrams.replace(root, { renderMarkdown }), []);
    assert.equal(root.innerHTML, valid);
});

test("no-arrow and end-arrow variants produce the intended marker attributes", t => {
    const { page, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const root = renderMarkdown(fence(`${source}\nedge a.bottom -> b.bottom arrows none\nedge a.top -> b.top arrows end`));
    diagrams.replace(root, { renderMarkdown });
    const paths = [...root.querySelectorAll(".diagram-edge")];
    assert.ok(!paths[1].hasAttribute("marker-start") && !paths[1].hasAttribute("marker-end"));
    assert.ok(!paths[2].hasAttribute("marker-start") && paths[2].hasAttribute("marker-end"));
});

test("cloned print nodes and adopted preview nodes retain identical local geometry", t => {
    const first = setup(), second = setup();
    t.after(() => { first.page.window.close(); second.page.window.close(); });
    const root = first.renderMarkdown(fence(source));
    const [figure] = diagrams.replace(root, { renderMarkdown: first.renderMarkdown });
    const clone = figure.cloneNode(true);
    first.doc.body.append(figure);
    second.doc.body.append(clone);
    measure(figure);
    measure(clone);
    assert.equal(clone.ownerDocument, second.doc);
    assert.equal(diagrams.refresh(first.doc), 1);
    assert.equal(diagrams.refresh(second.doc), 1);
    assert.equal(figure.querySelector(".diagram-edge").getAttribute("d"), clone.querySelector(".diagram-edge").getAttribute("d"));
    assert.equal(figure.querySelector("style[data-diagram-runtime]").textContent, clone.querySelector("style[data-diagram-runtime]").textContent);
    assert.equal(figure.querySelector(".diagram-connectors").getAttribute("viewBox"), "0 0 1360 480");
});

test("changed text metrics and CSS placement reroute endpoints, groups and labels", t => {
    const { page, doc, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const [figure] = diagrams.replace(renderMarkdown(fence(source)), { renderMarkdown });
    doc.body.append(figure);
    const state = measure(figure);
    assert.equal(diagrams.refresh(figure), 1);
    const path = figure.querySelector(".diagram-edge"), style = figure.querySelector("style[data-diagram-runtime]");
    const before = path.getAttribute("d"), previousStyle = style.textContent;
    state.a.height = 240;
    state.b.x = 700;
    state.b.width = 300;
    assert.equal(diagrams.refresh(figure), 1);
    assert.notEqual(path.getAttribute("d"), before);
    assert.match(path.getAttribute("d"), /^M 300 140 /);
    assert.match(path.getAttribute("d"), /L 700 270$/);
    assert.notEqual(style.textContent, previousStyle);
    assert.match(style.textContent, /--diagram-group-width:1008px/);
    assert.equal(figure.querySelectorAll("[style]").length, 0);
    state.hidden = true;
    assert.equal(diagrams.refresh(figure), 0);
    state.hidden = false;
    assert.equal(diagrams.refresh(figure), 1);
});

test("observers refresh on geometry, CSS and font changes without reacting to their own writes", async t => {
    const { page, doc, renderMarkdown } = setup();
    t.after(() => page.window.close());
    const [figure] = diagrams.replace(renderMarkdown(fence(source)), { renderMarkdown });
    doc.body.append(figure);
    const state = measure(figure);
    let id = 0, requests = 0;
    const frames = new Map(), resizes = [];
    page.window.requestAnimationFrame = callback => { requests++; frames.set(++id, callback); return id; };
    page.window.cancelAnimationFrame = key => frames.delete(key);
    page.window.ResizeObserver = class {
        constructor(callback) { this.callback = callback; this.nodes = new Set(); resizes.push(this); }
        observe(node) { this.nodes.add(node); }
        unobserve(node) { this.nodes.delete(node); }
        disconnect() { this.nodes.clear(); }
    };
    const fonts = new page.window.EventTarget();
    fonts.ready = Promise.resolve();
    Object.defineProperty(doc, "fonts", { value: fonts });
    async function flush() {
        await new Promise(resolve => setImmediate(resolve));
        let rounds = 0;
        while (frames.size) {
            assert.ok(++rounds < 6, "Generated route writes must not schedule endless frames.");
            const pending = [...frames.values()]; frames.clear();
            pending.forEach(callback => callback());
            await new Promise(resolve => setImmediate(resolve));
        }
    }
    const observer = diagrams.observe(doc);
    t.after(() => observer.disconnect());
    await flush();
    // jsdom can dispatch its initial document load after the first frame.
    const initialRequests = requests;
    assert.ok(initialRequests >= 1 && initialRequests <= 2);
    assert.equal(resizes[0].nodes.size, 5);
    const path = figure.querySelector(".diagram-edge"), first = path.getAttribute("d");
    state.a.height += 100;
    resizes[0].callback([]);
    await flush();
    assert.notEqual(path.getAttribute("d"), first);
    assert.equal(requests, initialRequests + 1);
    state.b.x += 100;
    const style = doc.createElement("style"); style.textContent = ".diagram-node { font-size: 32px; }"; doc.head.append(style);
    await flush();
    assert.equal(requests, initialRequests + 2);
    const beforeFont = path.getAttribute("d");
    state.radius = 0;
    fonts.dispatchEvent(new page.window.Event("loadingdone"));
    await flush();
    assert.equal(requests, initialRequests + 3);
    assert.notEqual(path.getAttribute("d"), beforeFont);
    assert.doesNotMatch(path.getAttribute("d"), / Q /);
    observer.disconnect();
    assert.equal(resizes[0].nodes.size, 0);
    fonts.dispatchEvent(new page.window.Event("loadingdone"));
    style.textContent = ".diagram-node { font-size: 40px; }";
    await flush();
    assert.equal(requests, initialRequests + 3);
    assert.equal(observer.refresh(), 0);
});
