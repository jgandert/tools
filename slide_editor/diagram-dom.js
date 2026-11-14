/* DOM adapter. Only parsed data and renderer-generated SVG cross this boundary. */
(function (root, factory) {
    "use strict";
    if (typeof module === "object" && module.exports) module.exports = factory(require("./diagram.js"));
    else root.presentationDiagramDom = factory(root.presentationDiagram);
})(typeof globalThis === "object" ? globalThis : this, function (diagram) {
    "use strict";
    const SVG = "http://www.w3.org/2000/svg";
    const modelCache = new WeakMap();
    let sequence = 0;

    function element(doc, tag, className, text) {
        const result = doc.createElement(tag);
        if (className) result.className = className;
        if (text !== undefined) result.textContent = text;
        return result;
    }

    function svgElement(doc, tag, attributes) {
        const result = doc.createElementNS(SVG, tag);
        for (const [name, value] of Object.entries(attributes)) result.setAttribute(name, String(value));
        return result;
    }

    function setAttribute(element, name, value) {
        value = String(value);
        if (element.getAttribute(name) !== value) element.setAttribute(name, value);
    }

    function connectorSvg(doc, arrowId) {
        const svg = svgElement(doc, "svg", { class: "diagram-connectors", "aria-hidden": "true", focusable: "false" });
        const defs = svgElement(doc, "defs", {});
        const marker = svgElement(doc, "marker", { id: arrowId, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 4, markerHeight: 4, orient: "auto-start-reverse", markerUnits: "strokeWidth" });
        marker.append(svgElement(doc, "path", { class: "diagram-arrow", d: "M 0 0 L 10 5 L 0 10 Z" }));
        defs.append(marker);
        svg.append(defs);
        return svg;
    }

    function createFigure(doc, model, options) {
        const prefix = String(options.prefix || "diagram").replace(/[^A-Za-z0-9_-]/g, "-");
        const instance = `diagram-${prefix}-${++sequence}`;
        const figure = element(doc, "figure", `source-diagram ${instance}`);
        // Cloning for print or adopting into another document must retain the
        // validated model. A WeakMap alone loses it during cloneNode(true).
        figure.setAttribute("data-diagram-model", JSON.stringify(model));
        figure.setAttribute("data-diagram-instance", instance);
        if (model.title) figure.append(element(doc, "figcaption", "diagram-caption content-title", model.title));
        const canvas = element(doc, "div", "diagram-canvas");
        const sourceStyle = element(doc, "style");
        sourceStyle.setAttribute("data-diagram-source", "");
        const sourceRules = [`.${instance}{--diagram-width:${model.width}px;--diagram-height:${model.height}px}`];
        for (const node of model.nodes) sourceRules.push(`.${instance} [data-node-id="${node.id}"]{--diagram-x:${node.x}px;--diagram-y:${node.y}px;--diagram-node-width:${node.width}px}`);
        for (const group of model.groups) sourceRules.push(`.${instance} [data-group-id="${group.id}"]{--diagram-group-padding:${group.padding}px}`);
        sourceStyle.textContent = sourceRules.join("\n");
        const runtimeStyle = element(doc, "style");
        runtimeStyle.setAttribute("data-diagram-runtime", "");
        const metrics = element(doc, "span", "diagram-route-metrics");
        metrics.setAttribute("aria-hidden", "true");
        canvas.append(sourceStyle, runtimeStyle, metrics);
        const descriptions = element(doc, "ul", "diagram-connections");
        const names = new Map(model.nodes.map(node => [node.id, node.title]));
        for (const group of model.groups) {
            const box = element(doc, "div", `diagram-group diagram-variant-${group.variant}`);
            box.setAttribute("data-group-id", group.id);
            box.setAttribute("aria-hidden", "true");
            box.append(element(doc, "div", "diagram-group-title content-title", group.title));
            canvas.append(box);
            descriptions.append(element(doc, "li", "", `Group ${group.title}: ${group.members.map(id => names.get(id)).join(", ")}.`));
        }
        const arrowId = `${instance}-arrow`;
        const svg = connectorSvg(doc, arrowId);
        model.edges.forEach((edge, index) => {
            const path = svgElement(doc, "path", { class: "diagram-edge" + (edge.dashed ? " diagram-edge-dashed" : ""), "data-edge-index": index });
            if (edge.arrows !== "none") path.setAttribute("marker-end", `url(#${arrowId})`);
            if (edge.arrows === "both") path.setAttribute("marker-start", `url(#${arrowId})`);
            svg.append(path);
            const relationship = edge.arrows === "both" ? "connects both ways to" : edge.arrows === "none" ? "connects to" : "points to";
            descriptions.append(element(doc, "li", "", `${names.get(edge.from.node)} ${relationship} ${names.get(edge.to.node)}${edge.label ? `: ${edge.label}` : ""}.`));
        });
        canvas.append(svg);
        for (const node of model.nodes) {
            const box = element(doc, "section", `diagram-node content-panel diagram-variant-${node.variant}`);
            box.setAttribute("data-node-id", node.id);
            const title = element(doc, "h3", "diagram-node-title content-title", node.title);
            title.id = `${instance}-${node.id}-title`;
            box.setAttribute("aria-labelledby", title.id);
            box.append(title);
            if (node.body) {
                const body = element(doc, "div", "diagram-node-body");
                const rendered = options.renderMarkdown(node.body, `${instance}-${node.id}-`);
                if (!rendered || typeof rendered.nodeType !== "number") throw new Error("Diagram descriptions need a sanitized Markdown root.");
                body.append(...rendered.childNodes);
                box.append(body);
            }
            canvas.append(box);
        }
        model.edges.forEach((edge, index) => {
            if (!edge.label) return;
            const label = element(doc, "span", "diagram-edge-label", edge.label);
            label.setAttribute("data-edge-index", index);
            label.setAttribute("aria-hidden", "true");
            canvas.append(label);
        });
        figure.append(canvas);
        if (descriptions.childElementCount) figure.append(descriptions);
        return figure;
    }

    function replace(root, options = {}) {
        if (typeof options.renderMarkdown !== "function") throw new Error("Diagram rendering requires the presentation Markdown sanitizer.");
        const codes = [...root.querySelectorAll("pre > code.language-diagram")];
        // Parse and create every replacement before changing author content.
        // A malformed later block therefore cannot partially replace the root.
        const models = codes.map(code => diagram.parse(code.textContent));
        const figures = models.map(model => createFigure(root.ownerDocument, model, options));
        codes.forEach((code, index) => code.parentElement.replaceWith(figures[index]));
        return figures;
    }

    function readModel(figure) {
        const text = figure.getAttribute("data-diagram-model");
        const cached = modelCache.get(figure);
        if (cached?.text === text) return cached.model;
        const model = JSON.parse(text);
        modelCache.set(figure, { text, model });
        return model;
    }

    function localRectangle(element, canvas) {
        let x = 0, y = 0, current = element;
        // offset* belongs to the slide's layout coordinate system. Viewport
        // rectangles would make an ancestor's preview scale part of the route.
        while (current && current !== canvas) {
            x += current.offsetLeft;
            y += current.offsetTop;
            current = current.offsetParent;
        }
        if (current !== canvas) return null;
        return { x, y, width: element.offsetWidth, height: element.offsetHeight };
    }

    function figuresIn(root) {
        const figures = [...root.querySelectorAll(".source-diagram[data-diagram-model]")];
        if (root.matches?.(".source-diagram[data-diagram-model]")) figures.unshift(root);
        return figures;
    }

    function refreshRoadmaps(root) {
        const grids = [...root.querySelectorAll(".roadmap-blocks")];
        if (root.matches?.(".roadmap-blocks")) grids.unshift(root);
        let count = 0;
        for (const grid of grids) {
            if (!grid.offsetWidth || !grid.offsetHeight) continue;
            const phases = [...grid.children].filter(child => child.classList.contains("roadmap-phase"));
            let svg = grid.querySelector(".roadmap-connectors");
            let metrics = grid.querySelector(".diagram-route-metrics");
            if (phases.length < 2) {
                svg?.remove();
                metrics?.remove();
                continue;
            }
            const rectangles = phases.map(phase => localRectangle(phase, grid));
            if (rectangles.some(rect => !rect?.width || !rect.height)) continue;
            if (!svg) {
                svg = connectorSvg(grid.ownerDocument, `roadmap-${++sequence}-arrow`);
                svg.classList.add("roadmap-connectors");
                metrics = element(grid.ownerDocument, "span", "diagram-route-metrics");
                metrics.setAttribute("aria-hidden", "true");
                grid.append(svg, metrics);
            }
            const arrowId = svg.querySelector("marker").id;
            const paths = [...svg.querySelectorAll(".diagram-edge")];
            while (paths.length > phases.length - 1) paths.pop().remove();
            for (let index = 1; index < rectangles.length; index++) {
                const from = rectangles[index - 1], to = rectangles[index];
                let points;
                if (from.y === to.y) {
                    const start = { x: from.x + from.width, y: from.y + from.height / 2 };
                    const end = { x: to.x, y: to.y + to.height / 2 };
                    const middle = (start.x + end.x) / 2;
                    points = [start, { x: middle, y: start.y }, { x: middle, y: end.y }, end];
                } else {
                    const start = { x: from.x + from.width / 2, y: from.y + from.height };
                    const end = { x: to.x + to.width / 2, y: to.y };
                    const middle = (start.y + end.y) / 2;
                    points = [start, { x: start.x, y: middle }, { x: end.x, y: middle }, end];
                }
                let path = paths[index - 1];
                if (!path) {
                    path = svgElement(grid.ownerDocument, "path", { class: "diagram-edge", "marker-end": `url(#${arrowId})` });
                    svg.append(path);
                }
                setAttribute(path, "d", diagram.roundedPath(points, metrics.offsetWidth));
            }
            setAttribute(svg, "viewBox", `0 0 ${grid.offsetWidth} ${grid.offsetHeight}`);
            setAttribute(svg, "width", grid.offsetWidth);
            setAttribute(svg, "height", grid.offsetHeight);
            count++;
        }
        return count;
    }

    function refresh(root) {
        let count = 0;
        for (const figure of figuresIn(root)) {
            const canvas = figure.querySelector(".diagram-canvas");
            // Detached build nodes, hidden preview slides and display:none CSS
            // have no geometry. They are measured when they become visible.
            if (!canvas?.offsetWidth || !canvas.offsetHeight) continue;
            const model = readModel(figure), rectangles = new Map();
            for (const box of canvas.querySelectorAll(".diagram-node")) {
                const rect = localRectangle(box, canvas);
                if (rect?.width > 0 && rect.height > 0) rectangles.set(box.getAttribute("data-node-id"), rect);
            }
            if (rectangles.size !== model.nodes.length) continue;
            const titleHeights = Object.create(null);
            for (const group of canvas.querySelectorAll(".diagram-group")) titleHeights[group.getAttribute("data-group-id")] = group.querySelector(".diagram-group-title").offsetHeight;
            const metrics = canvas.querySelector(".diagram-route-metrics");
            const geometry = diagram.geometry(model, rectangles, { radius: metrics.offsetWidth, gap: metrics.offsetHeight, titleHeights });
            const instance = figure.getAttribute("data-diagram-instance");
            const rules = [];
            geometry.groups.forEach(group => rules.push(`.${instance} [data-group-id="${group.id}"]{--diagram-group-x:${group.x}px;--diagram-group-y:${group.y}px;--diagram-group-width:${group.width}px;--diagram-group-height:${group.height}px}`));
            geometry.edges.forEach((edge, index) => {
                setAttribute(canvas.querySelector(`.diagram-edge[data-edge-index="${index}"]`), "d", edge.path);
                if (model.edges[index].label) rules.push(`.${instance} .diagram-edge-label[data-edge-index="${index}"]{--diagram-label-x:${edge.label.x}px;--diagram-label-y:${edge.label.y}px}`);
            });
            // Center the visible drawing, including group padding, routed bends
            // and labels, without changing authored coordinates or attachments.
            const extents = [...rectangles.values(), ...geometry.groups].flatMap(rect => [rect.x, rect.x + rect.width]);
            geometry.edges.forEach((edge, index) => {
                for (const point of edge.points) extents.push(point.x);
                const label = canvas.querySelector(`.diagram-edge-label[data-edge-index="${index}"]`);
                if (label) extents.push(edge.label.x - label.offsetWidth / 2, edge.label.x + label.offsetWidth / 2);
            });
            const offset = (canvas.offsetWidth - Math.min(...extents) - Math.max(...extents)) / 2;
            rules.push(`.${instance} .diagram-canvas{--diagram-offset-x:${offset}px}`);
            const svg = canvas.querySelector(".diagram-connectors");
            setAttribute(svg, "viewBox", `0 0 ${canvas.offsetWidth} ${canvas.offsetHeight}`);
            setAttribute(svg, "width", canvas.offsetWidth);
            setAttribute(svg, "height", canvas.offsetHeight);
            const style = canvas.querySelector("style[data-diagram-runtime]");
            const css = rules.join("\n");
            if (style.textContent !== css) style.textContent = css;
            count++;
        }
        return count + refreshRoadmaps(root);
    }

    function observe(doc) {
        const view = doc.defaultView;
        if (!view) return { refresh: () => refresh(doc), disconnect() {} };
        let active = true, pending = null;
        const watched = new Set();
        const schedule = () => {
            if (!active || pending !== null) return;
            pending = view.requestAnimationFrame(run);
        };
        const resize = view.ResizeObserver ? new view.ResizeObserver(schedule) : null;
        const sync = () => {
            if (!resize) return;
            const next = new Set(doc.querySelectorAll(".diagram-node,.diagram-canvas,.diagram-group-title,.diagram-route-metrics,.roadmap-blocks,.roadmap-phase"));
            for (const node of watched) if (!next.has(node)) { resize.unobserve(node); watched.delete(node); }
            for (const node of next) if (!watched.has(node)) { resize.observe(node); watched.add(node); }
        };
        function run() {
            pending = null;
            if (!active) return;
            sync();
            refresh(doc);
        }
        const observer = new view.MutationObserver(records => {
            if (records.some(record => {
                const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
                return !target?.closest(".diagram-connectors,.diagram-route-metrics,[data-diagram-runtime],[data-diagram-source]");
            })) schedule();
        });
        const loaded = event => {
            if (!event.target.closest?.("[data-diagram-runtime],[data-diagram-source]")) schedule();
        };
        observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
        view.addEventListener("resize", schedule);
        doc.addEventListener("load", loaded, true);
        doc.fonts?.addEventListener("loadingdone", schedule);
        doc.fonts?.addEventListener("loadingerror", schedule);
        doc.fonts?.ready.then(schedule);
        schedule();
        return {
            refresh() {
                if (!active) return 0;
                sync();
                return refresh(doc);
            },
            disconnect() {
                active = false;
                if (pending !== null) view.cancelAnimationFrame(pending);
                observer.disconnect();
                resize?.disconnect();
                watched.clear();
                view.removeEventListener("resize", schedule);
                doc.removeEventListener("load", loaded, true);
                doc.fonts?.removeEventListener("loadingdone", schedule);
                doc.fonts?.removeEventListener("loadingerror", schedule);
            },
        };
    }

    return Object.freeze({ replace, refresh, observe });
});
