/* Shared DOM layouts and content components. No parsing of authored HTML or SVG. */
(function (global) {
    "use strict";

    const LAYOUTS = new Set(["columns", "cards", "numbered-list", "timeline", "roadmap", "tree", "faq"]);
    const SVG_NS = "http://www.w3.org/2000/svg";
    const ICON_PATHS = Object.freeze({
        folder: "M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z",
        file: "M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 12h8M8 16h8",
        check: "m4 12 5 5L20 6",
        cross: "m6 6 12 12M18 6 6 18",
        "arrow-right": "M3 12h18m-7-7 7 7-7 7",
        info: "M12 16v-5m0-4v.1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
        warning: "m12 3 10 18H2L12 3Zm0 6v5m0 3v.1",
        star: "m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2L5.8 21 7 14.2 2 9.3l6.9-1L12 2Z",
    });

    function element(doc, tag, className, text) {
        const result = doc.createElement(tag);
        if (className) result.className = className;
        if (text !== undefined) result.textContent = text;
        return result;
    }

    function icon(doc, name) {
        if (!Object.hasOwn(ICON_PATHS, name)) throw new Error(`Unknown component icon: ${name}.`);
        const svg = doc.createElementNS(SVG_NS, "svg");
        for (const [key, value] of Object.entries({
            class: `component-icon icon-${name}`, viewBox: "0 0 24 24", fill: "none",
            stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round",
            "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false",
        })) svg.setAttribute(key, value);
        const path = doc.createElementNS(SVG_NS, "path");
        path.setAttribute("d", ICON_PATHS[name]);
        svg.append(path);
        return svg;
    }

    function badge(doc, value, decorative = false) {
        const result = element(doc, "span", "component-badge", String(value));
        if (decorative) result.setAttribute("aria-hidden", "true");
        return result;
    }

    function dot(doc, variant = "accent") {
        const result = element(doc, "span", "component-dot");
        if (/^series-[1-6]$/.test(variant)) result.classList.add(variant);
        else if (["accent", "muted", "ink"].includes(variant)) result.classList.add(`component-${variant}`);
        else throw new Error(`Unknown component dot variant: ${variant}.`);
        result.setAttribute("aria-hidden", "true");
        return result;
    }

    function choice(meta, key, accepted, fallback) {
        if (meta[key] === undefined) return fallback;
        const value = String(meta[key]);
        if (!accepted.includes(value)) throw new Error(`Use ${key}: ${accepted.join(" or ")}.`);
        return value;
    }

    function options(meta = {}) {
        return {
            columns: meta.columns === undefined ? null : Number(choice(meta, "columns", ["1", "2", "3", "4"])),
            numbered: choice(meta, "numbered", ["true", "false"], "false") === "true",
            bubbles: choice(meta, "bubbles", ["true", "false"], "false") === "true",
            icons: choice(meta, "icons", ["none", "folders"], "none"),
            list: choice(meta, "list", ["plain", "warning"], "plain"),
        };
    }

    function enhanceInline(root) {
        for (const link of root.querySelectorAll('a[href^="#"]')) {
            if (link.closest("pre, code")) continue;
            const href = link.getAttribute("href");
            let replacement;
            if (href === "#badge") replacement = element(root.ownerDocument, "span", "component-badge");
            else if (href === "#circle") replacement = element(root.ownerDocument, "span", "component-circle");
            else if (href === "#date") replacement = element(root.ownerDocument, "span", "component-date");
            else if (/^#dot-(accent|muted|ink|series-[1-6])$/.test(href)) {
                replacement = element(root.ownerDocument, "span", "component-label");
                replacement.append(dot(root.ownerDocument, href.slice(5)));
            } else if (href.startsWith("#icon-") && Object.hasOwn(ICON_PATHS, href.slice(6))) {
                replacement = element(root.ownerDocument, "span", "component-label");
                replacement.append(icon(root.ownerDocument, href.slice(6)));
            }
            if (!replacement) continue;
            // The accessible name and every authored inline node survive; generated
            // artwork is decorative. A component is not a navigation link.
            for (const attr of ["title", "id", "aria-label", "aria-describedby", "aria-labelledby"]) {
                if (link.hasAttribute(attr)) replacement.setAttribute(attr, link.getAttribute(attr));
            }
            replacement.append(...link.childNodes);
            link.replaceWith(replacement);
        }
    }

    function enhanceCallouts(root) {
        for (const note of root.querySelectorAll(".note")) {
            const title = note.firstElementChild;
            if (!title || title.tagName !== "STRONG") continue;
            const match = title.textContent.match(/^(CALLOUT|BUBBLE|WARNING)(?::\s*(.*))?$/);
            if (!match) continue;
            note.classList.remove("note");
            note.classList.add("content-panel", "component-callout");
            title.classList.add("content-title", "callout-title");
            if (match[1] === "BUBBLE") note.classList.add("component-bubble");
            if (match[1] === "WARNING") {
                note.classList.add("component-warning");
                title.prepend(icon(root.ownerDocument, "warning"));
            }
        }
    }

    function enhance(root, meta = {}) {
        const config = options(meta);
        enhanceInline(root);
        enhanceCallouts(root);
        if (config.list === "warning") {
            for (const list of root.querySelectorAll("ul, ol")) {
                if (list.closest(".diagram-connections")) continue;
                if (list.parentElement?.closest("ul, ol")) continue;
                list.classList.add("component-warning-list", "component-warning");
            }
        }
        return root;
    }

    const headingLevel = node => node.nodeType === 1 && /^H[2-6]$/.test(node.tagName) ? Number(node.tagName[1]) : Infinity;
    const hasContent = nodes => nodes.some(node => node.nodeType === 1 || node.nodeType === 3 && node.textContent.trim());

    // Only direct headings at the shallowest authored level start new blocks.
    // Nested headings and all deeper headings remain part of their current block.
    function headingBlocks(root) {
        const nodes = [...root.childNodes];
        const level = nodes.reduce((level, node) => Math.min(level, headingLevel(node)), Infinity);
        const preface = [], blocks = [];
        let current = preface;
        for (const node of nodes) {
            if (Number.isFinite(level) && headingLevel(node) === level) {
                current = [];
                blocks.push(current);
            }
            current.push(node);
        }
        if (!blocks.length && hasContent(preface)) return { preface: [], blocks: [preface] };
        return { preface, blocks };
    }

    function panel(doc, nodes, className) {
        const result = element(doc, "section", className);
        result.append(...nodes);
        const title = [...result.children].find(child => Number.isFinite(headingLevel(child)));
        if (title) title.classList.add("content-title");
        return { node: result, title };
    }

    function groupedLayout(root, layout, config) {
        const doc = root.ownerDocument;
        const body = element(doc, "div", `layout-content ${layout}-content`);
        const { preface, blocks } = headingBlocks(root);
        if (hasContent(preface)) {
            const intro = element(doc, "div", "layout-preface");
            intro.append(...preface);
            body.append(intro);
        } else body.append(...preface);
        const grid = element(doc, "div", `${layout}-blocks`);
        if (["columns", "cards", "roadmap"].includes(layout)) {
            const maximum = layout === "columns" ? 2 : config.columns ?? (layout === "cards" ? 3 : 4);
            const count = Math.min(maximum, Math.max(blocks.length, 1));
            grid.classList.add(`layout-cols-${count}`);
        }
        blocks.forEach((nodes, index) => {
            const classes = {
                columns: "content-column",
                cards: "content-panel content-card",
                timeline: "timeline-event",
                roadmap: "content-panel roadmap-phase",
                faq: "content-panel faq-item",
            };
            const block = panel(doc, nodes, classes[layout]);
            if (layout === "cards" && config.numbered) {
                const header = element(doc, "div", "card-heading");
                header.append(badge(doc, index + 1));
                if (block.title) {
                    block.title.replaceWith(header);
                    header.append(block.title);
                } else block.node.prepend(header);
            }
            if (layout === "timeline") {
                const marker = dot(doc);
                marker.classList.add(`${layout}-marker`);
                block.node.prepend(marker);
            }
            if (layout === "faq") {
                if (config.bubbles) block.node.classList.add("component-bubble");
                if (block.title) block.title.classList.add("faq-question");
                const answer = element(doc, "div", "faq-answer");
                for (const child of [...block.node.childNodes]) {
                    if (child !== block.title) answer.append(child);
                }
                block.node.append(answer);
            }
            grid.append(block.node);
        });
        body.append(grid);
        return body;
    }

    function numberedLists(body) {
        for (const list of body.querySelectorAll("ol")) {
            if (list.closest(".source-diagram")) continue;
            if (list.parentElement?.closest("ol, ul")) continue;
            list.classList.add("numbered-statements");
            list.setAttribute("role", "list");
            const items = [...list.children].filter(child => child.tagName === "LI");
            let number = list.hasAttribute("start") ? Number(list.getAttribute("start")) : list.reversed ? items.length : 1;
            if (!Number.isSafeInteger(number)) number = 1;
            for (const item of items) {
                if (item.hasAttribute("value")) {
                    const value = Number(item.getAttribute("value"));
                    if (Number.isSafeInteger(value)) number = value;
                }
                const content = element(body.ownerDocument, "div", "numbered-statement-body");
                content.append(...item.childNodes);
                // The native OL retains numbering semantics; the visible circle is
                // decorative to avoid reading the same number twice.
                item.append(badge(body.ownerDocument, number, true), content);
                item.classList.add("numbered-statement");
                number += list.reversed ? -1 : 1;
            }
        }
    }

    function trees(body, config) {
        for (const list of body.querySelectorAll("ul, ol")) {
            if (list.closest(".source-diagram")) continue;
            const ancestorList = list.parentElement?.closest("ul, ol");
            list.classList.add(ancestorList ? "tree-branches" : "tree-root");
            list.setAttribute("role", "list");
            for (const item of [...list.children].filter(child => child.tagName === "LI")) {
                item.classList.add("tree-item");
                if (config.icons === "folders") {
                    const marker = icon(body.ownerDocument, "folder");
                    marker.classList.add("tree-icon");
                    item.prepend(marker);
                }
            }
        }
    }

    function render(root, meta = {}) {
        if (!LAYOUTS.has(meta.layout)) return null;
        const config = options(meta);
        if (["columns", "cards", "timeline", "roadmap", "faq"].includes(meta.layout)) return groupedLayout(root, meta.layout, config);
        const body = element(root.ownerDocument, "div", `layout-content ${meta.layout}-content`);
        body.append(...root.childNodes);
        if (meta.layout === "numbered-list") numberedLists(body);
        if (meta.layout === "tree") trees(body, config);
        return body;
    }

    const api = Object.freeze({ render, enhance, options, icon, badge, dot });
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.presentationLayouts = api;
})(typeof globalThis === "undefined" ? this : globalThis);
