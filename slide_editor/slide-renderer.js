/* Inert slide construction. The controller commits only a complete valid deck. */
(() => {
    "use strict";
    const $ = (selector, scope) => scope.querySelector(selector);
    const $$ = (selector, scope) => [...scope.querySelectorAll(selector)];
    const makeDocument = () => document.implementation.createHTMLDocument("Slides");
    let buildDoc = makeDocument();
    const resolveAsset = (reference, urls) => presentationAssets.resolve(reference, urls).url;

    function node(tag, className, text) {
        const result = buildDoc.createElement(tag);
        if (className) result.className = className;
        if (text !== undefined) result.textContent = text;
        return result;
    }

    function svgNode(tag, attributes) {
        const result = buildDoc.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [key, value] of Object.entries(attributes)) result.setAttribute(key, String(value));
        return result;
    }

    function sanitizedRoot(markdown, prefix, urls) {
        const root = node("div");
        // The renderer runs in an inert document: images cannot issue requests
        // before their URLs have been resolved or removed.
        root.innerHTML = window.parseMarkdownToHTML(markdown, { headingIdPrefix: prefix });
        for (const el of $$("*", root)) {
            for (const attr of [...el.attributes]) {
                if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
            }
            if (el.hasAttribute("style")) {
                const align = el.getAttribute("style").match(/^\s*text-align:\s*(left|right|center);?\s*$/i);
                if (align) el.classList.add("align-" + align[1].toLowerCase());
                el.removeAttribute("style");
            }
            el.removeAttribute("srcset");
            if (el.hasAttribute("src")) {
                const resolved = resolveAsset(el.getAttribute("src"), urls);
                if (resolved) el.setAttribute("src", resolved);
                else {
                    el.removeAttribute("src");
                    el.setAttribute("data-missing-asset", "true");
                }
            }
            if (el.tagName === "A") {
                const href = el.getAttribute("href") || "";
                if (/^(https?:|mailto:)/i.test(href)) {
                    el.setAttribute("target", "_blank");
                    el.setAttribute("rel", "noopener noreferrer");
                } else if (!href.startsWith("#")) el.removeAttribute("href");
            }
        }
        return root;
    }

    const { splitSlides, parseSlide } = presentationSource;

    function take(root, selector) {
        const found = $(selector, root);
        if (found) found.remove();
        return found;
    }

    function slideTable(root) {
        return $(":scope > .table-container > table, :scope > table", root);
    }

    function groups(root, className) {
        const result = [];
        let group;
        for (const child of [...root.children]) {
            if (child.tagName === "H3" || !group) {
                group = node("section", className);
                result.push(group);
            }
            group.append(child);
        }
        return result;
    }

    function numeric(text, unit = "number") {
        if (typeof text !== "string") throw new Error("A chart needs labels in column 1 and values in column 2.");
        text = text.trim();
        if (!["number", "decimal", "duration"].includes(unit)) throw new Error("Use unit: number, decimal or duration.");
        if (unit === "duration") {
            const match = text.match(/^(?:(\d+)\s*min\s*)?(?:(\d+)\s*s)?$/);
            const value = match && (match[1] || match[2]) ? Number(match[1] || 0) * 60 + Number(match[2] || 0) : NaN;
            if (!Number.isFinite(value)) throw new Error("Format a duration like \"4 min 03 s\".");
            return value;
        }
        // A single nonnegative numeric run, optionally surrounded by a currency
        // sign or separated unit text. Never silently merge ranges or exponents.
        const match = text.match(/^[€$£¥]?\s*(\d[\d,.]*)(?:\s+[^\d+\-−.,]+|[%‰€$£¥])?$/);
        if (!match) throw new Error("Invalid chart value: " + text);
        const normalized = match[1];
        const pattern = unit === "decimal" ? /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/ : /^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?$/;
        if (!pattern.test(normalized)) throw new Error("Invalid chart value: " + text);
        const value = Number(unit === "decimal" ? normalized.replace(/,/g, "") : normalized.replace(/\./g, "").replace(",", "."));
        if (!Number.isFinite(value) || value < 0) throw new Error("Invalid chart value: " + text);
        return value;
    }

    function rowsOf(table) {
        if (!table) throw new Error("This layout needs a Markdown table.");
        const rows = $$("tbody tr", table).map(row => [...row.cells]);
        if (rows.length < 2) throw new Error("This layout needs at least two table rows.");
        if (rows.some(row => row.length < 2)) throw new Error("A chart needs labels in column 1 and values in column 2.");
        return rows;
    }

    function appendRemainder(slide, root) {
        if (!root.textContent.trim() && !root.children.length) return;
        const extra = node("div", "layout-remainder");
        extra.append(...root.childNodes);
        slide.append(extra);
    }

    const cellText = cell => cell.textContent.trim();
    function copyCell(tag, className, cell) {
        const element = node(tag, className);
        element.append(...[...cell.childNodes].map(child => child.cloneNode(true)));
        return element;
    }

    function barChart(table, unit) {
        const rows = rowsOf(table), values = rows.map(row => numeric(cellText(row[1]), unit));
        if (rows.some(row => row.length > 3)) throw new Error("A chart table supports label, value and optional detail columns.");
        const maximum = values.reduce((maximum, value) => Math.max(maximum, value), 1);
        const chart = node("figure", "comparison-chart");
        chart.setAttribute("aria-label", rows.map(row => row.map(cellText).join(": ")).join("; "));
        chart.append(node("figcaption", "sr-only", "Comparison. Each bar starts at zero."));
        rows.forEach((row, index) => {
            const container = node("div", "chart-row" + (index === 0 ? " focal" : ""));
            const labels = node("div", "chart-label-line");
            labels.append(copyCell("span", "chart-label", row[0]), copyCell("span", "chart-value", row[1]));
            const track = node("div", "chart-bar-container");
            const svg = svgNode("svg", {
                class: "chart-track",
                viewBox: "0 0 1000 61",
                preserveAspectRatio: "none",
                "aria-hidden": "true",
            });
            svg.append(svgNode("rect", {
                class: "chart-bar",
                x: 0,
                y: 0,
                width: values[index] / maximum * 1000,
                height: 61,
                rx: 8,
            }));
            track.append(svg);
            container.append(labels, track);
            if (row[2]) container.append(copyCell("div", "chart-detail", row[2]));
            chart.append(container);
        });
        return chart;
    }

    function pieChart(table, unit) {
        const rows = rowsOf(table), values = rows.map(row => numeric(cellText(row[1]), unit));
        if (rows.some(row => row.length > 3)) throw new Error("A chart table supports label, value and optional detail columns.");
        // Normalize before summing so several finite large values cannot overflow.
        const maximum = values.reduce((maximum, value) => Math.max(maximum, value), 0);
        if (maximum <= 0) throw new Error("Pie chart values must add up to more than zero.");
        const weights = values.map(value => value / maximum);
        const total = weights.reduce((sum, value) => sum + value, 0);
        const figure = node("figure", "pie-chart-figure");
        figure.setAttribute("data-categories", rows.length);
        const palette = node("style");
        palette.textContent = rows.map((row, index) => {
            const color = `var(--series-${index + 1}, oklch(from var(--accent) l c calc(h + ${index * 360 / rows.length})))`;
            return `.pie-chart-figure[data-categories="${rows.length}"] [data-pie-series="${index + 1}"]{--pie-series-color:${color}}`;
        }).join("\n");
        figure.append(palette);
        figure.setAttribute("aria-label", rows.map((row, i) => `${cellText(row[0])}: ${cellText(row[1])} (${Math.round(weights[i] / total * 100)}%)`).join("; "));
        const container = node("div", "pie-chart-container");
        const svg = svgNode("svg", {
            class: "pie-svg",
            viewBox: "-105 -105 210 210",
            "aria-hidden": "true",
        });
        let angle = -Math.PI / 2;
        weights.forEach((value, index) => {
            const arc = value / total * Math.PI * 2;
            const className = "pie-slice series-" + (index + 1);
            if (arc >= 2 * Math.PI - 0.000001) svg.append(svgNode("circle", {
                class: className,
                "data-pie-series": index + 1,
                cx: 0,
                cy: 0,
                r: 100,
            }));
            else if (arc > 0) {
                const end = angle + arc;
                svg.append(svgNode("path", {
                    class: className,
                    "data-pie-series": index + 1,
                    d: `M 0 0 L ${100 * Math.cos(angle)} ${100 * Math.sin(angle)} A 100 100 0 ${arc > Math.PI ? 1 : 0} 1 ${100 * Math.cos(end)} ${100 * Math.sin(end)} Z`,
                }));
            }
            angle += arc;
        });
        const legend = node("div", "pie-legend");
        rows.forEach((row, index) => {
            const item = node("div", "pie-legend-item"), header = node("div", "pie-legend-header");
            item.setAttribute("data-pie-series", index + 1);
            const labels = node("div", "pie-legend-label-wrap component-label");
            const dot = presentationLayouts.dot(buildDoc);
            dot.classList.add("pie-legend-dot");
            dot.setAttribute("aria-hidden", "true");
            labels.append(dot, copyCell("span", "pie-legend-label", row[0]));
            const value = node("div", "pie-legend-value-wrap"),
                percentage = weights[index] / total * 100;
            value.append(copyCell("span", "pie-legend-value", row[1]), node("span", "pie-legend-percent", percentage > 0 && percentage < 1 ? "(< 1 %)" : `(${Math.round(percentage)} %)`));
            header.append(labels, value);
            item.append(header);
            if (row[2]) item.append(copyCell("div", "pie-legend-detail", row[2]));
            legend.append(item);
        });
        container.append(svg, legend);
        figure.append(container);
        return figure;
    }

    function sizeFlow(table) {
        const flow = node("div", "size-flow");
        const rows = rowsOf(table);
        if (rows.length !== 2) throw new Error("The result layout needs exactly two before/after table rows.");
        if (rows.some(row => row.length !== 2)) throw new Error("The result table needs exactly two columns: label and value.");
        rows.forEach((row, index) => {
            if (index) {
                const arrow = presentationLayouts.icon(buildDoc, "arrow-right");
                arrow.classList.add("size-arrow");
                arrow.setAttribute("aria-hidden", "true");
                flow.append(arrow);
            }
            const block = node("div", "size-step"), text = cellText(row[1]);
            const match = row[1].children.length ? null : text.match(/^([\d.,]+)\s*(.*)$/);
            const value = match ? node("div", "size-step-value", match[1]) : copyCell("div", "size-step-value", row[1]);
            if (match?.[2]) value.append(node("small", "", match[2]));
            block.append(copyCell("div", "size-step-label", row[0]), value);
            flow.append(block);
        });
        return flow;
    }

    function buildSlide(data, index, total, urls, textConfig) {
        const { meta } = data;
        const root = sanitizedRoot(data.body, `s${index + 1}-`, urls);
        presentationDiagramDom.replace(root, {
            prefix: `s${index + 1}-`,
            renderMarkdown: (markdown, prefix) => sanitizedRoot(markdown, prefix, urls),
        });
        presentationLayouts.enhance(root, meta);
        const title = take(root, ":scope > h1");
        if (!title) throw new Error(`Slide ${index + 1} needs a title beginning with #.`);
        title.classList.add("slide-title");
        const titleClone = title.cloneNode(true);
        $$("br", titleClone).forEach(br => br.replaceWith(" "));
        const titleText = titleClone.textContent.replace(/\s+/g, " ").trim();
        const slide = node("section", "slide " + meta.layout);
        slide.id = "slide-" + (index + 1);
        slide.hidden = true;
        slide.setAttribute("role", "group");
        slide.setAttribute("aria-roledescription", "slide");
        slide.setAttribute("aria-label", `${index + 1} / ${total}: ${titleText}`);
        if (meta.lang) slide.lang = meta.lang;
        const top = node("header", "slide-top");
        top.append(node("div", "slide-kicker", meta.section));
        if (meta.logo) {
            const url = resolveAsset(meta.logo, urls);
            if (url) {
                const image = node("img", "brand");
                image.src = url;
                image.alt = meta["logo-alt"] || "";
                image.width = 166;
                image.height = 54;
                top.append(image);
            }
        }
        slide.append(top, title);
        // Component layouts keep quotations within their content blocks.
        // Other layouts place slide notes in a separate container.
        const customBody = presentationLayouts.render(root, meta);
        const note = take(root, ":scope > .note");
        if (note) note.classList.add("slide-note");
        const subtitle = () => {
            const p = take(root, ":scope > p");
            if (p) {
                p.classList.add("slide-subtitle");
                slide.append(p);
            }
        };
        if (customBody) {
            slide.append(customBody);
        } else if (meta.layout === "cover") {
            subtitle();
            const columns = node("div", "cover-columns");
            columns.append(...groups(root, "cover-section"));
            slide.append(columns);
        } else if (meta.layout === "caveat") {
            const panel = node("div", "caveat-panel");
            panel.append(...root.children);
            slide.append(panel);
        } else if (meta.layout === "metric" || meta.layout === "metric-pie") {
            const layout = node("div", "metric-layout"), stat = node("div", "metric-stat");
            const heading = take(root, ":scope > h2"), p = take(root, ":scope > p");
            if (heading) stat.append(heading);
            if (p) stat.append(p);
            const table = slideTable(root);
            layout.append(stat, meta.layout === "metric-pie" ? pieChart(table, meta.unit) : barChart(table, meta.unit));
            (table.closest(".table-container") || table).remove();
            slide.append(layout);
            appendRemainder(slide, root);
        } else if (meta.layout === "quality") {
            subtitle();
            const table = slideTable(root);
            if (!table) throw new Error(`Slide ${index + 1}: the quality layout needs a table.`);
            const container = table.closest(".table-container") || table;
            container.remove();
            container.classList.add("quality-table");
            $$("thead th", table).forEach(cell => cell.setAttribute("scope", "col"));
            slide.append(container);
            appendRemainder(slide, root);
        } else if (meta.layout === "result") {
            subtitle();
            const summary = node("div", "result-summary"), stat = node("div", "result-stat");
            const heading = take(root, ":scope > h2");
            if (heading) stat.append(heading);
            if (meta["stat-label"]) stat.append(node("div", "stat-label", meta["stat-label"]));
            const table = slideTable(root);
            summary.append(stat, sizeFlow(table));
            (table.closest(".table-container") || table).remove();
            slide.append(summary);
            const columns = node("div", "result-columns");
            columns.append(...groups(root, "result-section"));
            slide.append(columns);
        } else {
            const body = node("div", "generic-content");
            body.append(...root.children);
            slide.append(body);
        }
        if (note) slide.append(note);
        const footer = node("footer", "slide-footer");
        footer.append(node("span", "slide-source", meta.footer || ""), node("span", "slide-counter", `${String(index + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`));
        slide.append(footer);
        presentationText.apply(slide, textConfig);
        const notes = sanitizedRoot(data.notes || "No speaker notes for this slide.", `notes-${index + 1}-`, urls);
        return {
            node: slide,
            title: titleText,
            section: meta.section,
            notes,
            lang: meta.lang || "en",
        };
    }

    function build(markdown, urls = new Map()) {
        if (new Blob([markdown]).size > presentationZip.limits.entry) throw new Error("Markdown is larger than 16 MiB.");
        const source = presentationText.parseDeck(markdown);
        const parts = splitSlides(source.markdown);
        if (!parts.length) throw new Error("Add a slide beginning with # to preview your presentation.");
        if (parts.length > 250) throw new Error("A presentation can contain at most 250 slides.");
        buildDoc = makeDocument();
        return parts.map((raw, i) => buildSlide(parseSlide(raw), i, parts.length, urls, source.config));
    }

    window.presentationRenderer = Object.freeze({ build });
})();
