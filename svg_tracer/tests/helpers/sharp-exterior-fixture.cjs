'use strict';

// Original procedural D contours for the measurement tests and audit diagnostic.
const size = 1000;
const point = (x, y) => ({ x, y });
const line = (a, b) => ({ type: 'L', a, b });
const lines = points => points.slice(1).map((b, i) => line(points[i], b));
const lerp = (a, b, t) => point(a.x + t * (b.x - a.x), a.y + t * (b.y - a.y));
const exteriorCubic = { type: 'C', a: point(540, 890), c1: point(630, 890),
    c2: point(630, 980), b: point(540, 980) };
const exteriorArc = { type: 'A', a: point(550, 890), b: point(550, 980),
    cx: 550, cy: 935, rx: 55, ry: 45, angle: 0, start: -Math.PI / 2, delta: Math.PI };

function splitCubic({ a, b, c1, c2 }, t) {
    const ac = lerp(a, c1, t), cc = lerp(c1, c2, t), cb = lerp(c2, b, t);
    const left = lerp(ac, cc, t), right = lerp(cc, cb, t), center = lerp(left, right, t);
    return [{ type: 'C', a, c1: ac, c2: left, b: center },
        { type: 'C', a: center, c1: right, c2: cb, b }];
}
function pointOn(segment, t) {
    if (t === 0) return segment.a;
    if (t === 1) return segment.b;
    if (segment.type === 'L') return lerp(segment.a, segment.b, t);
    if (segment.type === 'A') {
        const theta = segment.start + t * segment.delta;
        const x = segment.rx * Math.cos(theta), y = segment.ry * Math.sin(theta);
        const co = Math.cos(segment.angle), si = Math.sin(segment.angle);
        return point(segment.cx + x * co - y * si, segment.cy + x * si + y * co);
    }
    const u = 1 - t;
    const coordinate = axis => u ** 3 * segment.a[axis] + 3 * u ** 2 * t * segment.c1[axis] +
        3 * u * t ** 2 * segment.c2[axis] + t ** 3 * segment.b[axis];
    return point(coordinate('x'), coordinate('y'));
}
const sample = (s, n) => Array.from({ length: n + 1 }, (_, i) => pointOn(s, i / n));
const lattice = p => point(Math.round(p.x), Math.round(p.y));
const facets = (s, n) => lines(sample(s, n));

const hole = [point(550, 925), point(565, 925), point(565, 940), point(550, 940), point(550, 925)];
const componentIds = new Uint32Array(size * size).fill(2);
componentIds[880 * size + 557] = 0;
componentIds[933 * size + 557] = 1;
function exteriorFixture(source, fitted = [source], { reverse = false, closure } = {}) {
    const closing = closure || lines([source.b, point(520, source.b.y), point(520, source.a.y), source.a]);
    const raw = sample(source, 512).map(lattice);
    for (const s of closing) raw.push(...sample(s, s.type === 'L' ? 1 : 128).slice(1).map(lattice));
    const h = reverse ? 1 : 0;
    const chains = [
        { id: 0, left: reverse ? 0 : 2, right: reverse ? 2 : 0, raw, segments: [...fitted, ...closing] },
        { id: 1, left: 2, right: 1, raw: hole, segments: lines(hole) },
    ];
    return { stats: { palette: ['#ffffff', '#174ba0'], tolerance: 1.25 },
        debug: { componentIds, chains, faces: [{ color: 0 }, { color: 0 }, { color: 1 }],
            loops: [[[h]], [[2]], [[h ^ 1], [3]]] } };
}
function partlyFacetedFixture() {
    const [first, remainder] = splitCubic(exteriorCubic, .35);
    return exteriorFixture(exteriorCubic, [first, ...facets(remainder, 64)]);
}
function addDetachedEllipse(graph, cx = 605, cy = 908, rx = 3, ry = 3) {
    const right = point(cx + rx, cy), left = point(cx - rx, cy);
    const arcs = [0, Math.PI].map((start, i) => ({ type: 'A', a: i ? left : right, b: i ? right : left,
        cx, cy, rx, ry, angle: 0, start, delta: Math.PI }));
    const { chains, faces, loops } = graph.debug, id = chains.length, face = faces.length;
    chains.push({ id, left: face, right: 0, raw: [...sample(arcs[0], 64), ...sample(arcs[1], 64).slice(1)].map(lattice),
        segments: arcs });
    faces.push({ color: 1 });
    loops[0].push([2 * id]); loops.push([[2 * id + 1]]);
    return graph;
}

module.exports = { size, point, line, lines, exteriorCubic, exteriorArc, splitCubic, pointOn, facets,
    exteriorFixture, partlyFacetedFixture, addDetachedEllipse };
