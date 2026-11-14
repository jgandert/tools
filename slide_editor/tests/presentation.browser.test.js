const assert = require("node:assert/strict");
const { before, after, test } = require("node:test");
const { readFile } = require("node:fs/promises");
const { createBrowserHarness, loadTool, openPage, readZip, expect } = require("./browser-helpers.cjs");

let harness;
before(async () => { harness = await createBrowserHarness(); });
after(() => harness?.close());

const preview = page => page.frameLocator("#slide-frame");
const printing = page => page.frameLocator("#print-frame");

async function edit(page, markdown, css = "") {
    await page.locator("#markdown-source").fill(markdown);
    await page.locator("#css-source").fill(css);
}

async function rendered(page, title, css) {
    await expect(preview(page).locator(".slide:not([hidden]) > .slide-title")).toHaveText(title);
    await expect(page.locator("#preview-error")).toBeHidden();
    if (css !== undefined) await page.waitForFunction(source =>
        ["slide-frame", "print-frame"].every(id => document.getElementById(id).contentDocument.getElementById("slide-custom").textContent === source), css);
}

async function loadExamples(page) {
    const [markdown, css] = await Promise.all(["slides.md", "slides.css"].map(name =>
        readFile(require.resolve("../examples/" + name), "utf8")));
    await edit(page, markdown, css);
    await rendered(page, "Ideas, made visible.", css);
}

async function showExample(page, title) {
    await page.locator("#overview-button").click();
    await page.locator("#overview-list button").filter({ hasText: title }).click();
    await rendered(page, title);
}

test("pie hues follow category count and custom colors match slices, dots and labels", { timeout: 30000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    for (const count of [2, 3, 4, 7]) {
        const markdown = `<!-- layout: metric-pie -->\n# Palette ${count}\n\n## Total\nDescription.\n\n| Category | Value | Detail |\n| --- | --- | --- |\n` + Array.from({ length: count }, (_, i) => `| Category ${i + 1} | 1 | Supporting detail |`).join("\n");
        await edit(page, markdown, ":root { --accent: oklch(0.55 0.09 200); }");
        await rendered(page, `Palette ${count}`);
        const read = () => page.evaluate(() => ["slide-frame", "print-frame"].map(id => {
            const doc = document.getElementById(id).contentDocument;
            const style = element => doc.defaultView.getComputedStyle(element);
            return [...doc.querySelectorAll(".pie-legend-item")].map((item, index) => {
                const label = item.querySelector(".pie-legend-label"), detail = item.querySelector(".pie-legend-detail");
                return {
                    slice: style(doc.querySelectorAll(".pie-slice")[index]).fill,
                    dot: style(item.querySelector(".pie-legend-dot")).backgroundColor,
                    label: style(label).color,
                    background: style(item).backgroundColor,
                    descriptionOffset: Math.abs(label.getBoundingClientRect().left - detail.getBoundingClientRect().left),
                };
            });
        }));
        const states = await read();
        assert.deepEqual(states[0], states[1], "preview and print share the palette and layout");
        states[0].forEach((state, index) => {
            assert.equal(state.slice, state.dot);
            assert.equal(state.slice, state.label);
            const components = state.slice.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/).slice(1).map(Number);
            assert.ok(Math.abs(components[0] - .55) < .0001);
            assert.ok(Math.abs(components[1] - .09) < .0001);
            assert.ok(Math.abs(components[2] - (200 + index * 360 / count) % 360) < .01);
            assert.equal(state.background, "rgba(0, 0, 0, 0)");
            assert.ok(state.descriptionOffset < 1, "descriptions align with category names");
        });
        const custom = ":root { --accent: oklch(0.55 0.09 200); --series-1: #b03040; }";
        await page.locator("#css-source").fill(custom);
        await rendered(page, `Palette ${count}`, custom);
        for (const state of await read()) {
            assert.equal(state[0].slice, "rgb(176, 48, 64)");
            assert.equal(state[0].dot, state[0].slice);
            assert.equal(state[0].label, state[0].slice);
            if (count > 1) assert.equal(state[1].slice, states[0][1].slice, "other categories retain automatic colors");
        }
    }
    assert.deepEqual(pageErrors, []);
});

test("example components keep connected timeline markers, uniform outlines and inline alignment", { timeout: 30000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    await loadExamples(page);
    for (const title of ["Principles in a grid", "Events, in authored order", "Small reusable components"]) {
        await showExample(page, title);
        const states = await page.evaluate(title => ["slide-frame", "print-frame"].map(id => {
            const doc = document.getElementById(id).contentDocument;
            const slide = [...doc.querySelectorAll(".slide")].find(slide => slide.querySelector(".slide-title").textContent === title);
            const style = (element, pseudo) => doc.defaultView.getComputedStyle(element, pseudo);
            const top = slide.getBoundingClientRect().top;
            const localY = value => Math.round((value - top) * 1000) / 1000;
            return {
                borders: [...slide.querySelectorAll(".content-card")].map(card => {
                    const value = style(card);
                    return [value.borderTopWidth, value.borderRightWidth, value.borderBottomWidth, value.borderLeftWidth];
                }),
                events: [...slide.querySelectorAll(".timeline-event")].map(event => {
                    const marker = event.querySelector(".timeline-marker").getBoundingClientRect();
                    const bounds = event.getBoundingClientRect(), line = style(event, "::before");
                    return {
                        marker: localY(marker.top + marker.height / 2),
                        lineStart: localY(bounds.top + parseFloat(line.top)),
                        lineEnd: localY(bounds.bottom - parseFloat(line.bottom)),
                        line: line.content !== "none",
                    };
                }),
                inline: [...slide.querySelectorAll(".generic-content > p:first-child > :is(.component-badge,.component-label,.component-circle)")].map(component => {
                    const range = doc.createRange();
                    range.selectNodeContents(component.lastChild);
                    const text = range.getBoundingClientRect();
                    return { center: localY(text.top + text.height / 2), size: style(component).fontSize };
                }),
            };
        }), title);
        assert.deepEqual(states[0], states[1], title + " matches in preview and print");
        const state = states[0];
        for (const borders of state.borders) assert.equal(new Set(borders).size, 1, "rounded corners have a uniform outline");
        if (title === "Events, in authored order") {
            assert.equal(state.events.length, 3);
            state.events.forEach((event, index) => {
                assert.equal(event.line, index < state.events.length - 1);
                if (!event.line) return;
                assert.ok(Math.abs(event.lineStart - event.marker) < .1, "the rule starts at its marker");
                assert.ok(Math.abs(event.lineEnd - state.events[index + 1].marker) < .1, "the rule reaches the next marker");
            });
        }
        if (title === "Small reusable components") {
            assert.equal(state.inline.length, 4);
            assert.equal(new Set(state.inline.map(item => item.size)).size, 1, "inline labels share their text scale");
            assert.ok(Math.max(...state.inline.map(item => item.center)) - Math.min(...state.inline.map(item => item.center)) < 1, "inline text shares a vertical center");
        }
    }
    assert.deepEqual(pageErrors, []);
});

test("example forward connectors are straight and labels clear the shared branch", { timeout: 30000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    await loadExamples(page);
    for (const title of ["Groups and shared routes", "An explicit review loop"]) {
        await showExample(page, title);
        const states = await page.evaluate(title => ["slide-frame", "print-frame"].map(id => {
            const doc = document.getElementById(id).contentDocument;
            const slide = [...doc.querySelectorAll(".slide")].find(slide => slide.querySelector(".slide-title").textContent === title);
            const figure = slide.querySelector(".source-diagram"), bounds = figure.querySelector(".diagram-canvas").getBoundingClientRect();
            const drawing = [...figure.querySelectorAll(".diagram-node,.diagram-group,.diagram-edge,.diagram-edge-label")].map(element => element.getBoundingClientRect());
            const figureBounds = figure.getBoundingClientRect();
            const edge = figure.querySelector(".diagram-edge");
            const length = edge.getTotalLength(), start = edge.getPointAtLength(0), end = edge.getPointAtLength(length);
            const label = figure.querySelector(".diagram-edge-label").getBoundingClientRect();
            const returning = figure.querySelectorAll(".diagram-edge")[1];
            const loopEnd = returning.getPointAtLength(returning.getTotalLength());
            const source = figure.querySelector(".diagram-node");
            return {
                length, start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y },
                labelRight: label.right - bounds.left,
                centerError: (Math.min(...drawing.map(box => box.left)) + Math.max(...drawing.map(box => box.right)) - figureBounds.left - figureBounds.right) / 2,
                loopEnd: { x: loopEnd.x, y: loopEnd.y },
                sourceBottom: { x: source.offsetLeft + source.offsetWidth / 2, y: source.offsetTop + source.offsetHeight },
            };
        }), title);
        assert.deepEqual(states[0], states[1], title + " routes match in preview and print");
        const state = states[0];
        assert.ok(Math.abs(state.centerError) < 1, "the visible diagram is horizontally centered beneath the title");
        assert.equal(state.start.y, state.end.y, "the forward ports align horizontally");
        assert.ok(Math.abs(state.length - (state.end.x - state.start.x)) < .1, "the forward route has no detour");
        if (title === "Groups and shared routes") assert.ok(state.labelRight < 460, "Shape's label stays clear of the authored bundle junction");
        else assert.deepEqual(state.loopEnd, state.sourceBottom, "the return loop reaches Draft's bottom port");
    }
    assert.deepEqual(pageErrors, []);
});

async function roadmapState(page, frameId) {
    return page.evaluate(frameId => {
        const doc = document.getElementById(frameId).contentDocument;
        const grid = doc.querySelector(".roadmap-blocks");
        const phases = [...grid.querySelectorAll(".roadmap-phase")];
        const boxes = phases.map(phase => ({ x: phase.offsetLeft, y: phase.offsetTop, width: phase.offsetWidth, height: phase.offsetHeight }));
        return {
            boxes,
            outlines: phases.map(phase => {
                const style = doc.defaultView.getComputedStyle(phase);
                return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderTopColor, style.borderBottomColor];
            }),
            markers: grid.querySelectorAll(".component-dot").length,
            edges: [...grid.querySelectorAll(".roadmap-connectors .diagram-edge")].map(path => {
                const length = path.getTotalLength(), start = path.getPointAtLength(0), end = path.getPointAtLength(length);
                let crossesBox = false;
                for (let at = 1; at < length - 1; at += 2) {
                    const point = path.getPointAtLength(at);
                    if (boxes.some(box => point.x > box.x + .5 && point.x < box.x + box.width - .5 && point.y > box.y + .5 && point.y < box.y + box.height - .5)) crossesBox = true;
                }
                return {
                    start: { x: start.x, y: start.y }, end: { x: end.x, y: end.y }, length,
                    arrow: path.hasAttribute("marker-end"), crossesBox,
                };
            }),
        };
    }, frameId);
}

function roadmapConnects(state) {
    if (state.edges.length !== state.boxes.length - 1) return false;
    return state.edges.every((edge, index) => {
        const from = state.boxes[index], to = state.boxes[index + 1];
        const horizontal = from.y === to.y;
        const start = horizontal ? { x: from.x + from.width, y: from.y + from.height / 2 } : { x: from.x + from.width / 2, y: from.y + from.height };
        const end = horizontal ? { x: to.x, y: to.y + to.height / 2 } : { x: to.x + to.width / 2, y: to.y };
        return edge.arrow && !edge.crossesBox && edge.length > 0 && ["x", "y"].every(axis => Math.abs(edge.start[axis] - start[axis]) < .1 && Math.abs(edge.end[axis] - end[axis]) < .1);
    });
}

test("roadmap arrows connect authored phases across rows, columns, typography and fullscreen", { timeout: 30000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness, { viewport: { width: 1920, height: 1080 } });
    await loadTool(page, harness);
    await loadExamples(page);
    await showExample(page, "A phased roadmap");
    const connected = async () => {
        for (const frameId of ["slide-frame", "print-frame"]) await expect.poll(async () => roadmapConnects(await roadmapState(page, frameId))).toBe(true);
        const screen = await roadmapState(page, "slide-frame"), print = await roadmapState(page, "print-frame");
        assert.deepEqual(screen, print, "roadmap geometry matches in preview and print");
        assert.equal(screen.markers, 0);
        for (const outline of screen.outlines) {
            assert.equal(new Set(outline.slice(0, 4)).size, 1, "each phase has a uniform outline");
            assert.equal(outline[4], outline[5], "the top edge has no separate accent treatment");
        }
        return screen;
    };
    const initial = await connected();
    assert.equal(initial.edges.length, 5);
    await page.locator("#present-button").click();
    await page.waitForFunction(() => document.fullscreenElement);
    assert.deepEqual(await connected(), initial, "fullscreen scaling preserves local connection geometry");
    await page.evaluate(() => document.exitFullscreen());
    const exampleCss = await page.locator("#css-source").inputValue();
    const largerCss = exampleCss + ".roadmap-phase { padding: 28px; font-size: 31px; }";
    await page.locator("#css-source").fill(largerCss);
    await rendered(page, "A phased roadmap", largerCss);
    assert.notDeepEqual((await connected()).boxes, initial.boxes, "connections follow text and padding changes");
    const css = ":root { --font-body: 23px; --font-h3: 25px; --font-small: 18px; --component-padding: 16px; --component-gap: 28px; }";
    for (const [columns, count] of [[3, 5], [2, 3], [1, 3], [4, 1]]) {
        const body = Array.from({ length: count }, (_, index) => `### Phase ${index + 1}\n\nDescription ${index + 1}.`).join("\n\n");
        await edit(page, `<!-- layout: roadmap | columns: ${columns} -->\n# Flow\n\n${body}`, css);
        await rendered(page, "Flow", css);
        await expect.poll(async () => {
            const { boxes } = await roadmapState(page, "slide-frame");
            return { count: boxes.length, columns: boxes.filter(box => box.y === boxes[0].y).length };
        }).toEqual({ count, columns: Math.min(columns, count) });
        const state = await connected();
        assert.equal(state.boxes.length, count);
        assert.equal(state.edges.length, count - 1);
        if (columns === 1) for (const edge of state.edges) assert.equal(edge.start.x, edge.end.x, "a single column connects straight down");
    }
    assert.deepEqual(pageErrors, []);
});

test("starter has two branded slides, exports its logo and preserves saved drafts", { timeout: 20000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    await rendered(page, "Make room for your ideas.");
    await expect(printing(page).locator(".slide-title")).toHaveText(["Make room for your ideas.", "Make it your own."]);
    await expect(preview(page).locator(".slide")).toHaveCount(2);
    await expect(page.locator("#markdown-source")).toHaveValue(/Make room for your ideas\./);
    await expect(page.locator("#download-zip")).toBeEnabled();
    await expect(page.locator("#content")).toHaveAttribute("aria-busy", "false");
    await expect.poll(() => page.evaluate(() => ["slide-frame", "print-frame"].every(id =>
        [...document.getElementById(id).contentDocument.querySelectorAll(".brand")].filter(img => img.complete && img.naturalWidth > 0).length === 2))).toBe(true);
    const download = page.waitForEvent("download");
    await page.locator("#download-zip").click();
    const files = readZip(await readFile(await (await download).path()));
    assert.ok(files["images/logo.svg"], "the starter logo travels with the presentation");
    assert.match(Buffer.from(files["slides.css"].content, "base64").toString(), /--accent:/);
    await edit(page, "# My saved presentation\n\nKeep this work.", ":root { --accent: #b03040; }");
    await rendered(page, "My saved presentation");
    await expect(page.locator("#save-state")).toHaveText("Draft saved in this browser.");
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
    await rendered(page, "My saved presentation", ":root { --accent: #b03040; }");
    await expect(preview(page).locator(".slide")).toHaveCount(1);
    assert.deepEqual(pageErrors, []);
});

test("invalid live edits preserve both source files, the last valid deck and recovery/export controls", { timeout: 30000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    const valid = "# Stable\n\nKept DG-134.\n\n---\n\n# Second\n\nSecond body.";
    const css = ":root { --accent: #124578; }";
    await edit(page, valid, css);
    await rendered(page, "Stable", css);
    await expect(printing(page).locator(".slide")).toHaveCount(2);
    const previous = await page.evaluate(() => ["slide-frame", "print-frame"].map(id => document.getElementById(id).contentDocument.getElementById("deck").innerHTML));
    const invalid = [
        ["<!-- layout: cards | columns: 0 -->\n# Bad option\n\nSource remains.", /columns/],
        ["<!-- text-protection: {\"patterns\":[\"SKU-**\"]} -->\n# Bad protection", /Text protection/],
        ["# Bad diagram\n\n```diagram\nnode a \"A\" at 0,0\nedge a.right -> missing.left\n```", /unknown node/],
        ["# First\n\n---\n\nThis slide has no heading.", /needs a title/],
    ];
    for (const [markdown, error] of invalid) {
        await edit(page, markdown, css);
        await expect(page.locator("#preview-error")).toContainText(error);
        await expect(page.locator("#preview-error")).toContainText("The last valid preview is kept");
        assert.equal(await page.locator("#markdown-source").inputValue(), markdown);
        assert.equal(await page.locator("#css-source").inputValue(), css);
        assert.deepEqual(await page.evaluate(() => ["slide-frame", "print-frame"].map(id => document.getElementById(id).contentDocument.getElementById("deck").innerHTML)), previous);
        await expect(page.locator("#download-zip")).toBeEnabled();
        await expect(page.locator("#open-zip")).toBeEnabled();
    }
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#download-zip").click()]);
    assert.equal(await download.failure(), null);
    const files = readZip(await readFile(await download.path()));
    assert.equal(Buffer.from(files["slides.md"].content, "base64").toString(), invalid.at(-1)[0]);
    assert.equal(Buffer.from(files["slides.css"].content, "base64").toString(), css);
    await edit(page, "# Recovered\n\nAll edits remain possible.", css);
    await rendered(page, "Recovered", css);
    await expect(printing(page).locator(".slide")).toHaveCount(1);
    assert.deepEqual(pageErrors, []);
});

test("protected tokens remain on one line while ordinary prose wraps and copying preserves characters", { timeout: 20000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    const body = "Ordinary words wrap naturally around DG-134 and Product Family while SKU-7 stays together. More ordinary prose creates several separate lines around DG-135.";
    const markdown = '<!-- text-protection: {"words":["Product Family"],"patterns":["SKU-#"]} -->\n# Protection\n\n' + body;
    const css = ".generic-content { width: 310px; } .generic-content p { font-size: 28px; line-height: 1.2; overflow-wrap: anywhere; }";
    await edit(page, markdown, css);
    await rendered(page, "Protection", css);
    const result = await preview(page).locator(".generic-content > p").evaluate(element => {
        const doc = element.ownerDocument;
        const lineTops = node => {
            const range = doc.createRange();
            range.selectNodeContents(node);
            return [...new Set([...range.getClientRects()].filter(rect => rect.width && rect.height).map(rect => Math.round(rect.top * 10) / 10))];
        };
        const range = doc.createRange();
        range.selectNodeContents(element);
        const selection = doc.defaultView.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return {
            selected: selection.toString(),
            text: element.textContent,
            lines: lineTops(element).length,
            tokens: [...element.querySelectorAll(".protected-token")].map(token => ({
                text: token.textContent, lines: lineTops(token).length,
                whiteSpace: doc.defaultView.getComputedStyle(token).whiteSpace,
            })),
        };
    });
    assert.equal(result.text, body);
    assert.equal(result.selected, body);
    assert.ok(result.lines > 3, "ordinary words wrap across several rendered lines");
    assert.deepEqual(result.tokens.map(token => token.text), ["DG-134", "Product Family", "SKU-7", "DG-135"]);
    for (const token of result.tokens) {
        assert.equal(token.lines, 1, token.text);
        assert.equal(token.whiteSpace, "nowrap");
    }
    assert.doesNotMatch(result.text, /[\u00a0\u200b\u2060]/);
    await page.evaluate(() => { one.copy = async text => { window.copiedMarkdown = text; }; });
    await page.locator("#copy-markdown").click();
    assert.equal(await page.evaluate(() => window.copiedMarkdown), markdown);
    assert.equal(await page.locator("#markdown-source").inputValue(), markdown);
    assert.equal(await printing(page).locator(".generic-content > p").textContent(), body);
    assert.deepEqual(pageErrors, []);
});

const sharedBrand = `:root {
    --display: Georgia, serif;
    --body: "Courier New", monospace;
    --paper: #f7f1e5;
    --ink: #12283d;
    --accent: #b52244;
    --surface: #ddebe1;
    --rule: #88a29c;
    --font-title: 60px;
    --font-title-cover: 60px;
    --font-body: 25px;
    --font-small: 21px;
    --font-h3: 29px;
    --component-gap: 18px;
    --component-padding: 14px;
    --component-radius: 9px;
    --layout-content-gap: 22px;
    --slide-padding-inline: 72px;
    --connector-color: #b52244;
    --connector-width: 4px;
}`;
const table = "| Name | Value |\n| --- | ---: |\n| First | 20 |\n| Second | 10 |";
const blocks = "### First\n\nBody DG-134.\n\n### Second\n\nMore content.";
const layoutCases = [
    ["generic", ".generic-content", "> [!CALLOUT] Shared panel\n> Rich **body**.\n\n[3](#badge) [Cycle](#circle) [Check](#icon-check)"],
    ["cover", ".cover-columns", "Subtitle.\n\n" + blocks],
    ["caveat", ".caveat-panel", "A caveat.\n\n" + blocks],
    ["metric", ".comparison-chart", "## 20\n\nBody.\n\n" + table],
    ["metric-pie", ".pie-chart-figure", "## 30\n\nBody.\n\n" + table],
    ["quality", ".quality-table", "Subtitle.\n\n" + table],
    ["result", ".result-summary", "Subtitle.\n\n## 2×\n\n" + table + "\n\n" + blocks],
    ["columns", ".columns-blocks", blocks],
    ["cards", ".cards-blocks", blocks, "numbered: true"],
    ["numbered-list", ".numbered-statements", "1. **First.**\n\n   Support one.\n\n2. **Second.**\n\n   Support two."],
    ["timeline", ".timeline-blocks", "### [Q1](#date) First\n\nStart.\n\n### [Q2](#date) Second\n\nFinish."],
    ["roadmap", ".roadmap-blocks", blocks],
    ["tree", ".tree-root", "- Parent\n  - Child\n    - Leaf\n- Other", "icons: folders"],
    ["faq", ".faq-blocks", blocks, "bubbles: true"],
    ["generic", ".source-diagram", '```diagram\nnode a "First" at 30,40 width 260\n  | Body DG-134.\nnode b "Second" at 650,40 width 260\nedge a.right -> b.left label "Review"\n```'],
];

async function slideAppearance(page, frameId, index, selector) {
    return page.evaluate(({ frameId, index, selector }) => {
        const doc = document.getElementById(frameId).contentDocument;
        const root = doc.querySelectorAll(".slide")[index];
        const computed = element => doc.defaultView.getComputedStyle(element);
        const style = computed(root), heading = computed(root.querySelector(".slide-title"));
        const swatch = doc.createElement("canvas");
        swatch.width = swatch.height = 1;
        const context = swatch.getContext("2d");
        const renderedColor = shape => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = computed(shape).fill;
            context.fillRect(0, 0, 1, 1);
            return [...context.getImageData(0, 0, 1, 1).data];
        };
        return {
            present: Boolean(root.querySelector(selector)),
            width: root.offsetWidth, height: root.offsetHeight,
            background: style.backgroundColor, color: style.color, padding: style.paddingLeft,
            bodyFont: style.fontFamily, headingFont: heading.fontFamily, headingSize: heading.fontSize,
            panels: [...root.querySelectorAll(".content-panel")].map(panel => {
                const value = computed(panel);
                return { padding: value.paddingTop, radius: value.borderTopLeftRadius, font: value.fontFamily };
            }),
            grids: [...root.querySelectorAll(".cards-blocks,.columns-blocks,.roadmap-blocks,.faq-blocks")].map(grid => computed(grid).gap),
            svgColors: [...root.querySelectorAll(".chart-row.focal .chart-bar,.pie-slice.series-1")].map(renderedColor),
        };
    }, { frameId, index, selector });
}

test("every layout shares the deck brand and matching preview/print appearance", { timeout: 45000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    const markdown = layoutCases.map(([layout, , body, options], i) => `<!-- layout: ${layout}${options ? " | " + options : ""} -->\n# Layout ${i + 1}\n\n${body}`).join("\n\n---\n\n");
    await edit(page, markdown, sharedBrand);
    await rendered(page, "Layout 1", sharedBrand);
    await expect(printing(page).locator(".slide")).toHaveCount(layoutCases.length);
    const initialPadding = [];
    for (let index = 0; index < layoutCases.length; index++) {
        if (index) {
            await page.locator("#next").click();
            await rendered(page, "Layout " + (index + 1));
        }
        const screen = await slideAppearance(page, "slide-frame", index, layoutCases[index][1]);
        const print = await slideAppearance(page, "print-frame", index, layoutCases[index][1]);
        initialPadding.push(screen.panels.map(panel => parseFloat(panel.padding)));
        assert.deepEqual(screen, print, `${layoutCases[index][0]} matches in both documents`);
        assert.equal(screen.present, true);
        assert.deepEqual([screen.width, screen.height], [1600, 900]);
        assert.equal(screen.background, "rgb(247, 241, 229)");
        assert.equal(screen.color, "rgb(18, 40, 61)");
        assert.equal(screen.padding, "72px");
        assert.match(screen.bodyFont, /Courier New/);
        assert.match(screen.headingFont, /Georgia/);
        assert.equal(screen.headingSize, layoutCases[index][0] === "quality" ? "55.8px" : "60px");
        for (const panel of screen.panels) {
            assert.equal(panel.radius, "9px");
            assert.match(panel.font, /Courier New/);
        }
        for (const gap of screen.grids) assert.equal(gap, layoutCases[index][0] === "roadmap" ? "36px" : "18px");
        for (const fill of screen.svgColors) assert.deepEqual(fill, [181, 34, 68, 255]);
    }
    const largerCss = sharedBrand + "\n:root { --component-padding: 20px; }";
    await page.locator("#css-source").fill(largerCss);
    await rendered(page, "Layout " + layoutCases.length, largerCss);
    const largerPadding = await page.evaluate(() => ["slide-frame", "print-frame"].map(id => {
        const doc = document.getElementById(id).contentDocument;
        return [...doc.querySelectorAll(".slide")].map(slide =>
            [...slide.querySelectorAll(".content-panel")].map(panel => parseFloat(doc.defaultView.getComputedStyle(panel).paddingTop)));
    }));
    for (const padding of largerPadding) {
        assert.deepEqual(padding, initialPadding.map(panels => panels.map(value => value + 6)), "every panel responds to the shared spacing token");
    }
    await page.locator("#css-source").fill(sharedBrand);
    await rendered(page, "Layout " + layoutCases.length, sharedBrand);
    await page.evaluate(() => {
        const frame = document.getElementById("print-frame");
        frame.contentWindow.print = () => { window.printedSlideCount = frame.contentDocument.querySelectorAll(".slide").length; };
    });
    await page.locator("#print-button").click();
    await page.waitForFunction(count => window.printedSlideCount === count, layoutCases.length);
    assert.equal(await page.locator("#markdown-source").inputValue(), markdown);
    assert.equal(await page.locator("#css-source").inputValue(), sharedBrand);
    assert.deepEqual(pageErrors, []);
});

test("authored design overrides retain protected slide dimensions and print pagination", { timeout: 20000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    const markdown = "# First canvas\n\nFirst body.\n\n---\n\n# Second canvas\n\nSecond body.";
    const css = sharedBrand + `
html, body, #deck { width: 600px !important; margin: 99px !important; }
.slide { width: 600px !important; min-width: 0 !important; max-width: 600px !important;
    height: 400px !important; position: static !important; margin: 99px !important;
    transform: scale(.4) !important; zoom: .5 !important; }
`;
    await edit(page, markdown, css);
    await rendered(page, "First canvas", css);
    const read = () => page.evaluate(() => ["slide-frame", "print-frame"].map(id => {
        const doc = document.getElementById(id).contentDocument;
        return [...doc.querySelectorAll(".slide")].map(slide => {
            const style = doc.defaultView.getComputedStyle(slide);
            return {
                width: style.width, height: style.height, margin: style.margin,
                transform: style.transform, zoom: style.zoom, padding: style.paddingLeft,
                offsetTop: slide.offsetTop, display: style.display, breakAfter: style.breakAfter,
            };
        });
    }));
    const [screen, printed] = await read();
    for (const state of [...screen, ...printed]) {
        assert.equal(state.width, "1600px");
        assert.equal(state.height, "900px");
        assert.equal(state.margin, "0px");
        assert.equal(state.transform, "none");
        assert.equal(state.zoom, "1");
        assert.equal(state.padding, "72px");
    }
    assert.deepEqual(screen.map(item => item.display), ["block", "none"]);
    assert.deepEqual(printed.map(item => item.display), ["block", "block"]);
    assert.deepEqual(printed.map(item => item.offsetTop), [0, 900]);
    assert.equal(printed[0].breakAfter, "page");
    assert.equal(printed[1].breakAfter, "auto");
    await page.emulateMedia({ media: "print" });
    const [, mediaPrint] = await read();
    assert.deepEqual(mediaPrint, printed);
    assert.deepEqual(pageErrors, []);
});

function diagramMarkdown(body = "A short description.") {
    return `# Connected nodes

\`\`\`diagram
title "Delivery"
canvas 1300 600
node a "Start DG-134" at 80,70 width 250 variant light
  | ${body}
node b "Review" at 700,70 width 260 variant dark
  | Ready for review.
node c "Release" at 700,380 width 260 variant accent
  | Approved.
group delivery "Delivery team" members a,b padding 16 variant optional
bundle shared x=550
edge a.right -> b.left via shared arrows both dashed label "Review"
edge a.bottom@.25 -> c.left via shared label "Send"
edge b.bottom -> b.right bends 680,320;1020,320;1020,160 label "Retry"
\`\`\``;
}

async function diagramState(page, frameId) {
    return page.evaluate(frameId => {
        const doc = document.getElementById(frameId).contentDocument;
        const figure = doc.querySelector(".source-diagram"), canvas = figure?.querySelector(".diagram-canvas");
        if (!canvas) return null;
        const rect = element => ({ x: element.offsetLeft, y: element.offsetTop, width: element.offsetWidth, height: element.offsetHeight });
        const point = value => ({ x: value.x, y: value.y });
        return {
            width: canvas.offsetWidth, height: canvas.offsetHeight,
            nodes: Object.fromEntries([...canvas.querySelectorAll(".diagram-node")].map(node => [node.dataset.nodeId, rect(node)])),
            group: rect(canvas.querySelector(".diagram-group")),
            edges: [...canvas.querySelectorAll(".diagram-edge")].map(edge => {
                const path = edge.getAttribute("d");
                const length = path ? edge.getTotalLength() : 0;
                const style = doc.defaultView.getComputedStyle(edge);
                return {
                    path, start: length ? point(edge.getPointAtLength(0)) : null, end: length ? point(edge.getPointAtLength(length)) : null, length,
                    arrows: [edge.hasAttribute("marker-start"), edge.hasAttribute("marker-end")],
                    stroke: style.stroke, strokeWidth: style.strokeWidth, dashed: style.strokeDasharray !== "none",
                };
            }),
            labels: [...canvas.querySelectorAll(".diagram-edge-label")].map(label => ({ text: label.textContent, ...rect(label) })),
        };
    }, frameId);
}

function endpointsMatch(state) {
    if (!state || state.edges.length !== 3 || state.edges.some(edge => !edge.path || edge.length <= 0)) return false;
    const { a, b, c } = state.nodes;
    const points = [
        [{ x: a.x + a.width, y: a.y + a.height / 2 }, { x: b.x, y: b.y + b.height / 2 }],
        [{ x: a.x + a.width * .25, y: a.y + a.height }, { x: c.x, y: c.y + c.height / 2 }],
        [{ x: b.x + b.width / 2, y: b.y + b.height }, { x: b.x + b.width, y: b.y + b.height / 2 }],
    ];
    return state.edges.every((edge, index) => [edge.start, edge.end].every((point, end) =>
        Math.abs(point.x - points[index][end].x) < .1 && Math.abs(point.y - points[index][end].y) < .1));
}

async function routedInBothDocuments(page) {
    for (const id of ["slide-frame", "print-frame"]) await expect.poll(async () => endpointsMatch(await diagramState(page, id))).toBe(true);
    const [screen, print] = await Promise.all([diagramState(page, "slide-frame"), diagramState(page, "print-frame")]);
    assert.deepEqual(screen, print, "rendered diagrams use the same geometry in preview and print");
    return screen;
}

test("connector geometry follows source height, font metrics and CSS movement in preview and print", { timeout: 30000 }, async t => {
    const { page, pageErrors } = await openPage(t, harness);
    await loadTool(page, harness);
    const css = ":root { --body: Arial, sans-serif; --font-small: 20px; --font-h3: 24px; --component-padding: 16px; --connector-color: #b52244; --connector-width: 4px; }";
    await edit(page, diagramMarkdown(), css);
    await rendered(page, "Connected nodes", css);
    const first = await routedInBothDocuments(page);
    assert.deepEqual([first.width, first.height], [1300, 600]);
    assert.deepEqual(first.edges.map(edge => edge.arrows), [[true, true], [false, true], [false, true]]);
    assert.deepEqual(first.edges.map(edge => edge.dashed), [true, false, false]);
    assert.deepEqual(first.labels.map(label => label.text), ["Review", "Send", "Retry"]);
    for (const edge of first.edges) {
        assert.equal(edge.stroke, "rgb(181, 34, 68)");
        assert.equal(edge.strokeWidth, "4px");
        assert.doesNotMatch(edge.path, /NaN|Infinity/);
    }
    assert.ok(first.group.x < first.nodes.a.x && first.group.y < first.nodes.a.y);
    assert.ok(first.group.x + first.group.width > first.nodes.b.x + first.nodes.b.width);

    const longBody = "Added description wraps onto several lines so a source edit changes the node height while the edge stays attached.";
    await edit(page, diagramMarkdown(longBody), css);
    await expect(preview(page).locator('[data-node-id="a"] .diagram-node-body')).toHaveText(longBody);
    const taller = await routedInBothDocuments(page);
    assert.ok(taller.nodes.a.height > first.nodes.a.height);
    assert.notEqual(taller.edges[0].path, first.edges[0].path);

    const changedFont = css + '\n:root { --body: "Courier New", monospace; --font-small: 28px; }';
    await page.locator("#css-source").fill(changedFont);
    await expect.poll(async () => (await diagramState(page, "slide-frame"))?.nodes.a.height).toBeGreaterThan(taller.nodes.a.height);
    const reflowed = await routedInBothDocuments(page);
    assert.notEqual(reflowed.edges[0].path, taller.edges[0].path);

    const movedCss = changedFont + '\n.diagram-node[data-node-id="b"] { left: 820px; top: 180px; }';
    await page.locator("#css-source").fill(movedCss);
    await expect.poll(async () => (await diagramState(page, "slide-frame"))?.nodes.b.x).toBe(820);
    const moved = await routedInBothDocuments(page);
    assert.equal(moved.nodes.b.y, 180);
    assert.notEqual(moved.edges[0].path, reflowed.edges[0].path);
    assert.ok(moved.group.width > reflowed.group.width);

    await page.setViewportSize({ width: 1000, height: 800 });
    const resized = await routedInBothDocuments(page);
    assert.deepEqual(resized, moved, "editor viewport scaling does not change slide-local attachment points");
    assert.equal(await page.locator("#markdown-source").inputValue(), diagramMarkdown(longBody));
    assert.equal(await page.locator("#css-source").inputValue(), movedCss);
    assert.deepEqual(pageErrors, []);
});
