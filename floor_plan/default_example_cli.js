const fs = require("node:fs");
const path = require("node:path");
const { MIMEType } = require("node:util");
const { parse } = require("parse5");
const { parseDSL } = require("./parser.js");

const HTML_PATH = path.join(__dirname, "index.html");
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

function elementById(document, id) {
    const stack = document.childNodes.slice().reverse();
    while (stack.length) {
        const node = stack.pop();
        if (!("tagName" in node)) continue;
        if (node.attrs.some(attr => attr.name === "id" && !attr.prefix && attr.value === id)) return node;
        // Template contents are a separate fragment, outside the document.
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
}

function readDefaultExample(withCache = false) {
    const source = fs.readFileSync(HTML_PATH);
    return { source, ...parseDefaultExampleHtml(source, withCache) };
}

function parseDefaultExampleHtml(source, withCache = false) {
    // Retain the original UTF-8 text for the splice. HTML consumes a leading BOM before tokenization.
    const html = typeof source === "string" ? source : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    const startOffset = html.startsWith("\uFEFF") ? 1 : 0;
    const document = parse(html.slice(startOffset), { sourceCodeLocationInfo: withCache });
    const editor = elementById(document, "rules-input");
    if (editor?.tagName !== "textarea" || editor.namespaceURI !== HTML_NAMESPACE) {
        throw new Error("Could not find the #rules-input textarea in index.html");
    }
    const dsl = editor.childNodes.map(node => "value" in node ? node.value : "").join("")
        .replace(/\r\n?/g, "\n").replace(/\n$/, "");
    const parsed = parseDSL(dsl);
    if (parsed.errors.length) throw new Error("DSL errors:\n" + parsed.errors.join("\n"));

    let cacheBody;
    if (withCache) {
        const slot = elementById(document, "default-result-cache");
        const type = slot?.attrs.find(attr => attr.name === "type" && !attr.prefix)?.value;
        const location = slot?.sourceCodeLocation;
        let essence;
        try {
            essence = new MIMEType(type).essence;
        } catch {
            // A missing or malformed media type cannot identify the JSON cache.
        }
        if (slot?.tagName !== "script" || slot.namespaceURI !== HTML_NAMESPACE
            || essence !== "application/json" || !location?.startTag || !location.endTag) {
            throw new Error("Could not find the complete #default-result-cache JSON script in index.html");
        }
        cacheBody = { start: startOffset + location.startTag.endOffset, end: startOffset + location.endTag.startOffset };
    }
    return { html, dsl, parsed, cacheBody };
}

module.exports = { HTML_PATH, readDefaultExample, parseDefaultExampleHtml };
