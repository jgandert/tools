const { readFileSync } = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const slideDirectory = path.resolve(__dirname, "..");
const rendererScripts = [
    "../md-renderer.js", "zip-reader.js", "asset-loader.js", "source.js",
    "text-protection.js", "layouts.js", "diagram.js", "diagram-dom.js", "slide-renderer.js",
];

/** Run the production renderer and its dependencies against a real DOM. */
function createRenderer() {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
        url: "https://slides.invalid/slide_editor/index.html",
        runScripts: "outside-only",
    });
    try {
        for (const name of rendererScripts) {
            const filename = path.resolve(slideDirectory, name);
            dom.window.eval(readFileSync(filename, "utf8") + "\n//# sourceURL=" + filename);
        }
    } catch (error) {
        dom.window.close();
        throw error;
    }
    return {
        window: dom.window,
        document: dom.window.document,
        build: (markdown, urls) => dom.window.presentationRenderer.build(markdown, urls),
        close: () => dom.window.close(),
    };
}

function textOf(element) {
    return element.textContent.replace(/\s+/g, " ").trim();
}

function chartSource(layout, rows, metadata = "") {
    const detail = rows.some(row => row.length > 2);
    return `<!-- layout: ${layout}${metadata ? " | " + metadata : ""} -->\n# Chart\n\n` +
        (detail ? "| Name | Value | Detail |\n| --- | ---: | --- |\n" : "| Name | Value |\n| --- | ---: |\n") +
        rows.map(row => "| " + row.join(" | ") + " |").join("\n");
}

module.exports = { createRenderer, textOf, chartSource };
