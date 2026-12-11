// bench/interest_report.js — "did the DELIVERED layout follow the user's DSL
// interests" report, in user-facing geometric terms (not optimizer score).
// Evaluates both optimizers on the same DSL through one backend-agnostic rule
// model + a small geometry-query abstraction (GridGeom / SaGeom), so every
// metric uses the same physical definition. Effective minimum-side requests,
// rectangularity and native required-rule applicability follow each backend.
//
// Usage: bun bench/interest_report.js [--sa] [--thorough] [--dsl <file>] [seed...]
//   --sa         also run the SA optimizer (k=20, seeds 42 43 44 unless overridden)
//   --thorough   grid: opts.lookahead = 999
//   seed...      grid seeds (default 1..10); also overrides the SA seed list if given
import { readFileSync } from "fs";
import { createRequire } from "module";
import { parseSeedArgs } from "./seed_args.js";
import { parseDSL } from "../parser.js";
import { optimizeGrid, _internals } from "../grid_optimizer.js";

const require = createRequire(import.meta.url);

// mirrors grid_optimizer.js CIRCULATION_SHARE — used to give SA's hallways a
// comparable "expected" area even though SA never optimizes toward it
const CIRCULATION_SHARE = 0.07;
const WALL_EPS = 0.5; // cm tolerance for boundary-contact checks
const ADJ_EPS = 0.1;  // cm tolerance for shared-wall overlap checks
const METRIC_EPS = 1e-6;

const toArray = v => v === undefined ? [] : Array.isArray(v) ? v : [v];

// Keep a positive area as a significand times a power of two. A delivered
// rectangle's product or its share of a whole plan need not fit in a Number.
function areaParts(w, h = 1) {
    const ew = binaryExponent(w), eh = binaryExponent(h);
    return { value: (w / 2 ** ew) * (h / 2 ** eh), exponent: ew + eh };
}

function binaryExponent(number) {
    const rounded = Math.min(1023, Math.floor(Math.log2(number)));
    return number < 2 ** rounded ? rounded - 1 : rounded;
}

function sumAreas(areas) {
    let exponent = -Infinity, value = 0;
    for (const area of areas) {
        if (area.exponent > exponent) {
            value *= 2 ** (exponent - area.exponent);
            exponent = area.exponent;
        }
        value += area.value * 2 ** (area.exponent - exponent);
    }
    return value ? { value, exponent } : null;
}

function scaledRatio(value, exponent) {
    const parts = areaParts(value);
    const e = exponent + parts.exponent;
    // Round subnormals only after applying the significand.
    return e < -1022 ? (parts.value * 2 ** (e + 1022)) * 2 ** -1022 : parts.value * 2 ** e;
}

// Binary64 coordinates are integer multiples of 2^-1074. These exact units
// retain short intervals at large origins and cancellation in squared areas.
const metricBits = new DataView(new ArrayBuffer(8));
const fractionMask = (1n << 52n) - 1n;
function metricUnits(number) {
    metricBits.setFloat64(0, Math.abs(number));
    const bits = metricBits.getBigUint64(0), exponent = bits >> 52n;
    const fraction = bits & fractionMask;
    const units = exponent ? ((1n << 52n) | fraction) << (exponent - 1n) : fraction;
    return number < 0 ? -units : units;
}

function metricNumber(units, exponent = -1074) {
    if (!units) return 0;
    if (units < 0n) return -metricNumber(-units, exponent);
    const shift = Math.max(0, units.toString(2).length - 53, -1074 - exponent);
    const bits = BigInt(shift);
    let rounded = units >> bits;
    if (shift) {
        const twiceRemainder = (units - (rounded << bits)) * 2n;
        const quantum = 1n << bits;
        if (twiceRemainder > quantum || (twiceRemainder === quantum && (rounded & 1n))) rounded++;
    }
    return Number(rounded) * 2 ** (exponent + shift);
}

// The frame diagonal and center distance can have entirely different scales.
// Keep their binary exponents until the final division.
function lengthParts(x, y) {
    if (x < 0n) x = -x;
    if (y < 0n) y = -y;
    const largest = x > y ? x : y;
    const exponent = largest.toString(2).length - 1;
    return { value: Math.hypot(metricNumber(x, -exponent), metricNumber(y, -exponent)), exponent };
}

// Bind names in their declaration scope. The escaped path is only for display.
export function buildInterestModel(parsed) {
    if (parsed.errors?.length) throw new Error("DSL errors:\n  " + parsed.errors.join("\n  "));
    const rooms = [], rules = [], statements = new Map();
    function visit(plan, parent) {
        const measured = plan.modules.filter(room => room.area > 0);
        const config = plan.config ?? {};
        const scope = {
            parent, config, byId: new Map(), depth: parent ? parent.scope.depth + 1 : 0,
            areaMin: config.areaMin ?? parent?.scope.areaMin ?? 0,
            sideMax: config.sideMax ?? parent?.scope.sideMax ?? 0,
            rootMeasuredArea: parent ? null : sumAreas(measured.map(room => areaParts(room.area))),
            // An unspecified child has weight measuredSum / allChildren. After
            // normalization its share is 1 / (allChildren + unspecifiedChildren).
            childShareDivisor: plan.modules.length + (measured.length ? plan.modules.length - measured.length : 0),
        };
        const subjectGroups = new Map();
        for (const module of plan.modules) {
            let localSideMin;
            const part = module.id.replaceAll("~", "~0").replaceAll("/", "~1");
            scope.byId.set(module.id, {
                id: module.id, path: parent ? `${parent.path}/${part}` : part, parent, scope, inside: null,
                area: module.area, ratioMax: module.ratioMax ?? 0, sideMin: (localSideMin = module.sideMin) ?? 0,
                gridSideMin: localSideMin ?? config.sideMin ?? 0,
                areaMin: module.areaMin ?? scope.areaMin, sideMax: scope.sideMax,
            });
        }
        for (const module of plan.modules) {
            const room = scope.byId.get(module.id);
            rooms.push(room);
            for (const rule of module.rules ?? []) {
                const targets = toArray(rule.target).map(name => scope.byId.get(name) ?? parent?.scope.byId.get(name));
                let subjectGroup;
                if (rule.subjectAny && rule.subjectGroupId !== undefined) {
                    const id = rule.subjectGroupId;
                    if (!subjectGroups.has(id)) subjectGroups.set(id, { scope, id });
                    subjectGroup = subjectGroups.get(id);
                }
                const row = { subject: room, scope, rule, targets, subjectGroup };
                rules.push(row);
                const key = subjectGroup ?? row;
                if (!statements.has(key)) statements.set(key, []);
                statements.get(key).push(row);
            }
            if (module.inside?.modules.length) room.inside = visit(module.inside, room);
        }
        return scope;
    }
    const root = visit(parsed, null);
    const leafRooms = rooms.filter(room => !room.inside);
    const areaRooms = leafRooms.filter(room => room.area > 0);
    const limitRooms = rooms.filter(room => room.areaMin > 0 || room.sideMax > 0);
    return {
        root, rooms, rules, statements, leafRooms, areaRooms, limitRooms,
        hallwayRooms: leafRooms.filter(room => room.area === undefined),
    };
}

// Resolve each registered owner once through its parent index. A stage may
// have only root rooms; neither scope identity nor its model depends on order.
export function bindGridRooms(model, rooms) {
    const bindings = new Array(rooms.length);
    const pending = [];
    for (let i = 0; i < rooms.length; i++) {
        for (let owner = i; rooms[owner] && !(owner in bindings); owner = rooms[owner].parent ?? -1) {
            bindings[owner] = undefined;
            pending.push(owner);
        }
        while (pending.length) {
            const owner = pending.pop(), room = rooms[owner], parent = room.parent ?? -1;
            const scope = parent >= 0 ? bindings[parent]?.inside : model.root;
            bindings[owner] = scope?.byId.get(room.id);
        }
    }
    return bindings;
}

const adjacencyUnits = metricUnits(ADJ_EPS);
const wallUnits = metricUnits(WALL_EPS);
const halfUnits = metricUnits(0.5);
const geometryToleranceUnits = metricUnits(METRIC_EPS);
const areaToleranceUnits = geometryToleranceUnits << 1074n;
function axisIntersection(a, aw, b, bw, frameOrigin) {
    if (b < a) return axisIntersection(b, bw, a, aw, frameOrigin);
    const remainder = a + aw - b;
    const span = remainder < bw ? remainder : bw;
    const facing = a !== b && remainder > -adjacencyUnits && remainder < adjacencyUnits;
    // Accept a slightly penetrating edge only when its computed endpoint
    // rounds to the opposing origin in the local frame. The other room's far
    // edge cannot supply the rounding allowance for this comparison.
    const drift = facing && remainder > 0n &&
        metricNumber(a + aw - frameOrigin) === metricNumber(b - frameOrigin);
    return { span, facing, penetrates: span > 0n && !drift };
}

// Each adapter describes one board observation. Lazy logical seams use the
// painted cells, so callers finish querying it before advancing the board.
export class GridGeom {
    constructor(model, state) {
        this.backend = "grid";
        this.state = state;
        this.cellWidthUnits = metricUnits(state.cellW);
        this.cellHeightUnits = metricUnits(state.cellH);
        this.regions = _internals.collectStats(state).regions();
        this.indices = new Map();
        for (const [index, room] of bindGridRooms(model, state.rooms).entries()) {
            if (room) this.indices.set(room, index);
        }
    }

    has(room) {
        return this.regions.size(this.indices.get(room)) > 0;
    }

    bboxCm(room) {
        const b = this.regions.bounds(this.indices.get(room));
        return b ? { w: (b.x1 - b.x0 + 1) * this.state.cellW, h: (b.y1 - b.y0 + 1) * this.state.cellH } : null;
    }

    areaCm(room) {
        return this.regions.size(this.indices.get(room)) * this.state.cellW * this.state.cellH;
    }

    geometryLimitUnits(room) {
        const index = this.indices.get(room), size = this.regions.size(index), box = this.regions.bounds(index);
        if (!(size > 0) || !box) return null;
        return { area: BigInt(size) * this.cellWidthUnits * this.cellHeightUnits,
            w: BigInt(box.x1 - box.x0 + 1) * this.cellWidthUnits,
            h: BigInt(box.y1 - box.y0 + 1) * this.cellHeightUnits };
    }

    relativeArea(room) {
        // The physical area per cell cancels across this board.
        return areaParts(this.regions.size(this.indices.get(room)));
    }

    bloatRatio(room) {
        const index = this.indices.get(room);
        const quota = this.state.rooms[index]?.quota;
        return Number.isFinite(quota) && quota > 0 ? this.regions.size(index) / quota : null;
    }

    isRectDelivered(room) {
        return this.regions.rectangle(this.indices.get(room));
    }

    rectFlag(room) {
        return !!this.state.rooms[this.indices.get(room)]?.rect;
    }

    wallTouch(room, dir, scope = undefined) {
        const index = this.indices.get(room);
        if (scope?.parent) {
            const box = this.regions.bounds(index), frame = this.regions.bounds(this.indices.get(scope.parent));
            if (!box || !frame) return null;
            return touchesBounds(dir, box, frame, 0);
        }
        return this.regions.size(index) > 0 && this.regions.wall(index, dir);
    }

    adjacent(a, b) {
        return this.regions.pair("close", this.indices.get(a), this.indices.get(b), 0);
    }

    straightRun(a, b) {
        return this.regions.seamCm(this.indices.get(a), this.indices.get(b));
    }

    centroidCm(room) {
        const c = this.regions.centroid(this.indices.get(room));
        return c ? { x: (c.x + 0.5) * this.state.cellW, y: (c.y + 0.5) * this.state.cellH } : null;
    }

    planDiagCm(scope = undefined) {
        if (scope?.parent) {
            const box = this.bboxCm(scope.parent);
            return box ? Math.hypot(box.w, box.h) : null;
        }
        return Math.hypot(this.state.W * this.state.cellW, this.state.H * this.state.cellH);
    }

    centerUnits(room) {
        const c = this.regions.centroid(this.indices.get(room));
        // Multiplying the original cell coordinate and physical cell dimension
        // retains relative distances even when a physical center overflows.
        return c && { x: (metricUnits(c.x) + halfUnits) * this.cellWidthUnits,
            y: (metricUnits(c.y) + halfUnits) * this.cellHeightUnits };
    }

    frameUnits(scope) {
        const frame = scope?.parent ? this.regions.bounds(this.indices.get(scope.parent)) : null;
        const w = frame ? frame.x1 - frame.x0 + 1 : this.state.W, h = frame ? frame.y1 - frame.y0 + 1 : this.state.H;
        return { w: metricUnits(w) * this.cellWidthUnits, h: metricUnits(h) * this.cellHeightUnits };
    }
}

function touchesBounds(dir, box, frame, tolerance) {
    const touches = (edge, bound) => edge === bound || (edge < bound ? bound - edge : edge - bound) < tolerance;
    switch (dir) {
        case "north": return touches(box.y0, frame.y0);
        case "south": return touches(box.y1, frame.y1);
        case "west": return touches(box.x0, frame.x0);
        case "east": return touches(box.x1, frame.x1);
        case "edge": return touches(box.y0, frame.y0) || touches(box.y1, frame.y1)
            || touches(box.x0, frame.x0) || touches(box.x1, frame.x1);
        default: return false;
    }
}

// SA geometry: rooms are cm rects (already resolved by optimizeRecursive);
// a room keeps its own rect even when it has inside children, so no
// composite/union logic is needed the way GridGeom needs it.
export class SaGeom {
    constructor(model, rooms) {
        this.backend = "sa";
        this.root = model.root;
        this.flat = flattenSA(rooms, 0, 0, model.root, []);
        this.rooms = new Map(this.flat.map(({ binding, local }) => [binding, local]));
        /** @type {Map<object, { x: bigint, y: bigint, w: bigint, h: bigint }>} */
        this.exactRooms = new Map();
        /** @type {Map<object, { x0: bigint, y0: bigint, x1: bigint, y1: bigint }>} */
        this.exactFrames = new Map();
    }

    has(room) {
        return this.rooms.has(room);
    }

    bboxCm(name) {
        const r = this.rooms.get(name);
        return r ? { w: r.w, h: r.h } : null;
    }

    areaCm(room) {
        const r = this.rooms.get(room);
        return r ? r.w * r.h : 0;
    }

    geometryLimitUnits(room) {
        const r = this.exactRoom(room);
        return r && { area: r.w * r.h, w: r.w, h: r.h };
    }

    relativeArea(room) {
        const r = this.rooms.get(room);
        return areaParts(r.w, r.h);
    }

    bloatRatio(room) {
        const scope = room.scope;
        const target = room.parent ? this.relativeArea(room.parent) : scope.rootMeasuredArea;
        if (!target) return null;
        const actual = this.relativeArea(room);
        const factor = room.parent ? scope.childShareDivisor : 1 / CIRCULATION_SHARE;
        return scaledRatio((actual.value / target.value) * factor, actual.exponent - target.exponent);
    }

    isRectDelivered() {
        return true;
    }

    rectFlag() {
        return true;
    }

    wallTouch(room, dir) {
        const r = this.exactRoom(room);
        if (!r) return null;
        const parent = room.parent ? this.exactRoom(room.parent) : null;
        if (room.parent && !parent) return null;
        const bounds = parent ? { x0: parent.x, y0: parent.y, x1: parent.x + parent.w, y1: parent.y + parent.h }
            : this.exactFrame(room.scope);
        return touchesBounds(dir, { x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h },
            bounds, wallUnits);
    }

    adjacent(a, b) {
        return this.straightRun(a, b) > 0;
    }

    /** @returns {{ x: bigint, y: bigint, w: bigint, h: bigint } | null} */
    exactRoom(room) {
        const cached = this.exactRooms.get(room);
        if (cached) return cached;
        const r = this.rooms.get(room);
        if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.w) ||
            !Number.isFinite(r.h) || !(r.w > 0 && r.h > 0)) return null;
        const parent = room.parent ? this.exactRoom(room.parent) : null;
        if (room.parent && !parent) return null;
        const rect = { x: (parent?.x ?? 0n) + metricUnits(r.x), y: (parent?.y ?? 0n) + metricUnits(r.y),
            w: metricUnits(r.w), h: metricUnits(r.h) };
        this.exactRooms.set(room, rect);
        return rect;
    }

    straightRun(a, b) {
        if (!this.has(a) || !this.has(b)) return null;
        let left = a, right = b;
        while (left.scope.depth > right.scope.depth) left = left.parent;
        while (right.scope.depth > left.scope.depth) right = right.parent;
        if (left === right) return null;
        const A = this.exactRoom(a), B = this.exactRoom(b);
        if (!A || !B) return null;
        // Local siblings use their own frame. For a child and an exterior
        // room, the child frame preserves the original small local coordinates.
        const origin = a.scope === b.scope || a.scope.depth > b.scope.depth ? a.parent
            : b.scope.depth > a.scope.depth ? b.parent : null;
        const frame = origin && this.exactRoom(origin);
        const x = axisIntersection(A.x, A.w, B.x, B.w, frame?.x ?? 0n);
        const y = axisIntersection(A.y, A.h, B.y, B.h, frame?.y ?? 0n);
        if (x.penetrates && y.penetrates) return null;
        if (x.facing && y.span > adjacencyUnits) return metricNumber(y.span);
        if (y.facing && x.span > adjacencyUnits) return metricNumber(x.span);
        return 0;
    }

    centerUnits(room) {
        const r = this.exactRoom(room);
        // Twice the center preserves a half-subnormal side and a small side
        // added to a large origin. The frame uses the same units.
        return r && { x: 2n * r.x + r.w, y: 2n * r.y + r.h };
    }

    centroidCm(room) {
        const center = this.centerUnits(room);
        if (!center) return null;
        const frame = room.parent ? this.exactRoom(room.parent) : null;
        return { x: metricNumber(center.x - 2n * (frame?.x ?? 0n), -1075),
            y: metricNumber(center.y - 2n * (frame?.y ?? 0n), -1075) };
    }

    planDiagCm(scope = this.root) {
        const frame = this.exactFrame(scope);
        return frame ? Math.hypot(metricNumber(frame.x1 - frame.x0), metricNumber(frame.y1 - frame.y0)) : null;
    }

    exactFrame(scope) {
        let frame = this.exactFrames.get(scope);
        if (!frame) {
            for (const room of scope.byId.values()) {
                const r = this.exactRoom(room);
                if (!r) continue;
                const x1 = r.x + r.w, y1 = r.y + r.h;
                if (!frame) frame = { x0: r.x, y0: r.y, x1, y1 };
                else {
                    if (r.x < frame.x0) frame.x0 = r.x;
                    if (r.y < frame.y0) frame.y0 = r.y;
                    if (x1 > frame.x1) frame.x1 = x1;
                    if (y1 > frame.y1) frame.y1 = y1;
                }
            }
            if (!frame) return null;
            this.exactFrames.set(scope, frame);
        }
        return frame;
    }

    frameUnits(scope) {
        const frame = this.exactFrame(scope);
        return frame && { w: 2n * (frame.x1 - frame.x0), h: 2n * (frame.y1 - frame.y0) };
    }
}

// ============================================================== metrics A-D, F, G (shared)

function metricAreaFidelity(model, geom) {
    const samples = model.areaRooms.filter(room => geom.has(room)).map(room => ({
        room, requested: areaParts(room.area), delivered: geom.relativeArea(room),
    }));
    const requestedTotal = sumAreas(samples.map(sample => sample.requested));
    const deliveredTotal = sumAreas(samples.map(sample => sample.delivered));
    const rooms = samples.map(({ room, requested, delivered }) => {
        // (delivered / deliveredTotal) / (requested / requestedTotal), with
        // cancellation before either tiny individual share would round to zero.
        const ratio = scaledRatio((delivered.value / deliveredTotal.value) / (requested.value / requestedTotal.value),
            delivered.exponent - requested.exponent + requestedTotal.exponent - deliveredTotal.exponent);
        return { room: room.path, ratio, dev: Math.abs(ratio - 1) };
    });
    const hallways = [], unavailableHallways = [];
    for (const room of model.hallwayRooms) {
        if (!geom.has(room)) continue;
        const bloat = geom.bloatRatio(room);
        if (bloat === null) unavailableHallways.push({ room: room.path,
            reason: geom.backend === "sa" ? "no measured root area" : "no delivered grid quota" });
        else hallways.push({ room: room.path, bloat });
    }
    return { rooms, hallways, unavailableHallways };
}

function metricAspect(model, geom) {
    return model.leafRooms.filter(r => r.ratioMax > 0 && geom.has(r)).map(r => {
        const box = geom.bboxCm(r);
        if (!box) return {
            room: r.path,
            aspect: 0,
            ratioMax: r.ratioMax,
            excess: 0,
            violated: false,
            empty: true,
        };
        const aspect = Math.max(box.w, box.h) / Math.min(box.w, box.h);
        return {
            room: r.path,
            aspect,
            ratioMax: r.ratioMax,
            excess: aspect / r.ratioMax,
            violated: aspect - r.ratioMax > METRIC_EPS,
        };
    });
}

// Grid retains a flexible global minimum as an advisory interest; SA does
// not. One model can describe either backend without changing its declarations.
function requestedSideMin(room, geom) {
    return geom.backend === "grid" ? room.gridSideMin ?? room.sideMin : room.sideMin;
}

function metricSideMin(model, geom, includeShape = true) {
    const byRoom = new Map();
    for (const room of model.leafRooms) {
        const sideMin = requestedSideMin(room, geom);
        if (!(sideMin > 0) || !geom.has(room)) continue;
        const box = geom.bboxCm(room);
        const minSide = Math.min(box.w, box.h);
        byRoom.set(room, {
            room: room.path, minSide, sideMin, shortfall: sideMin - minSide,
            violated: sideMin - minSide > METRIC_EPS, ragged: includeShape && !geom.isRectDelivered(room),
        });
    }
    return byRoom;
}

export function classifyAdvisoryGeometry(rooms, geom, sideMinMetrics) {
    const intrinsic = [];
    const delivered = [];
    for (const room of rooms) {
        if (room.inside) continue;
        const sideMin = requestedSideMin(room, geom);
        if (!(sideMin > 0)) continue;
        const deficit = room.area > 0 ? metricUnits(sideMin) ** 2n - (metricUnits(room.area) << 1074n) : 0n;
        if (deficit > areaToleranceUnits) {
            const areaShortfall = metricNumber(deficit, -2148);
            intrinsic.push({
                room: room.path,
                path: room.path,
                area: room.area,
                sideMin,
                ratioMax: room.ratioMax,
                minimumArea: sideMin * sideMin,
                areaShortfall,
                squareSideShortfall: Number.isFinite(areaShortfall) ? areaShortfall / (sideMin + Math.sqrt(room.area))
                    : sideMin - Math.sqrt(room.area),
                reason: "exact-area rectangle needs area >= side_min^2",
            });
        }

        const observed = sideMinMetrics.get(room);
        if (!observed?.violated) continue;
        const parentBox = room.parent ? geom.bboxCm(room.parent) : null;
        const parentMinSide = parentBox ? Math.min(parentBox.w, parentBox.h) : 0;
        const containingBlocker = parentBox && sideMin - parentMinSide > METRIC_EPS;
        delivered.push({
            room: room.path,
            path: room.path,
            area: room.area,
            sideMin,
            ratioMax: room.ratioMax,
            minSide: observed.minSide,
            shortfall: observed.shortfall,
            kind: containingBlocker ? "delivered-containing-geometry" : "delivered-layout",
            parent: containingBlocker ? room.parent.path : null,
            parentMinSide: containingBlocker ? parentMinSide : null,
            reason: containingBlocker
                ? "delivered parent bbox is narrower than requested side_min"
                : "delivered geometry misses advisory side_min; no mathematical infeasibility proven",
        });
    }
    return { intrinsic, delivered };
}

function metricRectangularity(model, geom) {
    if (geom.backend !== "grid") return null; // SA always delivers rectangles
    const flagged = model.leafRooms.filter(r => geom.has(r) && geom.rectFlag(r));
    const nonRect = flagged.filter(r => !geom.isRectDelivered(r)).map(r => r.path);
    return { total: flagged.length, nonRect };
}

// A missing operand leaves a question open. An observed counterexample to ALL
// or a witness for ANY settles it, regardless of other pending operands.
function combineTruth(current, next, any) {
    if (current === any || next === any) return any;
    return current === null || next === null ? null : !any;
}

function relationObservations(geom) {
    const pairs = new Map(), centers = new Map(), diagonals = new Map();
    function pair(a, b) {
        const cached = pairs.get(a)?.get(b) ?? pairs.get(b)?.get(a);
        if (cached) return cached;
        const present = geom.has(a) && geom.has(b);
        const result = { present, run: present ? geom.straightRun(a, b) : null, distances: undefined };
        if (!pairs.has(a)) pairs.set(a, new Map());
        pairs.get(a).set(b, result);
        return result;
    }
    function center(room) {
        if (!centers.has(room)) centers.set(room, geom.centerUnits(room));
        return centers.get(room);
    }
    function distance(observation, a, b, scope) {
        if (observation.run === null) return null;
        observation.distances ??= new Map();
        if (!observation.distances.has(scope)) {
            const ca = center(a), cb = center(b);
            if (!diagonals.has(scope)) {
                const frame = geom.frameUnits(scope);
                diagonals.set(scope, frame && lengthParts(frame.w, frame.h));
            }
            const diag = diagonals.get(scope), d = ca && cb && lengthParts(ca.x - cb.x, ca.y - cb.y);
            const value = !d || !diag?.value ? null : d.value && scaledRatio(d.value / diag.value, d.exponent - diag.exponent);
            observation.distances.set(scope, Number.isFinite(value) ? value : null);
        }
        return observation.distances.get(scope);
    }
    return { pair, distance };
}

function relationMember(row, observations, details, cwl, present) {
    const { subject, rule, targets, scope } = row;
    const any = !!rule.any;
    const names = toArray(rule.target);
    let satisfied = !any, width = null, partial = !present, invalidUniversal = false;
    for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        const pair = observations.pair(subject, target);
        const run = pair.run;
        const adjacent = run === null ? null : run > 0;
        let verdict = null;
        if (pair.present) {
            verdict = run !== null && (rule.type === "far" ? run === 0
                : adjacent && (rule.type === "close" || cwl - run <= METRIC_EPS));
            if (run === null && !any) invalidUniversal = true;
            if (run !== null) width = width === null ? run : any ? Math.max(width, run) : Math.min(width, run);
        } else partial = true;
        satisfied = combineTruth(satisfied, verdict, any);
        if (details) details.push({ subject: subject.path, target: target?.path ?? names[i],
            present: pair.present, adjacent, run, dist: observations.distance(pair, subject, target, scope) });
    }
    // A universal with an invalid physical pair cannot supply a door. Other
    // subjects can still witness the complete statement independently.
    return { satisfied: present ? satisfied : null, width: invalidUniversal ? null : width,
        partial: partial && !invalidUniversal };
}

function observeStatement(members, geom, observations, details) {
    const first = members[0], rule = first.rule, type = rule.type;
    const dirs = type === "enclosed" ? ["edge"] : toArray(rule.dir);
    const directional = type === "at" || type === "not_at" || type === "enclosed";
    const cwl = rule.cwl ?? first.scope.config.cwl ?? 0;
    let satisfied = false, width = null, widthSubject = null, partial = false;
    for (const row of members) {
        const present = geom.has(row.subject);
        if (directional) {
            const verdict = present ? dirs.every(dir => geom.wallTouch(row.subject, dir, row.scope) === (type === "at")) : null;
            satisfied = combineTruth(satisfied, verdict, true);
            continue;
        }
        const member = relationMember(row, observations, details, cwl, present);
        satisfied = combineTruth(satisfied, member.satisfied, true);
        partial ||= member.partial;
        if (member.width !== null && (width === null || member.width > width)) {
            width = member.width;
            widthSubject = row.subject.path;
        }
    }
    return { dirs, directional, cwl, satisfied, width, widthSubject, partial };
}

function metricRules(model, geom) {
    const doors = [], pending = { doors: [], soft: [] };
    const soft = { at: [], not_at: [], enclosed: [], far: [], close: [], connect: [] };
    const observations = relationObservations(geom);
    for (const members of model.statements.values()) {
        const first = members[0], rule = first.rule, type = rule.type;
        const door = rule.required && type === "connect";
        if ((rule.required && !door) || !Object.hasOwn(soft, type)) continue;
        const subjects = members.map(row => row.subject.path);
        const subject = first.subjectGroup ? `any [${subjects.join(", ")}]` : subjects[0];
        const per = [], names = toArray(rule.target);
        const { dirs, directional, cwl, satisfied, width, widthSubject, partial } =
            observeStatement(members, geom, observations, door ? null : per);
        const base = { subject, subjects, satisfied };
        const targets = first.targets.map((room, i) => room?.path ?? names[i]);
        if (door) {
            (satisfied === null ? pending.doors : doors).push({ ...base, targets, cwl,
                doorWidth: partial ? null : width, observedWidth: width, widthSubject, partial,
                violated: satisfied === null ? null : !satisfied });
        } else {
            const detail = directional ? { dirs } : { targets, per };
            (satisfied === null ? pending.soft : soft[type]).push({ ...base, type, ...detail });
        }
    }
    return { doors, soft, pending };
}

function metricGeometryLimits(model, geom) {
    const areaMin = [], sideMax = [];
    // These are absolute physical requests, including each configured parent.
    // Existing relative-area and leaf-only shape interests keep their domains.
    for (const room of model.limitRooms) {
        const units = geom.geometryLimitUnits(room);
        if (!units) continue;
        if (room.areaMin > 0 && Number.isFinite(room.areaMin)) {
            const deficit = (metricUnits(room.areaMin) << 1074n) - units.area;
            areaMin.push({ room: room.path, minimum: room.areaMin, area: metricNumber(units.area, -2148),
                shortfall: deficit > 0n ? metricNumber(deficit, -2148) : 0,
                violated: deficit > areaToleranceUnits });
        }
        if (room.sideMax > 0 && Number.isFinite(room.sideMax)) {
            const longest = units.w > units.h ? units.w : units.h;
            const excess = longest - metricUnits(room.sideMax);
            sideMax.push({ room: room.path, maximum: room.sideMax, maxSide: metricNumber(longest),
                excess: excess > 0n ? metricNumber(excess) : 0, violated: excess > geometryToleranceUnits });
        }
    }
    return { areaMin, sideMax };
}

export function computeMetrics(model, geom, required) {
    const sideMin = metricSideMin(model, geom);
    return {
        backend: geom.backend,
        required,
        area: metricAreaFidelity(model, geom),
        aspect: metricAspect(model, geom),
        sideMin: [...sideMin.values()],
        ...metricGeometryLimits(model, geom),
        advisoryGeometry: classifyAdvisoryGeometry(model.leafRooms, geom, sideMin),
        rect: metricRectangularity(model, geom),
        ...metricRules(model, geom),
    };
}

// Stage tables need these two advisory verdicts but no per-target distances
// or door widths. Filter declarations once for all stages and requested runs.
export function createStageMetrics(model) {
    const statements = [...model.statements.values()].filter(([{ rule }]) =>
        !rule.required && (rule.type === "enclosed" || rule.type === "far"));
    return (geom, final = false) => {
        const area = metricAreaFidelity(model, geom), aspect = metricAspect(model, geom), side = metricSideMin(model, geom, false);
        const soft = { enclosed: { satisfied: 0, total: 0 }, far: { satisfied: 0, total: 0 } };
        const observations = relationObservations(geom);
        for (const members of statements) {
            const { satisfied } = observeStatement(members, geom, observations, null);
            if (satisfied === null) continue;
            const counts = soft[members[0].rule.type];
            counts.total++;
            if (satisfied) counts.satisfied++;
        }
        let sideViol = 0;
        for (const room of side.values()) if (room.violated) sideViol++;
        return {
            area: area.rooms.map(room => room.dev), bloat: area.hallways.map(room => room.bloat),
            aspectViol: aspect.filter(room => room.violated).length, aspectTotal: aspect.length,
            sideViol, sideTotal: side.size,
            enclosedSat: soft.enclosed.satisfied, enclosedTotal: soft.enclosed.total,
            farSat: soft.far.satisfied, farTotal: soft.far.total,
            advisoryGeometry: final ? classifyAdvisoryGeometry(model.leafRooms, geom, side) : null,
        };
    };
}

// ============================================================== grid run

function runGridSeed(parsed, model, seed, thorough) {
    const opts = { seed };
    if (thorough) opts.lookahead = 999;
    const t0 = performance.now();
    const result = optimizeGrid(parsed, opts);
    const ms = performance.now() - t0;
    if (result.error) return { seed, error: result.error };

    const geom = new GridGeom(model, result.state);
    // The total and failed examples come from the same delivered rule and
    // mandatory-shape checks, including subdivided logical parents.
    const total = result.requiredTotal;
    const required = {
        total,
        satisfied: total - result.unsatisfied.length,
        unsatisfiedList: result.unsatisfied,
    };
    return { seed, ms, ...computeMetrics(model, geom, required) };
}

// ============================================================== SA run

function flattenSA(rooms, offsetX, offsetY, scope, out) {
    for (const r of rooms) {
        const binding = scope.byId.get(r.id);
        const abs = { id: r.id, x: r.x + offsetX, y: r.y + offsetY, w: r.w, h: r.h, binding, local: r };
        out.push(abs);
        if (r.inside?.rooms) flattenSA(r.inside.rooms, abs.x, abs.y, binding.inside, out);
    }
    return out;
}

export function saRequiredStats(ruleReport) {
    let total = 0, satisfied = 0, exempt = 0;
    const unsatisfiedList = [];
    // Native rows already resolve lexical scopes, grouped statements and
    // connect/far exemptions. Re-evaluating flattened absolute rectangles
    // would lose those bindings and the physical parent wall frame.
    for (const scope of ruleReport.scopes) {
        for (const row of scope.rules) {
            if (!row.required) continue;
            if (row.satisfied === null) { exempt++; continue; }
            total++;
            if (row.satisfied === true) satisfied++;
            else unsatisfiedList.push({ ...row, scope: scope.path });
        }
    }
    return { total, satisfied, exempt, unsatisfiedList };
}

export async function runSASeed(optimizeRecursive, seed, template, model) {
    const origLog = console.log;
    console.log = () => {
    };
    const t0 = performance.now();
    let result;
    try {
        result = await optimizeRecursive(template.modules, {
            k: 20,
            iter: 1, ...template.config,
            algo: "sa",
            seed,
        }, undefined, []);
    } finally {
        console.log = origLog;
    }
    const ms = performance.now() - t0;

    const geom = new SaGeom(model, result.rooms);
    const required = saRequiredStats(result.ruleReport);
    return { seed, ms, ...computeMetrics(model, geom, required) };
}

// ============================================================== reporting

function fmt(n, d = 2) {
    return Number.isFinite(n) ? n.toFixed(d) : "n/a";
}

function seedLine(r) {
    if (r.error) return `  seed ${r.seed}: ERROR ${r.error}`;
    const worstArea = r.area.rooms.reduce((a, b) => !a || b.dev > a.dev ? b : a, null);
    const aspectViol = r.aspect.filter(a => a.violated).length;
    const sideViol = r.sideMin.filter(s => s.violated).length;
    const doorViol = r.doors.filter(d => d.violated).length;
    const narrowest = r.doors.reduce((a, b) => b.doorWidth !== null && (!a || b.doorWidth < a.doorWidth) ? b : a, null);
    const rectNote = r.rect ? `rect ${r.rect.nonRect.length}/${r.rect.total}` : "rect n/a (SA)";
    return `  seed ${r.seed} (${fmt(r.ms, 0)}ms): required ${r.required.satisfied}/${r.required.total}, `
        + `area-dev worst ${worstArea ? fmt(worstArea.dev) + " (" + worstArea.room + ")" : "n/a"}, aspect viol ${aspectViol}/${r.aspect.length}, `
        + `side viol ${sideViol}/${r.sideMin.length}, ${rectNote}, door viol ${doorViol}/${r.doors.length}, `
        + `door-min ${narrowest ? fmt(narrowest.doorWidth, 1) + "cm (" + narrowest.subject + ")" : "n/a"}`;
}

// Preserve ordinary addition, including subnormal observations. Scale only
// after finite operands overflow, then divide before restoring their range.
function addMeanValue(mean, value) {
    mean.count++;
    if (mean.scaled) { mean.sum += value / Number.MAX_VALUE; return; }
    const next = mean.sum + value;
    if (!Number.isFinite(next) && Number.isFinite(mean.sum) && Number.isFinite(value)) {
        mean.sum = mean.sum / Number.MAX_VALUE + value / Number.MAX_VALUE;
        mean.scaled = true;
    } else mean.sum = next;
}

function meanValue(mean) {
    const value = mean.sum / mean.count;
    return mean.scaled ? value * Number.MAX_VALUE : value;
}

// Keep only the first strictly worst witness; callers do not need cloned rows.
export function aggregate(results, pick, val) {
    const mean = { sum: 0, count: 0, scaled: false };
    let worst, worstSeed, worstValue;
    for (const r of results) {
        if (r.error) continue;
        for (const item of pick(r)) {
            const value = val(item);
            addMeanValue(mean, value);
            if (mean.count === 1 || value > worstValue) { worst = item; worstSeed = r.seed; worstValue = value; }
        }
    }
    return mean.count ? { mean: meanValue(mean), worst: { seed: worstSeed, ...worst } } : null;
}

function aggregateLimit(results, kind, difference) {
    let total = 0, missed = 0, worst, seed;
    for (const result of results) for (const row of result[kind]) {
        total++;
        if (row.violated) missed++;
        // The exact verdict may distinguish two differences that round to
        // the same displayed Number. A missed request needs a failing witness.
        if (!worst || (row.violated && !worst.violated)
            || (row.violated === worst.violated && row[difference] > worst[difference])) {
            worst = row;
            seed = result.seed;
        }
    }
    return total ? { total, missed, worst: { seed, ...worst } } : null;
}

function fmtPhysicalDifference(value) {
    return value > 0 && value < .005 ? value.toExponential(2) : fmt(value);
}

export function printAggregate(label, results, log = console.log) {
    log(`\n=== ${label} aggregate (${results.filter(r => !r.error).length}/${results.length} seeds solved) ===`);
    const ok = results.filter(r => !r.error);
    if (!ok.length) {
        log("  no successful runs");
        return;
    }

    const reqTotal = ok.reduce((s, r) => s + r.required.total, 0);
    const reqSat = ok.reduce((s, r) => s + r.required.satisfied, 0);
    log("A. Area fidelity:");

    const areaAgg = aggregate(ok, r => r.area.rooms, i => i.dev);
    if (areaAgg) log(`   relative-size deviation |ratio-1|: mean ${fmt(areaAgg.mean)}  worst ${fmt(areaAgg.worst.dev)} (${areaAgg.worst.room}, seed ${areaAgg.worst.seed})`);
    const bloatAgg = aggregate(ok, r => r.area.hallways, i => i.bloat);
    if (bloatAgg) log(`   hallway bloat (delivered/target): mean ${fmt(bloatAgg.mean)}x  worst ${fmt(bloatAgg.worst.bloat)}x (${bloatAgg.worst.room}, seed ${bloatAgg.worst.seed})`);
    const unavailableBloat = ok.reduce((sum, r) => sum + r.area.unavailableHallways.length, 0);
    if (unavailableBloat) log(`   hallway bloat unavailable for ${unavailableBloat} observations without an area reference.`);

    const aspectAgg = aggregate(ok, r => r.aspect, i => i.excess);
    const aspectViol = ok.reduce((s, r) => s + r.aspect.filter(a => a.violated).length, 0);
    const aspectTotal = ok.reduce((s, r) => s + r.aspect.length, 0);
    log(`B. Aspect (ratio_max): violations ${aspectViol}/${aspectTotal}` + (aspectAgg ? `  worst excess ${fmt(aspectAgg.worst.excess)}x (${aspectAgg.worst.room}, seed ${aspectAgg.worst.seed})` : ""));

    const sideViol = ok.reduce((s, r) => s + r.sideMin.filter(x => x.violated).length, 0);
    const sideTotal = ok.reduce((s, r) => s + r.sideMin.length, 0);
    const sideAgg = aggregate(ok, r => r.sideMin.filter(x => x.violated), i => i.shortfall);
    const raggedNote = ok.reduce((s, r) => s + r.sideMin.filter(x => x.ragged).length, 0);
    log(`C. side_min: violations ${sideViol}/${sideTotal}` + (sideAgg ? `  worst shortfall ${fmt(sideAgg.worst.shortfall, 1)}cm (${sideAgg.worst.room}, seed ${sideAgg.worst.seed})` : "") + `  (${raggedNote} ragged-room bbox checks, may understate)`);

    if (ok[0].rect) {
        const rectNonRect = ok.reduce((s, r) => s + r.rect.nonRect.length, 0);
        const rectTotal = ok.reduce((s, r) => s + r.rect.total, 0);
        log(`D. Rectangularity: non-rect ${rectNonRect}/${rectTotal}` + (rectNonRect ? `  e.g. ${ok.find(r => r.rect.nonRect.length)?.rect.nonRect.join(", ")}` : ""));
    } else {
        log("D. Rectangularity: n/a (SA always delivers rectangles)");
    }

    log(`E. Required constraints: ${reqSat}/${reqTotal} satisfied` + (reqSat < reqTotal ? `  e.g. ${JSON.stringify(ok.find(r => r.required.unsatisfiedList.length)?.required.unsatisfiedList[0])}` : ""));
    const exempt = ok.reduce((sum, r) => sum + (r.required.exempt ?? 0), 0);
    if (exempt) log(`   Required hard-check exemptions: ${exempt} (excluded from satisfied and total)`);

    const doorViol = ok.reduce((s, r) => s + r.doors.filter(d => d.violated).length, 0);
    const doorTotal = ok.reduce((s, r) => s + r.doors.length, 0);
    const doorAgg = aggregate(ok, r => r.doors.filter(d => d.doorWidth !== null), i => -i.doorWidth);
    log(`F. Door width (cwl): narrow-door count ${doorViol}/${doorTotal}` + (doorAgg ? `  narrowest ${fmt(doorAgg.worst.doorWidth, 1)}cm (${doorAgg.worst.subject} -> [${doorAgg.worst.targets.join(",")}], seed ${doorAgg.worst.seed})` : ""));

    log("G. Soft directional/topological interests:");
    for (const kind of ["at", "not_at", "enclosed", "far", "close", "connect"]) {
        let count = 0, sat = 0, worst, worstSeed, closest, closestSeed;
        const distanceMean = { sum: 0, count: 0, scaled: false };
        for (const result of ok) for (const row of result.soft[kind]) {
            count++;
            if (row.satisfied) sat++;
            else if (!worst) { worst = row; worstSeed = result.seed; }
            if (kind === "far") for (const pair of row.per) {
                if (pair.dist === null) continue;
                addMeanValue(distanceMean, pair.dist);
                if (!closest || pair.dist < closest.dist) { closest = pair; closestSeed = result.seed; }
            }
        }
        if (!count) continue;
        let distNote = "";
        if (distanceMean.count) {
            distNote = `  norm-dist mean ${fmt(meanValue(distanceMean))}  closest ${fmt(closest.dist)} (${closest.subject} vs ${closest.target}, seed ${closestSeed})`;
        }
        log(`   ${kind}: ${sat}/${count} satisfied` + (worst ? `  e.g. violated: ${worst.subject} (seed ${worstSeed})` : "") + distNote);
    }
    const pending = ok.reduce((sum, r) => sum + r.pending.doors.length + r.pending.soft.length, 0);
    if (pending) log(`   ${pending} rule observations pending delivery of their operands.`);

    log("H. Advisory geometry infeasibility and delivery limitations:");
    const intrinsic = ok[0].advisoryGeometry.intrinsic;
    if (!intrinsic.length) log("   Intrinsic DSL exact-area conflicts: none detected.");
    for (const item of intrinsic) {
        log(`   Intrinsic DSL exact-area conflict: ${item.path} requests area ${fmt(item.area, 0)}cm², side_min ${fmt(item.sideMin, 1)}cm, ratio_max ${item.ratioMax ? fmt(item.ratioMax) : "none"}; `
            + `minimum area ${fmt(item.minimumArea, 0)}cm², short by ${fmt(item.areaShortfall, 0)}cm² (${fmt(item.squareSideShortfall, 1)}cm per square side). Blocker: ${item.reason}.`);
    }
    const delivered = ok.flatMap(result => result.advisoryGeometry.delivered.map(item => ({
        ...item,
        seed: result.seed,
    })));
    if (!delivered.length) log("   Delivered-layout side_min limitations: none.");
    const deliveredByPath = new Map();
    for (const item of delivered) {
        if (!deliveredByPath.has(item.path)) deliveredByPath.set(item.path, []);
        deliveredByPath.get(item.path).push(item);
    }
    for (const [path, items] of deliveredByPath) {
        const worst = items.reduce((a, b) => b.shortfall > a.shortfall ? b : a);
        const blocker = worst.kind === "delivered-containing-geometry"
            ? `delivered parent ${worst.parent} min side ${fmt(worst.parentMinSide, 1)}cm is below request`
            : "delivered geometry; no mathematical infeasibility proven";
        log(`   Delivered limitation: ${path} misses side_min in ${items.length}/${ok.length} seeds; request area ${fmt(worst.area, 0)}cm², side_min ${fmt(worst.sideMin, 1)}cm, ratio_max ${worst.ratioMax ? fmt(worst.ratioMax) : "none"}; `
            + `worst delivered min side ${fmt(worst.minSide, 1)}cm, short by ${fmt(worst.shortfall, 1)}cm (seed ${worst.seed}). Blocker: ${blocker}.`);
    }

    log("I. Advisory area and maximum-side limits:");
    const floors = aggregateLimit(ok, "areaMin", "shortfall");
    const caps = aggregateLimit(ok, "sideMax", "excess");
    if (!floors && !caps) log("   No active area_min or side_max requests in observed rooms.");
    if (floors) {
        log(`   area_min: ${floors.missed}/${floors.total} missed; worst shortfall ${fmtPhysicalDifference(floors.worst.shortfall)}cm² (${floors.worst.room}, seed ${floors.worst.seed})`);
    }
    if (caps) {
        log(`   side_max: ${caps.missed}/${caps.total} missed; worst excess ${fmtPhysicalDifference(caps.worst.excess)}cm (${caps.worst.room}, seed ${caps.worst.seed})`);
    }
}

// ============================================================== main

async function main(args) {
    /** @type {string | URL} */
    let dslPath = new URL("./user.dsl", import.meta.url);
    let runSA = false, thorough = false;
    const seedTokens = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--sa") runSA = true;
        else if (arg === "--thorough") thorough = true;
        else if (arg === "--dsl") {
            if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error("--dsl requires a file path");
            dslPath = args[++i];
        } else seedTokens.push(arg);
    }
    const seeds = parseSeedArgs(seedTokens);
    const gridSeeds = seeds.length ? seeds : Array.from({ length: 10 }, (_, i) => i + 1);
    const saSeeds = seeds.length ? seeds : [42, 43, 44];
    const parsed = parseDSL(readFileSync(dslPath, "utf8"));
    const model = buildInterestModel(parsed);
    console.log(`DSL: ${dslPath}`);

    console.log(`\n########## GRID (${gridSeeds.length} seeds${thorough ? ", --thorough" : ""}) ##########`);
    const gridResults = gridSeeds.map(seed => runGridSeed(parsed, model, seed, thorough));
    for (const r of gridResults) console.log(seedLine(r));
    printAggregate("GRID", gridResults);

    if (!runSA) return;

    const LO = require("../sa_optimized.js");
    globalThis.wongLiuSimulatedAnnealing = LO.wongLiuSimulatedAnnealing;
    const { optimizeRecursive } = require("../orchestrator.js");

    console.log(`\n########## SA k=20 (${saSeeds.length} seeds) ##########`);
    const saResults = [];
    for (const seed of saSeeds) {
        const r = await runSASeed(optimizeRecursive, seed, parsed, model);
        console.log(seedLine(r));
        saResults.push(r);
    }
    printAggregate("SA", saResults);
}

if (import.meta.main) {
    try { await main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
