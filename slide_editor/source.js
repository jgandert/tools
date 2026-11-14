/* Slide source boundaries and metadata. No DOM or runtime dependencies. */
(function (root, factory) {
    const api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    if (root) root.presentationSource = api;
})(typeof window === "undefined" ? globalThis : window, function () {
    "use strict";

    const metadataKeys = new Set([
        "layout", "section", "footer", "unit", "lang", "logo", "logo-alt", "stat-label",
        "columns", "numbered", "bubbles", "icons", "list",
    ]);

    function indentation(line) {
        let width = 0;
        for (const character of line) {
            if (character === " ") width++;
            else if (character === "\t") width += 4 - width % 4;
            else break;
        }
        return width;
    }

    function removeIndent(line, width) {
        let offset = 0, columns = 0;
        while (offset < line.length && columns < width) {
            if (line[offset] === " ") columns++;
            else if (line[offset] === "\t") columns += 4 - columns % 4;
            else break;
            offset++;
        }
        return " ".repeat(Math.max(0, columns - width)) + line.slice(offset);
    }

    // Match the renderer's list containers so a fence in a list does not turn
    // example separators or notes markers into presentation instructions.
    function listItem(line, base = 0) {
        const match = line.match(/^([ \t]*)(?:[-+*]|\d+[.)])([ \t]+)(.*)$/);
        if (!match) return null;
        const indent = base + indentation(match[1]);
        const markerWidth = line.length - match[3].length - match[1].length - match[2].length;
        let contentIndent = indent + markerWidth;
        for (const character of match[2]) contentIndent += character === "\t" ? 4 - contentIndent % 4 : 1;
        return { indent, contentIndent, text: match[3] };
    }

    function sourceLines(markdown) {
        if (typeof markdown !== "string") throw new TypeError("Markdown must be a string.");
        const result = [], containers = [];
        let fence = null;
        for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
            const indent = indentation(line);
            if (fence && line.trim() && indent < fence.container) fence = null;
            if (fence) {
                const closing = removeIndent(line, fence.container).match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
                result.push({ text: line, literal: true });
                if (closing && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length) fence = null;
                continue;
            }

            let item = listItem(line), content = line, container = 0;
            if (item) {
                while (containers.length && containers.at(-1).indent >= item.indent) containers.pop();
                containers.push(item);
                let child = listItem(item.text, item.contentIndent);
                while (child) {
                    containers.push(child);
                    item = child;
                    child = listItem(item.text, item.contentIndent);
                }
                content = item.text;
                container = item.contentIndent;
            } else if (line.trim()) {
                while (containers.length && indent < containers.at(-1).contentIndent) containers.pop();
                container = containers.at(-1)?.contentIndent || 0;
                content = removeIndent(line, container);
            }

            const opening = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
            if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
                fence = { marker: opening[1], container };
                result.push({ text: line, literal: true });
            } else {
                result.push({ text: line, literal: indent >= 4 || container > 0 || Boolean(item) });
            }
        }
        return result;
    }

    function splitSlides(markdown) {
        const slides = [], lines = [];
        const finish = () => {
            const source = lines.join("\n").trim();
            if (source) slides.push(source);
            lines.length = 0;
        };
        for (const line of sourceLines(markdown)) {
            if (!line.literal && /^ {0,3}---[ \t]*$/.test(line.text)) finish();
            else lines.push(line.text);
        }
        finish();
        return slides;
    }

    function parseSlide(raw) {
        const meta = { layout: "generic", section: "" };
        const match = raw.match(/^\s*<!--\s*(layout:[\s\S]*?)-->/);
        if (match) {
            for (const entry of match[1].split("|")) {
                const colon = entry.indexOf(":"), key = entry.slice(0, colon).trim();
                if (colon > 0 && metadataKeys.has(key)) meta[key] = entry.slice(colon + 1).trim();
            }
            if (!/^[a-z][a-z0-9_-]*$/.test(meta.layout)) throw new Error("Use a lowercase class name for the slide layout.");
            raw = raw.slice(match[0].length);
        }
        const lines = sourceLines(raw);
        const marker = lines.findIndex(line => !line.literal && /^ {0,3}<!--\s*notes\s*-->[ \t]*$/.test(line.text));
        const text = items => items.map(line => line.text).join("\n").trim();
        return {
            meta,
            body: text(marker < 0 ? lines : lines.slice(0, marker)),
            notes: marker < 0 ? "" : text(lines.slice(marker + 1)),
        };
    }

    return { splitSlides, parseSlide };
});
