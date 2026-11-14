const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const d = require("../diagram.js");

const simple = `node a "Start" at 0,40
node b "Finish" at 500,40
edge a.right -> b.left`;
const boxes = {
    a: { x: 0, y: 40, width: 260, height: 100 },
    b: { x: 500, y: 40, width: 260, height: 100 },
};
const vector = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };

function checkRoute(route, edge, rects) {
    assert.deepEqual(route.points[0], d.anchor(rects[edge.from.node], edge.from.side, edge.from.position));
    assert.deepEqual(route.points.at(-1), d.anchor(rects[edge.to.node], edge.to.side, edge.to.position));
    assert.ok(route.points.length >= 2);
    const first = route.points[0], second = route.points[1];
    const before = route.points.at(-2), last = route.points.at(-1);
    const start = vector[edge.from.side], end = vector[edge.to.side];
    assert.ok((second.x - first.x) * start[0] + (second.y - first.y) * start[1] > 0, "The initial segment leaves its attachment side.");
    assert.ok((last.x - before.x) * end[0] + (last.y - before.y) * end[1] < 0, "The last segment enters its attachment side.");
    for (let i = 1; i < route.points.length; i++) {
        const a = route.points[i - 1], b = route.points[i];
        assert.ok(a.x === b.x || a.y === b.y, "Every segment is orthogonal.");
        assert.notDeepEqual(a, b, "No zero-length segment remains.");
        assert.ok(Number.isFinite(b.x) && Number.isFinite(b.y));
        if (i > 1) {
            const previous = route.points[i - 2];
            assert.ok(Math.sign(a.x - previous.x) * Math.sign(b.x - a.x) + Math.sign(a.y - previous.y) * Math.sign(b.y - a.y) >= 0, "No immediate reversal remains.");
        }
    }
    assert.match(route.path, /^M /);
    assert.doesNotMatch(route.path, /NaN|Infinity|undefined/);
}

describe("diagram authoring grammar", () => {
    test("simple declarations are concise and defaults are explicit", () => {
        const model = d.parse(simple);
        assert.deepEqual([model.width, model.height], [1360, 480]);
        assert.equal(model.nodes[0].width, 260);
        assert.equal(model.nodes[0].variant, "light");
        assert.equal(model.nodes[0].body, "");
        assert.deepEqual(model.edges[0].from, { node: "a", side: "right", position: 0.5 });
        assert.equal(model.edges[0].arrows, "end");
        assert.equal(model.edges[0].dashed, false);
        assert.equal(model.edges[0].labelAt, 0.5);
    });

    test("multiline Markdown, Unicode and JSON escaped quotes survive exactly", () => {
        const model = d.parse(String.raw`title "A \"quoted\" diagram"
canvas 1200 420
node a "Café → review" at 0,.5 width 200 variant dark
  | **Bold** and [a link](#details).
  |
  | - First item
  |   - Nested item
  |     four spaces remain
  | <img src="images/a.png" alt="A">
# A readable source comment
  | Last paragraph.
node b "End" at 400,20 variant optional
edge a.right@0 -> b.top@1 arrows both dashed label "Say \"hello\"" label-at 0`);
        assert.equal(model.title, 'A "quoted" diagram');
        assert.equal(model.nodes[0].body, '**Bold** and [a link](#details).\n\n- First item\n  - Nested item\n    four spaces remain\n<img src="images/a.png" alt="A">\nLast paragraph.');
        assert.equal(model.nodes[0].y, 0.5);
        assert.equal(model.edges[0].label, 'Say "hello"');
        assert.equal(model.edges[0].from.position, 0);
        assert.equal(model.edges[0].to.position, 1);
        assert.equal(model.edges[0].labelAt, 0);
        assert.equal(model.edges[0].arrows, "both");
        assert.equal(model.edges[0].dashed, true);
    });

    test("groups, edges and bundles can refer to later declarations", () => {
        const model = d.parse(`group delivery "Delivery" members a,b padding 0 variant accent
edge a.right -> b.left via shared arrows none
node a "A" at -10,0 variant light
node b "B" at 400,0 variant accent
bundle shared x=320`);
        assert.deepEqual(model.groups[0].members, ["a", "b"]);
        assert.equal(model.groups[0].padding, 0);
        assert.deepEqual(model.edges[0].via, { axis: "x", value: 320 });
        assert.equal(model.edges[0].arrows, "none");
    });

    test("inline bundle lines and explicit orthogonal loops are parsed", () => {
        const model = d.parse(`${simple}\nedge a.bottom@.75 -> a.left@.2 bends 350,300;-40,300 arrows both\nedge a.top -> b.top via y=-24`);
        assert.deepEqual(model.edges[1].bends, [{ x: 350, y: 300 }, { x: -40, y: 300 }]);
        assert.deepEqual(model.edges[2].via, { axis: "y", value: -24 });
    });

    test("prototype-like IDs are ordinary safe IDs", () => {
        const model = d.parse('node constructor "A" at 0,0\nnode toString "B" at 400,0\nedge constructor.right -> toString.left');
        assert.equal(model.nodes.length, 2);
        assert.equal(model.edges[0].from.node, "constructor");
        const grouped = d.parse('node a "A" at 0,0\ngroup constructor "Group" members a');
        assert.equal(d.geometry(grouped, boxes, { titleHeights: {} }).groups[0].id, "constructor");
    });

    const invalid = [
        ["", /at least one node/],
        ["| orphan", /must follow a node/],
        ['node a "A" at 0,0\nbundle x x=3\n| orphan', /must follow a node/],
        ['node a "A" at 0,0\nnode a "B" at 300,0', /Duplicate ID/],
        ['node a "A" at 0,0\ngroup a "G" members a', /Duplicate ID/],
        ['node a "A" at 0,0\nbundle a x=3', /Duplicate ID/],
        ['node a "A" at 0,0\nedge a.right -> missing.left', /unknown node/],
        ['node a "A" at 0,0\ngroup g "G" members missing', /unknown node/],
        ['node a "A" at 0,0\ngroup g "G" members a,a', /distinct/],
        ['node a "A" at 0,0\ngroup g "G" members a,', /IDs/],
        ['node a "A" at 0,0\nedge a.right -> a.left via nowhere', /Unknown bundle/],
        ['node a "A" at 0,0\nedge a.right -> a.left via a', /Unknown bundle/],
        ['node a "A" at 0,0\nedge a.right -> a.left via x=1 bends 0,0;0,10', /either via or bends/],
        ['node a "A" at 0,0\nedge a.right -> a.left bends 0,0', /2–32/],
        ['node a "A" at 0,0\nedge a.right -> a.left bends 0,0;20,20', /share x or y/],
        ['node a "A" at 0,0\nedge a.right -> a.left bends 0,0;0,0', /distinct/],
        ['node a "A" at 0,0\nedge a.right -> a.left bends 0,0;0,20;0,10', /reverse/],
        ['node a "A" at 0,0\nedge a.middle -> a.left', /endpoint/],
        ['node a "A" at 0,0\nedge a.right@-0.1 -> a.left', /between 0 and 1/],
        ['node a "A" at 0,0\nedge a.right -> a.left@1.1', /between 0 and 1/],
        ['node a "A" at 0,0\nedge a.right -> a.left arrows start', /Arrows/],
        ['node a "A" at 0,0\nedge a.right -> a.left dashed dashed', /Duplicate option/],
        ['node a "A" at 0,0\nedge a.right -> a.left label-at .2', /requires a label/],
        ['node a "A" at 0,0\nedge a.right -> a.left label Text', /double-quoted/],
        ['node a "A" at 0,0\nedge a.right -> a.left bogus 1', /Unknown option/],
        ['node a "A" at 0,0\nedge a.right -> a.left label "X" label-at 2', /between 0 and 1/],
        ['node a "A" at 0,0 width', /needs a value/],
        ['node a "A" at 0,0 width 200 width 300', /Duplicate option/],
        ['node a "A" at 0,0 height 100', /Unknown option/],
        ['node a "A" at 0,0 width 0', /greater than zero/],
        ['node a "A" at 0,0 variant warning', /Variant/],
        ['node 123 "A" at 0,0', /IDs/],
        ['node a "A" at NaN,0', /finite number/],
        ['node a "A" at Infinity,0', /finite number/],
        ['node a "A" at 1e3,0', /finite number/],
        ['node a "A" at 100001,0', /between/],
        ['node a "A" at 0, 0', /Unknown option|finite number/],
        ['node a "A" at 0', /point/],
        ['node a "" at 0,0', /nonempty/],
        ['node a "A at 0,0', /Unclosed/],
        ['node a "A"at 0,0', /space after/],
        [String.raw`node a "bad\q" at 0,0`, /JSON escapes/],
        ['canvas 0 100\nnode a "A" at 0,0', /greater than zero/],
        ['canvas 100 100\ncanvas 100 100\nnode a "A" at 0,0', /one canvas/],
        ['title "A"\ntitle "B"\nnode a "A" at 0,0', /one title/],
        ['node a "A" at 0,0\ngroup g "G" members a padding -1', /between/],
        ['node a "A" at 0,0\nbundle b z=1', /bundle line/],
        ['rectangle a "A" at 0,0', /Unknown declaration/],
    ];
    for (const [source, error] of invalid) test(`rejects malformed source: ${source.replace(/\n/g, " / ").slice(0, 90)}`, () => {
        const unchanged = source;
        assert.throws(() => d.parse(source), error);
        assert.equal(source, unchanged);
    });

    test("line numbers identify the failing author statement", () => {
        assert.throws(() => d.parse(`${simple}\n\nedge b.left -> absent.right`), /Diagram line 5:/);
    });

    test("bounded text, node, group, edge and bend counts prevent excessive work", () => {
        assert.throws(() => d.parse(null), /Source must be text/);
        assert.throws(() => d.parse(" ".repeat(d.limits.source + 1)), /exceeds/);
        assert.throws(() => d.parse("é".repeat(d.limits.source / 2 + 1)), /exceeds/);
        const nodes = Array.from({ length: 101 }, (_, i) => `node n${i} "N" at 0,0`).join("\n");
        assert.throws(() => d.parse(nodes), /at most 100 nodes/);
        const groups = Array.from({ length: 51 }, (_, i) => `group g${i} "G" members a`).join("\n");
        assert.throws(() => d.parse(`node a "A" at 0,0\n${groups}`), /at most 50 groups/);
        assert.throws(() => d.parse(`${simple}\n${"edge a.right -> b.left\n".repeat(300)}`), /at most 300 edges/);
        const bends = Array.from({ length: 33 }, (_, i) => `${i},0`).join(";");
        assert.throws(() => d.parse(`${simple}\nedge a.right -> b.left bends ${bends}`), /2–32/);
    });
});

describe("local-coordinate routing", () => {
    test("all side positions attach to their actual border", () => {
        const rect = { x: 10, y: 20, width: 100, height: 80 };
        assert.deepEqual(d.anchor(rect, "top", 0), { x: 10, y: 20 });
        assert.deepEqual(d.anchor(rect, "top", 1), { x: 110, y: 20 });
        assert.deepEqual(d.anchor(rect, "right", 0.25), { x: 110, y: 40 });
        assert.deepEqual(d.anchor(rect, "bottom", 0.5), { x: 60, y: 100 });
        assert.deepEqual(d.anchor(rect, "left", 1), { x: 10, y: 100 });
    });

    test("simple facing nodes produce a straight connector", () => {
        const edge = d.parse(simple).edges[0], result = d.route(edge, boxes);
        assert.deepEqual(result.points, [{ x: 260, y: 90 }, { x: 500, y: 90 }]);
        assert.deepEqual(result.label, { x: 380, y: 90 });
        assert.equal(result.path, "M 260 90 L 500 90");
        checkRoute(result, edge, boxes);
    });

    test("node size and position changes move both endpoints", () => {
        const edge = d.parse(simple).edges[0];
        const before = d.route(edge, boxes);
        const moved = { a: { ...boxes.a, width: 300, height: 180 }, b: { ...boxes.b, x: 650, y: 240 } };
        const after = d.route(edge, moved);
        checkRoute(after, edge, moved);
        assert.notDeepEqual(before.points, after.points);
        assert.deepEqual(after.points[0], { x: 300, y: 130 });
        assert.deepEqual(after.points.at(-1), { x: 650, y: 290 });
    });

    test("all side pairs retain outward/inward attachment across relative positions", () => {
        for (const bx of [-400, 0, 400]) for (const by of [-300, 0, 300]) {
            const rects = { a: { x: 0, y: 0, width: 120, height: 80 }, b: { x: bx, y: by, width: 160, height: 100 } };
            for (const from of Object.keys(vector)) for (const to of Object.keys(vector)) {
                const edge = { from: { node: "a", side: from, position: 0.25 }, to: { node: "b", side: to, position: 0.75 } };
                checkRoute(d.route(edge, rects), edge, rects);
            }
        }
    });

    test("shared x and y bundle lines remain in every routed path", () => {
        const rects = { a: { x: 50, y: 100, width: 120, height: 100 }, b: { x: 600, y: 300, width: 120, height: 100 } };
        for (const via of [{ axis: "x", value: 400 }, { axis: "y", value: 30 }]) {
            for (const from of Object.keys(vector)) for (const to of Object.keys(vector)) {
                const edge = { from: { node: "a", side: from }, to: { node: "b", side: to }, via };
                const result = d.route(edge, rects);
                checkRoute(result, edge, rects);
                assert.ok(result.points.some((point, i) => i && point[via.axis] === via.value && result.points[i - 1][via.axis] === via.value), `Shared ${via.axis} line must exist.`);
            }
        }
    });

    test("bundles on inward sides and coincident cross coordinates form safe elbows", () => {
        for (const via of [{ axis: "x", value: -80 }, { axis: "y", value: 90 }]) for (const from of Object.keys(vector)) for (const to of Object.keys(vector)) {
            const edge = { from: { node: "a", side: from }, to: { node: "b", side: to }, via };
            checkRoute(d.route(edge, boxes), edge, boxes);
        }
    });

    test("self loops work for every attachment side pair, including identical anchors", () => {
        for (const from of Object.keys(vector)) for (const to of Object.keys(vector)) {
            const edge = { from: { node: "a", side: from }, to: { node: "a", side: to } };
            const result = d.route(edge, boxes);
            checkRoute(result, edge, boxes);
            assert.ok(result.points.length >= 4);
        }
    });

    test("explicit loop bends are preserved and endpoints follow text growth", () => {
        const model = d.parse('node a "Review" at 100,100\nedge a.right -> a.bottom bends 500,350;200,350 label "Try again"');
        for (const height of [90, 180]) {
            const rects = { a: { x: 100, y: 100, width: 260, height } };
            const edge = model.edges[0], result = d.route(edge, rects);
            checkRoute(result, edge, rects);
            assert.ok(result.points.some(point => point.x === 500 && point.y === 350));
            // A collinear bend can be simplified while its exact location still
            // lies on a segment of the authored route.
            assert.ok(result.points.some((point, i) => i && point.y === 350 && result.points[i - 1].y === 350 && Math.min(point.x, result.points[i - 1].x) <= 200 && Math.max(point.x, result.points[i - 1].x) >= 200));
        }
    });

    test("rounded corners clamp to short segments and radius zero stays square", () => {
        const points = [{ x: 0, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 10 }];
        assert.equal(d.roundedPath(points, 100), "M 0 0 L 4 0 Q 8 0 8 4 L 8 10");
        assert.doesNotMatch(d.roundedPath(points, 0), /Q/);
        assert.equal(d.roundedPath([{ x: 0, y: 0 }], 0), "M 0 0");
    });

    test("label fractions include both exact endpoints and zero-length routes", () => {
        const points = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }];
        assert.deepEqual(d.pointAlong(points, 0), { x: 0, y: 0 });
        assert.deepEqual(d.pointAlong(points, 0.25), { x: 50, y: 0 });
        assert.deepEqual(d.pointAlong(points, 0.75), { x: 100, y: 50 });
        assert.deepEqual(d.pointAlong(points, 1), { x: 100, y: 100 });
        assert.deepEqual(d.pointAlong([{ x: 3, y: 4 }, { x: 3, y: 4 }]), { x: 3, y: 4 });
    });

    test("group bounds use actual member sizes, padding and title height", () => {
        const group = { members: ["a", "b"], padding: 20 };
        assert.deepEqual(d.groupBounds(group, boxes, 30), { x: -20, y: -10, width: 800, height: 170 });
        assert.deepEqual(d.groupBounds({ members: ["a"], padding: 0 }, boxes, 0), boxes.a);
        const model = d.parse(`${simple}\ngroup g "Group" members a,b`);
        const result = d.geometry(model, new Map(Object.entries(boxes)), { titleHeights: { g: 40 } });
        assert.equal(result.groups[0].id, "g");
        assert.equal(result.groups[0].y, -24);
        assert.equal(result.edges.length, 1);
    });

    test("geometry accepts explicit zero gap and radius", () => {
        const result = d.route(d.parse(simple).edges[0], boxes, { gap: 0, radius: 0 });
        assert.equal(result.path, "M 260 90 L 500 90");
    });

    test("missing, nonfinite, negative and zero dimensions fail clearly", () => {
        const edge = d.parse(simple).edges[0];
        assert.throws(() => d.route(edge, { a: boxes.a }), /Node b rectangle is missing/);
        for (const width of [0, -1, Infinity, NaN, undefined, null, false]) assert.throws(() => d.route(edge, { ...boxes, a: { ...boxes.a, width } }));
        assert.throws(() => d.anchor({ ...boxes.a, x: NaN }, "top"), /finite number/);
        assert.throws(() => d.anchor(boxes.a, "middle"), /attachment side/);
        assert.throws(() => d.anchor(boxes.a, "top", 1.2), /between 0 and 1/);
        assert.throws(() => d.route(edge, boxes, { gap: -1 }), /Connector gap/);
        assert.throws(() => d.route(edge, boxes, { radius: NaN }), /Corner radius/);
        assert.throws(() => d.route({ ...edge, via: { axis: "z", value: 20 } }, boxes), /Bundle axis/);
        assert.throws(() => d.route({ ...edge, via: { axis: "x", value: Infinity } }, boxes), /Bundle position/);
        assert.throws(() => d.route({ ...edge, bends: [{ x: 0, y: 0 }, { x: 2, y: 2 }] }, boxes), /share x or y/);
        assert.throws(() => d.route({ ...edge, labelAt: 3 }, boxes), /Label position/);
        assert.throws(() => d.roundedPath([], 0), /at least one point/);
        assert.throws(() => d.roundedPath([{ x: 0, y: 0 }, { x: 10, y: 10 }]), /orthogonal/);
        assert.throws(() => d.pointAlong([], 0), /at least one point/);
        assert.throws(() => d.groupBounds({ members: [] }, boxes), /at least one member/);
        assert.throws(() => d.geometry(null, boxes), /parsed diagram model/);
    });

    test("parsing and routing do not mutate input source, edge or rectangles", () => {
        const edge = d.parse(simple).edges[0];
        const edgeBefore = structuredClone(edge), rectsBefore = structuredClone(boxes);
        d.route(edge, boxes);
        assert.deepEqual(edge, edgeBefore);
        assert.deepEqual(boxes, rectsBefore);
        assert.deepEqual(d.parse(simple), d.parse(simple));
    });

    test("computed node borders can exceed source coordinate bounds without failing after commit", () => {
        const model = d.parse('node a "A" at 100000,100000 width 100000\nedge a.right -> a.bottom');
        const rects = { a: { x: 100000, y: 100000, width: 100000, height: 100000 } };
        checkRoute(d.route(model.edges[0], rects), model.edges[0], rects);
    });
});
