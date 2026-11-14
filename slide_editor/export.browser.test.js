/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
const { after, before, test } = require("node:test");
const { readFile } = require("node:fs/promises");
const { createBrowserHarness, loadTool, expectedScripts, createZip, readZip, expect } = require("./tests/browser-helpers.cjs");
const importedMarkdown = "# Imported deck\n\nOriginal source.\n\n---\n\n# Second slide\n\nKeep every asset.\n";
const importedCss = ".slide { color: #123456; }\n";
const binary = Buffer.from([0, 1, 127, 128, 254, 255]);
const assetName = "assets/read me (1),\u65e5\u672c\u8a9e.bin";
let browser;
let harness;

before(async () => {
    harness = await createBrowserHarness();
    browser = harness.browser;
});

after(() => harness?.close());

function fixtureZip(extra = []) {
    const files = [
        ["slides.md", importedMarkdown],
        ["slides.css", importedCss],
        [assetName, binary],
        ...extra,
    ];
    return createZip(files);
}

async function importDeck(page, bytes, name = "Original Deck.zip") {
    await page.locator("#zip-input").setInputFiles({
        name,
        mimeType: "application/zip",
        buffer: bytes,
    });
    await page.waitForFunction(() => document.getElementById("zip-input").value === "" && !document.getElementById("download-zip").disabled);
    expect(await page.locator("#markdown-source").inputValue()).toBe(importedMarkdown);
    expect(await page.locator("#css-source").inputValue()).toBe(importedCss);
}

const exportCases = ["file", "http"].flatMap(protocol => [false, true].map(unavailable => [protocol, unavailable]));

for (const [protocol, unavailable] of exportCases) test(`Slides imports, edits, exports and re-imports over ${protocol}, native codecs unavailable=${unavailable}`, { timeout: 20000 }, async () => {
    const mobile = protocol === "file";
    const context = await browser.newContext({
        acceptDownloads: true,
        viewport: { width: mobile ? 390 : 1280, height: 900 },
        colorScheme: mobile ? "dark" : "light",
    });
    try {
        const page = await context.newPage();
        const errors = [];
        const scripts = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("request", request => {
            if (request.resourceType() === "script") {
                scripts.push(new URL(request.url()).pathname.split("/").pop());
            }
        });
        if (unavailable) {
            await page.addInitScript(() => {
                window.CompressionStream = undefined;
                window.DecompressionStream = undefined;
            });
        }
        await loadTool(page, harness, protocol);
        await importDeck(page, fixtureZip());
        if (mobile) {
            await page.locator("label[for=aside-state]").click();
        }
        const markdown = "# Edited deck\n\nLiteral source and caf\u00e9 text.\n";
        const css = "/* Keep this source comment. */\n.slide { color: #654321; }\n";
        await page.locator("#markdown-source").fill(markdown);
        await page.locator("#css-source").fill(css);
        await page.locator("#presentation-name").fill("Edited Deck");
        await page.evaluate(() => {
            window.exportUrls = new Set();
            const create = URL.createObjectURL.bind(URL);
            const revoke = URL.revokeObjectURL.bind(URL);
            URL.createObjectURL = blob => {
                const url = create(blob);
                window.exportUrls.add(url);
                return url;
            };
            URL.revokeObjectURL = url => {
                window.exportUrls.delete(url);
                revoke(url);
            };
        });
        const [download] = await Promise.all([
            page.waitForEvent("download"),
            page.locator("#download-zip").click(),
        ]);
        expect(await download.failure()).toBeNull();
        expect(download.suggestedFilename()).toBe("Edited Deck.zip");
        const bytes = await readFile(await download.path());
        const entries = readZip(bytes);
        expect(Object.keys(entries).sort()).toEqual([assetName, "slides.css", "slides.md"]);
        expect(Buffer.from(entries["slides.md"].content, "base64").toString()).toBe(markdown);
        expect(Buffer.from(entries["slides.css"].content, "base64").toString()).toBe(css);
        expect(Buffer.from(entries[assetName].content, "base64")).toEqual(binary);
        expect(Object.values(entries).every(entry => entry.method === 0)).toBe(true);
        // Check asynchronous cleanup with the real browser clock once. The
        // protocol and codec cases otherwise share the same cleanup path.
        if (protocol === "file" && !unavailable) {
            await expect.poll(() => page.evaluate(() => window.exportUrls.size), { timeout: 15000 }).toBe(0);
        }
        expect(await page.locator("a[download]").count()).toBe(0);
        expect(await page.locator("#download-zip").isEnabled()).toBe(true);
        expect(await page.locator("#content").getAttribute("aria-busy")).toBe("false");
        await page.locator("#zip-input").setInputFiles({
            name: "Edited Deck.zip", mimeType: "application/zip", buffer: Buffer.from(bytes),
        });
        await page.waitForFunction(() => document.getElementById("zip-input").value === "" && !document.getElementById("download-zip").disabled);
        expect(await page.locator("#markdown-source").inputValue()).toBe(markdown);
        expect(await page.locator("#css-source").inputValue()).toBe(css);
        expect(await page.locator("#download-zip").isEnabled()).toBe(true);
        expect(await page.locator("#preview-error").isVisible()).toBe(false);
        expect(scripts).toEqual(expectedScripts);
        expect(errors).toEqual([]);
    } finally {
        await context.close();
    }
});

for (const failure of ["nonportable path", "entry limit"]) test(`Slides export rejects ${failure} without losing source or locking controls`, { timeout: 20000 }, async () => {
    const context = await browser.newContext({ acceptDownloads: true });
    try {
        const page = await context.newPage();
        const downloads = [];
        const errors = [];
        page.on("download", download => downloads.push(download));
        page.on("pageerror", error => errors.push(error.message));
        await loadTool(page, harness, "http");
        const extra = failure === "nonportable path" ? [["assets/a\"b.bin", binary]] : [];
        await importDeck(page, fixtureZip(extra));
        if (failure === "entry limit") {
            await page.locator("#markdown-source").evaluate(element => {
                element.value = "x".repeat(16 * 1024 * 1024 + 1);
                element.dispatchEvent(new Event("input", { bubbles: true }));
            });
        }
        await page.locator("#download-zip").click();
        await page.waitForFunction(() => document.getElementById("preview-error").textContent.includes("Could not download ZIP:"));
        const message = await page.locator("#preview-error").textContent();
        expect(message).toContain(failure === "entry limit" ? "supported ZIP import limits" : "nonportable");
        expect(downloads).toEqual([]);
        expect(await page.locator("#download-zip").isEnabled()).toBe(true);
        expect(await page.locator("#open-zip").isEnabled()).toBe(true);
        expect(await page.locator("#content").getAttribute("aria-busy")).toBe("false");
        expect(await page.locator("#css-source").inputValue()).toBe(importedCss);
        expect(await page.locator("#markdown-source").evaluate(element => element.value.length)).toBe(
            failure === "entry limit" ? 16 * 1024 * 1024 + 1 : importedMarkdown.length,
        );
        expect(errors).toEqual([]);
    } finally {
        await context.close();
    }
});
