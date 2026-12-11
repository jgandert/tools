'use strict';

// Self-contained so the browser and frozen-raster replay use one measurement.
// These source landmarks identify the six side interiors of the supplied hole;
// they do not come from the fitted path or its paint-component fragmentation.
function createSharpGeometricMetrics() {
    const holeVertices = [
        [.5575, .907], [.5795, .9205], [.5795, .9445],
        [.5575, .958], [.5355, .9445], [.5355, .9205],
    ];
    const flatteningError = .02;
    const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
    const unit = (x, y) => {
        const length = Math.hypot(x, y);
        return length > 1e-12 ? { x: x / length, y: y / length } : null;
    };
    function reverseSegment(segment) {
        const reversed = { ...segment, a: segment.b, b: segment.a };
        if (segment.type === 'C') [reversed.c1, reversed.c2] = [segment.c2, segment.c1];
        if (segment.type === 'A') {
            reversed.start = segment.start + segment.delta;
            reversed.delta = -segment.delta;
        }
        return reversed;
    }
    function ringSegments(ring, chains) {
        return ring.flatMap(halfEdge => {
            const chain = chains[halfEdge >> 1];
            const segments = halfEdge & 1
                ? chain.segments.slice().reverse().map(reverseSegment) : chain.segments;
            return segments.map(segment => ({ ...segment, chain: chain.id, halfEdge }));
        });
    }
    function tangent(segment, start) {
        if (segment.type === 'L') return unit(segment.b.x - segment.a.x, segment.b.y - segment.a.y);
        if (segment.type === 'C') {
            const p = start ? segment.a : segment.b;
            const controls = start ? [segment.c1, segment.c2, segment.b] : [segment.c2, segment.c1, segment.a];
            const sign = start ? 1 : -1;
            for (const q of controls) {
                const direction = unit(sign * (q.x - p.x), sign * (q.y - p.y));
                if (direction) return direction;
            }
            return null;
        }
        if (segment.type !== 'A') return null;
        const theta = segment.start + (start ? 0 : segment.delta);
        const co = Math.cos(segment.angle), si = Math.sin(segment.angle), sign = Math.sign(segment.delta);
        return unit(sign * (-segment.rx * Math.sin(theta) * co - segment.ry * Math.cos(theta) * si),
            sign * (-segment.rx * Math.sin(theta) * si + segment.ry * Math.cos(theta) * co));
    }
    function joins(segments, select = () => true) {
        let maximumGap = 0, maximumTurn = 0, totalTurn = 0, count = 0, sharedCount = 0;
        for (let i = 0; i < segments.length; i++) {
            const previous = segments[(i + segments.length - 1) % segments.length], next = segments[i];
            maximumGap = Math.max(maximumGap, distance(previous.b, next.a));
            if (!select(next.a, i)) continue;
            const a = tangent(previous, false), b = tangent(next, true);
            const turn = a && b ? Math.atan2(Math.abs(a.x * b.y - a.y * b.x), a.x * b.x + a.y * b.y) : Infinity;
            maximumTurn = Math.max(maximumTurn, turn);
            totalTurn += turn;
            count++;
            if (previous.chain !== next.chain) sharedCount++;
        }
        return { maximumGap, maximumTurn, totalTurn, count, sharedCount };
    }
    function segmentDistance(p, a, b) {
        const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
        const t = length2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2)) : 0;
        return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
    }
    function flattenSegment(segment) {
        const points = [segment.a], error = flatteningError;
        if (segment.type === 'L') points.push(segment.b);
        else if (segment.type === 'C') {
            const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
            const split = (a, c1, c2, b, depth) => {
                if (depth === 20 || Math.max(segmentDistance(c1, a, b), segmentDistance(c2, a, b)) <= error) {
                    points.push(b); return;
                }
                const ac = midpoint(a, c1), cc = midpoint(c1, c2), cb = midpoint(c2, b);
                const left = midpoint(ac, cc), right = midpoint(cc, cb), center = midpoint(left, right);
                split(a, ac, left, center, depth + 1); split(center, right, cb, b, depth + 1);
            };
            split(segment.a, segment.c1, segment.c2, segment.b, 0);
        } else if (segment.type === 'A') {
            const radius = Math.max(segment.rx, segment.ry);
            const step = 2 * Math.acos(Math.max(-1, 1 - error / Math.max(radius, error)));
            const count = Math.max(1, Math.ceil(Math.abs(segment.delta) / step));
            const co = Math.cos(segment.angle), si = Math.sin(segment.angle);
            for (let i = 1; i < count; i++) {
                const theta = segment.start + segment.delta * i / count;
                const x = segment.rx * Math.cos(theta), y = segment.ry * Math.sin(theta);
                points.push({ x: segment.cx + x * co - y * si, y: segment.cy + x * si + y * co });
            }
            points.push(segment.b);
        }
        return points;
    }
    function pointBetween(a, b, t) {
        if (t === 0) return a;
        if (t === 1) return b;
        return { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
    }
    const samePoint = (a, b) => a.x === b.x && a.y === b.y;
    const inWindow = (p, window) =>
        p.x > window.x[0] && p.x < window.x[1] && p.y > window.y[0] && p.y < window.y[1];
    function clipChord(chord, window) {
        const { a, b } = chord;
        let entry = 0, exit = 1;
        for (const axis of ['x', 'y']) {
            const [min, max] = window[axis];
            const delta = b[axis] - a[axis];
            if (delta === 0) {
                if (a[axis] <= min || a[axis] >= max) return null;
                continue;
            }
            const first = (min - a[axis]) / delta, last = (max - a[axis]) / delta;
            entry = Math.max(entry, Math.min(first, last));
            exit = Math.min(exit, Math.max(first, last));
        }
        if (exit <= entry) return null;
        if (entry === 0 && exit === 1) return chord;
        return { ...chord, a: pointBetween(a, b, entry), b: pointBetween(a, b, exit),
            startsCommand: chord.startsCommand && entry === 0 };
    }
    function* rawChords(ring, chains) {
        for (const h of ring) {
            const points = chains[h >> 1].raw, step = h & 1 ? -1 : 1;
            let i = step < 0 ? points.length - 1 : 0;
            for (let k = 1; k < points.length; k++, i += step) {
                const a = points[i], b = points[i + step];
                if (!samePoint(a, b)) yield { a, b, halfEdge: h };
            }
        }
    }
    // The source landmark is inside the D. Odd parity excludes detached
    // artwork on its ray. A half-open y interval counts a crossing vertex once.
    function rightCrossing(chords, probe, epsilon) {
        let x = Infinity, at = -1, index = 0, inside = false, tied = false;
        for (const { a, b } of chords) {
            if (probe.y >= Math.min(a.y, b.y) && probe.y <= Math.max(a.y, b.y) &&
                segmentDistance(probe, a, b) <= epsilon) {
                return { x: Infinity, at: -1, inside: false, tied: false };
            }
            if ((a.y > probe.y) !== (b.y > probe.y)) {
                const hit = a.x + (b.x - a.x) * (probe.y - a.y) / (b.y - a.y);
                if (hit > probe.x) {
                    inside = !inside;
                    if (hit < x - epsilon) { x = hit; at = index; tied = false; }
                    else if (Math.abs(hit - x) <= epsilon) tied = true;
                }
            }
            index++;
        }
        return { x, at, inside, tied };
    }
    // Both representations traverse the same directed half-edges. Record
    // consecutive passages in traversal order, including partial commands.
    function windowVisits(chords, window, epsilon, closedHalfEdge) {
        const visits = [], byHalfEdge = new Map();
        let visit, passage, firstPoint, lastPoint, previous = null, index = -1;
        for (const chord of chords) {
            index++;
            if (index === 0) firstPoint = chord.a;
            lastPoint = chord.b;
            const part = clipChord(chord, window);
            if (!part) { previous = null; continue; }
            const connected = previous && inWindow(chord.a, window) && distance(previous.b, chord.a) <= epsilon;
            if (!connected) { visit = { parts: [], passages: [] }; visits.push(visit); }
            if (!connected || previous.halfEdge !== chord.halfEdge) {
                if (!byHalfEdge.has(chord.halfEdge)) byHalfEdge.set(chord.halfEdge, []);
                const passages = byHalfEdge.get(chord.halfEdge);
                passage = { halfEdge: chord.halfEdge, entry: part.a, exit: part.b, parts: [] };
                passages.push(passage); visit.passages.push(passage);
            }
            passage.exit = part.b;
            const piece = { ...part, index };
            visit.parts.push(piece); passage.parts.push(piece);
            previous = chord;
        }
        // A seam can split one visit. A lone closed half-edge also splits the
        // same passage there; its fitted and raw seams may be anywhere.
        if (visits.length > 1) {
            const head = visits[0], tail = visits.at(-1);
            const first = head.parts[0], last = tail.parts.at(-1);
            if (first.index === 0 && last.index === index && inWindow(firstPoint, window) && distance(lastPoint, firstPoint) <= epsilon) {
                head.parts = tail.parts.concat(head.parts);
                if (closedHalfEdge) {
                    head.passages[0].entry = tail.passages[0].entry;
                    head.passages[0].parts = head.parts;
                    byHalfEdge.get(first.halfEdge).pop();
                } else head.passages = tail.passages.concat(head.passages);
                visits.pop();
            }
        }
        return { visits, byHalfEdge };
    }
    function matchingVisit(source, fitted, target, window, epsilon, limit, closedHalfEdge) {
        function side(value, [min, max]) {
            if (Math.abs(value - min) <= epsilon) return -1;
            if (Math.abs(value - max) <= epsilon) return 1;
            return 0;
        }
        function sameBoundary(a, b) {
            const gap = distance(a, b);
            if (closedHalfEdge && gap > limit) return false;
            const ax = side(a.x, window.x), ay = side(a.y, window.y);
            const bx = side(b.x, window.x), by = side(b.y, window.y);
            if (ax === bx && ay === by) return true;
            // A fit within the distance allowance can cross an adjacent side
            // near the same corner. Check this only for aligned passage ends.
            return ((ax !== 0 && by !== 0) || (ay !== 0 && bx !== 0)) && gap <= limit;
        }
        // Open half-edges have a fixed start node. A closed half-edge has only
        // cyclic order: exactly one phase must match every directed entrance
        // and exit in both side and position, within the same distance budget.
        const aligned = new Map();
        for (const h of new Set(target.passages.map(p => p.halfEdge))) {
            const a = source.byHalfEdge.get(h), b = fitted.byHalfEdge.get(h);
            if (!b || a.length !== b.length) return null;
            let phase = -1;
            for (let shift = 0; shift < (closedHalfEdge ? b.length : 1); shift++) {
                if (!a.every((p, i) => {
                    const q = b[(i + shift) % b.length];
                    return sameBoundary(p.entry, q.entry) && sameBoundary(p.exit, q.exit);
                })) continue;
                if (phase >= 0) return null;
                phase = shift;
            }
            if (phase < 0) return null;
            a.forEach((p, i) => aligned.set(p, b[(i + phase) % b.length]));
        }
        const visit = fitted.visits.find(visit => visit.passages.length === target.passages.length &&
            visit.passages.every((p, i) => p === aligned.get(target.passages[i])));
        return visit && { visit, aligned };
    }
    function curvedCommand(s, epsilon) {
        if (s.type === 'A') return s.rx > 0 && s.ry > 0 && s.delta !== 0;
        if (s.type !== 'C') return false;
        // A cubic encoding a straight line earns no curve length, including
        // collinear overshoots. Geometric roundoff is much smaller than .02 px.
        const points = [s.c1, s.c2, s.b];
        let longest = s.a, length = 0;
        for (const p of points) {
            const d = distance(p, s.a);
            if (d > length) { longest = p; length = d; }
        }
        return points.some(p => Math.abs((longest.x - s.a.x) * (p.y - s.a.y) -
            (longest.y - s.a.y) * (p.x - s.a.x)) > epsilon * length);
    }
    function nearestChord(p, chords) {
        let d = Infinity, edge = null;
        for (const chord of chords) {
            const candidate = segmentDistance(p, chord.a, chord.b);
            if (candidate < d) { d = candidate; edge = chord; }
        }
        return { p, d, edge };
    }
    function fitToSource(fitted, source, chordLimit) {
        let status = 'certified', maximumObservedDistance = 0;
        function observe(p) {
            const sample = nearestChord(p, source);
            maximumObservedDistance = Math.max(maximumObservedDistance, sample.d);
            if (sample.d > chordLimit) status = 'exceeded';
            return sample;
        }
        function certify(a, b, depth) {
            if (status !== 'certified') return false;
            // Distance to one raw segment is convex along a chord. Distance
            // to the entire raw visit is 1-Lipschitz, even across a staircase.
            if (a.edge === b.edge || segmentDistance(b.p, a.edge.a, a.edge.b) <= chordLimit ||
                segmentDistance(a.p, b.edge.a, b.edge.b) <= chordLimit ||
                (a.d + b.d + distance(a.p, b.p)) / 2 <= chordLimit) return true;
            if (depth === 8) {
                status = 'uncertified';
                return false;
            }
            const middle = observe(pointBetween(a.p, b.p, .5));
            return certify(a, middle, depth + 1) && certify(middle, b, depth + 1);
        }
        let previous = null;
        for (const edge of fitted) {
            const a = previous && samePoint(previous.p, edge.a) ? previous : observe(edge.a);
            if (status !== 'certified') break;
            const b = samePoint(a.p, edge.b) ? a : observe(edge.b);
            if (!certify(a, b, 0)) break;
            previous = b;
        }
        return { status, maximumObservedDistance, chordLimit };
    }
    // Necessary ordered correspondence of vertices. The positions on one
    // target chord within a vertex's distance limit form an interval. Search
    // toward its beginning while retaining a verified reachable position;
    // unresolved narrow overlaps fail closed. Both cursors only advance.
    function followsPassage(parts, chords, limit) {
        let edge = 0, at = 0;
        function reach(p) {
            while (edge < chords.length) {
                const { a, b } = chords[edge];
                const within = t => distance(p, pointBetween(a, b, t)) <= limit;
                if (within(at)) return true;
                const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
                if (length2 > 0) {
                    const projection = ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2;
                    const closest = Math.max(at, Math.min(1, projection));
                    if (closest > at && within(closest)) {
                        // Bisection reduces cursor overshoot while keeping a
                        // verified point inside the disk. The fixed iteration
                        // budget can still reject an exact boundary contact.
                        let outside = at, inside = closest;
                        for (let bit = 0; bit < 53; bit++) {
                            const mid = (outside + inside) / 2;
                            if (mid === outside || mid === inside) break;
                            if (within(mid)) inside = mid;
                            else outside = mid;
                        }
                        at = inside; return true;
                    }
                }
                edge++; at = 0;
            }
            return false;
        }
        return parts.every(part => reach(part.a) && reach(part.b));
    }
    function passageFailure(aligned, limit) {
        for (const [source, fit] of aligned) {
            if (distance(source.entry, fit.entry) > limit || distance(source.exit, fit.exit) > limit) {
                return 'Matched window passage endpoints exceed the distance limit';
            }
            if (!followsPassage(source.parts, fit.parts, limit) || !followsPassage(fit.parts, source.parts, limit)) {
                return 'Source and fitted window passages do not certify in traversal order';
            }
            const forward = fitToSource(source.parts, fit.parts, limit);
            if (forward.status !== 'certified') return 'Source-to-fit window passage distance ' + forward.status;
            const reverse = fitToSource(fit.parts, source.parts, limit);
            if (reverse.status !== 'certified') return 'Fit-to-source window passage distance ' + reverse.status;
        }
        return null;
    }
    function measureExterior(rings, chains, probe, size, tolerance) {
        const wide = { x: [.58 * size, .62 * size], y: [.90 * size, .97 * size] };
        const narrow = { x: [.59 * size, .61 * size], y: wide.y };
        const epsilon = 32 * Number.EPSILON * size;
        // Reserve the .02 px flattening error from the existing forward
        // tolerance + lattice + .02 budget when certifying fitted chords.
        const chordLimit = tolerance + Math.SQRT2;
        const unavailable = reason => ({
            exteriorSource: { reason, sourceSamples: 0, sourceLength: 0, curvedLength: 0, maximumDistance: Infinity,
                fitToSource: { status: 'unavailable', maximumObservedDistance: null, chordLimit } },
            exteriorJoinTurnSum: Infinity, exteriorJoins: 0, exteriorSharedJoins: 0,
        });
        let selected = null, nearest = Infinity, ambiguous = false;
        for (const ring of rings) {
            const hit = rightCrossing(rawChords(ring, chains), probe, epsilon);
            if (!hit.inside) continue;
            if (hit.x < nearest - epsilon) {
                selected = { ring, at: hit.at }; nearest = hit.x; ambiguous = hit.tied;
            } else if (Math.abs(hit.x - nearest) <= epsilon) ambiguous = true;
        }
        if (!selected || !inWindow({ x: nearest, y: probe.y }, wide)) return unavailable('No enclosing source D crossing in the window');
        if (ambiguous) return unavailable('Ambiguous source D crossing');
        const firstChain = chains[selected.ring[0] >> 1];
        const closedHalfEdge = selected.ring.length === 1 && samePoint(firstChain.raw[0], firstChain.raw.at(-1));
        const source = windowVisits(rawChords(selected.ring, chains), wide, epsilon, closedHalfEdge);
        const target = source.visits.find(visit => visit.parts.some(part => part.index === selected.at));
        if (!target) return unavailable('No source D visit at its crossing');
        const segments = ringSegments(selected.ring, chains);
        const fitted = [];
        for (const [command, s] of segments.entries()) {
            const points = flattenSegment(s), curved = curvedCommand(s, epsilon);
            for (let i = 1; i < points.length; i++) {
                fitted.push({ a: points[i - 1], b: points[i], halfEdge: s.halfEdge, command, curved, startsCommand: i === 1 });
            }
        }
        if (!rightCrossing(fitted, probe, epsilon).inside) return unavailable('No enclosing fitted D crossing in the window');
        const fitVisits = windowVisits(fitted, wide, epsilon, closedHalfEdge);
        const correspondence = matchingVisit(source, fitVisits, target, wide, epsilon, chordLimit, closedHalfEdge);
        if (!correspondence) return unavailable('Ambiguous fitted D visit at the source window passages');
        const matched = correspondence.visit;
        const raw = target.parts, fit = matched.parts;
        const hit = rightCrossing(fit, probe, epsilon);
        if (hit.at < 0 || !inWindow({ x: hit.x, y: probe.y }, wide)) return unavailable('No fitted crossing on the matched D visit');
        if (hit.tied) return unavailable('Ambiguous fitted crossing on the matched D visit');
        const narrowFit = fit.map(edge => clipChord(edge, narrow)).filter(Boolean);
        if (!narrowFit.length) return unavailable('Fitted D visit misses the measurement window');

        let sourceSamples = 0, sourceLength = 0, maximumDistance = 0, lastSample = null;
        for (const edge of raw) {
            const part = clipChord(edge, narrow);
            if (!part) continue;
            sourceLength += distance(part.a, part.b);
            for (const p of [part.a, part.b]) {
                if (lastSample && samePoint(lastSample, p)) continue;
                maximumDistance = Math.max(maximumDistance, nearestChord(p, fit).d);
                sourceSamples++; lastSample = p;
            }
        }
        if (!sourceSamples) return unavailable('Source D visit misses the measurement window');
        let curvedLength = 0;
        for (const edge of narrowFit) if (edge.curved) curvedLength += distance(edge.a, edge.b);
        const reverse = fitToSource(narrowFit, raw, chordLimit);
        // Matching entrances and exits can survive a simultaneous split and
        // merge. Verify every passage used in this alignment before a curve
        // can receive support. Keep the narrow gate's own failure diagnostic.
        if (curvedLength > 0 && reverse.status === 'certified') {
            const failure = passageFailure(correspondence.aligned, chordLimit);
            if (failure) return unavailable(failure);
        }
        const commandJoins = new Set();
        for (let i = 0; i < fit.length; i++) {
            const edge = fit[i], previous = fit[(i + fit.length - 1) % fit.length];
            if (edge.startsCommand && inWindow(edge.a, wide) && distance(previous.b, edge.a) <= epsilon) commandJoins.add(edge.command);
        }
        const turns = joins(segments, (_p, command) => commandJoins.has(command));
        return {
            exteriorSource: { sourceSamples, sourceLength, curvedLength, maximumDistance,
                fitToSource: reverse },
            exteriorJoinTurnSum: turns.totalTurn, exteriorJoins: turns.count, exteriorSharedJoins: turns.sharedCount,
        };
    }
    function measure(result, size) {
        const { faces, componentIds, loops, chains } = result.debug;
        const probe = { x: .557 * size, y: .933 * size };
        const faceAtProbeX = y => componentIds[Math.floor(y) * size + Math.floor(probe.x)];
        const hole = faceAtProbeX(probe.y), outside = faceAtProbeX(.88 * size);
        const rings = loops[hole], segments = ringSegments(rings[0] || [], chains);
        const exterior = measureExterior(loops[outside] || [], chains, probe, size, result.stats.tolerance);
        let chainGap = 0, ringGap = 0, sharedEndpointGap = 0;
        const endpoints = new Map();
        for (const chain of chains) {
            for (let i = 1; i < chain.segments.length; i++) {
                chainGap = Math.max(chainGap, distance(chain.segments[i - 1].b, chain.segments[i].a));
            }
            if (!chain.segments.length || !chain.raw.length) continue;
            for (const [raw, fitted] of [[chain.raw[0], chain.segments[0].a],
                [chain.raw.at(-1), chain.segments.at(-1).b]]) {
                const key = `${raw.x},${raw.y}`, other = endpoints.get(key);
                if (other) sharedEndpointGap = Math.max(sharedEndpointGap, distance(other, fitted));
                else endpoints.set(key, fitted);
            }
        }
        for (const faceRings of loops) for (const ring of faceRings || []) {
            const fitted = ringSegments(ring, chains);
            for (let i = 0; i < fitted.length; i++) {
                ringGap = Math.max(ringGap, distance(fitted[i].b, fitted[(i + 1) % fitted.length].a));
            }
        }
        return {
            stats: result.stats, hole, outside, holePaint: result.stats.palette[faces[hole].color],
            ringCount: rings.length, segments, holeConnectionError: joins(segments).maximumGap,
            curvedExterior: exterior.exteriorSource.curvedLength > 0, ...exterior,
            chainGap, ringGap, sharedEndpointGap,
        };
    }
    function pixel(image, x, y) {
        const px = Math.max(0, Math.min(image.width - 1, x - .5));
        const py = Math.max(0, Math.min(image.height - 1, y - .5));
        const ix = Math.floor(px), iy = Math.floor(py), dx = px - ix, dy = py - iy;
        const out = [0, 0, 0];
        for (let row = 0; row <= 1; row++) for (let col = 0; col <= 1; col++) {
            const weight = (col ? dx : 1 - dx) * (row ? dy : 1 - dy);
            const at = 4 * (Math.min(image.height - 1, iy + row) * image.width + Math.min(image.width - 1, ix + col));
            for (let channel = 0; channel < 3; channel++) out[channel] += weight * image.data[at + channel];
        }
        return out;
    }
    function supportLine(points, preferredDirection) {
        const center = points.reduce((sum, p) => ({ x: sum.x + p.x / points.length, y: sum.y + p.y / points.length }), { x: 0, y: 0 });
        let xx = 0, yy = 0, xy = 0;
        for (const p of points) { const x = p.x - center.x, y = p.y - center.y; xx += x * x; yy += y * y; xy += x * y; }
        const angle = .5 * Math.atan2(2 * xy, xx - yy);
        let direction = { x: Math.cos(angle), y: Math.sin(angle) };
        if (direction.x * preferredDirection.x + direction.y * preferredDirection.y < 0) direction = { x: -direction.x, y: -direction.y };
        const normal = { x: -direction.y, y: direction.x };
        const deviations = points.map(p => (p.x - center.x) * normal.x + (p.y - center.y) * normal.y);
        return { center, direction, normal, maximumBow: Math.max(...deviations.map(Math.abs)),
            rms: Math.sqrt(deviations.reduce((sum, n) => sum + n * n, 0) / points.length) };
    }
    function straightSides(segments, image, vertices = holeVertices.map(([x, y]) => ({ x: x * image.width, y: y * image.height }))) {
        const center = vertices.reduce((sum, p) => ({ x: sum.x + p.x / vertices.length, y: sum.y + p.y / vertices.length }), { x: 0, y: 0 });
        return vertices.map((a, index) => {
            const b = vertices[(index + 1) % vertices.length], direction = unit(b.x - a.x, b.y - a.y);
            let normal = { x: -direction.y, y: direction.x };
            if ((center.x - a.x) * normal.x + (center.y - a.y) * normal.y < 0) normal = { x: -normal.x, y: -normal.y };
            const source = [];
            // Interior 18%-82% excludes the supplied bitmap's softened corners.
            // The RGB crossing is measured from original working pixels, without
            // reading inferred paint labels or choosing a reference from output.
            for (let station = 0; station < 25; station++) {
                const t = .18 + .64 * station / 24, p = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
                const blue = pixel(image, p.x - 4 * normal.x, p.y - 4 * normal.y);
                const delta = blue.map(channel => 255 - channel), denominator = delta.reduce((sum, n) => sum + n * n, 0);
                if (denominator < 10000) continue;
                const coverage = offset => pixel(image, p.x + offset * normal.x, p.y + offset * normal.y)
                    .reduce((sum, channel, i) => sum + (channel - blue[i]) * delta[i], 0) / denominator;
                let previous = coverage(-4), crossing = null;
                for (let step = 1; step <= 64; step++) {
                    const offset = -4 + step / 8, current = coverage(offset);
                    if (previous < .5 && current >= .5) {
                        const at = offset - .125 + .125 * (.5 - previous) / (current - previous);
                        if (crossing === null || Math.abs(at) < Math.abs(crossing)) crossing = at;
                    }
                    previous = current;
                }
                if (crossing !== null) source.push({ x: p.x + crossing * normal.x, y: p.y + crossing * normal.y });
            }
            if (source.length !== 25) return { side: index, sourceSamples: source.length, coverage: 0, maximumGap: Infinity };
            const support = supportLine(source, direction), project = p =>
                (p.x - support.center.x) * support.direction.x + (p.y - support.center.y) * support.direction.y;
            const lo = project(source[0]), hi = project(source.at(-1)), intervals = [];
            let maximumOffset = 0;
            for (const segment of segments) {
                if (segment.type !== 'L') continue;
                const d = unit(segment.b.x - segment.a.x, segment.b.y - segment.a.y);
                if (!d || Math.abs(d.x * support.direction.x + d.y * support.direction.y) < Math.cos(.02)) continue;
                const pa = project(segment.a), pb = project(segment.b), left = Math.max(lo, Math.min(pa, pb)), right = Math.min(hi, Math.max(pa, pb));
                if (right <= left) continue;
                const offsetAt = position => {
                    const t = (position - pa) / (pb - pa);
                    return Math.abs((segment.a.x + t * (segment.b.x - segment.a.x) - support.center.x) * support.normal.x +
                        (segment.a.y + t * (segment.b.y - segment.a.y) - support.center.y) * support.normal.y);
                };
                const offset = Math.max(offsetAt(left), offsetAt(right));
                if (offset > .5) continue;
                maximumOffset = Math.max(maximumOffset, offset);
                intervals.push([left, right]);
            }
            intervals.sort((a, b) => a[0] - b[0]);
            let cursor = lo, uncovered = 0, maximumGap = 0;
            for (const [left, right] of intervals) {
                const gap = Math.max(0, left - cursor);
                maximumGap = Math.max(maximumGap, gap); uncovered += gap; cursor = Math.max(cursor, right);
            }
            const tail = Math.max(0, hi - cursor); uncovered += tail; maximumGap = Math.max(maximumGap, tail);
            return { side: index, sourceSamples: source.length, sourceBow: support.maximumBow, sourceRMS: support.rms,
                supportLength: hi - lo, lineSegments: intervals.length, coverage: 1 - uncovered / (hi - lo), maximumGap, maximumOffset };
        });
    }
    return { measure, straightSides, joins, ringSegments, reverseSegment, tangent };
}

const assert = require('node:assert/strict');
const cases = [
    { name: 'default working size and Auto', size: 1024, options: {}, polygon: 'hexagon', smooth: true },
    { name: 'large working size and Auto', size: 2000, options: {}, straightSourceSides: true, smooth: true },
    { name: 'large working size and two paints', size: 2000, options: { colors: 2 }, polygon: 'chamfered hexagon', smooth: true },
    { name: 'large working size with tighter fitting', size: 2000, options: { colors: 2, noise: 5, tolerance: .5 } },
];
function context(config, metric) {
    const { segments, ...summary } = metric;
    return JSON.stringify({ config, ...summary, segments: segments.length, types: segments.map(segment => segment.type).join('') });
}
function assertTopology(config, metric) {
    const detail = context(config, metric);
    assert.match(metric.stats.validation, /^passed/, detail);
    assert.equal(metric.stats.fallbackChains, 0, detail);
    assert.equal(metric.stats.sampleFallbackChains, 0, detail);
    assert.notEqual(metric.hole, metric.outside, detail);
    assert.equal(metric.holePaint, '#ffffff', detail);
    assert.equal(metric.ringCount, 1, detail);
    assert(metric.segments.length > 0, detail);
    for (const gap of [metric.holeConnectionError, metric.chainGap, metric.ringGap, metric.sharedEndpointGap]) {
        assert(gap < 1e-6, detail);
    }
    // Preserve the original command-level controls at 1024 Auto and 2000
    // two paints. Only the larger Auto case needs split-support measurement.
    if (config.polygon) {
        assert(metric.segments.every(segment => segment.type === 'L'), detail);
        assert.equal(metric.segments.filter(segment =>
            Math.hypot(segment.b.x - segment.a.x, segment.b.y - segment.a.y) > config.size * .015).length, 6, detail);
        if (config.polygon === 'hexagon') assert.equal(metric.segments.length, 6, detail);
    }
}
function assertCurvedExterior(config, metric) {
    const detail = context(config, metric);
    assert.equal(metric.curvedExterior, true, detail);
    assert.equal(metric.exteriorSource.fitToSource.status, 'certified', detail);
}
function assertSmoothExterior(config, metric) {
    const detail = context(config, metric);
    assertCurvedExterior(config, metric);
    // One smooth primitive can span this complete window with no join inside it.
    // Measure curve length inside the window and compare its source samples
    // with the corresponding fitted visit. The lattice allowance is separate
    // from the core's finer source-sample fidelity check.
    assert(metric.exteriorSource.sourceLength > config.size * .02, detail);
    assert(metric.exteriorSource.curvedLength > config.size * .01, detail);
    assert(metric.exteriorSource.maximumDistance <= metric.stats.tolerance + Math.SQRT2 + .02, detail);
    assert(metric.exteriorJoinTurnSum < .08, detail);
}
function assertStraightSourceSides(config, metric) {
    const detail = context(config, metric);
    assert.equal(metric.sides.length, 6, detail);
    for (const side of metric.sides) {
        assert.equal(side.sourceSamples, 25, detail);
        assert(side.sourceBow < .35, detail);
        assert(side.supportLength > config.size * .015, detail);
        assert(side.coverage >= .98, detail);
        assert(side.maximumGap <= .25, detail);
        assert(side.maximumOffset <= .5, detail);
    }
}
function assertAutoPaints(config, metric) {
    assert.equal(metric.stats.colors, 2, context(config, metric));
}
function assertArtwork(config, metric) {
    assertTopology(config, metric);
    assertCurvedExterior(config, metric);
    if (config.smooth) assertSmoothExterior(config, metric);
    if (config.straightSourceSides) assertStraightSourceSides(config, metric);
    if (!config.options.colors) assertAutoPaints(config, metric);
}

module.exports = { createSharpGeometricMetrics, cases, assertTopology, assertCurvedExterior,
    assertSmoothExterior, assertStraightSourceSides, assertAutoPaints, assertArtwork };
