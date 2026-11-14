/* Source-only diagrams: parsing and local-coordinate geometry, without a DOM. */
(function (root, factory) {
    "use strict";
    const api = factory();
    if (typeof module === "object" && module.exports) module.exports = api;
    else root.presentationDiagram = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
    "use strict";
    const ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
    const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
    const SIDES = Object.freeze({ top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 } });
    const VARIANTS = new Set(["light", "dark", "accent", "optional"]);
    const limits = Object.freeze({ source: 262144, nodes: 100, edges: 300, groups: 50, bends: 32, coordinate: 100000 });

    function fail(message, line) {
        throw new Error(`Diagram${line ? ` line ${line}` : ""}: ${message}`);
    }

    function number(value, label, { min = -Infinity, max = Infinity, line } = {}) {
        if (typeof value !== "number" && (typeof value !== "string" || !NUMBER.test(value))) fail(`${label} must be a finite number.`, line);
        const result = Number(value);
        if (!Number.isFinite(result)) fail(`${label} must be a finite number.`, line);
        if (result < min || result > max) fail(`${label} must be between ${min} and ${max}.`, line);
        return result;
    }

    function positive(value, label, line, max = Infinity) {
        const result = number(value, label, { min: 0, max, line });
        if (result === 0) fail(`${label} must be greater than zero.`, line);
        return result;
    }

    function identifier(value, line) {
        if (typeof value !== "string" || !ID.test(value)) fail("IDs must start with a letter and use at most 64 letters, digits, underscores or hyphens.", line);
        return value;
    }

    function tokenize(line, lineNumber) {
        const tokens = [];
        let i = 0;
        while (i < line.length) {
            if (/\s/.test(line[i])) { i++; continue; }
            const start = i;
            if (line[i] === '"') {
                i++;
                while (i < line.length && line[i] !== '"') {
                    if (line[i] === "\\") i++;
                    i++;
                }
                if (i >= line.length) fail("Unclosed quoted text.", lineNumber);
                i++;
                let value;
                try { value = JSON.parse(line.slice(start, i)); }
                catch { fail("Quoted text uses JSON escapes, such as \\\" or \\n.", lineNumber); }
                if (i < line.length && !/\s/.test(line[i])) fail("Add a space after quoted text.", lineNumber);
                tokens.push({ value, quoted: true });
            } else {
                while (i < line.length && !/\s/.test(line[i])) i++;
                tokens.push({ value: line.slice(start, i), quoted: false });
            }
        }
        return tokens;
    }

    function textToken(token, label, line) {
        if (!token?.quoted || !token.value.trim()) fail(`${label} must be nonempty double-quoted text.`, line);
        return token.value;
    }

    function point(value, line) {
        const parts = typeof value === "string" ? value.split(",") : [];
        if (parts.length !== 2) fail("A point uses x,y without spaces.", line);
        const range = { min: -limits.coordinate, max: limits.coordinate, line };
        return { x: number(parts[0], "x", range), y: number(parts[1], "y", range) };
    }

    function bendLine(value, line) {
        const match = typeof value === "string" && value.match(/^([xy])=(.+)$/);
        if (!match) fail("A bundle line uses x=number or y=number.", line);
        return { axis: match[1], value: number(match[2], "Bundle position", { min: -limits.coordinate, max: limits.coordinate, line }) };
    }

    function endpoint(value, line) {
        const match = typeof value === "string" && value.match(/^([A-Za-z][A-Za-z0-9_-]{0,63})\.(top|right|bottom|left)(?:@(.+))?$/);
        if (!match) fail("An edge endpoint uses node.top, node.right, node.bottom or node.left, optionally followed by @0…1.", line);
        return { node: match[1], side: match[2], position: match[3] === undefined ? 0.5 : number(match[3], "Side position", { min: 0, max: 1, line }) };
    }

    function options(tokens, start, allowed, line) {
        const result = Object.create(null);
        for (let i = start; i < tokens.length; i++) {
            const key = tokens[i].value;
            if (tokens[i].quoted || !allowed.includes(key)) fail(`Unknown option ${JSON.stringify(key)}.`, line);
            if (Object.hasOwn(result, key)) fail(`Duplicate option ${key}.`, line);
            if (key === "dashed") result[key] = true;
            else {
                if (!tokens[++i]) fail(`Option ${key} needs a value.`, line);
                result[key] = tokens[i];
            }
        }
        return result;
    }

    function variant(option, line) {
        const value = option?.value ?? "light";
        if (!VARIANTS.has(value)) fail("Variant must be light, dark, accent or optional.", line);
        return value;
    }

    function same(a, b) { return a.x === b.x && a.y === b.y; }
    function direction(a, b) { return { x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) }; }
    function dot(a, b) { return a.x * b.x + a.y * b.y; }
    function distance(a, b) { return Math.abs(b.x - a.x) + Math.abs(b.y - a.y); }

    function validBends(points, line) {
        if (points.length < 2 || points.length > limits.bends) fail(`Bends need 2–${limits.bends} points separated by semicolons.`, line);
        for (let i = 1; i < points.length; i++) {
            if (same(points[i - 1], points[i])) fail("Consecutive bend points must be distinct.", line);
            if (points[i - 1].x !== points[i].x && points[i - 1].y !== points[i].y) fail("Consecutive bend points must share x or y.", line);
            if (i > 1 && dot(direction(points[i - 2], points[i - 1]), direction(points[i - 1], points[i])) < 0) fail("Bends cannot immediately reverse direction.", line);
        }
        return points;
    }

    function parse(source) {
        if (typeof source !== "string") fail("Source must be text.");
        if (source.length > limits.source || new TextEncoder().encode(source).byteLength > limits.source) fail("Source exceeds 256 KiB of text.");
        const model = { version: 1, title: "", width: 1360, height: 480, nodes: [], groups: [], edges: [], bundles: [] };
        const ids = new Set(), nodeIds = new Set(), bundleById = new Map();
        let canvasSeen = false, titleSeen = false, bodyNode = null;
        const register = (id, line) => {
            identifier(id, line);
            if (ids.has(id)) fail(`Duplicate ID ${JSON.stringify(id)}.`, line);
            ids.add(id);
        };
        source.replace(/\r\n?/g, "\n").split("\n").forEach((raw, index) => {
            const line = index + 1;
            const body = raw.match(/^\s*\|(?: ?)(.*)$/);
            if (body) {
                if (!bodyNode) fail("A | description line must follow a node declaration.", line);
                bodyNode.body.push(body[1]);
                return;
            }
            const value = raw.trim();
            if (!value || value.startsWith("#")) return;
            bodyNode = null;
            const tokens = tokenize(value, line), values = tokens.map(token => token.value);
            const command = values[0];
            if (tokens[0].quoted) fail("A declaration must begin with a command.", line);
            if (command === "canvas") {
                if (canvasSeen || tokens.length !== 3) fail("Use one canvas declaration: canvas width height.", line);
                model.width = positive(values[1], "Canvas width", line, limits.coordinate);
                model.height = positive(values[2], "Canvas height", line, limits.coordinate);
                canvasSeen = true;
            } else if (command === "title") {
                if (titleSeen || tokens.length !== 2) fail('Use one title declaration: title "Text".', line);
                model.title = textToken(tokens[1], "Diagram title", line);
                titleSeen = true;
            } else if (command === "node") {
                if (tokens.length < 5 || values[3] !== "at") fail('Use node id "Title" at x,y, followed by optional width and variant.', line);
                register(values[1], line);
                const opts = options(tokens, 5, ["width", "variant"], line);
                const p = point(values[4], line);
                bodyNode = { id: values[1], title: textToken(tokens[2], "Node title", line), ...p, width: opts.width ? positive(opts.width.value, "Node width", line, limits.coordinate) : 260, variant: variant(opts.variant, line), body: [], line };
                model.nodes.push(bodyNode);
                nodeIds.add(bodyNode.id);
                if (model.nodes.length > limits.nodes) fail(`Use at most ${limits.nodes} nodes.`, line);
            } else if (command === "group") {
                if (tokens.length < 5 || values[3] !== "members") fail('Use group id "Title" members a,b, followed by optional variant and padding.', line);
                register(values[1], line);
                const opts = options(tokens, 5, ["variant", "padding"], line);
                const members = values[4].split(",");
                members.forEach(id => identifier(id, line));
                if (new Set(members).size !== members.length) fail("Group members must be distinct.", line);
                model.groups.push({ id: values[1], title: textToken(tokens[2], "Group title", line), members, variant: variant(opts.variant, line), padding: opts.padding ? number(opts.padding.value, "Group padding", { min: 0, max: limits.coordinate, line }) : 24, line });
                if (model.groups.length > limits.groups) fail(`Use at most ${limits.groups} groups.`, line);
            } else if (command === "bundle") {
                if (tokens.length !== 3) fail("Use bundle id x=number or bundle id y=number.", line);
                register(values[1], line);
                const item = { id: values[1], ...bendLine(values[2], line) };
                model.bundles.push(item);
                bundleById.set(item.id, item);
            } else if (command === "edge") {
                if (tokens.length < 4 || values[2] !== "->") fail("Use edge source.side -> target.side, followed by optional route properties.", line);
                const opts = options(tokens, 4, ["via", "bends", "arrows", "dashed", "label", "label-at"], line);
                if (opts.via && opts.bends) fail("An edge can use either via or bends, not both.", line);
                const arrows = opts.arrows?.value ?? "end";
                if (!["end", "both", "none"].includes(arrows)) fail("Arrows must be end, both or none.", line);
                const edge = { from: endpoint(values[1], line), to: endpoint(values[3], line), arrows, dashed: !!opts.dashed, label: opts.label ? textToken(opts.label, "Edge label", line) : "", labelAt: opts["label-at"] ? number(opts["label-at"].value, "Label position", { min: 0, max: 1, line }) : 0.5, line };
                if (opts["label-at"] && !opts.label) fail("label-at requires a label.", line);
                if (opts.via) {
                    if (opts.via.value.includes("=")) edge.via = bendLine(opts.via.value, line);
                    else edge.bundle = identifier(opts.via.value, line);
                }
                if (opts.bends) edge.bends = validBends(opts.bends.value.split(";").map(item => point(item, line)), line);
                model.edges.push(edge);
                if (model.edges.length > limits.edges) fail(`Use at most ${limits.edges} edges.`, line);
            } else fail(`Unknown declaration ${JSON.stringify(command)}.`, line);
        });
        if (!model.nodes.length) fail("Add at least one node.");
        model.nodes.forEach(node => { node.body = node.body.join("\n"); });
        model.groups.forEach(group => group.members.forEach(id => {
            if (!nodeIds.has(id)) fail(`Group ${group.id} references unknown node ${JSON.stringify(id)}.`, group.line);
        }));
        model.edges.forEach(edge => {
            for (const end of [edge.from, edge.to]) if (!nodeIds.has(end.node)) fail(`Edge references unknown node ${JSON.stringify(end.node)}.`, edge.line);
            if (edge.bundle) {
                const bundle = bundleById.get(edge.bundle);
                if (!bundle) fail(`Unknown bundle ${JSON.stringify(edge.bundle)}.`, edge.line);
                edge.via = { axis: bundle.axis, value: bundle.value };
            }
        });
        return model;
    }

    function rectangle(rect, label = "Node") {
        if (!rect || typeof rect !== "object") fail(`${label} rectangle is missing.`);
        return { x: number(rect.x, `${label} x`), y: number(rect.y, `${label} y`), width: positive(rect.width, `${label} width`), height: positive(rect.height, `${label} height`) };
    }

    function anchor(rect, side, position = 0.5) {
        rect = rectangle(rect);
        if (!Object.hasOwn(SIDES, side)) fail("Unknown attachment side.");
        position = number(position, "Side position", { min: 0, max: 1 });
        if (side === "top" || side === "bottom") return { x: rect.x + rect.width * position, y: rect.y + (side === "bottom" ? rect.height : 0) };
        return { x: rect.x + (side === "right" ? rect.width : 0), y: rect.y + rect.height * position };
    }

    function simplify(points) {
        const result = [];
        for (const p of points) {
            if (result.length && same(result.at(-1), p)) continue;
            if (result.length > 1 && dot(direction(result.at(-2), result.at(-1)), direction(result.at(-1), p)) === 1) result.pop();
            result.push({ x: p.x, y: p.y });
        }
        return result;
    }

    function enters(rect, a, b) {
        if (a.x === b.x) return a.x > rect.x && a.x < rect.x + rect.width && Math.max(a.y, b.y) > rect.y && Math.min(a.y, b.y) < rect.y + rect.height;
        return a.y > rect.y && a.y < rect.y + rect.height && Math.max(a.x, b.x) > rect.x && Math.min(a.x, b.x) < rect.x + rect.width;
    }

    function admissible(points, incoming, outgoing) {
        if (points.length < 2) return !incoming || !outgoing || dot(incoming, outgoing) >= 0;
        const first = direction(points[0], points[1]), last = direction(points.at(-2), points.at(-1));
        if (incoming && dot(incoming, first) < 0 || outgoing && dot(last, outgoing) < 0) return false;
        for (let i = 1; i < points.length; i++) {
            if (points[i - 1].x !== points[i].x && points[i - 1].y !== points[i].y) return false;
            if (i > 1 && dot(direction(points[i - 2], points[i - 1]), direction(points[i - 1], points[i])) < 0) return false;
        }
        return true;
    }

    // A small, deterministic set of elbows avoids the two endpoint boxes when
    // possible. Other nodes are intentionally not a general obstacle graph.
    function join(a, b, incoming, outgoing, obstacles, gap) {
        const clearance = Math.max(1, gap);
        const xs = new Set([a.x, b.x, (a.x + b.x) / 2, Math.min(a.x, b.x) - clearance, Math.max(a.x, b.x) + clearance]);
        const ys = new Set([a.y, b.y, (a.y + b.y) / 2, Math.min(a.y, b.y) - clearance, Math.max(a.y, b.y) + clearance]);
        for (const rect of obstacles) {
            xs.add(rect.x - clearance); xs.add(rect.x + rect.width + clearance);
            ys.add(rect.y - clearance); ys.add(rect.y + rect.height + clearance);
        }
        const candidates = [[a, b], [a, { x: b.x, y: a.y }, b], [a, { x: a.x, y: b.y }, b]];
        for (const x of xs) candidates.push([a, { x, y: a.y }, { x, y: b.y }, b]);
        for (const y of ys) candidates.push([a, { x: a.x, y }, { x: b.x, y }, b]);
        for (const x of xs) for (const y of ys) {
            candidates.push([a, { x, y: a.y }, { x, y }, { x: b.x, y }, b]);
            candidates.push([a, { x: a.x, y }, { x, y }, { x, y: b.y }, b]);
        }
        let best, bestScore = Infinity, fallback, fallbackScore = Infinity;
        for (const candidate of candidates) {
            const points = simplify(candidate);
            if (!admissible(points, incoming, outgoing)) continue;
            let length = 0, blocked = false;
            for (let i = 1; i < points.length; i++) {
                length += distance(points[i - 1], points[i]);
                if (obstacles.some(rect => enters(rect, points[i - 1], points[i]))) blocked = true;
            }
            const score = length + Math.max(0, points.length - 2) * clearance / 4;
            if (score < fallbackScore) { fallback = points; fallbackScore = score; }
            if (!blocked && score < bestScore) { best = points; bestScore = score; }
        }
        return best || fallback;
    }

    function roundedPath(points, radius = 10) {
        radius = number(radius, "Corner radius", { min: 0 });
        if (!Array.isArray(points) || !points.length) fail("A route needs at least one point.");
        points = simplify(points.map(p => ({ x: number(p?.x, "Point x"), y: number(p?.y, "Point y") })));
        if (!admissible(points)) fail("A route must be orthogonal and cannot immediately reverse direction.");
        const n = value => String(Math.round(value * 1000) / 1000);
        let result = `M ${n(points[0].x)} ${n(points[0].y)}`;
        for (let i = 1; i < points.length - 1; i++) {
            const before = points[i - 1], here = points[i], after = points[i + 1];
            const r = Math.min(radius, distance(before, here) / 2, distance(here, after) / 2);
            const into = direction(before, here), out = direction(here, after);
            result += ` L ${n(here.x - into.x * r)} ${n(here.y - into.y * r)}`;
            if (r) result += ` Q ${n(here.x)} ${n(here.y)} ${n(here.x + out.x * r)} ${n(here.y + out.y * r)}`;
            else result += ` L ${n(here.x)} ${n(here.y)}`;
        }
        if (points.length > 1) result += ` L ${n(points.at(-1).x)} ${n(points.at(-1).y)}`;
        return result;
    }

    function pointAlong(points, fraction = 0.5) {
        fraction = number(fraction, "Label position", { min: 0, max: 1 });
        if (!Array.isArray(points) || !points.length) fail("A route needs at least one point.");
        points = points.map(p => ({ x: number(p?.x, "Point x"), y: number(p?.y, "Point y") }));
        let length = 0;
        for (let i = 1; i < points.length; i++) length += distance(points[i - 1], points[i]);
        let remaining = length * fraction;
        for (let i = 1; i < points.length; i++) {
            const segment = distance(points[i - 1], points[i]);
            if (segment > 0 && remaining <= segment) {
                const ratio = remaining / segment;
                return { x: points[i - 1].x + (points[i].x - points[i - 1].x) * ratio, y: points[i - 1].y + (points[i].y - points[i - 1].y) * ratio };
            }
            remaining -= segment;
        }
        return { ...points.at(-1) };
    }

    function getRect(rectangles, id) {
        const rect = rectangles instanceof Map ? rectangles.get(id) : rectangles && Object.hasOwn(rectangles, id) ? rectangles[id] : undefined;
        return rectangle(rect, `Node ${id}`);
    }

    function route(edge, rectangles, options = {}) {
        if (!edge?.from || !edge.to) fail("An edge needs from and to endpoints.");
        // Keep a visible outward segment even at zero/subpixel clearance. Without
        // it, a final elbow can approach tangentially along the selected border.
        const gap = Math.max(1, number(options.gap ?? 24, "Connector gap", { min: 0 }));
        const radius = number(options.radius ?? 10, "Corner radius", { min: 0 });
        const fromRect = getRect(rectangles, edge.from.node), toRect = getRect(rectangles, edge.to.node);
        const start = anchor(fromRect, edge.from.side, edge.from.position), end = anchor(toRect, edge.to.side, edge.to.position);
        const from = SIDES[edge.from.side], out = { x: -SIDES[edge.to.side].x, y: -SIDES[edge.to.side].y };
        const a = { x: start.x + from.x * gap, y: start.y + from.y * gap };
        const b = { x: end.x - out.x * gap, y: end.y - out.y * gap };
        const obstacles = [fromRect, toRect];
        let middle;
        if (edge.via && edge.bends) fail("An edge can use either via or bends, not both.");
        if (edge.bends) {
            const bends = validBends(edge.bends.map(p => ({ x: number(p?.x, "Bend x"), y: number(p?.y, "Bend y") })));
            const first = join(a, bends[0], from, direction(bends[0], bends[1]), obstacles, gap);
            const last = join(bends.at(-1), b, direction(bends.at(-2), bends.at(-1)), out, obstacles, gap);
            middle = [...first, ...bends, ...last];
        } else if (edge.via) {
            if (!["x", "y"].includes(edge.via.axis)) fail("Bundle axis must be x or y.");
            const value = number(edge.via.value, "Bundle position"), axis = edge.via.axis, cross = axis === "x" ? "y" : "x";
            const entry = { ...a, [axis]: value }, exit = { ...b, [axis]: value };
            for (let attempt = 0; attempt < 2; attempt++) {
                if (attempt) { entry[cross] -= Math.max(1, gap); exit[cross] += Math.max(1, gap); }
                const along = same(entry, exit) ? null : direction(entry, exit);
                middle = [...join(a, entry, from, along, obstacles, gap), exit, ...join(exit, b, along, out, obstacles, gap)];
                if (admissible(simplify([start, ...middle, end]))) break;
            }
        } else middle = join(a, b, from, out, obstacles, gap);
        const points = simplify([start, ...middle, end]);
        if (!admissible(points)) fail("Could not construct an orthogonal route; adjust the explicit bends or bundle line.", edge.line);
        return { points, path: roundedPath(points, radius), label: pointAlong(points, edge.labelAt ?? 0.5) };
    }

    function groupBounds(group, rectangles, titleHeight = 30) {
        if (!Array.isArray(group?.members) || !group.members.length) fail("A group needs at least one member.");
        const padding = number(group.padding ?? 24, "Group padding", { min: 0 });
        titleHeight = number(titleHeight, "Group title height", { min: 0 });
        const members = group.members.map(id => getRect(rectangles, id));
        const x = Math.min(...members.map(rect => rect.x)) - padding;
        const y = Math.min(...members.map(rect => rect.y)) - padding - titleHeight;
        return { x, y, width: Math.max(...members.map(rect => rect.x + rect.width)) + padding - x, height: Math.max(...members.map(rect => rect.y + rect.height)) + padding - y };
    }

    function geometry(model, rectangles, options = {}) {
        if (!model || !Array.isArray(model.nodes) || !Array.isArray(model.edges) || !Array.isArray(model.groups)) fail("A parsed diagram model is required.");
        model.nodes.forEach(node => getRect(rectangles, node.id));
        return {
            edges: model.edges.map(edge => route(edge, rectangles, options)),
            groups: model.groups.map(group => ({ id: group.id, ...groupBounds(group, rectangles, Object.hasOwn(options.titleHeights || {}, group.id) ? options.titleHeights[group.id] : 30) })),
        };
    }

    return Object.freeze({ parse, anchor, route, roundedPath, pointAlong, groupBounds, geometry, limits });
});
