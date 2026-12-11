// grid_optimizer.js — coarse-to-fine grid floor plan solver.
// Keep solver internals private when loaded alongside the SA classic script.
(function () {
//
// Pipeline:
//   1. quotas        — relative room areas → coarse tile quotas
//   2. coarse solve  — seeds, guided growth, repair and rectification; retain
//                      a shortlist for boundary rebalancing
//   3. refinement    — subdivide 2×2 and improve boundaries while preserving
//                      already-satisfied supported required rules
//   4. inside blocks — recurse into parent regions at final resolution
//   5. final polish  — bounded boundary slides, then delivered rule verdicts
//   6. ASCII render  — grid + legend + constraint report
//
// Rooms default to best-effort rectangles; hallway hubs and explicit free
// rooms may be polyominoes. Search is best-effort: retry exhaustion can return
// geometry with remaining required violations, listed in `unsatisfied`.
// Exact areas are not an objective — only relative quotas.

const REFINE_LEVELS = 2;
const MAX_ATTEMPTS = 80;

// Canvas size is ignored (relative areas only): every attempt samples its own
// coarse grid dims, so the plan's aspect is a search variable, not an input.
const GRID_DIMS = [[8, 6], [6, 8], [7, 7], [9, 5], [5, 9], [9, 6], [6, 9], [10, 5], [5, 10], [8, 7], [7, 8]];
const MAX_COARSE_CELLS = GRID_DIMS.reduce((largest, [w, h]) => Math.max(largest, w * h), 0);

// area share each area-less room (hallway) gets, relative to the known sum
const CIRCULATION_SHARE = 0.07;

// Inside scopes: after the first fully-satisfied attempt, try this many more and
// take the (unsat, softCost)-lexicographic best — the first satisfied attempt
// is often badly balanced (a room sealed near its seed), and attempts are cheap
const SATISFIED_LOOKAHEAD = 16;

// attempts kept for the expensive coarse rebalance (see the shortlist loop in
// optimizeGrid); scoring the rest through rectify alone is ~2x cheaper
const COARSE_SHORTLIST = 12;

// cheap scoring lets the satisfied-attempt window cover far more of the pool
const CHEAP_LOOKAHEAD = 64;
const REQUIRED_SEED_RETRIES = 4;
const REQUIRED_SHAPE_SEED_RETRIES = 19;
const SEED_NODE_BUDGET = 8000;
const SEED_CANDIDATES_PER_ROOM = 10;
const MAX_GUARDED_ROUTE_SEARCHES = 9;
const MAX_OPT_PASSES = 30;

// Growth guidance scores (coarse level, per-cell pick)
const G_COMPACT = 2;
const G_CONNECT_ADJ = 60;
const G_CONNECT_DIST = 4;
const G_AT_WALL = 40;
const G_AT_DIST = 3;
const G_RATIO = 25;
const G_ANCHOR = 3;
const G_WEIGHT_CAP = 5;

// Wrong-side-of-the-spine penalties (soft steering toward assignSides result)
const SIDE_SEED_PENALTY = 25;
const G_SIDE = 15;

// Rooms that are targets of at least this many required connects act as hubs:
// they are seeded and grown first, and dependents seed adjacent to them.
const HUB_INDEGREE_MIN = 3;

// Soft cost weights (refinement objective, all terms roughly O(1))
const W_AREA = 30;
const W_PERIM = 8;
const W_RATIO = 8;
const W_FILL = 6;
const W_THIN = 0.4;
const W_AT = 2;
const W_CLOSE = 2;
const W_CWL = 4;
const W_RECT = 15;

// area-less rooms (hallways) are where every rectangularisation leftover ends
// up; over quota they pay a multiple so that slack is pushed back into rooms
const W_HALL_BLOAT = 8;

// convex above quota: one room at 3x must cost more than two at 2x, or the
// slack freed from the hallways just piles onto whichever room can take it
const DEV_EXP = 8;
const FILL_MIN = 0.7;

// Attempt-selection price per cm of missing straight frontage on the
// exterior targets named by a parent's children.
const W_FRONTAGE = 0.05;

// per cm of shortfall against the stricter SUFFICIENT frontage condition
// (see frontageShortfall). Priced ~8x W_FRONTAGE: a parent short by a couple
// of hundred cm costs about as much as a whole plan's soft cost (~100-180),
// favoring space for proportional child stripes. Other partitions can
// distribute their doors among several sides or several eligible rooms.
const W_FRONTAGE_REACH = 0.4;

const RECTIFY_PASSES = 4;
const MAX_STRIPE_CANDIDATES = 24;
const MAX_FINAL_POLISH_MOVES = 64;
const FINAL_POLISH_MIN_SIDE_VIOLATION_RATE = 0.3;

const DIRS = ["north", "south", "east", "west"];

function mulberry32(seed) {
    let a = seed >>> 0;
    return function() {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffled(arr, rng) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// =============================================================================
// Rule compilation
// =============================================================================

function normalizeDirs(dir, kind) {
    const dirs = Array.isArray(dir) ? Array.from(dir)
        : typeof dir === "string" && dir.trim() ? dir.trim().split(/\s+/) : [];
    if (!dirs.length || dirs.some(value => value !== "edge" && !DIRS.includes(value))) {
        return null;
    }
    // Avoiding any canvas edge already excludes every named wall.
    return kind === "not_at" && dirs.includes("edge") ? ["edge"] : [...new Set(dirs)];
}

const GRID_RULE_KINDS = new Set(["at", "not_at", "enclosed", "connect", "close", "far"]);

function makeWarningSink(warnings) {
    const seen = new Set();
    return (key, message) => {
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        warnings.push(message);
    };
}

// Each scope yields a child and resumes with that child's original return.
// Ordinary finite hierarchies use an explicit stack. Repeated live identities
// may be cycles or later redirects; the small original recursive visitor keeps
// that branch's native callback, stack-limit and termination behavior.
function walkInsideScopes(config, modules, visit, recursive) {
    const rooms = new Set(), scopes = new Set(), lists = new Set();
    lists.add(modules);
    function childFrame({ room, inside, config }) {
        const modules = inside.modules;
        if (rooms.has(room) || scopes.has(inside) || lists.has(modules)) {
            return { repeated: true, config, modules };
        }
        rooms.add(room);
        scopes.add(inside);
        lists.add(modules);
        return { modules, room, inside, tracked: true, walk: visit(config, modules, visitChild) };
    }
    function visitChild(child) {
        const frame = childFrame(child);
        return frame.repeated ? recursive(frame.config, frame.modules) : scan(frame);
    }
    function release(frame) {
        if (frame.tracked) {
            rooms.delete(frame.room);
            scopes.delete(frame.inside);
        }
        lists.delete(frame.modules);
    }
    function scan(first) {
        const frames = [first];
        let value;
        try {
            while (frames.length) {
                const step = frames[frames.length - 1].walk.next(value);
                if (step.done) {
                    release(frames.pop());
                    value = step.value;
                } else {
                    const child = childFrame(step.value);
                    if (child.repeated) value = recursive(child.config, child.modules);
                    else {
                        frames.push(child);
                        value = undefined;
                    }
                }
            }
        } catch (error) {
            // Remove the frame before any call: even stack exhaustion during
            // cleanup must make progress. Preserve the original thrown error.
            while (frames.length) {
                const frame = frames[frames.length - 1];
                frames.length--;
                try { release(frame); } catch { /* Continue unwinding. */ }
                try { frame.walk.return(); } catch { /* Continue unwinding. */ }
            }
            throw error;
        }
        return value;
    }
    return scan({ modules, tracked: false, walk: visit(config, modules, visitChild) });
}

function warnIgnoredConfig(parsed, warn) {
    function inspect(config, modules) {
        if (config.canvasW !== undefined || config.canvasH !== undefined) {
            warn("config:canvas", "grid: canvas is ignored");
        }
        if (modules.some(m => m.ratio !== undefined)) {
            warn("config:ratio", "grid: fixed room ratio is ignored; ratio_max remains supported");
        }
        if (modules.some(m => m.w !== undefined || m.h !== undefined)) {
            warn("config:dimensions", "grid: requested room dimensions are ignored; use area for relative room size");
        }
        if (config.cwc !== undefined || modules.some(m => m.cwc !== undefined)) {
            warn("config:cwc", "grid: cwc is ignored");
        }
    }
    function recursive(config, modules) {
        inspect(config, modules);
        for (const room of modules) {
            if (room.inside) recursive(room.inside.config, room.inside.modules);
        }
    }
    function* visit(config, modules) {
        inspect(config, modules);
        for (const room of modules) {
            if (room.inside) yield { room, config: room.inside.config, inside: room.inside };
        }
    }
    walkInsideScopes(parsed.config, parsed.modules, visit, recursive);
}

function roomRequiresRectangle(room, config) {
    if (room.shape !== undefined) return room.shape === "rect" && !!room.shapeRequired;
    return !!(room.shapeRequired || config.shapeRequired);
}

// Each search stream compiles fresh mutable rooms. Sample the two authored
// operands once on their original receivers, including on a public seed retry.
function geometryLimitInputs() {
    const operand = key => {
        const values = new WeakMap();
        return source => {
            if (!values.has(source)) values.set(source, source[key]);
            return values.get(source);
        };
    };
    return { floor: operand("areaMin"), cap: operand("sideMax") };
}

function finiteLimit(value) {
    return Number.isFinite(value) && value > 0 ? value : 0;
}

// Flatten parser rules into a uniform list; resolve target names to room indices.
function compileRooms(modules, config, warnings, options = {}) {
    const warn = options.warn || makeWarningSink(warnings);
    const scope = options.scope ?? "outer";
    const scopeKey = options.inside ? ["inside", options.scopeId ?? scope] : ["root"];
    const location = options.inside ? `inside '${scope}'` : "at the root";
    const warningKey = (kind, ...parts) => JSON.stringify([kind, scopeKey, ...parts]);
    const inputs = options.limits ?? geometryLimitInputs();
    const scopeFloor = inputs.floor(config) ?? options.parent?.scopeAreaMin;
    const cap = inputs.cap(config) ?? options.parent?.sideMax;
    const rooms = modules.map((m, i) => {
        const shapeRequired = roomRequiresRectangle(m, config);
        const floor = inputs.floor(m) ?? scopeFloor;
        const inside = m.inside;
        const limits = {};
        if (floor != null) limits.areaMin = finiteLimit(floor);
        if (cap != null) limits.sideMax = finiteLimit(cap);
        // A room-local override never becomes its children's scope default.
        if (inside && scopeFloor != null) limits.scopeAreaMin = finiteLimit(scopeFloor);
        return {
            id: m.id,
            index: i,
            area: m.area,
            ...limits,
            ratioMax: m.ratioMax || config.ratioMax || 0,
            sideMin: m.sideMin ?? config.sideMin ?? 0,
            shape: m.shape,
            shapeRequired,
            rect: shapeRequired || (m.shape ?? config.shapes ?? "rect") === "rect",
            inside,
            parent: -1,
            rules: [],
        };
    });
    const idxOf = new Map(rooms.map(r => [r.id, r.index]));

    for (let i = 0; i < modules.length; i++) {
        for (const rule of modules[i].rules || []) {
            if (rule.subjectAny) {
                const group = rule.subjectGroupId ?? [modules[i].id, rule.type];
                warn(warningKey("subject-any", group), `grid: any-subject rule group ${JSON.stringify(group)} ${location} is unsupported and was ignored`);
                continue;
            }
            if (!GRID_RULE_KINDS.has(rule.type)) {
                warn(`rule-kind:${rule.type}`, `grid: unknown rule kind '${rule.type}' was ignored`);
                continue;
            }
            if (options.inside && (rule.type === "at" || rule.type === "not_at" || rule.type === "enclosed")) {
                warn(warningKey("inside-wall", modules[i].id, rule.type), `grid: '${modules[i].id}' ${rule.type} inside '${scope}' refers to canvas walls, not the parent, and was ignored`);
                continue;
            }
            if (rule.crossBoundary && (rule.type === "close" || rule.type === "far")) {
                warn(warningKey("cross-boundary", modules[i].id, rule.type), `grid: cross-boundary ${rule.type} rule on '${modules[i].id}' ${location} is unsupported and was ignored`);
                continue;
            }
            const c = {
                kind: rule.type,
                required: !!rule.required,
                weight: rule.weight || 1,
                subject: i,
            };

            if (rule.type === "at" || rule.type === "not_at") {
                c.dirs = normalizeDirs(rule.dir, rule.type);
                if (!c.dirs) {
                    const label = value => typeof value === "string" ? value : `<${typeof value}>`;
                    const invalidDirs = Array.isArray(rule.dir) ? Array.from(rule.dir, label) : label(rule.dir);
                    warn(warningKey("invalid-directions", modules[i].id, rule.type, invalidDirs),
                        `grid: ${rule.type} rule on '${modules[i].id}' ${location} has missing or unknown directions (${JSON.stringify(invalidDirs)}) and was ignored`);
                    continue;
                }
            } else if (rule.type === "enclosed") {
                c.dirs = [];
            } else {
                const names = Array.isArray(rule.target) ? rule.target : [rule.target];
                c.targets = [];
                c.externalTargets = [];
                for (const n of new Set(names)) {
                    if (idxOf.has(n)) {
                        c.targets.push(idxOf.get(n));
                    } else if (rule.crossBoundary) {
                        c.externalTargets.push(n);
                    } else {
                        warn(warningKey("unknown-target", modules[i].id, rule.type, n),
                            `grid: ${rule.type} target '${n}' unknown for '${modules[i].id}' ${location} — skipped`);
                    }
                }
                if (!c.targets.length && !c.externalTargets.length) {
                    warn(warningKey("empty-targets", modules[i].id, rule.type), `grid: ${rule.type} rule on '${modules[i].id}' ${location} has no known targets and was ignored`);
                    continue;
                }
                c.any = !!rule.any;
                c.cwl = rule.cwl ?? config.cwl ?? 0;
            }

            rooms[i].rules.push(c);
        }
    }

    // symmetrize required connects: the target side gets a guidance-only pull
    // (kind 'pull' influences seeds/growth but is never reported or checked).
    // any-connects pull weakly and only while the source rule is unsatisfied.
    for (const room of rooms) {
        for (const c of room.rules) {
            if (c.kind !== "connect" || !c.required) {
                continue;
            }
            for (const t of c.targets) {
                rooms[t].rules.push({
                    kind: "pull", required: false, weight: 1, subject: t,
                    targets: [room.index], any: false, cwl: c.cwl, externalTargets: [],
                    strength: c.any ? 0.4 : 1, src: c,
                });
            }
        }
    }
    return rooms;
}

// Allocate relative root-room quotas and return a representable square cell edge.
// A measured scope reserves 7% of its measured sum for each area-less room.
function computeQuotas(rooms, totalCells) {
    if (rooms.length > totalCells) return null;
    if (!rooms.length) return Math.sqrt(1 / totalCells);
    let knownSum = 0;
    let largest = 0;
    let unknownCount = 0;
    for (const room of rooms) {
        if (room.area === undefined) unknownCount++;
        else {
            knownSum += room.area;
            largest = Math.max(largest, room.area);
        }
    }
    if (!largest) {
        const base = Math.floor(totalCells / rooms.length);
        const remainder = totalCells % rooms.length;
        rooms.forEach((room, i) => { room.quota = base + (i < remainder ? 1 : 0); });
        // Retain the existing inferred physical scale without a phantom quota.
        return Math.sqrt((1 + CIRCULATION_SHARE * rooms.length) / totalCells);
    }

    const perUnknown = knownSum * CIRCULATION_SHARE;
    const total = knownSum + perUnknown * unknownCount;
    // A nonzero subnormal quotient has already lost significant area bits.
    // Scale before division for that range as well as for overflow/zero.
    const ordinaryScale = Number.isFinite(total) && total / totalCells >= 2 ** -1022;
    let totalUnits = 0;
    let unknownUnits = 0;
    if (!ordinaryScale) {
        let knownUnits = 0;
        for (const room of rooms) if (room.area !== undefined) knownUnits += room.area / largest;
        unknownUnits = knownUnits * CIRCULATION_SHARE;
        totalUnits = knownUnits + unknownUnits * unknownCount;
    }
    const shareOf = room => ordinaryScale
        ? (room.area ?? perUnknown) / total
        : (room.area === undefined ? unknownUnits : room.area / largest) / totalUnits;
    let allocated = 0;
    let hasMinimumAdjustment = false;
    for (const room of rooms) {
        const ideal = shareOf(room) * totalCells;
        hasMinimumAdjustment ||= Math.round(ideal) === 0;
        room.quota = Math.max(1, Math.round(ideal));
        allocated += room.quota;
    }
    if (hasMinimumAdjustment && allocated > totalCells) {
        // Reserve one cell per room, then apportion the remainder cumulatively.
        // This is linear, deterministic, and cannot promise more cells than exist.
        const remaining = totalCells - rooms.length;
        let cumulative = 0;
        let assigned = 0;
        for (let i = 0; i < rooms.length; i++) {
            cumulative += shareOf(rooms[i]);
            const through = i === rooms.length - 1 ? remaining : Math.round(cumulative * remaining);
            rooms[i].quota = 1 + through - assigned;
            assigned = through;
        }
    }
    return ordinaryScale ? Math.sqrt(total / totalCells)
        : Math.sqrt(largest) * Math.sqrt(totalUnits / totalCells);
}

// An unspecified child gets one all-sibling average of the measured weights.
// Use the same proportions for the parent's frontage estimate and child quotas.
function childAreaShares(children) {
    let largest = 0;
    let sum = 0;
    let unknowns = 0;
    for (const child of children) {
        if (child.area === undefined) unknowns++;
        else {
            largest = Math.max(largest, child.area);
            sum += child.area;
        }
    }
    if (!largest) return children.map(() => 1 / children.length);
    if (!unknowns && Number.isFinite(sum)) return children.map(child => child.area / sum);

    const weights = children.map(child => (child.area ?? 0) / largest);
    const measured = weights.reduce((total, weight) => total + weight, 0);
    const unknownWeight = measured / children.length;
    const total = measured + unknowns * unknownWeight;
    return weights.map((weight, i) => (children[i].area === undefined ? unknownWeight : weight) / total);
}

// =============================================================================
// Grid state
// =============================================================================

function makeState(W, H, cellW, cellH, rooms) {
    // Owners are registered room ordinals, including every replaced parent.
    // Their range is independent of the number of simultaneously painted cells.
    return { W, H, cellW, cellH, rooms, cells: new Int32Array(W * H).fill(-1) };
}

function neighborsOf(idx, W, H, out) {
    const x = idx % W;
    const y = (idx / W) | 0;
    let n = 0;
    if (y > 0) out[n++] = idx - W;
    if (y < H - 1) out[n++] = idx + W;
    if (x > 0) out[n++] = idx - 1;
    if (x < W - 1) out[n++] = idx + 1;
    return n;
}

function wallsOfCell(idx, W, H) {
    const x = idx % W;
    const y = (idx / W) | 0;
    return {
        north: y === 0,
        south: y === H - 1,
        west: x === 0,
        east: x === W - 1,
    };
}

function touchesWall(walls, dir) {
    return dir === "edge" ? walls.north || walls.south || walls.east || walls.west : !!walls[dir];
}

function onWall(idx, dir, W, H) {
    return touchesWall(wallsOfCell(idx, W, H), dir);
}

function distToWall(idx, dir, W, H) {
    const x = idx % W;
    const y = (idx / W) | 0;
    switch (dir) {
        case "north":
            return y;
        case "south":
            return H - 1 - y;
        case "west":
            return x;
        case "east":
            return W - 1 - x;
        default:
            return Math.min(y, H - 1 - y, x, W - 1 - x);
    }
}

function manhattan(a, b, W) {
    const ax = a % W, ay = (a / W) | 0;
    const bx = b % W, by = (b / W) | 0;
    return Math.abs(ax - bx) + Math.abs(ay - by);
}

// Longest run (in cells) of consecutive shared edges along a single grid axis
// where `touch(i, j)` holds for adjacent cells i, j. Shared core for
// straightSharedRun and straightHubRun — both walk the same two axes, only
// the touch predicate differs. `out` (optional, reused by the caller so the
// hot growth path stays allocation-free) receives the per-axis runs: `vRun`
// along y (shared vertical walls), `hRun` along x.
function longestAxisRun(state, touch, out, bounds) {
    const { W, H } = state;
    // Every contact has an endpoint in the subject bbox; one-cell padding
    // includes its neighboring endpoint. Callers without bounds scan the grid.
    const x0 = bounds ? Math.max(0, bounds.x0 - 1) : 0;
    const y0 = bounds ? Math.max(0, bounds.y0 - 1) : 0;
    const x1 = bounds ? Math.min(W - 1, bounds.x1 + 1) : W - 1;
    const y1 = bounds ? Math.min(H - 1, bounds.y1 + 1) : H - 1;
    let bestV = 0;
    let vEnd = -1;
    for (let x = x0; x < x1; x++) {
        let run = 0;
        for (let y = y0; y <= y1; y++) {
            const idx = y * W + x;
            run = touch(idx, idx + 1) ? run + 1 : 0;
            if (run > bestV) {
                bestV = run;
                vEnd = y;
            }
        }
    }
    let bestH = 0;
    let hEnd = -1;
    for (let y = y0; y < y1; y++) {
        let run = 0;
        for (let x = x0; x <= x1; x++) {
            const idx = y * W + x;
            run = touch(idx, idx + W) ? run + 1 : 0;
            if (run > bestH) {
                bestH = run;
                hEnd = x;
            }
        }
    }
    if (out) {
        out.vRun = bestV;
        out.hRun = bestH;
        out.vLo = vEnd - bestV + 1;
        out.vHi = vEnd;
        out.hLo = hEnd - bestH + 1;
        out.hHi = hEnd;
    }
    return Math.max(bestV, bestH);
}

// Membership test for a "region" as accepted by straightSharedRun: either a
// room index (cells owned by that room) or a Set of full-grid cell indices
// (e.g. extAdj[name] — an outer room's cells, from the caller's perspective
// of an inside-block child).
function regionHas(state, region, idx) {
    return region instanceof Set ? region.has(idx) : state.cells[idx] === region;
}

// Longest straight run (in cells; caller multiplies by cellW/cellH — cells
// are square) of shared edges between two regions. A corner-wrapped contact
// can sum to the same total shared length as a straight one but has no
// single run wide enough for a door — this is the door-width-correct measure
// for required-connect satisfaction (see ruleSatisfied's "connect" case and
// extAdjTouches); plain summed length (stats.sharedLen) stays in use for
// growth guidance and soft costs, where over-counting a corner is harmless.
function straightSharedRun(state, cellsA, cellsB, bounds) {
    return longestAxisRun(state, (i, j) =>
        (regionHas(state, cellsA, i) && regionHas(state, cellsB, j)) ||
        (regionHas(state, cellsB, i) && regionHas(state, cellsA, j)), undefined, bounds);
}

// Stats over the whole grid in one pass: sizes, bboxes, centroids, wall contact,
// pairwise shared boundary length (cm), per-room thin-cell count.
function collectStats(state) {
    const { W, H, cells, cellW, cellH, rooms } = state;
    const n = rooms.length;
    const sizes = new Array(n).fill(0);
    const bbox = rooms.map(() => ({ x0: Infinity, y0: Infinity, x1: -1, y1: -1 }));
    const cx = new Array(n).fill(0);
    const cy = new Array(n).fill(0);
    const walls = rooms.map(() => ({ north: false, south: false, east: false, west: false }));
    const shared = new Map();
    const thin = new Array(n).fill(0);

    const key = (a, b) => a < b ? a * n + b : b * n + a;

    for (let idx = 0; idx < cells.length; idx++) {
        const r = cells[idx];
        if (r < 0) {
            continue;
        }
        const x = idx % W;
        const y = (idx / W) | 0;
        sizes[r]++;
        cx[r] += x;
        cy[r] += y;
        const b = bbox[r];
        if (x < b.x0) b.x0 = x;
        if (x > b.x1) b.x1 = x;
        if (y < b.y0) b.y0 = y;
        if (y > b.y1) b.y1 = y;
        const wc = wallsOfCell(idx, W, H);
        for (const d of DIRS) {
            if (wc[d]) walls[r][d] = true;
        }

        // shared boundary: count east and south borders once
        if (x < W - 1) {
            const o = cells[idx + 1];
            if (o >= 0 && o !== r) {
                const k = key(r, o);
                shared.set(k, (shared.get(k) || 0) + cellH);
            }
        }
        if (y < H - 1) {
            const o = cells[idx + W];
            if (o >= 0 && o !== r) {
                const k = key(r, o);
                shared.set(k, (shared.get(k) || 0) + cellW);
            }
        }

        // thin cell: both horizontal or both vertical neighbors foreign/outside
        const leftF = x === 0 || cells[idx - 1] !== r;
        const rightF = x === W - 1 || cells[idx + 1] !== r;
        const upF = y === 0 || cells[idx - W] !== r;
        const downF = y === H - 1 || cells[idx + W] !== r;
        if ((leftF && rightF) || (upF && downF)) {
            thin[r]++;
        }
    }

    const centroids = rooms.map((_, r) => sizes[r]
        ? { x: cx[r] / sizes[r], y: cy[r] / sizes[r] }
        : { x: W / 2, y: H / 2 });

    // memoized per collectStats call: growth scoring calls straightRun with
    // the same (room, target) pair for many candidate cells in one round
    const runCache = new Map();
    const straightRun = (a, b) => {
        let m = runCache.get(a);
        if (!m) {
            m = new Map();
            runCache.set(a, m);
        }
        if (m.has(b)) return m.get(b);
        const v = straightSharedRun(state, a, b, typeof a === "number" ? bbox[a] : undefined);
        m.set(b, v);
        return v;
    };

    let logical;
    const stats = {
        sizes, bbox, centroids, walls, thin,
        sharedLen: (a, b) => shared.get(key(a, b)) || 0,
        straightRun,
        regions: () => logical ??= logicalGeometry(state, stats, cellW, cellH),
    };
    return stats;
}

// =============================================================================
// Required rules
// =============================================================================

// Registration is breadth-first in the solver. DFS intervals make membership
// independent of that order, including on partially painted parent regions.
function roomHierarchy(rooms) {
    const children = rooms.map(() => []);
    const byScope = new Map();
    const roots = [];
    for (let i = 0; i < rooms.length; i++) {
        const parent = rooms[i].parent ?? -1;
        if (parent >= 0 && parent < rooms.length) children[parent].push(i);
        else roots.push(i);
        if (!byScope.has(parent)) byScope.set(parent, new Map());
        byScope.get(parent).set(rooms[i].id, i);
    }
    const order = [];
    const entry = new Int32Array(rooms.length);
    const end = new Int32Array(rooms.length);
    const stack = roots.reverse();
    while (stack.length) {
        const i = stack.pop();
        entry[i] = order.length;
        order.push(i);
        end[i] = order.length;
        for (let j = children[i].length - 1; j >= 0; j--) stack.push(children[i][j]);
    }
    for (let j = order.length - 1; j >= 0; j--) {
        const i = order[j], parent = rooms[i].parent;
        if (parent >= 0 && parent < rooms.length) end[parent] = Math.max(end[parent], end[i]);
    }
    const contains = (room, owner) => owner >= 0 && entry[room] <= entry[owner] && entry[owner] < end[room];
    const externalId = (subject, name) => {
        const parent = rooms[subject]?.parent;
        if (!(parent >= 0 && parent < rooms.length)) return undefined;
        return byScope.get(rooms[parent].parent ?? -1)?.get(name);
    };
    return { order, entry, end, contains, externalId };
}

// One immutable board snapshot supplies both directly painted owners and
// logical rooms. Lazy seam queries are valid only while that board is painted
// and caller-supplied cell Sets remain unchanged.
function logicalGeometry(state, stats, cellW, cellH) {
    const { rooms, cells, W, H } = state;
    const nested = rooms.some(room => room.parent >= 0 && room.parent < rooms.length);
    const tree = nested ? roomHierarchy(rooms) : undefined;
    const sizes = nested ? stats.sizes.slice() : stats.sizes;
    const boxes = nested ? stats.bbox.map(box => ({ ...box })) : stats.bbox;
    if (tree) {
        for (let j = tree.order.length - 1; j >= 0; j--) {
            const i = tree.order[j], p = rooms[i].parent;
            if (!(p >= 0 && p < rooms.length)) continue;
            sizes[p] += sizes[i];
            const parent = boxes[p], child = boxes[i];
            parent.x0 = Math.min(parent.x0, child.x0);
            parent.y0 = Math.min(parent.y0, child.y0);
            parent.x1 = Math.max(parent.x1, child.x1);
            parent.y1 = Math.max(parent.y1, child.y1);
        }
    }
    const size = region => region instanceof Set ? region.size : sizes[region] ?? 0;
    const contains = (room, owner) => tree ? tree.contains(room, owner) : room === owner;
    const isParent = region => typeof region === "number" && tree && tree.end[region] > tree.entry[region] + 1;
    const member = (region, cell) => region instanceof Set ? region.has(cell) : contains(region, cells[cell]);
    const externalId = (subject, name) => tree?.externalId(subject, name);
    const wall = (room, dir) => {
        if (!isParent(room)) return touchesWall(stats.walls[room], dir);
        const b = boxes[room];
        switch (dir) {
            case "north": return b.y0 === 0;
            case "south": return b.y1 === H - 1;
            case "west": return b.x0 === 0;
            case "east": return b.x1 === W - 1;
            case "edge": return b.x0 === 0 || b.x1 === W - 1 || b.y0 === 0 || b.y1 === H - 1;
            default: return false;
        }
    };
    const rectangle = room => size(room) > 0 &&
        size(room) === (boxes[room].x1 - boxes[room].x0 + 1) * (boxes[room].y1 - boxes[room].y0 + 1);
    const bounds = room => sizes[room] > 0 ? boxes[room] : null;
    // Logical rule operands use occupied-cell centers. Direct stats retain
    // their fast path; parent moments and supplied regions are prepared lazily.
    let centers;
    let regionCenters;
    const centroid = room => {
        if (room instanceof Set) {
            if (!room.size) return null;
            regionCenters ??= new Map();
            if (!regionCenters.has(room)) {
                let x = 0, y = 0;
                for (const cell of room) { x += cell % W; y += Math.floor(cell / W); }
                regionCenters.set(room, { x: x / room.size, y: y / room.size });
            }
            return regionCenters.get(room);
        }
        if (!sizes[room]) return null;
        if (!isParent(room)) return stats.centroids[room];
        if (!centers) {
            centers = stats.centroids.map((c, i) => ({
                x: Math.round(c.x * stats.sizes[i]), y: Math.round(c.y * stats.sizes[i]),
            }));
            for (let j = tree.order.length - 1; j >= 0; j--) {
                const i = tree.order[j], parent = rooms[i].parent;
                if (parent >= 0 && parent < rooms.length) {
                    centers[parent].x += centers[i].x;
                    centers[parent].y += centers[i].y;
                }
                if (sizes[i]) {
                    centers[i].x /= sizes[i];
                    centers[i].y /= sizes[i];
                }
            }
        }
        return centers[room];
    };
    const scanSeam = (a, b, axes) => longestAxisRun(state, (i, j) =>
        (member(a, i) && member(b, j)) || (member(b, i) && member(a, j)), axes,
        typeof a === "number" ? boxes[a] : boxes[b]);
    const runs = new Map();
    const run = (a, b) => {
        if (!isParent(a) && !isParent(b)) return stats.straightRun(a, b);
        if (!runs.has(a)) runs.set(a, new Map());
        const cached = runs.get(a);
        if (!cached.has(b)) cached.set(b, scanSeam(a, b, undefined));
        return cached.get(b);
    };
    // Explicit regions are caller supplied and may overlap. Cache this check
    // with the same board lifetime as seam queries; an interior edge is no door.
    const overlapCache = new Map();
    const overlap = (a, b) => {
        if (!overlapCache.has(a)) overlapCache.set(a, new Map());
        const cached = overlapCache.get(a);
        if (!cached.has(b)) {
            let explicit = a instanceof Set ? a : b;
            let other = explicit === a ? b : a;
            if (other instanceof Set && other.size < explicit.size) [explicit, other] = [other, explicit];
            let found = false;
            for (const cell of explicit) {
                if (member(other, cell)) { found = true; break; }
            }
            cached.set(b, found);
        }
        return cached.get(b);
    };
    const physicalPair = (a, b) => {
        if (!size(a) || !size(b) || a === b) return false;
        if (a instanceof Set || b instanceof Set) return !overlap(a, b);
        return !tree || !(contains(a, b) || contains(b, a));
    };
    const directPair = (a, b) => typeof a === "number" && typeof b === "number" && !isParent(a) && !isParent(b);
    let sharedLengths;
    const sharedLength = (a, b) => {
        if (!physicalPair(a, b)) return null;
        if (directPair(a, b)) return stats.sharedLen(a, b);
        sharedLengths ??= new Map();
        if (!sharedLengths.has(a)) sharedLengths.set(a, new Map());
        const cached = sharedLengths.get(a);
        if (!cached.has(b)) {
            // Count each facing edge once, in collectStats' row/axis order.
            // A one-cell pad contains every edge incident to this subject.
            const box = typeof a === "number" ? boxes[a] : typeof b === "number" ? boxes[b] : null;
            const x0 = box ? Math.max(0, box.x0 - 1) : 0, x1 = box ? Math.min(W - 1, box.x1) : W - 1;
            const y0 = box ? Math.max(0, box.y0 - 1) : 0, y1 = box ? Math.min(H - 1, box.y1) : H - 1;
            const edge = (i, j) => (member(a, i) && member(b, j)) || (member(b, i) && member(a, j));
            let total = 0;
            for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
                const i = y * W + x;
                if (x + 1 < W && edge(i, i + 1)) total += cellH;
                if (y + 1 < H && edge(i, i + W)) total += cellW;
            }
            cached.set(b, total);
        }
        return cached.get(b);
    };
    // null denotes an invalid physical pair. A disjoint untouched pair has a
    // measured seam of zero. Production boards are square; other observations
    // scale the two axis runs independently before comparing their lengths.
    let metricWidths;
    const seamCm = (a, b) => {
        if (!physicalPair(a, b)) return null;
        if (directPair(a, b) && !stats.sharedLen(a, b)) return 0;
        if (typeof a === "number" && typeof b === "number" && a > b) [a, b] = [b, a];
        if (state.cellW === state.cellH) return run(a, b) * state.cellW;
        metricWidths ??= new Map();
        if (!metricWidths.has(a)) metricWidths.set(a, new Map());
        const cached = metricWidths.get(a);
        if (!cached.has(b)) {
            const axes = { vRun: 0, hRun: 0 };
            scanSeam(a, b, axes);
            cached.set(b, Math.max(axes.vRun * state.cellH, axes.hRun * state.cellW));
        }
        return cached.get(b);
    };
    const pair = (kind, a, b, cwl) => {
        if (!physicalPair(a, b)) return false;
        if (directPair(a, b)) {
            const touching = stats.sharedLen(a, b) > 0;
            if (kind === "far") return !touching;
            if (!touching || kind === "close" || cwl - Math.min(state.cellW, state.cellH) <= 1e-6) return touching;
        }
        if (kind === "far") return run(a, b) === 0;
        if (kind === "close") return run(a, b) > 0;
        // Preserve the subject's bounded scan on ordinary square boards.
        // Reporting's metric cache orders IDs and can choose a much larger target.
        const width = state.cellW === state.cellH ? run(a, b) * state.cellW : seamCm(a, b);
        return width > 0 && cwl - width <= 1e-6;
    };
    return { size, bounds, centroid, wall, rectangle, pair, seamCm, sharedLength,
        physicalPair, externalId, contains, isParent };
}

function suppliedRegion(extAdj, name) {
    return extAdj && Object.hasOwn(extAdj, name) ? extAdj[name] : undefined;
}

// A compound parent rule can reserve different construction widths on its
// physical opponents. Its authored width and quantifier govern delivery.
function constructionCwl(rule, target) {
    return rule.targetCwls?.get(target) ?? rule.cwl ?? 0;
}

function widenedDoor(rule) {
    return rule.required && rule.kind === "connect" && rule.origCwl != null
        && (rule.targetCwls !== undefined || rule.origCwl !== rule.cwl);
}

function regionRuleSatisfied(c, geometry, subject, delivered, resolveExternal) {
    if (!geometry.size(subject)) return false;
    switch (c.kind) {
        case "at":
            return c.dirs.every(dir => geometry.wall(subject, dir));
        case "not_at":
            return !c.dirs.some(dir => geometry.wall(subject, dir));
        case "enclosed":
            return !geometry.wall(subject, "edge");
        case "connect":
        case "close":
        case "far": {
            const ok = target => geometry.pair(c.kind, subject, target,
                delivered ? c.origCwl ?? c.cwl ?? 0 : constructionCwl(c, target));
            const okExt = name => ok(resolveExternal(name));
            if (!c.targets.length && !c.externalTargets?.length) return true;
            return c.any
                ? c.targets.some(ok) || (c.externalTargets?.some(okExt) ?? false)
                : c.targets.every(ok) && (c.externalTargets?.every(okExt) ?? true);
        }
        default: return true;
    }
}

function ruleSatisfied(c, stats, extAdj, delivered = false) {
    const geometry = stats.regions();
    const resolve = name => geometry.externalId(c.subject, name) ?? suppliedRegion(extAdj, name);
    return regionRuleSatisfied(c, geometry, c.subject, delivered, resolve);
}

function extAdjTouches(stats, r, name, extAdj, cwl) {
    const geometry = stats.regions();
    const target = geometry.externalId(r, name) ?? suppliedRegion(extAdj, name);
    return geometry.pair("connect", r, target, cwl);
}

// Explicit painted-owner union for callers supplying their own cell region.
function unionCells(state, idxs) {
    const set = idxs instanceof Set ? idxs : new Set(idxs);
    const out = new Set();
    for (let i = 0; i < state.cells.length; i++) {
        if (set.has(state.cells[i])) {
            out.add(i);
        }
    }
    return out;
}

// Explicit subject sets can represent an unregistered room. Numerical targets
// and exterior names still use their own declared identities and delivered width.
function connectSatisfiedFromRegion(state, c, region, extAdj) {
    const stats = collectStats(state);
    const geometry = stats.regions();
    const subject = typeof region === "number" && geometry.isParent(region) ? unionCells(state, [region]) : region;
    const resolve = name => extAdj === undefined ? geometry.externalId(c.subject, name) : suppliedRegion(extAdj, name);
    return regionRuleSatisfied({ ...c, kind: "connect" }, geometry, subject, true, resolve);
}

function requiredRules(rooms) {
    const out = [];
    for (const room of rooms) {
        for (const c of room.rules) {
            if (c.required) {
                out.push(c);
            }
        }
    }
    return out;
}

function unsatisfiedRequired(state, extAdj) {
    const stats = collectStats(state);
    return requiredRules(state.rooms).filter(c => !ruleSatisfied(c, stats, extAdj));
}

function requiredShapeViolations(state, roomIdxs) {
    const required = roomIdxs.filter(roomIdx => state.rooms[roomIdx].shapeRequired);
    if (!required.length) return [];
    const geometry = collectStats(state).regions();
    return required.filter(roomIdx => !geometry.rectangle(roomIdx));
}

// =============================================================================
// Coarse solve: seeds
// =============================================================================

// Seed reach and subsequent tethers use the placed partners of required
// connects and their mandatory mirrored pulls. During seeding, a distinct
// future alternative can still witness an ANY. Tethers use the painted board.
function seedAdjacencyDemands(room, state, seeds, deferUnplacedAny = false, painted = null) {
    const demands = [];
    const present = t => seeds[t] !== undefined || (painted ? painted.has(t) : state.cells.includes(t));

    for (const c of room.rules) {
        if (c.kind === "connect" && c.required) {
            if (c.any) {
                // A mixed existential gets a single local-or-exterior tether.
                if (c.externalTargets?.length) continue;
                const targets = deferUnplacedAny ? c.targets.filter(t => t !== room.index) : c.targets;
                const placed = targets.filter(present);
                if (placed.length && (!deferUnplacedAny || placed.length === targets.length)) {
                    demands.push(placed);
                }
            } else {
                for (const t of c.targets.filter(present)) {
                    demands.push([t]);
                }
            }
        } else if (c.kind === "pull" && c.src && !c.src.any) {
            const placed = c.targets.filter(present);
            for (const t of placed) {
                demands.push([t]);
            }
        }
    }
    return demands;
}

function seedCandidates(room, state, taken, seeds, relaxed, painted) {
    const { W, H } = state;
    const req = room.rules.filter(c => c.required);
    const demands = seedAdjacencyDemands(room, state, seeds, true, painted);
    // Pinned rooms have no seed freedom; their tether can cross the board.
    const pinned = req.some(c => c.kind === "at" && c.dirs.some(d => d !== "edge"));
    const reach = pinned ? W + H : Math.min(Math.max(Math.ceil(room.quota * 0.6), 2), 4);
    const out = [];

    for (let idx = 0; idx < W * H; idx++) {
        if (taken.has(idx) || state.cells[idx] !== -1) {
            continue;
        }
        if (!cellLegalForRoom(state, idx, room) ||
            (!relaxed && req.some(c => c.kind === "at" && c.dirs.some(d => !onWall(idx, d, W, H))))) {
            continue;
        }

        // within reach of every demanded partner: the tether stage closes the
        // gap. Wall-pinned rooms (required directional 'at') have no seed
        // freedom — the tether corridor must come to them, however far away
        const adjOk = demands.every(options => options.some(t => {
            if (seeds[t] !== undefined && manhattan(idx, seeds[t], W) <= reach) {
                return true;
            }
            const owned = painted.get(t);
            if (!owned) return false;
            for (const i of owned) {
                if (manhattan(idx, i, W) <= reach) {
                    return true;
                }
            }
            return false;
        }));
        if (adjOk) {
            out.push(idx);
        }
    }
    return out;
}

function scoreSeed(idx, room, state, seeds, rng, taken) {
    const { W, H } = state;
    let s = rng();

    const side = state.sideOf?.get(room.index);
    if (side) {
        const cs = cellSide(state, idx);
        if (cs && cs !== side) {
            s -= SIDE_SEED_PENALTY;
        }
    }
    for (const c of room.rules) {
        const w = Math.min(c.weight, G_WEIGHT_CAP);
        if (c.required || c.kind === "pull") {
            if (c.kind === "connect" || c.kind === "pull") {
                for (const t of c.targets) {
                    if (seeds[t] !== undefined) {
                        s -= manhattan(idx, seeds[t], W) * 2 * (c.strength ?? 1);
                    }
                }
            }
            continue;
        }
        if (c.kind === "at") {
            for (const d of c.dirs) {
                s -= distToWall(idx, d, W, H) * w;
            }
        } else if (c.kind === "not_at") {
            for (const d of c.dirs) {
                s += Math.min(distToWall(idx, d, W, H), 2) * w;
            }
        } else if (c.kind === "enclosed") {
            s += Math.min(distToWall(idx, "edge", W, H), 2) * w;
        } else if (c.kind === "far") {
            for (const t of c.targets) {
                if (seeds[t] !== undefined) {
                    s += Math.min(manhattan(idx, seeds[t], W), 6) * w * 0.5;
                }
            }
        } else if (c.kind === "close" || c.kind === "connect") {
            for (const t of c.targets) {
                if (seeds[t] !== undefined) {
                    s -= manhattan(idx, seeds[t], W) * w * 0.5;
                }
            }
        }
    }

    // spread seeds apart so regions have room to grow
    let minD = Infinity;
    for (const sIdx of taken) {
        minD = Math.min(minD, manhattan(idx, sIdx, W));
    }
    if (minD !== Infinity) {
        s += Math.min(minD, 4);
    }

    // hub spine must start near wall-pinned dependents, or it can never reach them
    if (room.isHub && state.anchors?.length) {
        for (const a of state.anchors) {
            s -= Math.max(0, manhattan(idx, a.cell, W) - a.reach) * 1.5;
        }
    }
    return s;
}

function constraintHardness(room) {
    let h = 0;
    for (const c of room.rules) {
        if (!c.required) {
            continue;
        }
        if (c.kind === "at") h += c.dirs.filter(d => d !== "edge").length * 4 + 2;
        if (c.kind === "not_at") h += 2;
        if (c.kind === "enclosed") h += 3;
        if (c.kind === "connect") h += 1;
    }
    return h;
}

// Keep the incoming clause: another target of an ANY can replace this seed
// only while that alternative can still make the required physical relation.
function requiredIncomingSeedRules(rooms) {
    const incoming = rooms.map(() => []);
    for (const c of requiredRules(rooms)) {
        if (!c.targets) continue;
        for (const t of c.targets) if (t !== c.subject) incoming[t].push(c);
    }
    return incoming;
}

function projectedSeedRules(state, seeds, room, idx) {
    const cells = state.cells.slice();
    for (const [owner, seed] of Object.entries(seeds)) cells[seed] = +owner;
    cells[idx] = room;
    const board = { ...state, cells };
    const geometry = collectStats(board).regions();
    const neighbors = [0, 0, 0, 0];
    const borders = (cell, owner) => {
        const n = neighborsOf(cell, board.W, board.H, neighbors);
        for (let j = 0; j < n; j++) if (cells[neighbors[j]] === owner) return true;
        return false;
    };

    // Either end here is the sealed singleton. All its neighbors already
    // have fixed owners, so a distinct future local room cannot touch it.
    const sealed = { ...geometry, pair(kind, a, b, cwl) {
        if (kind === "far" && typeof b === "number" && a !== b && (!geometry.size(a) || !geometry.size(b))) return true;
        return geometry.pair(kind, a, b, cwl);
    } };
    const ownRule = c => regionRuleSatisfied(c, sealed, c.subject, false, name => geometry.externalId(c.subject, name));

    // Certify an alternative with an actual seam or one straight span it can
    // occupy now. Each side may use its current cells and their legal free
    // neighbors; an unplaced room may start on a free span. Keep each side
    // consistent along the seam so the proposed frontage connects at both ends.
    const canOccupy = (owner, cell) => cells[cell] === owner ||
        (cells[cell] === -1 && cellLegalForRoom(board, cell, board.rooms[owner])
            && (!geometry.size(owner) || borders(cell, owner)));
    const alternative = (c, t) => {
        const s = c.subject;
        if (s === t) return false;
        const cwl = constructionCwl(c, t);
        if (geometry.pair(c.kind, s, t, cwl)) return true;
        if (c.kind === "far") {
            return !geometry.size(t) && cells.some((v, i) => v === -1 && canOccupy(t, i) && !borders(i, s));
        }
        const frontage = (a, b) => {
            const axes = board.cellW === board.cellH ? undefined : { vRun: 0, hRun: 0 };
            const run = longestAxisRun(board, (i, j) => canOccupy(a, i) && canOccupy(b, j), axes, undefined);
            const width = axes ? Math.max(axes.vRun * board.cellH, axes.hRun * board.cellW) : run * board.cellW;
            return run > 0 && (c.kind === "close" || cwl - width <= 1e-6);
        };
        return frontage(s, t) || frontage(t, s);
    };
    const incomingRule = (c, owner) => sealed.pair(c.kind, c.subject, owner, constructionCwl(c, owner)) ||
        (c.any && c.targets.some(t => t !== owner && alternative(c, t)));
    return { ownRule, incomingRule };
}

function placeSeeds(roomIdxs, state, rng, relaxed = false) {
    const rooms = state.rooms;
    const order = roomIdxs.slice().sort((a, b) =>
        (constraintHardness(rooms[b]) - constraintHardness(rooms[a])) ||
        (rooms[b].quota - rooms[a].quota));

    const seeds = {};
    // Placement changes only the seed map. Painted cells stay fixed until
    // the caller commits this result, so one row-major index serves the search.
    const painted = new Map();
    for (let i = 0; order.length && i < state.cells.length; i++) {
        const owner = state.cells[i];
        if (owner < 0) continue;
        if (!painted.has(owner)) painted.set(owner, []);
        painted.get(owner).push(i);
    }
    let budget = SEED_NODE_BUDGET;
    const { W, H } = state;
    const nbA = [0, 0, 0, 0];
    const nbB = [0, 0, 0, 0];
    const incoming = relaxed ? requiredIncomingSeedRules(rooms) : undefined;

    // Reserve room to grow or tether. Only relaxed placement can take an
    // existing seed's final opening, when that singleton is already complete.
    const hasOpenNeighbor = (idx, taken) => {
        const isOpen = i => state.cells[i] === -1 && !taken.has(i) && i !== idx;
        const nn = neighborsOf(idx, W, H, nbA);
        for (let i = 0; i < nn; i++) {
            if (isOpen(nbA[i])) {
                return true;
            }
        }
        return false;
    };

    const sealsNeighborSeed = (idx, taken, complete = undefined) => {
        const isOpen = i => state.cells[i] === -1 && !taken.has(i) && i !== idx;
        const nn = neighborsOf(idx, W, H, nbA);
        for (let i = 0; i < nn; i++) {
            if (!taken.has(nbA[i])) {
                continue;
            }
            const nn2 = neighborsOf(nbA[i], W, H, nbB);
            let ok = false;
            for (let j = 0; j < nn2; j++) {
                if (isOpen(nbB[j])) {
                    ok = true;
                    break;
                }
            }
            if (!ok && !complete?.(nbA[i])) {
                return true;
            }
        }
        return false;
    };

    const rec = (i) => {
        if (i === order.length) {
            return true;
        }
        if (--budget < 0) {
            return false;
        }
        const r = order[i];
        const taken = new Set(Object.values(seeds));
        let adjacentDemands;

        // A seed with no opening can use a present, adjacent ANY witness.
        // A future option only defers reach while there is room to tether.
        const demandsAdjacent = (idx) => {
            const demands = adjacentDemands ??= seedAdjacencyDemands(rooms[r], state, seeds, false, painted);
            if (!demands.length) {
                return false;
            }
            const nn = neighborsOf(idx, W, H, nbA);
            return demands.every(options => options.some(t => {
                for (let i2 = 0; i2 < nn; i2++) {
                    if (state.cells[nbA[i2]] === t || seeds[t] === nbA[i2]) {
                        return true;
                    }
                }
                return false;
            }));
        };

        const pins = relaxed ? [...new Set(rooms[r].rules.filter(c => c.required && c.kind === "at").flatMap(c => c.dirs))] : [];
        const eligible = idx => {
            if (!relaxed) return !sealsNeighborSeed(idx, taken) && (hasOpenNeighbor(idx, taken) || demandsAdjacent(idx));

            // Read the same hypothetical board for both ends of a seal. With
            // no hard rules the quota alone decides, without collecting stats.
            let projected;
            const rules = () => projected ??= projectedSeedRules(state, seeds, r, idx);
            const complete = cell => {
                const owner = cell === idx ? r : order.find(other => seeds[other] === cell);
                return rooms[owner].quota === 1
                    && rooms[owner].rules.every(c => !c.required || rules().ownRule(c))
                    && incoming[owner].every(c => rules().incomingRule(c, owner));
            };
            if (sealsNeighborSeed(idx, taken, complete)) return false;
            if (hasOpenNeighbor(idx, taken)) return true;
            if (rooms[r].quota === 1) return complete(idx);
            return pins.every(d => onWall(idx, d, W, H)) && demandsAdjacent(idx);
        };
        const cands = seedCandidates(rooms[r], state, taken, seeds, relaxed, painted)
            .filter(eligible)
            .map(idx => ({ idx, s: scoreSeed(idx, rooms[r], state, seeds, rng, taken),
                walls: pins.reduce((n, d) => n + Number(onWall(idx, d, W, H)), 0) }))
            .sort((a, b) => b.walls - a.walls || b.s - a.s)
            .map(c => c.idx);

        for (const idx of cands.slice(0, SEED_CANDIDATES_PER_ROOM)) {
            seeds[r] = idx;
            if (rec(i + 1)) {
                return true;
            }
            delete seeds[r];
        }
        if (state._dbg && !cands.length) {
            console.error(`  seed dead-end: ${rooms[r].id} has no candidates`);
        }
        return false;
    };

    return rec(0) ? seeds : null;
}

// =============================================================================
// Corridor spine: constructed hub placement
// =============================================================================

// Paint the hallway network as a full-span corridor band BEFORE anything else
// is seeded. Every dependent room can then seed adjacent to it, hub tethering
// disappears, and the 'connect any hallways' family holds nearly by
// construction — random hub growth was the dominant attempt killer (79/80
// attempts died routing corridors on bad seeds). Multiple hub rooms become
// consecutive segments along the span. Neighboring segments touch each other,
// and the first and last segments reach the end walls. Orientation,
// position and segment order are per-attempt search variables.
// Returns the spine spec { horizontal, p, t } (stored as state.spine) or null.
function paintSpine(state, hubIdxs, rng) {
    const { W, H, cells, rooms } = state;
    const horizontal = rng() < 0.5;
    const span = horizontal ? W : H;
    const depth = horizontal ? H : W;
    if (depth < 3) {
        return null;
    }

    const hubQuota = hubIdxs.reduce((s, i) => s + rooms[i].quota, 0);
    const t = Math.max(1, Math.min(Math.round(hubQuota / span), depth - 2));

    // keep at least one room band on each side of the corridor
    const p = 1 + Math.floor(rng() * (depth - t - 1));

    const order = shuffled(hubIdxs, rng);
    if (order.length > span) {
        return null;
    }
    const cum = [];
    let acc = 0;
    for (const i of order) {
        acc += rooms[i].quota;
        cum.push(acc);
    }

    // Keep proportional midpoint cuts while reserving one position per hub.
    let segment = 0;
    for (let s = 0; s < span; s++) {
        const midpoint = ((s + 0.5) / span) * acc;
        const remainingHubs = order.length - segment - 1;
        if (s > 0 && remainingHubs > 0 && (midpoint >= cum[segment] || span - s === remainingHubs)) {
            segment++;
        }
        for (let d = p; d < p + t; d++) {
            cells[horizontal ? d * W + s : s * W + d] = order[segment];
        }
    }
    return { horizontal, p, t };
}

// Side of the spine a cell lies on: +1 (above/west-of), -1 (below/east-of),
// 0 (inside the corridor band, or no spine).
function cellSide(state, idx) {
    const sp = state.spine;
    if (!sp) {
        return 0;
    }
    const d = sp.horizontal ? (idx / state.W) | 0 : idx % state.W;
    return d < sp.p ? 1 : d >= sp.p + sp.t ? -1 : 0;
}

// Assign each non-hub room to one side of the spine so that quota demand
// matches side capacity — otherwise big rooms get boxed in an overcommitted
// band while the deficit pools as hallway bloat on the other side. Rooms tied
// by required (non-any) connects move as one group; required at/not_at rules
// force or forbid the side that owns that wall. Best-effort: overflow is
// allowed, and the assignment only steers seeds/growth (soft penalties).
function assignSides(state, roomIdxs) {
    const { rooms, spine } = state;
    const assignable = new Set(roomIdxs);

    const parent = new Map(roomIdxs.map(i => [i, i]));
    const find = i => {
        while (parent.get(i) !== i) {
            parent.set(i, parent.get(parent.get(i)));
            i = parent.get(i);
        }
        return i;
    };
    for (const i of roomIdxs) {
        for (const c of rooms[i].rules) {
            if (c.kind === "connect" && c.required && !c.any) {
                for (const t of c.targets) {
                    if (assignable.has(t)) {
                        parent.set(find(i), find(t));
                    }
                }
            }
        }
    }

    const groups = new Map();
    for (const i of roomIdxs) {
        const g = find(i);
        if (!groups.has(g)) {
            // allowed: bit 1 = side +1, bit 2 = side -1
            groups.set(g, { members: [], quota: 0, allowed: 3 });
        }
        const grp = groups.get(g);
        grp.members.push(i);
        grp.quota += rooms[i].quota;
    }

    // wall owned exclusively by one side (walls parallel to the spine)
    const wallSide = d => {
        if (spine.horizontal) {
            return d === "north" ? 1 : d === "south" ? -1 : 0;
        }
        return d === "west" ? 1 : d === "east" ? -1 : 0;
    };
    for (const grp of groups.values()) {
        for (const i of grp.members) {
            for (const c of rooms[i].rules) {
                if (!c.required || !c.dirs) {
                    continue;
                }
                for (const d of c.dirs) {
                    const s = wallSide(d);
                    if (s === 0) {
                        continue;
                    }
                    if (c.kind === "at") {
                        grp.allowed &= s === 1 ? 1 : 2;
                    } else if (c.kind === "not_at") {
                        grp.allowed &= s === 1 ? 2 : 1;
                    }
                }
            }
        }
    }

    const span = spine.horizontal ? state.W : state.H;
    const depth = spine.horizontal ? state.H : state.W;
    const cap = { 1: span * spine.p, "-1": span * (depth - spine.p - spine.t) };
    const rem = { 1: cap[1], "-1": cap[-1] };

    // forced groups first, then big ones; free groups go to the emptier side
    const ordered = [...groups.values()].sort((a, b) =>
        ((a.allowed === 3 ? 1 : 0) - (b.allowed === 3 ? 1 : 0)) || (b.quota - a.quota));

    state.sideOf = new Map();
    for (const grp of ordered) {
        let side;
        if (grp.allowed === 1) {
            side = 1;
        } else if (grp.allowed === 2) {
            side = -1;
        } else if (grp.allowed === 0) {
            continue;
        } else {
            side = (rem[1] - grp.quota) / cap[1] >= (rem[-1] - grp.quota) / cap[-1] ? 1 : -1;
        }
        rem[side] -= grp.quota;
        for (const i of grp.members) {
            state.sideOf.set(i, side);
        }
    }
}

// =============================================================================
// Coarse solve: growth
// =============================================================================

// Tether: immediately after seeding, claim a free-cell shortest path from each
// room's seed to every required-connect partner already on the grid. This makes
// connectivity constructive — general growth can no longer block the corridor.
// Returns false when some corridor cannot be routed (attempt should retry).
function tetherRooms(state, roomIdxs, mask, extAdj, bestEffort = false) {
    const { cells } = state;
    const rooms = state.rooms;

    const order = roomIdxs.slice().sort((a, b) =>
        constraintHardness(rooms[b]) - constraintHardness(rooms[a]));

    for (const r of order) {
        const demands = seedAdjacencyDemands(rooms[r], state, {});

        for (const options of demands) {
            const isTarget = i => options.some(t => cells[i] === t);
            if (touchesTarget(state, r, isTarget)) {
                continue;
            }
            if (!carveFreePath(state, r, isTarget, mask, !bestEffort)) {
                if (state._dbg) {
                    console.error(`  tether dead-end: ${rooms[r].id} -> [${options.map(t => rooms[t].id)}]`);
                    let dump = "";
                    for (let y = 0; y < state.H; y++) {
                        let row = "    ";
                        for (let x = 0; x < state.W; x++) {
                            const v = state.cells[y * state.W + x];
                            row += v < 0 ? "." : rooms[v].id[0] + (rooms[v].id.at(-1).match(/\d/) ? rooms[v].id.at(-1) : "");
                        }
                        dump += row + "\n";
                    }
                    console.error(dump);
                }
                if (!bestEffort) {
                    return false;
                }
                continue;
            }
        }
        if (extAdj) {
            for (const rule of rooms[r].rules) {
                if (rule.kind !== "connect" || !rule.required || !rule.externalTargets.length) continue;
                const regions = rule.externalTargets.map(name => suppliedRegion(extAdj, name)).filter(set => set?.size);
                if (!regions.length && (!rule.any || !rule.targets.length)) continue;
                const targets = rule.any
                    ? [i => rule.targets.includes(cells[i]) || regions.some(set => set.has(i))]
                    : regions.map(set => i => set.has(i));
                for (const isTarget of targets) {
                    if (!touchesTarget(state, r, isTarget)
                        && !carveFreePath(state, r, isTarget, mask, !bestEffort) && !bestEffort) return false;
                }
            }
        }
    }
    return true;
}

function touchesTarget(state, r, isTarget) {
    const { W, H, cells } = state;
    const nb = [0, 0, 0, 0];
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] !== r) {
            continue;
        }
        const nn = neighborsOf(i, W, H, nb);
        for (let j = 0; j < nn; j++) {
            if (cells[nb[j]] !== r && isTarget(nb[j])) {
                return true;
            }
        }
    }
    return false;
}

// BFS from room r's cells through FREE masked cells to any cell where isTarget
// holds; claims the path for r. Free-only: never disturbs other rooms, and
// preserves a foreign room's free exit across the entire guarded path. A few
// deterministic reservations can reroute a path that consumes all its exits.
// allowSeals permits a final sealing pass if guarded routing is exhausted.
function carveFreePath(state, r, isTarget, mask, allowSeals = true) {
    const { W, H, cells } = state;
    const nb = [0, 0, 0, 0];
    const nb2 = [0, 0, 0, 0];
    const nb3 = [0, 0, 0, 0];
    let exits;

    // The board stays unchanged throughout the search. Row-major insertion
    // gives every owner distinct physical exits in deterministic retry order.
    const freeExits = () => {
        if (exits) return exits;
        exits = new Map();
        for (let cell = 0; cell < cells.length; cell++) {
            if (cells[cell] !== -1) continue;
            const count = neighborsOf(cell, W, H, nb3);
            for (let j = 0; j < count; j++) {
                const owner = cells[nb3[j]];
                if (owner < 0 || owner === r) continue;
                if (!exits.has(owner)) exits.set(owner, new Set());
                exits.get(owner).add(cell);
            }
        }
        return exits;
    };

    const sealsSomeRoom = (o) => {
        const nn = neighborsOf(o, W, H, nb2);
        for (let i = 0; i < nn; i++) {
            const q = cells[nb2[i]];
            if (q >= 0 && q !== r && freeExits().get(q).size === 1) return true;
        }
        return false;
    };

    const sealedBy = path => {
        const claimed = new Set(path), affected = new Set();
        for (const cell of path) {
            const count = neighborsOf(cell, W, H, nb2);
            for (let j = 0; j < count; j++) {
                const owner = cells[nb2[j]];
                if (owner >= 0 && owner !== r) affected.add(owner);
            }
        }
        let sealed = -1;
        for (const owner of affected) {
            if (sealed >= 0 && owner > sealed) continue;
            let preserved = false;
            for (const cell of freeExits().get(owner)) {
                if (!claimed.has(cell)) { preserved = true; break; }
            }
            if (!preserved) sealed = owner;
        }
        return sealed < 0 ? null : freeExits().get(sealed);
    };

    // seed pockets: free cells reserved as growth room around another room's
    // seed — a corridor hugging a fresh seed is how rooms end up sealed at
    // 1 cell. Respected in the strict pass, ignored in the desperate one.
    const inForeignPocket = (o) => {
        const owner = state.seedPockets?.get(o);
        return owner !== undefined && owner !== r;
    };

    const bfs = (avoidSeals, avoidPockets, reserved) => {
        const prev = new Int32Array(cells.length).fill(-2);
        const queue = [];
        for (let i = 0; i < cells.length; i++) {
            if (cells[i] === r) {
                prev[i] = -1;
                queue.push(i);
            }
        }
        for (let q = 0; q < queue.length; q++) {
            const cur = queue[q];
            const nn = neighborsOf(cur, W, H, nb);
            for (let i = 0; i < nn; i++) {
                const o = nb[i];
                if (prev[o] !== -2) {
                    continue;
                }
                if (isTarget(o)) {
                    const path = [];
                    let p = cur;
                    while (p !== -1 && cells[p] === -1) {
                        path.push(p);
                        p = prev[p];
                    }
                    return path;
                }
                if (cells[o] === -1 && (!mask || mask.has(o))
                    && !reserved?.has(o) && cellLegalForRoom(state, o, state.rooms[r])
                    && !(avoidSeals && sealsSomeRoom(o))
                    && !(avoidPockets && inForeignPocket(o))) {
                    prev[o] = cur;
                    queue.push(o);
                }
            }
        }
        return null;
    };

    const commit = path => { for (const cell of path) cells[cell] = r; };
    const guarded = avoidPockets => {
        const pending = [new Set()], seen = new Set([""]);
        for (let attempt = 0; attempt < pending.length; attempt++) {
            const reserved = pending[attempt];
            const path = bfs(true, avoidPockets, reserved);
            if (!path) continue;
            const conflict = sealedBy(path);
            if (!conflict) { commit(path); return true; }
            // Reserve a consumed exit and rerun the ordered BFS. A new prefix
            // can still reach the same tail; rejecting just that tail cannot.
            for (const cell of conflict) {
                if (pending.length >= MAX_GUARDED_ROUTE_SEARCHES) break;
                const next = new Set(reserved);
                next.add(cell);
                const key = [...next].sort((a, b) => a - b).join(",");
                if (!seen.has(key)) { seen.add(key); pending.push(next); }
            }
        }
        return false;
    };
    if (guarded(true) || (state.seedPockets?.size && guarded(false))) return true;
    if (allowSeals) {
        const path = bfs(false, false, null);
        if (path) { commit(path); return true; }
    }
    return false;
}

function dumpCoarse(state, label) {
    const letters = assignLetters(state.rooms, state.rooms.map((_, i) => i));
    let out = label + "\n";
    for (let y = 0; y < state.H; y++) {
        let row = "    ";
        for (let x = 0; x < state.W; x++) {
            const v = state.cells[y * state.W + x];
            row += v < 0 ? "." : letters[v];
        }
        out += row + "\n";
    }
    console.error(out);
}

// Anchors: wall/corner spots where a hub-dependent room is pinned by a
// required directional 'at'. The hub spine is pulled to pass within reach.
function computeAnchors(rooms, hubSet, W, H) {
    const anchors = [];
    for (const room of rooms) {
        if (hubSet.has(room.index)) {
            continue;
        }
        const needsHub = room.rules.some(c => c.kind === "connect" && c.required && c.targets.some(t => hubSet.has(t)));
        if (!needsHub) {
            continue;
        }
        let x = Math.floor(W / 2);
        let y = Math.floor(H / 2);
        let directional = false;
        // Separate compatible clauses reserve the same corner as a combined
        // clause. Opposing pins still guide extent, with the last pin per axis.
        for (const rule of room.rules) {
            if (rule.kind !== "at" || !rule.required) continue;
            for (const d of rule.dirs) {
                directional ||= d !== "edge";
                if (d === "west") x = 0;
                if (d === "east") x = W - 1;
                if (d === "north") y = 0;
                if (d === "south") y = H - 1;
            }
        }
        if (directional) anchors.push({ cell: y * W + x, reach: Math.max(1, Math.round(Math.sqrt(room.quota))) });
    }
    return anchors;
}

function anchorReached(state, anchor) {
    const { W, cells, rooms } = state;
    for (let i = 0; i < cells.length; i++) {
        const r = cells[i];
        if (r >= 0 && rooms[r].isHub && manhattan(i, anchor.cell, W) <= anchor.reach) {
            return true;
        }
    }
    return false;
}

// Hard per-cell legality during growth (rules that individual cells can break).
function cellLegalForRoom(state, idx, room) {
    const { W, H } = state;

    // anchor cells are reserved for the wall-pinned rooms they belong to
    if (room.isHub && state.anchorCells?.has(idx)) {
        return false;
    }
    for (const c of room.rules) {
        if (!c.required) {
            continue;
        }
        if (c.kind === "not_at") {
            const bad = c.dirs[0] === "edge"
                ? onWall(idx, "edge", W, H)
                : c.dirs.some(d => onWall(idx, d, W, H));
            if (bad) {
                return false;
            }
        } else if (c.kind === "enclosed" && onWall(idx, "edge", W, H)) {
            return false;
        }
    }
    return true;
}

function nearestCellOfRoom(state, fromIdx, roomIdx) {
    const { W, cells } = state;
    let best = Infinity;
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] === roomIdx) {
            const d = manhattan(fromIdx, i, W);
            if (d < best) {
                best = d;
            }
        }
    }
    return best;
}

// These facts belong to one room's frontier on one unchanged board. Keep the
// authored operands for verdicts; an impossible alternative supplies no cue.
function growthConnectionDemand(c, room, stats, extAdj) {
    if (c.src && ruleSatisfied(c.src, stats, extAdj)) return null;
    const targets = c.targets.filter(t => t !== room.index);
    const exterior = (c.externalTargets || []).filter(name => suppliedRegion(extAdj, name)?.size > 0);
    const need = targets.filter(t => {
        const len = stats.sharedLen(room.index, t);
        const cwl = c.src ? constructionCwl(c.src, room.index) : constructionCwl(c, t);
        return !(len > 0 && (cwl === 0 || cwl - len <= 1e-6));
    });
    const needExt = exterior.filter(name => !extAdjTouches(stats, room.index, name, extAdj, c.cwl));
    if (c.any && (need.length < targets.length || needExt.length < exterior.length)) return null;
    return c.any && needExt.length
        ? { need: [], needExt: needExt.slice(0, 1) }
        : { need, needExt };
}

function prepareGrowthGuidance(room, stats, extAdj) {
    return room.rules.map(c => ((c.kind === "connect" && c.required) || c.kind === "pull")
        ? growthConnectionDemand(c, room, stats, extAdj) : null);
}

function growthCellScore(idx, room, state, stats, rng, extAdj, guidance = null) {
    const { W, H, cells, cellW, cellH } = state;
    let s = rng() * 0.5;

    const nb = [0, 0, 0, 0];
    const nn = neighborsOf(idx, W, H, nb);
    let same = 0;
    for (let i = 0; i < nn; i++) {
        if (cells[nb[i]] === room.index) {
            same++;
        }
    }
    s += same * G_COMPACT;

    for (let ruleIndex = 0; ruleIndex < room.rules.length; ruleIndex++) {
        const c = room.rules[ruleIndex];
        const w = Math.min(c.weight, G_WEIGHT_CAP);
        if ((c.kind === "connect" && c.required) || c.kind === "pull") {
            const demand = guidance ? guidance[ruleIndex] : growthConnectionDemand(c, room, stats, extAdj);
            if (!demand) continue;
            const strength = c.strength ?? 1;
            let need = demand.need;
            let nearestDistance;
            if (c.any && need.length > 1) {
                let nearest = need[0];
                nearestDistance = Infinity;
                for (const target of need) {
                    const distance = nearestCellOfRoom(state, idx, target);
                    if (distance < nearestDistance) {
                        nearest = target;
                        nearestDistance = distance;
                    }
                }
                need = [nearest];
            }
            for (const t of need) {
                let adj = false;
                for (let i = 0; i < nn; i++) {
                    if (cells[nb[i]] === t) {
                        adj = true;
                    }
                }
                if (adj) {
                    s += G_CONNECT_ADJ * strength;
                } else {
                    const d = nearestDistance ?? nearestCellOfRoom(state, idx, t);
                    if (d < Infinity) {
                        s -= d * G_CONNECT_DIST * strength;
                    }
                }
            }
            for (const name of demand.needExt) {
                const set = suppliedRegion(extAdj, name);
                if (!set) {
                    continue;
                }
                let adj = false;
                let dMin = Infinity;
                for (const cellIdx of set) {
                    const d = manhattan(idx, cellIdx, W);
                    if (d === 1) {
                        adj = true;
                        break;
                    }
                    if (d < dMin) {
                        dMin = d;
                    }
                }
                if (adj) {
                    s += G_CONNECT_ADJ * strength;
                } else if (dMin < Infinity) {
                    s -= dMin * G_CONNECT_DIST * strength;
                }
            }
        } else if (c.kind === "at" && !c.required) {
            for (const d of c.dirs) {
                s += onWall(idx, d, W, H) ? G_AT_WALL * Math.min(w, 2) * 0.1 : -distToWall(idx, d, W, H) * G_AT_DIST * Math.min(w, 2) * 0.1;
            }
        } else if (c.kind === "not_at" && !c.required) {
            const bad = c.dirs[0] === "edge" ? onWall(idx, "edge", W, H) : c.dirs.some(d => onWall(idx, d, W, H));
            if (bad) {
                s -= G_AT_WALL * Math.min(w, 2) * 0.15;
            }
        }
    }

    const side = state.sideOf?.get(room.index);
    if (side) {
        const cs = cellSide(state, idx);
        if (cs && cs !== side) {
            s -= G_SIDE;
        }
    }
    // hub spine: pull toward wall-pinned dependents not yet within reach
    if (room.isHub && stats.unreachedAnchors?.length) {
        for (const a of stats.unreachedAnchors) {
            s -= Math.max(0, manhattan(idx, a.cell, W) - a.reach) * G_ANCHOR;
        }
    }

    // discourage growing the bounding box past ratio_max
    if (room.ratioMax > 0) {
        const b = stats.bbox[room.index];
        const x = idx % W;
        const y = (idx / W) | 0;
        const bw = (Math.max(b.x1, x) - Math.min(b.x0, x) + 1) * cellW;
        const bh = (Math.max(b.y1, y) - Math.min(b.y0, y) + 1) * cellH;
        const ratio = Math.max(bw / bh, bh / bw);
        if (ratio > room.ratioMax) {
            s -= G_RATIO * (ratio - room.ratioMax);
        }
    }

    return s;
}

// Fill a stalled mask through legal absorbers, then forced growth. Return
// the remaining free count, or -1 when no eligible neighbor can complete it.
function absorbStalledCells(state, mask, absorbIdxs, sizes, free) {
    const { W, H, cells, rooms } = state;
    const nb = [0, 0, 0, 0];
    // A standby absorber can reach a legal frontier that the scored
    // group cannot. Exhaust those moves before forcing any claim.
    const allowed = new Set(absorbIdxs);
    const chooseAbsorber = (idx, legalOnly) => {
        const nn = neighborsOf(idx, W, H, nb);
        let best = -1;
        let bestKey = -Infinity;
        for (let i = 0; i < nn; i++) {
            const o = cells[nb[i]];
            if (o < 0 || !allowed.has(o)
                || (legalOnly && !cellLegalForRoom(state, idx, rooms[o]))) {
                continue;
            }
            const k = rooms[o].quota - sizes[o];
            if (k > bestKey) {
                bestKey = k;
                best = o;
            }
        }
        return best;
    };
    const pending = [];
    const queued = new Uint8Array(cells.length);
    for (const idx of mask) {
        if (cells[idx] === -1) {
            pending.push(idx);
            queued[idx] = 1;
        }
    }
    for (let next = 0; next < pending.length; next++) {
        const idx = pending[next];
        queued[idx] = 0;
        if (cells[idx] !== -1) continue;
        const best = chooseAbsorber(idx, true);
        if (best >= 0) {
            cells[idx] = best;
            sizes[best]++;
            free--;
            const nn = neighborsOf(idx, W, H, nb);
            for (let i = 0; i < nn; i++) {
                const neighbor = nb[i];
                if (cells[neighbor] === -1 && mask.has(neighbor) && !queued[neighbor]) {
                    pending.push(neighbor);
                    queued[neighbor] = 1;
                }
            }
        }
    }
    if (free === 0) return 0;

    // No legal absorber can advance. Force adjacent claims in mask
    // order until a new legal frontier needs normal growth again.
    let forced = false;
    for (const idx of mask) {
        if (cells[idx] !== -1) continue;
        const best = chooseAbsorber(idx, false);
        if (best >= 0) {
            cells[idx] = best;
            sizes[best]++;
            free--;
            forced = true;
            // Only this owner gained adjacency. Without a legal free
            // neighbor, another full stats/scoring pass cannot move.
            const nn = neighborsOf(idx, W, H, nb);
            let opened = false;
            for (let i = 0; i < nn; i++) {
                const neighbor = nb[i];
                if (cells[neighbor] === -1 && mask.has(neighbor)
                    && cellLegalForRoom(state, neighbor, rooms[best])) {
                    opened = true;
                    break;
                }
            }
            if (opened) break;
        }
    }
    return forced ? free : -1;
}

// Grow regions from seeds until the mask is full. mask = Set of growable cells
// (whole grid for the outer solve, the parent region for inside blocks).
// toQuota stops each room at its quota (hub stage: leave space for the rest);
// absorbIdxs limits which rooms may take leftover cells in the fallback.
function growRegions(state, roomIdxs, seeds, mask, rng, extAdj, toQuota = false, absorbIdxs = roomIdxs) {
    const { W, H, cells } = state;
    const rooms = state.rooms;
    for (const [r, idx] of Object.entries(seeds)) {
        cells[idx] = +r;
    }

    let free = 0;
    for (const idx of mask) {
        if (cells[idx] === -1) {
            free++;
        }
    }

    const nb = [0, 0, 0, 0];
    while (free > 0) {
        const stats = collectStats(state);
        if (toQuota && roomIdxs.every(r => stats.sizes[r] >= rooms[r].quota)) {
            return true;
        }
        if (state.anchors?.length) {
            stats.unreachedAnchors = state.anchors.filter(a => !anchorReached(state, a));
        }

        // candidate rooms by deficit; overflow shared proportionally
        const growable = toQuota ? roomIdxs.filter(r => stats.sizes[r] < rooms[r].quota) : roomIdxs;
        // proportional fill: rooms grow in lockstep relative to their quota,
        // otherwise big rooms engulf small ones before they can expand
        const byPriority = growable.slice().sort((a, b) => {
            const fa = stats.sizes[a] / rooms[a].quota;
            const fb = stats.sizes[b] / rooms[b].quota;
            return (fa - fb) || (rooms[b].quota - rooms[a].quota);
        });

        let placed = false;
        for (const r of byPriority) {
            // frontier: free masked cells adjacent to r
            let bestIdx = -1;
            let bestScore = -Infinity;
            let guidance;
            for (const idx of mask) {
                if (cells[idx] !== -1) {
                    continue;
                }
                const nn = neighborsOf(idx, W, H, nb);
                let adj = false;
                for (let i = 0; i < nn; i++) {
                    if (cells[nb[i]] === r) {
                        adj = true;
                        break;
                    }
                }
                if (!adj || !cellLegalForRoom(state, idx, rooms[r])) {
                    continue;
                }
                if (!guidance) guidance = prepareGrowthGuidance(rooms[r], stats, extAdj);
                const s = growthCellScore(idx, rooms[r], state, stats, rng, extAdj, guidance);
                if (s > bestScore) {
                    bestScore = s;
                    bestIdx = idx;
                }
            }
            if (bestIdx >= 0) {
                cells[bestIdx] = r;
                free--;
                placed = true;
                break;
            }
        }

        if (!placed) {
            if (toQuota) {
                // hub stage: nothing left to grow legally, quotas are advisory
                return true;
            }
            free = absorbStalledCells(state, mask, absorbIdxs, stats.sizes, free);
            if (free < 0) return false;
        }
    }
    return true;
}

// =============================================================================
// Repair: single-cell transfers to fix violated required rules
// =============================================================================

function regionStaysConnected(state, roomIdx, removeIdx) {
    const { W, H, cells } = state;
    let members = 0;
    let start = -1;
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] === roomIdx && i !== removeIdx) {
            members++;
            if (start < 0) start = i;
        }
    }
    if (members === 0) {
        return false;
    }
    const seen = new Set([start]);
    const queue = [start];
    const nb = [0, 0, 0, 0];
    while (queue.length) {
        const cur = queue.pop();
        const nn = neighborsOf(cur, W, H, nb);
        for (let i = 0; i < nn; i++) {
            const o = nb[i];
            if (o !== removeIdx && cells[o] === roomIdx && !seen.has(o)) {
                seen.add(o);
                queue.push(o);
            }
        }
    }
    return seen.size === members;
}

// Transfer cell idx to room r if the donor stays connected and every satisfied
// rule whose logical operands change stays satisfied. mask restricts which
// cells may change owner — inside-block repair must stay in the parent region.
function tryTransfer(state, idx, r, extAdj, mask, context, ruleList) {
    const donor = state.cells[idx];
    if (donor === r || donor < 0) {
        return false;
    }
    if (mask && (!mask.has(idx) || state.rooms[donor].parent !== state.rooms[r].parent)) {
        return false;
    }
    if (!cellLegalForRoom(state, idx, state.rooms[r])) {
        return false;
    }
    if (!context?.connectedDonors.has(donor) && !regionStaysConnected(state, donor, idx)) {
        return false;
    }

    // no-regression: only rules that were satisfied before must stay satisfied
    // (rules mid-repair are legitimately unsatisfied on intermediate steps)
    const rules = ruleList || context?.rules || requiredRules(state.rooms);
    const before = context?.stats || collectStats(state);
    const geometry = before.regions();
    const pairKey = donor < r ? donor * state.rooms.length + r : r * state.rooms.length + donor;
    let affected = context?.affectedRules.get(pairKey);
    if (!affected) {
        const changes = id => geometry.contains(id, donor) !== geometry.contains(id, r);
        affected = rules.filter(c => changes(c.subject) || c.targets?.some(changes)
            || c.externalTargets?.some(name => changes(geometry.externalId(c.subject, name))));
        context?.affectedRules.set(pairKey, affected);
    }
    const satisfiedOn = (rule, stats) => {
        // A sibling-scope construction map is valid only for its own rules.
        // Every third-party operand is bound in its declaring scope on this board.
        const supplied = state.rooms[rule.subject].parent === state.rooms[r].parent ? extAdj : undefined;
        return ruleSatisfied(rule, stats, supplied, !!geometry.isParent(rule.subject));
    };
    const satBefore = affected.map(c => {
        if (context?.satisfaction.has(c)) {
            return context.satisfaction.get(c);
        }
        if (context?.initialSatisfaction?.has(c)) {
            return context.initialSatisfaction.get(c);
        }
        const satisfied = satisfiedOn(c, before);
        context?.initialSatisfaction?.set(c, satisfied);
        return satisfied;
    });

    state.cells[idx] = r;
    const after = collectStats(state);
    const satAfter = context ? affected.map(c => satisfiedOn(c, after)) : null;
    const broken = context
        ? satAfter.some((satisfied, i) => satBefore[i] && !satisfied)
        : affected.some((c, i) => satBefore[i] && !satisfiedOn(c, after));
    if (broken) {
        state.cells[idx] = donor;
        return false;
    }
    if (context) {
        context.stats = after;
        affected.forEach((rule, i) => context.satisfaction.set(rule, satAfter[i]));
    }
    return true;
}

// Shortest cell path from region a to any cell matching isTarget (BFS,
// 4-neighbor). Returns the intermediate cell indices (owned by other rooms)
// or null when unreachable.
function pathBetweenRegions(state, a, isTarget, mask, canTraverse) {
    const { W, H, cells } = state;
    const prev = new Int32Array(cells.length).fill(-2);
    const queue = [];
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] === a) {
            prev[i] = -1;
            queue.push(i);
        }
    }
    const nb = [0, 0, 0, 0];
    for (let q = 0; q < queue.length; q++) {
        const cur = queue[q];
        const nn = neighborsOf(cur, W, H, nb);
        for (let i = 0; i < nn; i++) {
            const o = nb[i];
            if (prev[o] !== -2) {
                continue;
            }
            if (mask && !mask.has(o) && !isTarget(o)) {
                continue;
            }
            prev[o] = cur;
            if (isTarget(o)) {
                const path = [];
                let p = cur;
                while (p !== -1 && cells[p] !== a) {
                    path.push(p);
                    p = prev[p];
                }
                return path.reverse();
            }
            if (cells[o] >= 0 && (!canTraverse || canTraverse(o))) {
                queue.push(o);
            }
        }
    }
    return null;
}

// Straight run (cells) between region r and a target predicate — same
// door-width measure as straightSharedRun, but for widenContact's isTarget
// closures (`i => cells[i] === t` or `i => set.has(i)`), which aren't one of
// straightSharedRun's two accepted region shapes.
function runToPredicate(state, r, isTarget) {
    const { cells } = state;
    return longestAxisRun(state, (i, j) =>
        (cells[i] === r && isTarget(j)) || (cells[j] === r && isTarget(i)));
}

// Widen an existing contact between region r and a target region: transfer a
// cell that touches both to r. One cell per call; repair loops until cwl
// holds. Among candidates, prefer the one that most extends the longest
// straight run over one that only piles onto a corner-wrapped sum — a
// corner contact can sum to cwl while no single segment is door-wide.
function widenContact(state, r, isTarget, extAdj, mask, allowTargetCells = false) {
    const { W, H, cells } = state;
    const nb = [0, 0, 0, 0];
    const candidates = [];
    for (let idx = 0; idx < cells.length; idx++) {
        const own = cells[idx];
        if (own < 0 || own === r || isTarget(idx)) {
            continue;
        }
        const nn = neighborsOf(idx, W, H, nb);
        let touchR = false;
        let touchT = false;
        for (let i = 0; i < nn; i++) {
            if (cells[nb[i]] === r) touchR = true;
            if (isTarget(nb[i])) touchT = true;
        }
        if (touchR && touchT) {
            candidates.push(idx);
        }
    }
    const scored = candidates.map(idx => {
        const prevOwner = cells[idx];
        cells[idx] = r;
        const run = runToPredicate(state, r, isTarget);
        cells[idx] = prevOwner;
        return { idx, run };
    }).sort((a, b) => b.run - a.run);

    for (const { idx } of scored) {
        if (tryTransfer(state, idx, r, extAdj, mask)) {
            return true;
        }
    }
    // A two-room partition has no third-party donor. Only a local target can
    // give up cells; an exterior footprint remains immutable to this scope.
    if (allowTargetCells) {
        const currentRun = runToPredicate(state, r, isTarget);
        const targetCells = [];
        for (let idx = 0; idx < cells.length; idx++) {
            const owner = cells[idx];
            if (owner < 0 || owner === r || !isTarget(idx)) continue;
            const nn = neighborsOf(idx, W, H, nb);
            let touching = false;
            for (let i = 0; i < nn; i++) if (cells[nb[i]] === r) touching = true;
            if (!touching) continue;
            cells[idx] = r;
            const run = runToPredicate(state, r, isTarget);
            cells[idx] = owner;
            if (run > currentRun) targetCells.push({ idx, run });
        }
        targetCells.sort((a, b) => b.run - a.run);
        for (const { idx } of targetCells) {
            if (tryTransfer(state, idx, r, extAdj, mask)) return true;
        }
    }
    return false;
}

function repair(state, extAdj, mask, roomIdxs) {
    const nb = [0, 0, 0, 0];
    // Actionable subjects belong to the scope. tryTransfer still protects
    // satisfied requirements from the full registry across each proposed move.
    const rules = requiredRules(roomIdxs ? roomIdxs.map(idx => state.rooms[idx]) : state.rooms);
    for (let round = 0; round < 12; round++) {
        const before = collectStats(state);
        const unsat = rules.filter(rule => !ruleSatisfied(rule, before, extAdj));
        if (!unsat.length) {
            return;
        }
        let progressed = false;

        for (const c of unsat) {
            const r = c.subject;

            if (c.kind === "connect") {
                const stats = collectStats(state);
                const cells = state.cells;
                if (c.any && ruleSatisfied(c, stats, extAdj)) continue;
                // repair's "done" target is the same straight-run measure as
                // ruleSatisfied, else it could declare victory on a contact
                // that sums to cwl but wraps a corner with no door-wide run
                const lenOk = t => stats.regions().pair("connect", r, t, constructionCwl(c, t));
                const extOk = n => extAdjTouches(stats, r, n, extAdj, c.cwl);

                const missing = c.targets.filter(t => t !== r && !lenOk(t)).map(t => ({
                    isTarget: i => cells[i] === t,
                    touching: stats.sharedLen(r, t) > 0,
                    local: true,
                }));
                const missingExt = (c.externalTargets || []).filter(n => !extOk(n)).map(n => {
                    const set = suppliedRegion(extAdj, n);
                    return set?.size && {
                        isTarget: i => set.has(i),
                        touching: extAdjTouches(stats, r, n, extAdj, 0),
                    };
                }).filter(Boolean);

                const options = [...missing, ...missingExt];
                const legality = new Uint8Array(32);
                const legalIntermediate = idx => {
                    // This predicate depends only on walls and a hub's anchor
                    // reservation, not the current owners. Reuse its at most
                    // 32 answers instead of rescanning rules for every route.
                    const x = idx % state.W, y = Math.floor(idx / state.W);
                    const key = (y === 0 ? 1 : 0) | (y === state.H - 1 ? 2 : 0)
                        | (x === 0 ? 4 : 0) | (x === state.W - 1 ? 8 : 0)
                        | (state.rooms[r].isHub && state.anchorCells?.has(idx) ? 16 : 0);
                    if (!legality[key]) legality[key] = cellLegalForRoom(state, idx, state.rooms[r]) ? 1 : 2;
                    return legality[key] === 1;
                };
                const repairPath = (option, current = collectStats(state)) => {
                    // A singleton cannot donate an intermediate cell. A
                    // terminal is recognized before applying this filter.
                    return pathBetweenRegions(state, r, option.isTarget, mask,
                        idx => current.sizes[cells[idx]] > 1 && legalIntermediate(idx));
                };
                if (c.any) {
                    options.sort((a, b) => b.touching - a.touching);
                }

                let rankedSeparated = false;
                for (let option = 0; option < options.length; option++) {
                    if (c.any && !options[option].touching && !rankedSeparated && options.length - option > 1) {
                        // Touching options get the first chance to make
                        // progress. Rank the remainder only if they all stall.
                        // Retain scalar keys, not O(targets × cells) paths.
                        const separated = options.slice(option);
                        for (const m of separated) m.distance = repairPath(m, stats)?.length ?? cells.length + 1;
                        separated.sort((a, b) => a.distance - b.distance);
                        for (let i = 0; i < separated.length; i++) options[option + i] = separated[i];
                        rankedSeparated = true;
                    }
                    const m = options[option];
                    let moved = false;
                    if (m.touching) {
                        moved = widenContact(state, r, m.isTarget, extAdj, mask, m.local);
                    } else {
                        if (c.any && m.distance === cells.length + 1) continue;
                        const path = c.any ? repairPath(m, stats) : repairPath(m);
                        if (!path) continue;
                        for (const idx of path) {
                            if (!tryTransfer(state, idx, r, extAdj, mask)) break;
                            moved = true;
                            if (c.any && ruleSatisfied(c, collectStats(state), extAdj)) break;
                        }
                    }
                    progressed ||= moved;
                    if (c.any && moved) break;
                }
            } else if (c.kind === "at") {
                // pull the room onto the wall: wall cell adjacent to the region
                for (const d of c.dirs) {
                    if (touchesWall(collectStats(state).walls[r], d)) continue;
                    for (let idx = 0; idx < state.cells.length; idx++) {
                        if (!onWall(idx, d, state.W, state.H) || state.cells[idx] === r) {
                            continue;
                        }
                        const nn = neighborsOf(idx, state.W, state.H, nb);
                        let adj = false;
                        for (let i = 0; i < nn; i++) {
                            if (state.cells[nb[i]] === r) {
                                adj = true;
                            }
                        }
                        if (adj && tryTransfer(state, idx, r, extAdj, mask)) {
                            progressed = true;
                            break;
                        }
                    }
                }
            }
        }

        if (!progressed) {
            return;
        }
    }
}

// =============================================================================
// Rectangularization (shape=rect rooms)
// =============================================================================

function roomExtent(state, r) {
    const { W, cells } = state;
    let size = 0;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    for (let i = 0; i < cells.length; i++) {
        if (cells[i] !== r) {
            continue;
        }
        const x = i % W;
        const y = (i / W) | 0;
        size++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
    }
    const bboxArea = size ? (x1 - x0 + 1) * (y1 - y0 + 1) : 0;
    return { size, x0, y0, x1, y1, bboxArea };
}

function isRectangle(state, r) {
    const e = roomExtent(state, r);
    return e.size > 0 && e.size === e.bboxArea;
}

function isRectangleInStats(stats, r) {
    const size = stats.sizes[r];
    const extent = stats.bbox[r];
    return size > 0 && size === (extent.x1 - extent.x0 + 1) * (extent.y1 - extent.y0 + 1);
}

// Like tryTransfer but also handles free cells and requires the cell to touch
// the receiving region (a transfer never checks receiver contiguity itself).
function claimCell(state, idx, r, extAdj, mask, context) {
    const { W, H, cells } = state;
    const nb = [0, 0, 0, 0];
    const nn = neighborsOf(idx, W, H, nb);
    let adj = false;
    for (let i = 0; i < nn; i++) {
        if (cells[nb[i]] === r) {
            adj = true;
            break;
        }
    }
    if (!adj) {
        return false;
    }
    if (cells[idx] === -1) {
        if (mask && !mask.has(idx)) {
            return false;
        }
        if (!cellLegalForRoom(state, idx, state.rooms[r])) {
            return false;
        }
        cells[idx] = r;
        if (context) {
            context.stats = null;
            context.satisfaction.clear();
            // Other strip candidates still share the unmodified baseline.
            // This candidate must neither read nor populate its verdicts.
            context.initialSatisfaction = undefined;
        }
        return true;
    }
    return tryTransfer(state, idx, r, extAdj, mask, context);
}

// Peel the cheapest bbox edge strip of room r: transfer every r-cell in that
// row/col to an adjacent foreign room (free-shape receivers preferred). A full
// peel shrinks the bbox by one row/col; partial peels are rolled back.
function peelStrip(state, r, extAdj, mask, roomIdxs) {
    const { W, H, cells, rooms } = state;
    const e = roomExtent(state, r);
    if (e.size <= 1) {
        return false;
    }
    const nb = [0, 0, 0, 0];

    const stripCells = (dir) => {
        const out = [];
        if (dir === "north" || dir === "south") {
            const y = dir === "north" ? e.y0 : e.y1;
            for (let x = e.x0; x <= e.x1; x++) {
                if (cells[y * W + x] === r) out.push(y * W + x);
            }
        } else {
            const x = dir === "west" ? e.x0 : e.x1;
            for (let y = e.y0; y <= e.y1; y++) {
                if (cells[y * W + x] === r) out.push(y * W + x);
            }
        }
        return out;
    };

    const strips = DIRS
        .map(d => ({ dir: d, cells: stripCells(d) }))
        .filter(s => s.cells.length > 0 && s.cells.length < e.size)
        .sort((a, b) => a.cells.length - b.cells.length);

    const stats = collectStats(state);
    for (const { dir, cells: strip } of strips) {
        const off = dir === "north" ? -W : dir === "south" ? W : dir === "west" ? -1 : 1;
        const undo = [];
        let ok = true;
        for (const idx of strip) {
            // outward receiver keeps the neighbor's own edge aligned (see trySlide)
            const outOk = dir === "north" ? idx >= W : dir === "south" ? idx < W * (H - 1)
                : dir === "west" ? idx % W > 0 : idx % W < W - 1;
            const outward = outOk ? cells[idx + off] : -1;
            const nn = neighborsOf(idx, W, H, nb);
            const receivers = [];
            for (let i = 0; i < nn; i++) {
                const o = cells[nb[i]];
                if (o >= 0 && o !== r && roomIdxs.includes(o) && !receivers.includes(o)) {
                    receivers.push(o);
                }
            }
            receivers.sort((a, b) =>
                ((b === outward ? 1 : 0) - (a === outward ? 1 : 0)) ||
                ((rooms[a].rect ? 1 : 0) - (rooms[b].rect ? 1 : 0)) ||
                ((rooms[b].quota - stats.sizes[b]) - (rooms[a].quota - stats.sizes[a])));
            let done = false;
            for (const o of receivers) {
                if (tryTransfer(state, idx, o, extAdj, mask)) {
                    undo.push(idx);
                    done = true;
                    break;
                }
            }
            if (!done) {
                ok = false;
                break;
            }
        }
        if (ok) {
            return true;
        }
        for (const idx of undo) {
            cells[idx] = r;
        }
    }
    return false;
}

// Make room r a rectangle: claim bbox holes adjacent to the region first
// (tryTransfer's no-regression keeps required rules intact), peel the cheapest
// bbox edge strip when claiming stalls. Lexicographic progress (holes, size)
// guarantees termination; the guard is a backstop only.
function rectifyRoom(state, r, extAdj, mask, roomIdxs) {
    const { W, cells } = state;
    for (let guard = 0; guard < 400; guard++) {
        const e = roomExtent(state, r);
        if (e.size === 0) {
            return false;
        }
        if (e.size === e.bboxArea) {
            return true;
        }

        let progressed = false;
        for (let y = e.y0; y <= e.y1; y++) {
            for (let x = e.x0; x <= e.x1; x++) {
                const idx = y * W + x;
                if (cells[idx] === r) {
                    continue;
                }
                if (claimCell(state, idx, r, extAdj, mask)) {
                    progressed = true;
                }
            }
        }
        if (progressed) {
            continue;
        }
        if (!peelStrip(state, r, extAdj, mask, roomIdxs)) {
            return false;
        }
    }
    return isRectangle(state, r);
}

// A later room can rag an earlier rectangle. Retain the best hard
// outcome after each completed room, including a result inside a sweep that
// later cycles. Equal hard outcomes retain the ordinary final board.
function rectify(state, roomIdxs, extAdj, mask) {
    const rooms = state.rooms;
    const rectIdxs = roomIdxs.filter(r => rooms[r].rect);
    if (!rectIdxs.length) {
        return;
    }
    if (rectIdxs.every(r => isRectangle(state, r))) return;
    const order = rectIdxs.slice().sort((a, b) =>
        (constraintHardness(rooms[b]) - constraintHardness(rooms[a])) ||
        (rooms[b].quota - rooms[a].quota));
    // Transfers preserve their satisfied construction verdicts. An inflated
    // construction width can still be false while the authored door is true.
    // Track that native outcome as well as mandatory rectangles.
    const trackHard = rooms.some(room => room.shapeRequired || room.rules.some(widenedDoor))
        || (state.cells.includes(-1) && rooms.some(room => room.rules.some(rule => rule.required)));
    const activeIdxs = trackHard ? [...new Set(state.cells)].filter(i => i >= 0) : [];
    const externalScopes = extAdj ? new Set(roomIdxs.map(i => rooms[i].parent)) : undefined;
    let currentStats = trackHard ? collectStats(state) : null;
    const countHard = stats => {
        const { failedRules, failedShapes } = deliveredRequirements(state, activeIdxs, stats, false, extAdj, externalScopes);
        return { total: failedRules + failedShapes, shapes: failedShapes };
    };
    const betterHard = (a, b) => a.total < b.total || (a.total === b.total && a.shapes < b.shapes);
    let currentHard = trackHard ? countHard(currentStats) : null;
    let bestHard = currentHard;
    let bestCells = trackHard ? state.cells.slice() : null;

    for (let pass = 0; pass < RECTIFY_PASSES; pass++) {
        const before = state.cells.slice();
        for (const r of order) {
            if (currentStats ? isRectangleInStats(currentStats, r) : isRectangle(state, r)) continue;
            const beforeRoom = trackHard ? state.cells.slice() : null;
            rectifyRoom(state, r, extAdj, mask, roomIdxs);
            if (trackHard && !state.cells.every((owner, i) => owner === beforeRoom[i])) {
                currentStats = collectStats(state);
                currentHard = countHard(currentStats);
                if (betterHard(currentHard, bestHard)) {
                    bestHard = currentHard;
                    bestCells = state.cells.slice();
                }
            }
        }
        if (rectIdxs.every(r => isRectangle(state, r))
            || state.cells.every((owner, i) => owner === before[i])) break;
    }
    if (trackHard && betterHard(bestHard, currentHard)) state.cells.set(bestCells);
}

// The stripe guide measures a single straight facade on the child's eligible
// exterior rooms. Count edges on the actual physical axis, even off-square.
function straightFrontageRun(state, r, targets, axes = {}, bounds = undefined) {
    const { cells } = state;
    const exterior = i => {
        // An exterior sibling may already have handed its cells to descendants.
        for (let owner = cells[i]; owner >= 0 && owner !== r; owner = state.rooms[owner].parent) {
            if (targets.has(owner)) return true;
        }
        return false;
    };
    longestAxisRun(state, (i, j) =>
        (cells[i] === r && exterior(j)) || (cells[j] === r && exterior(i)), axes, bounds);
    return Math.max(axes.vRun * state.cellH, axes.hRun * state.cellW);
}

// Proportional stripes can reach the same straight facade when it spans
// (1 - largestChildShare) * sideLength + cwl. Other child partitions may
// use separate sides or different exteriors, so this is only a preference.
function frontageShortfall(state, r, guide, axes = undefined, measuredBox = undefined, weight = 1) {
    const room = state.rooms[r];
    if (!guide) return 0;
    const topShare = room.extKidTopShare;
    if (!(topShare > 0)) return 0;
    const ext = measuredBox || roomExtent(state, r);
    if (ext.x0 > ext.x1) return 0;
    const axis = axes || {};
    if (!axes) straightFrontageRun(state, r, guide.targets, axis, ext);
    const vertical = frontageReachAxis(ext.y1 - ext.y0 + 1, state.cellH, axis.vRun, topShare, guide.cwl, weight);
    const horizontal = frontageReachAxis(ext.x1 - ext.x0 + 1, state.cellW, axis.hRun, topShare, guide.cwl, weight);
    return Math.min(vertical, horizontal);
}

// =============================================================================
// Soft cost
// =============================================================================

const FRONTAGE_UNIT = 1n << 1074n;

// Keep ordinary sums until an addition loses information. FastTwoSum's
// residual test identifies that first addition; its prefix is still exact.
// This temporary map never escapes preparation. Only affected guides retain
// their exact positive sum as a serializable hexadecimal string.
function addFrontageDemand(guide, width, exactNeeds) {
    const previous = guide.need;
    const need = previous + width;
    const exact = exactNeeds.get(guide);
    if (!Number.isFinite(width)) exactNeeds.delete(guide);
    else if (exact !== undefined) exactNeeds.set(guide, exact + limitUnits(width));
    else if (Number.isFinite(previous) && need - Math.max(previous, width) !== Math.min(previous, width)) {
        exactNeeds.set(guide, limitUnits(previous) + limitUnits(width));
    }
    guide.need = need;
}

function greaterFrontageDemand(candidate, incumbent) {
    const need = candidate?.need ?? 0, previous = incumbent?.need ?? 0;
    const exact = candidate?.needUnits, otherExact = incumbent?.needUnits;
    if (exact === undefined && otherExact === undefined) return need > previous;
    if (need === Infinity && exact === undefined) return previous !== Infinity || otherExact !== undefined;
    if (previous === Infinity && otherExact === undefined) return false;
    return (exact === undefined ? limitUnits(need) : BigInt(exact))
        > (otherExact === undefined ? limitUnits(previous) : BigInt(otherExact));
}

// Round one nonnegative binary fraction, including subnormal results. This
// avoids converting a large integer before its final power-of-two divisor.
function frontageBinaryValue(units, fractionBits) {
    if (units <= 0n) return 0;
    const shift = Math.max(0, units.toString(2).length - 53, fractionBits - 1074);
    let significant = units >> BigInt(shift);
    if (shift) {
        const remainder = units - (significant << BigInt(shift));
        const halfway = 1n << BigInt(shift - 1);
        if (remainder > halfway || (remainder === halfway && (significant & 1n))) significant++;
    }
    return Number(significant) * 2 ** (shift - fractionBits);
}

/** @param {bigint} numerator @param {bigint} denominator */
function frontageRatioValue(numerator, denominator) {
    if (numerator <= 0n) return 0;
    let exponent = denominator.toString(2).length - numerator.toString(2).length;
    if ((numerator << BigInt(exponent)) < denominator) exponent++;
    const shift = Math.min(1074, exponent + 52);
    if (shift >= 0) numerator <<= BigInt(shift);
    else denominator <<= BigInt(-shift);
    let quotient = numerator / denominator;
    const twiceRemainder = (numerator % denominator) * 2n;
    if (twiceRemainder > denominator || (twiceRemainder === denominator && (quotient & 1n))) quotient++;
    return Number(quotient) * 2 ** -shift;
}

function frontageReachAxis(span, pitch, run, topShare, width, weight) {
    const side = span * pitch, portion = (1 - topShare) * side, covered = run * pitch;
    const short = portion + width - covered;
    const uncertainty = Math.max(Math.abs(portion), Math.abs(width), Math.abs(covered)) * (8 * Number.EPSILON);
    const normal = (portion === 0 ? topShare === 1 : Math.abs(portion) >= 2 ** -1022)
        && Math.abs(width) >= 2 ** -1022 && (covered === 0 ? run === 0 : Math.abs(covered) >= 2 ** -1022);
    const ordinary = Math.max(0, short) * weight;
    if (Number.isFinite(short) && normal && Math.abs(short) > uncertainty
        && (short <= 0 || weight === 0 || Math.abs(ordinary) >= 2 ** -1022)) return ordinary;
    if (!Number.isFinite(pitch) || !(pitch > 0) || !Number.isFinite(width) || width < 0
        || !Number.isFinite(topShare) || topShare < 0 || topShare > 1 || !Number.isFinite(weight) || weight < 0
        || !Number.isInteger(span) || span < 0 || !Number.isInteger(run) || run < 0) return Math.max(0, short) * weight;
    // Preserve the original top-share operand as well as both physical lengths.
    const share = FRONTAGE_UNIT - limitUnits(topShare);
    const difference = (share * BigInt(span) - BigInt(run) * FRONTAGE_UNIT) * limitUnits(pitch)
        + limitUnits(width) * FRONTAGE_UNIT;
    return frontageBinaryValue(difference * limitUnits(weight), 3222);
}

function frontageSlotUnits(run, width) {
    const units = limitUnits(run), step = limitUnits(width);
    return units - units % step;
}

function frontageDemandCost(guide, run) {
    const width = guide.cwl;
    const count = Math.floor(run / width);
    const slots = count === 0 ? 0 : count * width;
    const difference = guide.need - slots;
    const short = Math.max(0, difference);
    const exact = guide.needUnits;
    if (guide.need === Infinity && exact === undefined && Number.isFinite(run)) return Infinity;
    const uncertainty = (guide.needError ?? 0) + Math.max(guide.need, slots) * (8 * Number.EPSILON);
    const unsafeSlots = !Number.isSafeInteger(count) || !Number.isFinite(slots);
    const close = Math.abs(difference) <= uncertainty;
    if (Number.isFinite(run) && Number.isFinite(width) && width > 0
        && ((exact !== undefined && (!Number.isFinite(guide.need) || guide.needError > 0)) || !Number.isFinite(slots)
            || (close && (exact !== undefined || unsafeSlots)))) {
        if (exact === undefined && !Number.isFinite(guide.need)) return short * W_FRONTAGE;
        const need = exact === undefined ? limitUnits(guide.need) : BigInt(exact);
        // Keep ordinary safe whole-slot counts. Unsafe/overflowing counts use
        // the physical integer units; both keep coverage exact until weighting.
        const covered = unsafeSlots ? frontageSlotUnits(run, width) : BigInt(count) * limitUnits(width);
        return frontageBinaryValue((need - covered) * limitUnits(W_FRONTAGE), 2148);
    }
    return short * W_FRONTAGE;
}

function frontageConnectionCost(missing, need, weight) {
    if (!Number.isFinite(weight)) return weight * W_CWL;
    const numerator = missing * limitUnits(Math.abs(weight)) * BigInt(W_CWL);
    return Math.sign(weight) * frontageRatioValue(numerator, need * FRONTAGE_UNIT);
}

const limitBits = new DataView(new ArrayBuffer(8));

// A finite positive binary64 is an integer multiple of 2^-1074.
function limitUnits(value) {
    limitBits.setFloat64(0, value);
    const bits = limitBits.getBigUint64(0);
    const exponent = bits >> 52n;
    const fraction = bits & ((1n << 52n) - 1n);
    return exponent ? ((1n << 52n) + fraction) << (exponent - 1n) : fraction;
}

// An area floor compares count × pitch × height with the minimum. A side
// ceiling compares span × pitch with the maximum. Keep the integer operands
// for cases where a rounded physical product can hide the difference.
function geometryLimitFraction(count, pitch, bound, height = undefined) {
    const area = height !== undefined;
    const actual = area ? count * pitch * height : count * pitch;
    const delta = area ? bound - actual : actual - bound;
    const uncertainty = Math.max(bound, actual) * (4 * Number.EPSILON);
    if (Number.isFinite(actual) && actual >= 2 ** -1022
        && Math.abs(delta) > uncertainty && Math.abs(delta - 1e-6) > uncertainty) {
        return Math.max(0, delta) / (area ? bound : actual);
    }

    let measured = BigInt(count) * limitUnits(pitch);
    let requested = limitUnits(bound);
    if (area) {
        measured *= limitUnits(height);
        requested <<= 1074n; // area uses squared units
    }
    const difference = area ? requested - measured : measured - requested;
    if (difference <= 0n) return 0;
    const denominator = area ? requested : measured;
    // Round the bounded fraction once, without converting an overflowing
    // product or losing low bits to subtraction near the limit.
    let exponent = denominator.toString(2).length - difference.toString(2).length;
    if ((difference << BigInt(exponent)) < denominator) exponent++;
    const shift = Math.min(1074, exponent + 52);
    const scaled = difference << BigInt(shift);
    let quotient = scaled / denominator;
    const twiceRemainder = (scaled % denominator) * 2n;
    if (twiceRemainder > denominator || (twiceRemainder === denominator && (quotient & 1n))) quotient++;
    return Number(quotient) * 2 ** -shift;
}

function geometryLimitCost(room, size, box, state, note = undefined) {
    let cost = 0;
    if (room.areaMin > 0) {
        const q = geometryLimitFraction(size, state.cellW, room.areaMin, state.cellH);
        cost = W_AREA * (q + q * q);
        note?.("areaMin", cost);
    }
    if (room.sideMax > 0) {
        const x = geometryLimitFraction(box.x1 - box.x0 + 1, state.cellW, room.sideMax);
        const y = geometryLimitFraction(box.y1 - box.y0 + 1, state.cellH, room.sideMax);
        const sides = W_RATIO * (x + x * x) + W_RATIO * (y + y * y);
        cost += sides;
        note?.("sideMax", sides);
    }
    return cost;
}

function softCost(state, roomIdxs, extAdj, breakdown, delivered = false) {
    const { W, H, cellW, cellH, rooms } = state;
    const stats = collectStats(state);
    const diag = Math.hypot(W, H);
    let cost = 0;
    const note = breakdown
        ? (key, v) => {
            breakdown[key] = (breakdown[key] || 0) + v;
        }
        : () => {
        };

    // ratio-based, relative to each room's own quota: |size-quota|/quota is
    // bounded by 1 for starving rooms but unbounded for bloated ones, which
    // made the optimizer trim small over-quota rooms while ignoring a big
    // room sealed at 1 cell. max/min-1 scores 1/12 of quota the same as 12x.
    // area-less rooms (hallways) hold a leftover-share quota only — staying
    // small is fine (cheap circulation), but bloating pays full price
    let areaDev = 0;
    for (const r of roomIdxs) {
        const size = Math.max(stats.sizes[r], 0.5);
        const q = rooms[r].quota;
        const dev = Math.min(Math.max(size, q) / Math.min(size, q) - 1, 20);
        const areaLess = !(rooms[r].area > 0);
        areaDev += areaLess ? dev * (size < q ? 0.25 : W_HALL_BLOAT + dev)
            : size > q ? dev * (1 + dev * DEV_EXP) : dev;
    }
    cost += (areaDev / roomIdxs.length) * W_AREA;
    note("area", (areaDev / roomIdxs.length) * W_AREA);

    // wall straightness: total inter-room boundary relative to a grid-crossing wall
    let boundary = 0;
    for (let idx = 0; idx < state.cells.length; idx++) {
        const r = state.cells[idx];
        if (r < 0) {
            continue;
        }
        const x = idx % W;
        const y = (idx / W) | 0;
        if (x < W - 1 && state.cells[idx + 1] !== r && state.cells[idx + 1] >= 0) boundary += cellH;
        if (y < H - 1 && state.cells[idx + W] !== r && state.cells[idx + W] >= 0) boundary += cellW;
    }
    cost += (boundary / ((W * cellW) + (H * cellH))) * W_PERIM * 0.1;
    note("perim", (boundary / ((W * cellW) + (H * cellH))) * W_PERIM * 0.1);

    for (const r of roomIdxs) {
        const room = rooms[r];
        const b = stats.bbox[r];
        if (stats.sizes[r] === 0) {
            cost += 100;
            note("empty", 100);
            continue;
        }
        if (room.areaMin || room.sideMax) cost += geometryLimitCost(room, stats.sizes[r], b, state, note);

        // The straight-stripe guide reserves whole cwl slots on a single run;
        // a corner-wrapped sum cannot supply those particular straight slots.
        // This is an advisory construction preference, separate from native
        // authored door checks and other feasible child arrangements.
        for (const guide of room.frontageGuides ?? []) {
            const axis = {};
            const run = straightFrontageRun(state, r, guide.targets, axis, b);
            const reachCost = frontageShortfall(state, r, guide, axis, b, W_FRONTAGE_REACH);
            if (reachCost > 0) {
                cost += reachCost;
                note("frontage_reach:" + room.id, reachCost);
            }
            const amount = frontageDemandCost(guide, run);
            if (amount > 0) {
                cost += amount;
                note("frontage:" + room.id, amount);
            }
        }
        const bw = (b.x1 - b.x0 + 1) * cellW;
        const bh = (b.y1 - b.y0 + 1) * cellH;
        if (room.ratioMax > 0) {
            const ratio = Math.max(bw / bh, bh / bw);
            if (ratio > room.ratioMax) {
                // rooms far under quota are scaffolding, not final shapes:
                // full-strength aspect penalty would veto every growth step
                // (squared: a starved room must be able to grow through a
                // 1-wide column without the aspect term outvoting area gain)
                const rampUp = Math.min(1, (stats.sizes[r] / room.quota) ** 2);
                cost += (ratio - room.ratioMax) * W_RATIO * rampUp;
                note("ratio:" + room.id, (ratio - room.ratioMax) * W_RATIO * rampUp);
            }
        }
        const fill = stats.sizes[r] / ((b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1));
        if (fill < FILL_MIN) {
            cost += (FILL_MIN - fill) * W_FILL;
            note("fill:" + room.id, (FILL_MIN - fill) * W_FILL);
        }
        if (room.rect && fill < 1) {
            cost += (1 - fill) * W_RECT;
            note("rect:" + room.id, (1 - fill) * W_RECT);
        }
        if (room.sideMin > Math.min(cellW, cellH)) {
            cost += stats.thin[r] * W_THIN;
            note("thin:" + room.id, stats.thin[r] * W_THIN);
        }

        for (const c of room.rules) {
            const w = Math.min(c.weight, G_WEIGHT_CAP);
            if (c.kind === "at" && !c.required) {
                for (const d of c.dirs) {
                    if (!touchesWall(stats.walls[r], d)) {
                        cost += w * W_AT;
                        note("at:" + room.id, w * W_AT);
                    }
                }
            } else if (c.kind === "not_at" && !c.required) {
                const bad = c.dirs.some(d => touchesWall(stats.walls[r], d));
                if (bad) {
                    cost += w * W_AT;
                    note("at:" + room.id, w * W_AT);
                }
            } else if (c.kind === "enclosed" && !c.required) {
                if (touchesWall(stats.walls[r], "edge")) {
                    cost += w * W_AT;
                    note("at:" + room.id, w * W_AT);
                }
            } else if (c.kind === "close" || c.kind === "far") {
                const geometry = stats.regions();
                const cen = geometry.centroid(r);
                let aggregate = c.any ? c.kind === "close" ? Infinity : -Infinity : 0, count = 0;
                for (const t of c.targets) {
                    if (!geometry.physicalPair(r, t)) continue;
                    const o = geometry.centroid(t);
                    const distance = Math.hypot(cen.x - o.x, cen.y - o.y) / diag;
                    aggregate = c.any ? c.kind === "close" ? Math.min(aggregate, distance) : Math.max(aggregate, distance)
                        : aggregate + distance;
                    count++;
                }
                if (!count) continue;
                const distance = c.any ? aggregate : aggregate / count;
                const amount = (c.kind === "close" ? distance : 1 - distance) * w * W_CLOSE;
                cost += amount;
                note(c.kind + ":" + room.id, amount);
            } else if (c.kind === "connect") {
                const geometry = stats.regions();
                const cen = geometry.centroid(r);
                let best = null;
                const price = target => {
                    const len = geometry.sharedLength(r, target);
                    if (len === null) return;
                    const guide = c.frontageByTarget?.get(target);
                    const cwl = guide?.need ?? constructionCwl(c, target);
                    let amount = 0, category = null;
                    if (len === 0 && !c.required) {
                        const o = geometry.centroid(target);
                        amount = (Math.hypot(cen.x - o.x, cen.y - o.y) / diag) * w * W_CLOSE;
                        category = "connect:";
                    } else if (cwl > 0 && len > 0) {
                        const uncertainty = (guide?.needError ?? 0) + Math.max(cwl, len) * (8 * Number.EPSILON);
                        if (guide?.needUnits !== undefined && Number.isFinite(len)
                            && (!Number.isFinite(cwl) || guide.needError > 0 || Math.abs(cwl - len) <= uncertainty)) {
                            const need = BigInt(guide.needUnits), missing = need - limitUnits(len);
                            if (missing > 0n) {
                                amount = frontageConnectionCost(missing, need, w);
                                category = "cwl:";
                            }
                        } else if (len < cwl) {
                            const deficit = cwl === Infinity && Number.isFinite(len) ? 1 : (cwl - len) / cwl;
                            const weighted = deficit * w;
                            if (Number.isFinite(cwl) && Number.isFinite(w) && w !== 0 && Math.abs(weighted) < 2 ** -1022) {
                                const need = guide?.needUnits === undefined ? limitUnits(cwl) : BigInt(guide.needUnits);
                                amount = frontageConnectionCost(need - limitUnits(len), need, w);
                            } else amount = weighted * W_CWL;
                            category = "cwl:";
                        }
                    }
                    if (c.any) {
                        const contact = len > 0;
                        // Required disconnection is handled by the hard key.
                        // Its absent proximity charge cannot defeat an actual
                        // contact when selecting this advisory width gradient.
                        if (!best || (c.required && contact && !best.contact)
                            || ((!c.required || contact === best.contact) && amount < best.amount)) {
                            best = { amount, category, contact };
                        }
                    } else if (category) {
                        cost += amount;
                        note(category + room.id, amount);
                    }
                };
                for (const t of c.targets) price(t);
                for (const name of c.externalTargets ?? []) {
                    price(geometry.externalId(r, name) ?? suppliedRegion(extAdj, name));
                }
                if (best?.category) {
                    cost += best.amount;
                    note(best.category + room.id, best.amount);
                }
            }
        }
    }

    // A completed subdivision transfers all ownership to the children.
    // Score each configured parent's union once, on this same board snapshot.
    if (delivered) {
        for (let r = 0; r < rooms.length; r++) {
            const room = rooms[r];
            if (!room.areaMin && !room.sideMax) continue;
            const regions = stats.regions();
            if (regions.isParent(r) && regions.size(r)) {
                cost += geometryLimitCost(room, regions.size(r), regions.bounds(r), state, note);
            }
        }
    }
    return cost;
}

// =============================================================================
// Refinement
// =============================================================================

function subdivide(state) {
    const { W, H, cells } = state;
    const W2 = W * 2;
    const H2 = H * 2;
    const next = new Int32Array(W2 * H2);
    for (let y = 0; y < H2; y++) {
        for (let x = 0; x < W2; x++) {
            next[y * W2 + x] = cells[(y >> 1) * W + (x >> 1)];
        }
    }
    state.W = W2;
    state.H = H2;
    state.cells = next;
    state.cellW /= 2;
    state.cellH /= 2;
    for (const r of state.rooms) {
        r.quota *= 4;
    }
}

function refinementRules(rooms, rules = requiredRules(rooms)) {
    const nativeWidths = rules.filter(widenedDoor);
    return { rules, nativeWidths };
}

// The ordinary occupied transfers already preserve their construction rules.
// A free claim can change any native relation; a widened construction door
// can stay unsatisfied even as its authored door is lost. Check these rules
// on the two complete boards. A veto leaves the original strip restored.
function preserveNativeSlide(state, scopeParent, undo, rules, extAdj, initialStats, finalStats) {
    if (!rules.length) return true;
    const satisfied = (rule, stats) => ruleSatisfied(rule, stats,
        state.rooms[rule.subject].parent === scopeParent ? extAdj : undefined, true);
    const after = finalStats || collectStats(state);
    const failed = rules.filter(rule => !satisfied(rule, after));
    if (!failed.length) return true;

    // Statistics compute seams lazily against the currently painted board.
    const moved = undo.map(([idx, owner]) => {
        const receiver = state.cells[idx];
        state.cells[idx] = owner;
        return receiver;
    });
    const before = initialStats || collectStats(state);
    if (failed.some(rule => satisfied(rule, before))) return false;
    for (let i = 0; i < undo.length; i++) state.cells[undo[i][0]] = moved[i];
    return true;
}

// Wall slide for a rectangular room: grow claims the strip adjacent to one
// bbox side, shrink gives one bbox edge strip away. A scored slide must
// improve costBefore. Feasibility-only callers rank completed strips separately.
// Both modes preserve intact rectangles and roll back the entire failed strip.
function trySlide(state, r, dir, grow, roomIdxs, extAdj, allowFlip, options) {
    if (!roomIdxs.includes(r)) return null;
    const { costBefore, feasibilityOnly, initialStats, initialSatisfaction, refinement } = options;
    const rules = refinement?.rules || options.rules;
    const { W, H, cells, rooms } = state;
    const e = roomExtent(state, r);
    const strip = [];
    if (dir === "north" || dir === "south") {
        const y = grow
            ? (dir === "north" ? e.y0 - 1 : e.y1 + 1)
            : (dir === "north" ? e.y0 : e.y1);
        if (y < 0 || y >= H || (!grow && e.y0 === e.y1)) {
            return null;
        }
        for (let x = e.x0; x <= e.x1; x++) strip.push(y * W + x);
    } else {
        const x = grow
            ? (dir === "west" ? e.x0 - 1 : e.x1 + 1)
            : (dir === "west" ? e.x0 : e.x1);
        if (x < 0 || x >= W || (!grow && e.x0 === e.x1)) {
            return null;
        }
        for (let y = e.y0; y <= e.y1; y++) strip.push(x + y * W);
    }

    // rect-ness is recorded per room BEFORE its first cell moves
    const wasRect = new Map();
    const noteRoom = (o) => {
        if (o >= 0 && o !== r && !wasRect.has(o)) {
            const rectangle = transferContext?.stats
                ? isRectangleInStats(transferContext.stats, o)
                : isRectangle(state, o);
            wasRect.set(o, rooms[o].rect && rectangle);
        }
    };
    const undo = [];
    const connectedDonors = new Set();
    if (feasibilityOnly && initialStats) {
        const donors = grow ? new Set(strip.map(idx => cells[idx]).filter(owner => owner >= 0 && owner !== r)) : new Set([r]);
        for (const donor of donors) {
            const extent = initialStats.bbox[donor];
            const verticalStrip = dir === "west" || dir === "east";
            const onEdge = verticalStrip
                ? strip.some(idx => cells[idx] === donor && (idx % W === extent.x0 || idx % W === extent.x1))
                : strip.some(idx => cells[idx] === donor && (((idx / W) | 0) === extent.y0 || ((idx / W) | 0) === extent.y1));
            const hasParallelThickness = verticalStrip ? extent.x1 > extent.x0 : extent.y1 > extent.y0;
            if (isRectangleInStats(initialStats, donor) && onEdge && hasParallelThickness) {
                connectedDonors.add(donor);
            }
        }
    }
    const transferContext = feasibilityOnly
        ? {
            rules: rules || requiredRules(rooms),
            stats: initialStats,
            connectedDonors,
            satisfaction: new Map(),
            initialSatisfaction,
            affectedRules: new Map(),
        }
        : undefined;
    const rollback = () => {
        for (const [idx, owner] of undo) {
            cells[idx] = owner;
        }
    };
    const nb = [0, 0, 0, 0];

    for (const idx of strip) {
        const owner = cells[idx];
        if (grow) {
            if (owner === r) {
                continue;
            }
            // A completed child partition has no free cells inside its parent.
            if (owner < 0 && rooms[r].parent >= 0) {
                rollback();
                return null;
            }
            if (owner >= 0 && (!roomIdxs.includes(owner) || !allowFlip(owner, r))) {
                rollback();
                return null;
            }
            noteRoom(owner);
            if (!claimCell(state, idx, r, extAdj, undefined, transferContext)) {
                rollback();
                return null;
            }
            undo.push([idx, owner]);
        } else {
            if (owner !== r) {
                rollback();
                return null;
            }
            // outward receiver first: the room just past the shed edge gains a
            // segment aligned with its own span and stays rectangular; lateral
            // receivers (often an already-transferred strip cell's new owner)
            // would snake along the strip instead
            const off = dir === "north" ? -W : dir === "south" ? W : dir === "west" ? -1 : 1;
            const outIdx = idx + off;
            const outOk = dir === "north" ? idx >= W : dir === "south" ? idx < W * (H - 1)
                : dir === "west" ? idx % W > 0 : idx % W < W - 1;
            const outward = outOk ? cells[outIdx] : -1;
            const nn = neighborsOf(idx, W, H, nb);
            const receivers = [];
            for (let i = 0; i < nn; i++) {
                const o = cells[nb[i]];
                if (o >= 0 && o !== r && roomIdxs.includes(o)
                    && allowFlip(r, o) && !receivers.includes(o)) {
                    receivers.push(o);
                }
            }
            receivers.sort((a, b) =>
                ((b === outward ? 1 : 0) - (a === outward ? 1 : 0)) ||
                ((rooms[a].rect ? 1 : 0) - (rooms[b].rect ? 1 : 0)));
            let done = false;
            for (const o of receivers) {
                noteRoom(o);
                if (tryTransfer(state, idx, o, extAdj, undefined, transferContext)) {
                    undo.push([idx, r]);
                    done = true;
                    break;
                }
            }
            if (!done) {
                rollback();
                return null;
            }
        }
    }
    if (!undo.length) {
        return null;
    }

    const rectangle = roomIdx => transferContext?.stats
        ? isRectangleInStats(transferContext.stats, roomIdx)
        : isRectangle(state, roomIdx);
    let broken = rooms[r].rect && !rectangle(r);
    for (const [o, was] of wasRect) {
        if (was && !rectangle(o)) {
            broken = true;
        }
    }
    if (broken) {
        rollback();
        return null;
    }

    const cost = feasibilityOnly ? 0 : softCost(state, roomIdxs, extAdj);
    if (!feasibilityOnly && !(cost < costBefore - 1e-9)) {
        rollback();
        return null;
    }
    const guard = refinement || refinementRules(rooms, rules);
    const required = undo.some(([, owner]) => owner < 0) ? guard.rules : guard.nativeWidths;
    if (!preserveNativeSlide(state, rooms[r].parent, undo, required, extAdj, initialStats, transferContext?.stats)) return null;
    return cost;
}

// Greedy boundary flips + wall slides. allowFlip filters which room pairs may
// exchange cells (outer pass: parentless rooms only; sibling pass: same
// parent). Single-cell flips never break an intact rectangle; rect rooms move
// via all-or-nothing strip slides instead.
function optimizeBoundary(state, roomIdxs, extAdj, allowFlip, passLimit = MAX_OPT_PASSES) {
    const { W, H, rooms } = state;
    const nb = [0, 0, 0, 0];
    const idxSet = new Set(roomIdxs);
    const refinement = refinementRules(rooms);
    // Examine both widths with the single transfer's existing before/after
    // stats and affected operands. Its construction rules keep their identity.
    const transferRules = refinement.nativeWidths.length
        ? refinement.rules.concat(refinement.nativeWidths.map(rule => ({ ...rule, cwl: rule.origCwl, targetCwls: undefined })))
        : refinement.rules;
    let cost = softCost(state, roomIdxs, extAdj);

    for (let pass = 0; pass < passLimit; pass++) {
        let changes = 0;

        for (let idx = 0; idx < state.cells.length; idx++) {
            const donor = state.cells[idx];
            if (donor < 0 || !idxSet.has(donor)) {
                continue;
            }
            const nn = neighborsOf(idx, W, H, nb);
            const tried = new Set();

            for (let i = 0; i < nn; i++) {
                const r = state.cells[nb[i]];
                if (r < 0 || r === donor || tried.has(r) || !idxSet.has(r)) {
                    continue;
                }
                tried.add(r);
                if (!allowFlip(donor, r)) {
                    continue;
                }
                const donorWasRect = rooms[donor].rect && isRectangle(state, donor);
                const rWasRect = rooms[r].rect && isRectangle(state, r);
                if (donorWasRect || rWasRect) {
                    state.cells[idx] = r;
                    const breaksRect = (donorWasRect && !isRectangle(state, donor))
                        || (rWasRect && !isRectangle(state, r));
                    state.cells[idx] = donor;
                    if (breaksRect) continue;
                }
                if (!tryTransfer(state, idx, r, extAdj, undefined, undefined, transferRules)) {
                    continue;
                }
                const next = softCost(state, roomIdxs, extAdj);
                if (next < cost - 1e-9) {
                    cost = next;
                    changes++;
                    break;
                }
                state.cells[idx] = donor;
            }
        }

        for (const r of roomIdxs) {
            if (!rooms[r].rect || !isRectangle(state, r)) {
                continue;
            }
            for (const dir of DIRS) {
                for (const grow of [true, false]) {
                    // repeat while improving: a starved room may need many strips
                    for (let step = 0; step < 64; step++) {
                        const next = trySlide(state, r, dir, grow, roomIdxs, extAdj, allowFlip, { costBefore: cost, refinement });
                        if (next === null) {
                            break;
                        }
                        cost = next;
                        changes++;
                    }
                }
            }
        }

        if (!changes) {
            break;
        }
    }
    return cost;
}

// =============================================================================
// Winning-layout shape polish
// =============================================================================

function externalAdjacencyForParent(state, parentIdx) {
    const { rooms, cells } = state;
    const tree = roomHierarchy(rooms);
    const sets = new Map();
    const extAdj = Object.create(null);
    for (let i = 0; i < rooms.length; i++) {
        if (rooms[i].parent !== parentIdx) continue;
        for (const rule of rooms[i].rules) {
            for (const name of rule.externalTargets || []) {
                if (Object.hasOwn(extAdj, name)) continue;
                const id = tree.externalId(i, name);
                const region = new Set();
                extAdj[name] = region;
                if (id !== undefined && id !== parentIdx) sets.set(id, region);
            }
        }
    }
    // Targets are siblings. Propagate each requested target to its descendant
    // owners once, then materialize their disjoint cell sets in one board scan.
    if (sets.size) {
        const byOwner = new Array(rooms.length);
        for (const i of tree.order) byOwner[i] = sets.get(i) ?? byOwner[rooms[i].parent];
        for (let i = 0; i < cells.length; i++) byOwner[cells[i]]?.add(i);
    }
    return extAdj;
}

function deliveredRequirements(state, activeIdxs, stats, details = false, extAdj, externalScopes) {
    const { rooms } = state;
    const geometry = stats.regions();
    const active = new Set(activeIdxs);
    const ruleRows = [], shapeRows = [];
    let failedRules = 0, failedShapes = 0;
    for (let i = 0; i < rooms.length; i++) {
        if (!active.has(i) && !geometry.isParent(i)) continue;
        for (const rule of rooms[i].rules) {
            if (!rule.required) continue;
            // A supplied map belongs to its declaring scope. Registered
            // exterior names still take precedence in ruleSatisfied.
            const supplied = externalScopes?.has(rooms[i].parent) ? extAdj : undefined;
            const ok = ruleSatisfied(rule, stats, supplied, true);
            if (!ok) failedRules++;
            if (details) ruleRows.push({ ok, text: describeRule(rule, rooms, geometry) });
        }
        if (rooms[i].shapeRequired) {
            const ok = geometry.rectangle(i);
            if (!ok) failedShapes++;
            if (details) shapeRows.push({ ok, text: `${roomPath(rooms, i)} shape rect required` });
        }
    }
    return { ruleRows, shapeRows, failedRules, failedShapes };
}

function deliveredRequiredViolationCount(state, activeIdxs, stats = collectStats(state)) {
    const { failedRules, failedShapes } = deliveredRequirements(state, activeIdxs, stats);
    return failedRules + failedShapes;
}

function finalPolishGeometry(state) {
    const sizes = new Array(state.rooms.length).fill(0);
    const bbox = state.rooms.map(() => ({ x0: Infinity, y0: Infinity, x1: -1, y1: -1 }));
    for (let idx = 0; idx < state.cells.length; idx++) {
        const roomIdx = state.cells[idx];
        if (roomIdx < 0) {
            continue;
        }
        const x = idx % state.W;
        const y = (idx / state.W) | 0;
        sizes[roomIdx]++;
        const extent = bbox[roomIdx];
        if (x < extent.x0) extent.x0 = x;
        if (x > extent.x1) extent.x1 = x;
        if (y < extent.y0) extent.y0 = y;
        if (y > extent.y1) extent.y1 = y;
    }
    return { sizes, bbox };
}

function finalPolishQuality(state, activeIdxs, measureRequired = true) {
    const requiredStats = measureRequired ? collectStats(state) : undefined;
    const stats = requiredStats ?? finalPolishGeometry(state);
    let nonRect = 0;
    let sideViolations = 0;
    let sideTotal = 0;
    let aspectViolations = 0;
    let boundsCost = 0;
    let hallwayBloat = 0;
    let hallwayBloatWorst = 0;
    let hallwayCount = 0;
    let quotaDeviation = 0;
    let quotaCount = 0;

    for (const roomIdx of activeIdxs) {
        const room = state.rooms[roomIdx];
        const extent = stats.bbox[roomIdx];
        const size = stats.sizes[roomIdx];
        const bboxArea = size ? (extent.x1 - extent.x0 + 1) * (extent.y1 - extent.y0 + 1) : 0;
        if (room.rect && !(size > 0 && size === bboxArea)) {
            nonRect++;
        }
        const width = (extent.x1 - extent.x0 + 1) * state.cellW;
        const height = (extent.y1 - extent.y0 + 1) * state.cellH;
        if (room.sideMin > 0) {
            sideTotal++;
            if (room.sideMin - Math.min(width, height) > 1e-6) {
                sideViolations++;
            }
        }
        if (room.ratioMax > 0 && Math.max(width, height) / Math.min(width, height) - room.ratioMax > 1e-6) {
            aspectViolations++;
        }
        if (size && (room.areaMin || room.sideMax)) {
            boundsCost += geometryLimitCost(room, size, extent, state);
        }
        if (!room.area) {
            const bloat = size / room.quota;
            hallwayBloat += bloat;
            hallwayBloatWorst = Math.max(hallwayBloatWorst, bloat);
            hallwayCount++;
            continue;
        }
        quotaDeviation += Math.abs(size / room.quota - 1);
        quotaCount++;
    }

    return {
        requiredViolations: requiredStats ? deliveredRequiredViolationCount(state, activeIdxs, requiredStats) : undefined,
        nonRect,
        sideViolations,
        sideTotal,
        aspectViolations,
        boundsCost,
        hallwayBloat: hallwayCount ? hallwayBloat / hallwayCount : 0,
        hallwayBloatWorst,
        hallwayCount,
        quotaDeviation: quotaCount ? quotaDeviation / quotaCount : 0,
    };
}

function compareFinalPolishQuality(a, b) {
    return (a.requiredViolations - b.requiredViolations) || compareFinalPolishInterests(a, b);
}

function compareFinalPolishInterests(a, b) {
    return (a.nonRect - b.nonRect)
        || (a.sideViolations - b.sideViolations)
        || (a.aspectViolations - b.aspectViolations)
        || (a.boundsCost - b.boundsCost)
        || (a.hallwayBloat - b.hallwayBloat)
        || (a.hallwayBloatWorst - b.hallwayBloatWorst)
        || (a.quotaDeviation - b.quotaDeviation);
}

function finalPolishGroups(state, activeIdxs) {
    const byParent = new Map();
    for (const roomIdx of activeIdxs) {
        const parent = state.rooms[roomIdx].parent;
        if (!byParent.has(parent)) {
            byParent.set(parent, []);
        }
        byParent.get(parent).push(roomIdx);
    }
    return [...byParent.values()];
}

function finalPolishSlideCandidates(state, activeIdxs, groups, rules, saved, onlyParent) {
    const candidates = [];
    state.cells.set(saved);
    const savedStats = collectStats(state);
    const initialSatisfaction = new Map();
    const refinement = refinementRules(state.rooms, rules);
    for (const roomIdxs of groups) {
        const parent = state.rooms[roomIdxs[0]].parent;
        if (onlyParent !== undefined && parent !== onlyParent) {
            continue;
        }
        const allowed = new Set(roomIdxs);
        const allowFlip = (a, b) => allowed.has(a) && allowed.has(b);
        for (const roomIdx of roomIdxs) {
            if (!state.rooms[roomIdx].rect || !isRectangleInStats(savedStats, roomIdx)) {
                continue;
            }
            for (const dir of DIRS) {
                for (const grow of [true, false]) {
                    if (trySlide(state, roomIdx, dir, grow, roomIdxs, undefined, allowFlip,
                        { feasibilityOnly: true, initialStats: savedStats, initialSatisfaction, refinement }) === null) {
                        continue;
                    }
                    candidates.push({
                        parent,
                        quality: finalPolishQuality(state, activeIdxs, false),
                        cells: state.cells.slice(),
                    });
                    state.cells.set(saved);
                }
            }
        }
    }
    state.cells.set(saved);
    return candidates;
}

function bestFinalPolishCandidate(state, activeIdxs, candidates, current) {
    let best = null;
    for (const candidate of candidates) {
        if (current.requiredViolations === 0
            && compareFinalPolishInterests(candidate.quality, current) >= 0) {
            continue;
        }
        // Observe candidate geometry without repainting the caller's board.
        // Capture only the consumed fields, on their original source receiver.
        const observed = { W: state.W, H: state.H, rooms: state.rooms,
            cells: candidate.cells, cellW: state.cellW, cellH: state.cellH };
        candidate.quality.requiredViolations = deliveredRequiredViolationCount(observed, activeIdxs);
        if (compareFinalPolishQuality(candidate.quality, current) >= 0) {
            continue;
        }
        if (!best || compareFinalPolishQuality(candidate.quality, best.quality) < 0) {
            best = candidate;
        }
    }
    return best;
}

function bestCompoundFinalPolishCandidate(state, activeIdxs, groups, rules, current, saved, firstCandidates) {
    let best = null;
    // First step may be neutral, but may not worsen either shape count. The
    // second step must improve a shape count, so compound search cannot spend
    // its bounded pass on a bloat-only or quota-only rearrangement.
    const firstMoves = (firstCandidates
        || finalPolishSlideCandidates(state, activeIdxs, groups, rules, saved))
        .filter(candidate => candidate.quality.sideViolations <= current.sideViolations
            && candidate.quality.aspectViolations <= current.aspectViolations);
    for (const first of firstMoves) {
        state.cells.set(first.cells);
        // Limit this bounded compound search to the same parent group. An
        // exterior requirement can couple groups; those combinations are not
        // enumerated by this policy.
        const secondMoves = finalPolishSlideCandidates(state, activeIdxs, groups, rules,
            first.cells, first.parent)
            .filter(candidate => candidate.quality.sideViolations < current.sideViolations
                || candidate.quality.aspectViolations < current.aspectViolations);
        const candidate = bestFinalPolishCandidate(state, activeIdxs, secondMoves, current);
        if (candidate && (!best || compareFinalPolishQuality(candidate.quality, best.quality) < 0)) {
            best = candidate;
        }
    }
    state.cells.set(saved);
    return best;
}

function polishWinningLayout(state, activeIdxs) {
    let current = finalPolishQuality(state, activeIdxs);
    if (current.hallwayCount !== 1 || !current.sideTotal) {
        return 0;
    }

    const compoundEligible = current.sideViolations / current.sideTotal
        >= FINAL_POLISH_MIN_SIDE_VIOLATION_RATE;
    const groups = finalPolishGroups(state, activeIdxs);
    const rules = requiredRules(state.rooms);
    let moves = 0;
    let compoundUsed = false;
    while (moves < MAX_FINAL_POLISH_MOVES) {
        const saved = state.cells.slice();
        const candidates = finalPolishSlideCandidates(state, activeIdxs, groups, rules, saved);
        let best = bestFinalPolishCandidate(state, activeIdxs, candidates, current);
        state.cells.set(saved);
        if (!best) {
            if (!compoundEligible || compoundUsed || moves + 2 > MAX_FINAL_POLISH_MOVES) {
                break;
            }
            compoundUsed = true;
            best = bestCompoundFinalPolishCandidate(state, activeIdxs, groups, rules, current, saved, candidates);
            if (!best) {
                break;
            }
            moves += 2;
        } else {
            moves++;
        }
        state.cells.set(best.cells);
        current = best.quality;
    }
    return moves;
}

// =============================================================================
// Inside blocks
// =============================================================================

function cwlCells(state, cwl, pitch = state.cellW) {
    // Use the physical verdict directly: shifting cwl by epsilon can round
    // away a real shortfall. No stripe can exceed the longest grid side.
    let low = 1, high = Math.max(state.W, state.H);
    if (cwl - high * pitch > 1e-6) return high + 1;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (cwl - middle * pitch <= 1e-6) high = middle;
        else low = middle + 1;
    }
    return low;
}

function stripeBounds(W, cells) {
    const box = { x0: Infinity, x1: -1, y0: Infinity, y1: -1 };
    for (const idx of cells) {
        const x = idx % W, y = (idx / W) | 0;
        box.x0 = Math.min(box.x0, x);
        box.x1 = Math.max(box.x1, x);
        box.y0 = Math.min(box.y0, y);
        box.y1 = Math.max(box.y1, y);
    }
    return box;
}

function needsExteriorDoor(rule) {
    return rule.kind === "connect" && rule.required && rule.externalTargets?.length
        && !(rule.any && rule.targets.some(t => t !== rule.subject));
}

// A common window can constrain stripe cuts only when the possible exterior
// contacts occupy one contiguous wall with the parent on the same side.
function stripeFrontage(state, childIdxs, mask, extAdj) {
    const widths = new Map(), names = new Set(), doors = [];
    for (const r of childIdxs) {
        for (const rule of state.rooms[r].rules) {
            if (!needsExteriorDoor(rule)) continue;
            doors.push(rule);
            widths.set(r, Math.max(widths.get(r) || 0, rule.cwl || 0));
            for (const name of rule.externalTargets) names.add(name);
        }
    }
    if (!widths.size) return null;
    const parent = state.rooms[childIdxs[0]].parent;
    if (childIdxs.some(r => state.rooms[r].parent !== parent)) return null;
    // A named sibling of the parent has an authoritative logical footprint.
    // Only unregistered exterior names use the caller's explicit cells.
    const registered = new Set();
    if (parent >= 0) {
        for (const room of state.rooms) {
            if (room.parent === state.rooms[parent].parent && names.has(room.id)) registered.add(room.id);
        }
    }
    const boundRegions = registered.size ? externalAdjacencyForParent(state, parent) : undefined;
    const byName = new Map();
    const neighbors = [0, 0, 0, 0];
    for (const name of names) {
        const region = suppliedRegion(registered.has(name) ? boundRegions : extAdj, name);
        if (!region?.size) continue;
        const cells = new Set();
        for (const i of region) {
            if (mask.has(i)) return null;
            const count = neighborsOf(i, state.W, state.H, neighbors);
            for (let k = 0; k < count; k++) {
                if (!mask.has(neighbors[k])) continue;
                cells.add(i);
                break;
            }
        }
        if (cells.size) byName.set(name, { cells });
    }
    // Measure each disjoint alternative once on its contact bounds. A child
    // cannot make a straight door wider than the full parent mask can.
    const wideEnough = (target, width) => {
        if (width - Math.min(state.cellW, state.cellH) <= 1e-6) return true;
        if (target.width === undefined) {
            const axes = { vRun: 0, hRun: 0 };
            longestAxisRun(state, (i, j) => (mask.has(i) && target.cells.has(j))
                || (mask.has(j) && target.cells.has(i)), axes, stripeBounds(state.W, target.cells));
            target.width = Math.max(axes.vRun * state.cellH, axes.hRun * state.cellW);
        }
        return width - target.width <= 1e-6;
    };
    const eligible = new Set();
    for (const door of doors) {
        let choices = door.externalTargets.map(name => byName.get(name)).filter(Boolean);
        if (!door.any && choices.length !== door.externalTargets.length) return null;
        if (door.any && door.externalTargets.length > 1) {
            choices = choices.filter(target => wideEnough(target, door.cwl || 0));
        }
        if (!choices.length) return null;
        for (const target of choices) eligible.add(target);
    }
    const exterior = new Set();
    for (const target of eligible) for (const i of target.cells) exterior.add(i);
    const axes = { vRun: 0, hRun: 0, vLo: 0, vHi: 0, hLo: 0, hHi: 0 };
    let edges = 0, forward = 0;
    const longest = longestAxisRun(state, (i, j) => {
        if (mask.has(i) && exterior.has(j)) { edges++; forward++; return true; }
        if (mask.has(j) && exterior.has(i)) { edges++; return true; }
        return false;
    }, axes);
    if (!edges || edges !== longest || (forward && forward !== edges)) return null;
    const pitch = axes.vRun ? state.cellH : state.cellW;
    const minLines = new Map();
    for (const [r, width] of widths) minLines.set(r, cwlCells(state, width, pitch));
    return axes.vRun
        ? { minLines, axis: "y", lo: axes.vLo, hi: axes.vHi }
        : { minLines, axis: "x", lo: axes.hLo, hi: axes.hHi };
}

function bandLineCounts(lineCells, quotas, minLinesPer, doorLo, doorHi) {
    const roomCount = quotas.length;
    const lineCount = lineCells.length;
    // latest[i] leaves room for the entire suffix, including non-door bands
    // between doors. Each positive door needs d lines of the window itself.
    const latest = new Array(roomCount + 1);
    latest[roomCount] = lineCount;
    for (let room = roomCount - 1; room >= 0; room--) {
        const door = minLinesPer[room];
        latest[room] = latest[room + 1] - Math.max(1, door);
        if (door > 0) {
            if (doorHi + 1 - doorLo < door || latest[room + 1] < doorLo + door) return null;
            latest[room] = Math.min(latest[room], doorHi + 1 - door);
        }
    }
    if (latest[0] < 0) return null;
    const prefixes = [{ cells: 0, line: 0 }];
    let totalCells = 0;
    for (let line = 0; line < lineCount; line++) {
        totalCells += lineCells[line];
        // Zero-cell lines have the same weight. The earliest cut wins a tie.
        if (totalCells !== prefixes[prefixes.length - 1].cells) prefixes.push({ cells: totalCells, line: line + 1 });
    }
    const quotaSum = quotas.reduce((sum, quota) => sum + quota, 0) || 1;
    let target = 0, ideal = 0, start = 0;
    const counts = [];
    for (let room = 0; room < roomCount; room++) {
        let end = lineCount;
        if (room + 1 < roomCount) {
            target += quotas[room] / quotaSum * totalCells;
            while (ideal + 1 < prefixes.length && Math.abs(prefixes[ideal + 1].cells - target)
                < Math.abs(prefixes[ideal].cells - target)) ideal++;
            const door = minLinesPer[room];
            const low = Math.max(start + Math.max(1, door), door > 0 ? doorLo + door : 0);
            end = Math.min(Math.max(prefixes[ideal].line, low), latest[room + 1]);
        }
        counts.push(end - start);
        start = end;
    }
    return counts;
}

function permutations(values) {
    if (values.length <= 1) {
        return [values.slice()];
    }
    const result = [];
    for (let i = 0; i < values.length; i++) {
        const remaining = values.slice(0, i).concat(values.slice(i + 1));
        for (const suffix of permutations(remaining)) {
            result.push([values[i], ...suffix]);
        }
    }
    return result;
}

function visitRegion(state, start, seen, mask) {
    const { W, H, cells } = state;
    const owner = cells[start];
    seen[start] = 1;
    const stack = [start];
    const neighbors = [0, 0, 0, 0];
    while (stack.length) {
        const current = stack.pop();
        const count = neighborsOf(current, W, H, neighbors);
        for (let i = 0; i < count; i++) {
            const next = neighbors[i];
            if (cells[next] !== owner || seen[next] || (mask && !mask.has(next))) {
                continue;
            }
            seen[next] = 1;
            stack.push(next);
        }
    }
}

function regionConnected(state, roomIdx) {
    const start = state.cells.indexOf(roomIdx);
    if (start < 0) return false;
    const seen = new Uint8Array(state.cells.length);
    visitRegion(state, start, seen);
    return state.cells.every((owner, idx) => owner !== roomIdx || seen[idx]);
}

// Scan the original boundary once and visit each child's component once.
function validChildPartition(state, childIdxs, mask, sourceCells) {
    const { cells } = state;
    const remaining = new Set(childIdxs);
    const seen = new Uint8Array(cells.length);
    for (let i = 0; i < cells.length; i++) {
        if (!mask.has(i)) {
            if (cells[i] !== sourceCells[i]) return false;
        } else if (!seen[i]) {
            if (!remaining.delete(cells[i])) return false;
            visitRegion(state, i, seen, mask);
        }
    }
    return remaining.size === 0;
}

function stripeCandidateOrders(childIdxs, rooms) {
    if (childIdxs.length <= 4) {
        return permutations(childIdxs).slice(0, MAX_STRIPE_CANDIDATES);
    }
    const descending = childIdxs.slice().sort((a, b) => rooms[b].quota - rooms[a].quota || a - b);
    return [descending, descending.slice().reverse()];
}

function siblingBalance(sizes, childIdxs) {
    const childSizes = childIdxs.map(roomIdx => Math.max(sizes[roomIdx], 0.5));
    return Math.max(...childSizes) / Math.min(...childSizes) - 1;
}

function scoreInsideCandidate(state, childIdxs, extAdj, mask, sourceCells) {
    if (!validChildPartition(state, childIdxs, mask, sourceCells)) return null;
    const stats = collectStats(state);
    const rules = requiredRules(childIdxs.map(idx => state.rooms[idx]));
    const ruleUnsat = rules.filter(rule => !ruleSatisfied(rule, stats, extAdj)).length;
    const shapeUnsat = requiredShapeViolations(state, childIdxs).length;
    const ragged = childIdxs.filter(roomIdx => state.rooms[roomIdx].rect && !isRectangle(state, roomIdx)).length;
    return {
        shapeUnsat,
        unsat: ruleUnsat + shapeUnsat,
        ragged,
        cost: softCost(state, childIdxs, extAdj),
        balance: siblingBalance(stats.sizes, childIdxs),
        cells: state.cells.slice(),
    };
}

function stripeCandidates(state, childIdxs, mask, extAdj) {
    const { W, cells, rooms } = state;
    if (childIdxs.length < 2 || mask.size === 0) {
        return null;
    }

    const frontage = stripeFrontage(state, childIdxs, mask, extAdj);
    let doorLines = 0;
    if (frontage) {
        for (const minimum of frontage.minLines.values()) doorLines += minimum;
        if (doorLines > frontage.hi - frontage.lo + 1) return null;
    }
    const extent = stripeBounds(W, mask);
    const rowCells = new Array(extent.y1 - extent.y0 + 1).fill(0);
    const columnCells = new Array(extent.x1 - extent.x0 + 1).fill(0);
    for (const idx of mask) {
        rowCells[((idx / W) | 0) - extent.y0]++;
        columnCells[(idx % W) - extent.x0]++;
    }

    const axes = ["y", "x"].filter(axis => {
        const lines = axis === "y" ? rowCells : columnCells;
        if (lines.reduce((occupied, cells) => occupied + Number(cells > 0), 0) < childIdxs.length) return false;
        if (!frontage) return true;
        // Perpendicular stripes can reach the same straight wall in one band.
        if (axis !== frontage.axis) return frontage.minLines.size === 1;
        return doorLines + childIdxs.length - frontage.minLines.size <= lines.length;
    });
    if (!axes.length) return null;
    const orders = stripeCandidateOrders(childIdxs, rooms)
        .slice(0, Math.floor(MAX_STRIPE_CANDIDATES / axes.length));

    const saved = cells.slice();
    let best = null;
    for (const axis of axes) {
        const lineCells = axis === "y" ? rowCells : columnCells;
        const base = axis === "y" ? extent.y0 : extent.x0;
        const constrained = frontage?.axis === axis;
        const doorLo = constrained ? frontage.lo - base : 0;
        const doorHi = constrained ? frontage.hi - base : lineCells.length - 1;
        for (const order of orders) {
            const minLines = order.map(r => constrained ? frontage.minLines.get(r) || 0 : 0);
            const counts = bandLineCounts(lineCells, order.map(roomIdx => rooms[roomIdx].quota), minLines, doorLo, doorHi);
            if (!counts) {
                continue;
            }

            cells.set(saved);
            const lineOwners = new Array(lineCells.length);
            let line = 0;
            for (let room = 0; room < order.length; room++) {
                const lineEnd = line + counts[room];
                lineOwners.fill(order[room], line, lineEnd);
                line = lineEnd;
            }
            for (const idx of mask) {
                const position = axis === "y" ? ((idx / W) | 0) - extent.y0 : (idx % W) - extent.x0;
                cells[idx] = lineOwners[position];
            }
            const connected = validChildPartition(state, childIdxs, mask, saved);
            const legal = connected && [...mask].every(idx => cellLegalForRoom(state, idx, rooms[cells[idx]]));
            if (!legal) {
                continue;
            }

            repair(state, extAdj, mask, childIdxs);
            rectify(state, childIdxs, extAdj, mask);
            const candidate = scoreInsideCandidate(state, childIdxs, extAdj, mask, saved);
            if (candidate && (!best || compareCandidates(candidate, best) < 0)) {
                best = candidate;
            }
        }
    }
    cells.set(saved);
    return best;
}

function solveInside(live, parentIdx, warnings, seed, warn, limits = undefined) {
    const parent = live.rooms[parentIdx];
    const inner = parent.inside;
    if (!inner.modules.length) return null;

    const mask = new Set();
    for (let i = 0; i < live.cells.length; i++) {
        if (live.cells[i] === parentIdx) mask.add(i);
    }
    const scope = roomPath(live.rooms, parentIdx);
    if (inner.modules.length > mask.size) {
        return `grid: inside '${scope}' has ${mask.size} cells for ${inner.modules.length} children`;
    }

    // -1 remains free; every registered nonnegative owner must fit the board.
    const base = live.rooms.length;
    const childModules = inner.modules;
    if (childModules.length > 0x80000000 - base) {
        return `grid: inside '${scope}' exceeds the registered owner capacity of 2147483648 rooms`;
    }

    const children = compileRooms(childModules, inner.config, warnings, {
        inside: true, scope, scopeId: parentIdx, warn, parent, limits,
    });
    const shares = childAreaShares(children);
    for (const child of children) {
        child.quota = Math.max(1, Math.round(shares[child.index] * mask.size));
        child.index += base;
        child.parent = parentIdx;
        for (const rule of child.rules) {
            rule.subject += base;
            if (rule.targets) rule.targets = rule.targets.map(t => t + base);
        }
    }
    const childIdxs = children.map(child => child.index);
    const state = { ...live, rooms: live.rooms.concat(children), cells: live.cells.slice() };
    state.rooms[parentIdx] = { ...parent, childIdxs };
    const failure = `grid: inside '${scope}' could not form a complete connected partition for ${children.length} children`;
    if (children.length === 1) {
        // The whole footprint is the only partition. Its rules and rectangle
        // are checked by the same delivered verdicts as every other child.
        for (const idx of mask) state.cells[idx] = childIdxs[0];
    } else {
        const extAdj = externalAdjacencyForParent(state, parentIdx);
        const winner = chooseInsidePartition(state, childIdxs, mask, extAdj, seed, parentIdx, live.cells);
        if (!winner) return failure;
        state.cells = winner.cells;
    }
    if (!validChildPartition(state, childIdxs, mask, live.cells)) return failure;

    live.rooms = state.rooms;
    live.cells = state.cells;
    return null;
}

function chooseInsidePartition(state, childIdxs, mask, extAdj, seed, parentIdx, sourceCells) {
    const stripe = stripeCandidates(state, childIdxs, mask, extAdj);
    let best = null;
    let satisfiedAttempts = 0;

    for (let attempt = 0; attempt < 2 * MAX_ATTEMPTS; attempt++) {
        // Keep the usual candidates first. If none partitions the mask,
        // leave unrouteable tethers to growth, repair and the final verdict.
        if (attempt === MAX_ATTEMPTS && (best || stripe)) break;
        const relaxed = attempt >= MAX_ATTEMPTS;
        const rng = mulberry32((Math.imul(seed, 7349) + Math.imul(parentIdx, 131) + attempt) >>> 0);
        for (const i of mask) state.cells[i] = -1;

        const seeds = placeInsideSeeds(state, childIdxs, mask, extAdj, rng);
        if (!seeds) continue;
        for (const [ri, idx] of Object.entries(seeds)) state.cells[idx] = +ri;
        if (!tetherRooms(state, childIdxs, mask, extAdj, relaxed)) continue;
        if (!growRegions(state, childIdxs, seeds, mask, rng, extAdj)) continue;
        repair(state, extAdj, mask, childIdxs);
        rectify(state, childIdxs, extAdj, mask);

        const candidate = scoreInsideCandidate(state, childIdxs, extAdj, mask, sourceCells);
        if (candidate && (!best || compareCandidates(candidate, best) < 0)) best = candidate;
        if (best?.unsat === 0 && ++satisfiedAttempts > SATISFIED_LOOKAHEAD) break;
    }

    const siblingFlip = (a, b) => state.rooms[a].parent === parentIdx && state.rooms[b].parent === parentIdx;
    let winner = null;
    for (const finalist of [best, stripe]) {
        if (!finalist) continue;
        state.cells.set(finalist.cells);
        // Each finalist receives both previous boundary-pass budgets before
        // scoring. A converged candidate exits at the first unchanged pass.
        optimizeBoundary(state, childIdxs, extAdj, siblingFlip, 2 * MAX_OPT_PASSES);
        const scored = scoreInsideCandidate(state, childIdxs, extAdj, mask, sourceCells) ?? finalist;
        const hard = winner ? compareHardCounts(scored, winner) : -1;
        if (hard < 0 || (hard === 0 && scored.balance <= winner.balance + 1e-9
            && compareCandidates(scored, winner) < 0)) {
            winner = scored;
        }
    }
    return winner;
}

// Prefer seeds within reach of mandatory exterior doors. A seed only starts
// the region: later growth can span separate doors or use a local alternative.
function placeInsideSeeds(state, childIdxs, mask, extAdj, rng) {
    const seeds = {};
    const taken = new Set();

    const order = childIdxs.slice().sort((a, b) =>
        constraintHardness(state.rooms[b]) - constraintHardness(state.rooms[a]));

    for (const r of order) {
        const room = state.rooms[r];
        const extReq = room.rules.filter(needsExteriorDoor);

        // within a few cells of the external target: growth pulls the gap shut
        let cands = [...mask].filter(i => !taken.has(i));
        if (extReq.length) {
            const reach = 3;
            const preferred = cands.filter(idx => extReq.every(c => c.externalTargets.some(name => {
                const set = suppliedRegion(extAdj, name);
                if (!set) {
                    return false;
                }
                for (const cellIdx of set) {
                    if (manhattan(idx, cellIdx, state.W) <= reach) {
                        return true;
                    }
                }
                return false;
            })));
            if (preferred.length) cands = preferred;
        }
        if (!cands.length) {
            return null;
        }

        // spread children apart (precomputed key: comparator must be consistent)
        const keyed = cands.map(idx => ({
            idx,
            k: Math.min(...Object.values(seeds).map(s => manhattan(idx, s, state.W)), 99) + rng() * 0.5,
        })).sort((a, b) => b.k - a.k);
        seeds[r] = keyed[0].idx;
        taken.add(keyed[0].idx);
    }
    return seeds;
}

// =============================================================================
// ASCII rendering
// =============================================================================

const LETTER_POOL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function assignLetters(rooms, activeIdxs) {
    const used = new Set();
    const letters = {};
    if (activeIdxs.length > LETTER_POOL.length) {
        const width = (activeIdxs.length - 1).toString(36).length;
        for (let i = 0; i < activeIdxs.length; i++) {
            letters[activeIdxs[i]] = i.toString(36).toUpperCase().padStart(width, "0");
        }
        return letters;
    }
    for (const r of activeIdxs) {
        const id = rooms[r].id;
        let ch = null;
        const prefs = [...id.replace(/[^a-z0-9]/gi, "")].map((c, i) => i === 0 ? c.toUpperCase() : c);
        for (const p of [...prefs, ...LETTER_POOL]) {
            if (!used.has(p)) {
                ch = p;
                break;
            }
        }
        used.add(ch);
        letters[r] = ch;
    }
    return letters;
}

function describeRule(c, rooms, geometry) {
    const name = i => rooms[i] ? roomPath(rooms, i) : "?";
    switch (c.kind) {
        case "at":
            return `${name(c.subject)} at ${c.dirs.join(" ")}`;
        case "not_at":
            return `${name(c.subject)} not at ${c.dirs.join(" ")}`;
        case "enclosed":
            return `${name(c.subject)} enclosed`;
        default: {
            const external = (c.externalTargets || []).map(target => {
                const id = geometry?.externalId(c.subject, target);
                return id === undefined ? target : name(id);
            });
            const t = [...(c.targets || []).map(name), ...external].join(", ");
            const width = c.kind === "connect" ? ` cwl=${c.origCwl ?? c.cwl ?? 0}` : "";
            return `${name(c.subject)} ${c.kind}${c.any ? " any" : ""} [${t}]${width}`;
        }
    }
}

function renderAscii(state, activeIdxs, stats, verdicts) {
    const { W, H, cells, cellW, cellH, rooms } = state;
    const letters = assignLetters(rooms, activeIdxs);
    const tokenWidth = activeIdxs.length > LETTER_POOL.length ? (activeIdxs.length - 1).toString(36).length : 1;
    const empty = ".".repeat(tokenWidth);

    const lines = [];
    lines.push(`Grid ${W}x${H}, cell ${cellW.toFixed(1)} x ${cellH.toFixed(1)} cm   (N = up)`);
    lines.push("");
    lines.push("  " + "-".repeat(W * tokenWidth + 2));
    for (let y = 0; y < H; y++) {
        let row = "";
        for (let x = 0; x < W; x++) {
            const r = cells[y * W + x];
            row += r < 0 ? empty : letters[r];
        }
        lines.push("  |" + row + "|");
    }
    lines.push("  " + "-".repeat(W * tokenWidth + 2));
    lines.push("");

    lines.push("Legend (cells / quota):");
    for (const r of activeIdxs) {
        const room = rooms[r];
        const parentNote = room.parent >= 0 ? `  (inside ${rooms[room.parent].id})` : "";
        lines.push(`  ${letters[r]} ${room.id.padEnd(12)} ${String(stats.sizes[r]).padStart(4)} / ${String(room.quota).padStart(4)}${parentNote}`);
    }
    lines.push("");

    const { ruleRows, shapeRows, failedRules, failedShapes } = verdicts;
    lines.push(`Required rules: ${ruleRows.length - failedRules}/${ruleRows.length} satisfied`);
    for (const row of ruleRows) lines.push(`  ${row.ok ? "OK " : "XX "} ${row.text}`);
    if (shapeRows.length) {
        lines.push("");
        lines.push(`Required shapes: ${shapeRows.length - failedShapes}/${shapeRows.length} satisfied`);
        for (const row of shapeRows) lines.push(`  ${row.ok ? "OK " : "XX "} ${row.text}`);
    }

    return lines.join("\n");
}

function compareHardCounts(a, b) {
    return ((a.shapeUnsat ?? 0) - (b.shapeUnsat ?? 0)) || (a.unsat - b.unsat);
}

// Coarse ties use the attempt number. Exact inside ties keep the incumbent.
function compareCandidates(a, b) {
    return compareHardCounts(a, b)
        || (a.ragged - b.ragged)
        || (a.cost - b.cost)
        || ((a.attempt ?? 0) - (b.attempt ?? 0));
}

function addCandidate(list, cand) {
    list.push(cand);
    list.sort(compareCandidates);
    list.length = Math.min(list.length, COARSE_SHORTLIST);
}

// Test hook: internal helpers for unit tests and probes.
const _internals = {
    compareCandidates,
    addCandidate,
    COARSE_SHORTLIST,
    cwlCells,
    growthConnectionDemand,
    requiredRules,
    projectedSeedRules,
    requiredShapeViolations,
    compileRooms,
    makeWarningSink,
    warnIgnoredConfig,
    makeState,
    placeSeeds,
    paintSpine,
    tetherRooms,
    collectStats,
    softCost,
    tryTransfer,
    roomExtent,
    isRectangle,
    claimCell,
    peelStrip,
    rectifyRoom,
    rectify,
    trySlide,
    optimizeBoundary,
    unsatisfiedRequired,
    externalAdjacencyForParent,
    straightSharedRun,
    straightFrontageRun,
    frontageShortfall,
    unionCells,
    connectSatisfiedFromRegion,
    longestAxisRun,
    bandLineCounts,
    regionConnected,
    stripeCandidates,
    solveInside,
    repair,
    validChildPartition,
    hasRequiredShape,
    finalPolishQuality,
    compareFinalPolishQuality,
    polishWinningLayout,
    finalPolishGroups,
    finalPolishSlideCandidates,
    bestFinalPolishCandidate,
    bestCompoundFinalPolishCandidate,
    deliveredRequiredViolationCount,
    deliveredRequirements,
    isRectangleInStats,
};

// =============================================================================
// Main entry
// =============================================================================

// A child with a genuine local alternative needs no exterior reservation.
// Local names shadow outer names exactly as they do during child compilation.
function childExteriorTargets(rule, any, child, locals, parent, outer) {
    const declared = rule.target;
    const names = Array.isArray(declared) ? declared : [declared];
    const exterior = new Set();
    for (const name of names) {
        const local = locals.get(name);
        if (local !== undefined) {
            if (any && local !== child) return [];
        } else {
            const target = outer.get(name);
            if (target !== undefined && target !== parent) exterior.add(target);
        }
    }
    return [...exterior];
}

// Only freshly collected target lists pass here. Singletons use their index
// directly; a choice key is independent of operand order and repetitions.
function frontageFamilyKey(targets) {
    return targets.length === 1 ? targets[0] : targets.sort((a, b) => a - b).join(",");
}

function prepareParentFrontage(rooms) {
    const outer = new Map(rooms.map(room => [room.id, room.index]));
    const byParent = new Map();
    for (const parent of rooms) {
        if (!parent.inside?.modules.length) continue;
        const kids = parent.inside.modules;
        const locals = new Map(kids.map((child, i) => [child.id, i]));
        const families = new Map();
        const exactNeeds = new Map();
        for (const [i, child] of kids.entries()) {
            const peaks = new Map();
            const reserve = (targets, width) => {
                const key = frontageFamilyKey(targets);
                let guide = families.get(key);
                if (!guide) {
                    guide = { targets: new Set(targets), cwl: Infinity, widest: 0, need: 0 };
                    families.set(key, guide);
                }
                peaks.set(guide, Math.max(peaks.get(guide) ?? 0, width));
            };
            for (const rule of child.rules ?? []) {
                if (rule.type !== "connect" || !rule.required || !rule.crossBoundary || rule.subjectAny) continue;
                const any = rule.any;
                const targets = childExteriorTargets(rule, any, i, locals, parent.index, outer);
                if (!targets.length) continue;
                const width = rule.cwl ?? parent.inside.config.cwl ?? 0;
                if (!(width > 0)) continue;
                if (any && targets.length > 1) reserve(targets, width);
                else for (const target of targets) reserve([target], width);
            }
            for (const [guide, width] of peaks) {
                addFrontageDemand(guide, width, exactNeeds);
                guide.cwl = Math.min(guide.cwl, width);
                guide.widest = Math.max(guide.widest, width);
            }
        }
        if (!families.size) continue;
        parent.frontageGuides = [...families.values()];
        for (const guide of parent.frontageGuides) {
            const exact = exactNeeds.get(guide);
            if (exact !== undefined) {
                guide.needUnits = "0x" + exact.toString(16);
                if (Number.isFinite(guide.need)) {
                    const error = Math.abs(guide.need - frontageBinaryValue(exact, 1074));
                    if (error > 0) guide.needError = error;
                }
            }
        }
        parent.extKidTopShare = childAreaShares(kids).reduce((largest, share) => Math.max(largest, share), 0);
        byParent.set(parent.index, families);
    }
    if (!byParent.size) return;
    for (const room of rooms) {
        const families = byParent.get(room.index);
        for (const rule of room.rules) {
            if (rule.kind !== "connect" || !rule.required) continue;
            const choices = rule.any && families ? rule.targets.filter(t => t !== room.index) : [];
            const family = choices.length > 1 ? families.get(frontageFamilyKey(choices)) : undefined;
            for (const t of rule.targets) {
                if (t === room.index) continue;
                const outgoing = families?.get(t), incoming = byParent.get(t)?.get(room.index);
                // The pair is symmetric. Each compulsory child door must fit
                // on some single run; different children may use other runs.
                const width = Math.max(outgoing?.widest ?? 0, incoming?.widest ?? 0);
                if (width > rule.cwl) {
                    rule.origCwl = rule.cwl;
                    if (rule.targets.length === 1 && !rule.externalTargets.length) rule.cwl = width;
                    else (rule.targetCwls ??= new Map()).set(t, width);
                }
                // Retain the normalized shared-length gradient for this pair
                // or an exactly matched exterior choice. The summed width
                // only affects price; native and construction checks use their
                // own widths even when a family distributes across opponents.
                let guide = outgoing;
                if (greaterFrontageDemand(incoming, guide)) guide = incoming;
                if (greaterFrontageDemand(family, guide)) guide = family;
                const requested = Math.max(rule.cwl, width);
                if (guide && (guide.needUnits === undefined ? guide.need > requested : Number.isFinite(requested)
                    && BigInt(guide.needUnits) > limitUnits(requested))) (rule.frontageByTarget ??= new Map()).set(t, guide);
            }
        }
    }
}

function optimizeGridOnce(parsed, opts, limits, seed, observe) {
    const config = parsed.config;
    const warnings = [];
    const warn = makeWarningSink(warnings);

    warnIgnoredConfig(parsed, warn);

    // opts.lookahead widens the satisfied-attempt window. Since scoring an
    // attempt no longer includes the coarse rebalance, the default already
    // covers essentially the whole pool — --thorough is now a no-op on the
    // usual DSLs and kept only as an escape hatch for larger pools.
    const lookahead = opts.lookahead ?? CHEAP_LOOKAHEAD;

    const rooms = compileRooms(parsed.modules, config, warnings, { warn, limits });
    if (rooms.length > MAX_COARSE_CELLS) {
        return { error: `grid: ${rooms.length} root rooms exceed the coarse capacity of ${MAX_COARSE_CELLS} cells`, warnings, seed };
    }

    prepareParentFrontage(rooms);

    const outerIdxs = rooms.map((_, i) => i);

    // hubs: rooms many required connects point at (the hallway network)
    const indeg = new Array(rooms.length).fill(0);
    for (const room of rooms) {
        for (const c of room.rules) {
            if (c.kind === "connect" && c.required) {
                for (const t of c.targets) {
                    if (t !== c.subject) indeg[t]++;
                }
            }
        }
    }
    const hubIdxs = outerIdxs.filter(i => indeg[i] >= HUB_INDEGREE_MIN);
    const hubSet = new Set(hubIdxs);
    const nonHubIdxs = outerIdxs.filter(i => !hubSet.has(i));
    let satisfiedAttempts = 0;

    // An unqualified hub defaults to free-form circulation.
    for (const index of hubIdxs) {
        const room = rooms[index];
        if (room.shape === undefined && !room.shapeRequired) room.rect = false;
    }
    let best = null;

    const pool = [];

    // three attempt phases:
    //   spine   — hubs pre-painted as a corridor band (only when hubs exist);
    //             the normal path since random hub growth rarely survives
    //   staged  — original hub-first staged solve, entered only when no spine
    //             attempt fully satisfied the required rules
    //   relaxed — staged + best-effort tether, entered only when nothing
    //             survived at all (failed corridors left to growth/repair)
    const spinePhase = hubIdxs.length ? MAX_ATTEMPTS : 0;
    for (let attempt = 0; attempt < spinePhase + MAX_ATTEMPTS * 2; attempt++) {
        if (attempt === spinePhase && best && best.unsat === 0) {
            break;
        }
        if (attempt === spinePhase + MAX_ATTEMPTS && best) {
            break;
        }
        const mode = attempt < spinePhase ? "spine"
            : attempt < spinePhase + MAX_ATTEMPTS ? "staged" : "relaxed";
        const rng = mulberry32((Math.imul(seed, 9301) + Math.imul(attempt, 49297)) >>> 0);

        // canvas is ignored: grid dims (and so the plan's aspect) are sampled
        // per attempt, quotas and square cell size come from real areas alone
        const [W, H] = GRID_DIMS[Math.floor(rng() * GRID_DIMS.length)];
        const stateRooms = rooms.map(r => ({ ...r, rules: r.rules }));
        const cellEdge = computeQuotas(stateRooms, W * H);
        if (cellEdge === null) continue;
        const state = makeState(W, H, cellEdge, cellEdge, stateRooms);
        for (const i of hubIdxs) {
            state.rooms[i].isHub = true;
        }
        state._dbg = observe && !!opts.debug;
        const fullMask = new Set(Array.from({ length: W * H }, (_, i) => i));

        if (mode === "spine") {
            state.anchors = [];
            state.anchorCells = new Set();
            state.spine = paintSpine(state, hubIdxs, rng);
            if (!state.spine) {
                if (observe && opts.debug) console.error(`attempt ${attempt}: spine paint failed`);
                continue;
            }
            assignSides(state, nonHubIdxs);
        } else {
            state.anchors = computeAnchors(state.rooms, hubSet, W, H);
            state.anchorCells = new Set(state.anchors.map(a => a.cell));

            // stage A: hub spine seeded and grown to quota first
            if (hubIdxs.length) {
                const hubSeeds = placeSeeds(hubIdxs, state, rng, mode === "relaxed");
                if (!hubSeeds) {
                    if (observe && opts.debug) console.error(`attempt ${attempt}: hub seeding failed`);
                    continue;
                }
                if (!growRegions(state, hubIdxs, hubSeeds, fullMask, rng, undefined, true)) {
                    if (observe && opts.debug) console.error(`attempt ${attempt}: hub growth failed`);
                    continue;
                }
            }
        }

        // stage B: dependents seed near the spine, tether corridors, then grow
        const seeds = placeSeeds(nonHubIdxs, state, rng, mode === "relaxed");
        if (!seeds) {
            if (observe && opts.debug) console.error(`attempt ${attempt}: dependent seeding failed`);
            continue;
        }
        for (const [r, idx] of Object.entries(seeds)) {
            state.cells[idx] = +r;
        }

        // 3x3 growth pockets around sizable seeds; corridors route around them
        state.seedPockets = new Map();
        for (const [r, idx] of Object.entries(seeds)) {
            if (state.rooms[+r].quota < 8) {
                continue;
            }
            const sx = idx % W;
            const sy = (idx / W) | 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const x = sx + dx;
                    const y = sy + dy;
                    if (x < 0 || y < 0 || x >= W || y >= H) {
                        continue;
                    }
                    const p = y * W + x;
                    if (!state.seedPockets.has(p)) {
                        state.seedPockets.set(p, +r);
                    }
                }
            }
        }
        const tetherOk = tetherRooms(state, nonHubIdxs, fullMask, undefined, mode === "relaxed");
        state.seedPockets = null;
        if (!tetherOk) {
            if (observe && opts.debug) console.error(`attempt ${attempt}: tethering failed`);
            continue;
        }
        const trace = observe && opts.debugDump === attempt;
        if (trace) dumpCoarse(state, `attempt ${attempt} after tether:`);
        if (!growRegions(state, nonHubIdxs, seeds, fullMask, rng, undefined, false, outerIdxs)) {
            if (observe && opts.debug) console.error(`attempt ${attempt}: dependent growth failed`);
            continue;
        }
        if (trace) dumpCoarse(state, `attempt ${attempt} after growth:`);
        if (observe) opts.stageHook?.("growth", attempt, state, outerIdxs);
        repair(state);
        if (trace) dumpCoarse(state, `attempt ${attempt} after repair:`);
        if (observe) opts.stageHook?.("repair", attempt, state, outerIdxs);
        rectify(state, outerIdxs);
        if (trace) dumpCoarse(state, `attempt ${attempt} after rectify:`);
        if (observe) opts.stageHook?.("rectify", attempt, state, outerIdxs);

        const ruleUnsat = unsatisfiedRequired(state);
        const shapeUnsat = requiredShapeViolations(state, outerIdxs);
        const cost = softCost(state, outerIdxs);

        // refinement provably never breaks an intact rectangle, so any ragged
        // rect-room in the kept attempt ships ragged — select it away while
        // the attempt pool is healthy (lexicographic, between unsat and cost)
        const ragged = outerIdxs.filter(r => state.rooms[r].rect && !isRectangle(state, r)).length;
        if (observe && opts.debug) {
            const descriptions = [
                ...ruleUnsat.map(c => describeRule(c, state.rooms)),
                ...shapeUnsat.map(r => `${state.rooms[r].id} shape rect required`),
            ];
            console.error(`attempt ${attempt}: unsat=${descriptions.length} [${descriptions.join("; ")}] ragged=${ragged} cost=${cost.toFixed(2)}`);
        }
        addCandidate(pool, {
            shapeUnsat: shapeUnsat.length,
            unsat: ruleUnsat.length + shapeUnsat.length,
            ragged,
            cost,
            state,
            attempt,
        });
        best = pool[0];
        if (best.unsat === 0 && ++satisfiedAttempts > lookahead) {
            break;
        }
    }

    if (!pool.length) {
        return {
            error: "grid: no coarse solution found within the construction attempt budget",
            warnings,
            seed,
        };
    }

    // Coarse rebalance is the expensive part of scoring an attempt, so it runs
    // only on the shortlist: wall slides rescue rooms sealed near their seed
    // (a tether corridor can box a room in at 1 cell — growth can never fix
    // that, but sliding whole walls at 48 cells is cheap and safe), and they
    // reorder the shortlist, so every finalist is rescored afterwards.
    for (const cand of pool) {
        optimizeBoundary(cand.state, outerIdxs, undefined, () => true);
        if (observe && opts.debugDump === cand.attempt) dumpCoarse(cand.state, `attempt ${cand.attempt} after coarse rebalance:`);
        cand.shapeUnsat = requiredShapeViolations(cand.state, outerIdxs).length;
        cand.unsat = unsatisfiedRequired(cand.state).length + cand.shapeUnsat;
        cand.ragged = outerIdxs.filter(r => cand.state.rooms[r].rect && !isRectangle(cand.state, r)).length;
        cand.cost = softCost(cand.state, outerIdxs);
    }
    pool.sort(compareCandidates);
    best = pool[0];

    const state = best.state;

    // anchors, spine and side steering are coarse-resolution guidance; their
    // cell indices are stale after subdivide, so drop them before refinement
    state.anchors = [];
    state.anchorCells = new Set();
    state.spine = null;
    state.sideOf = null;

    // refinement: subdivide + greedy boundary optimization among outer rooms
    const outerFlip = (a, b) => state.rooms[a].parent === -1 && state.rooms[b].parent === -1;
    if (observe) opts.stageHook?.("coarse-best", best.attempt, state, outerIdxs);
    for (let level = 0; level < REFINE_LEVELS; level++) {
        subdivide(state);
        optimizeBoundary(state, outerIdxs, undefined, outerFlip);
        if (observe) opts.stageHook?.(`refine-${level}`, best.attempt, state, outerIdxs);
    }

    // inside blocks at final resolution
    let activeIdxs = outerIdxs.slice();
    const insideQueue = outerIdxs.slice();
    for (let next = 0; next < insideQueue.length; next++) {
        const r = insideQueue[next];
        if (!state.rooms[r].inside) {
            continue;
        }
        const error = solveInside(state, r, warnings, seed, warn, limits);
        if (error) return { error, warnings, seed };
        const childIdxs = state.rooms[r].childIdxs;
        if (!childIdxs) continue;
        activeIdxs = activeIdxs.filter(i => i !== r).concat(childIdxs);
        if (observe) opts.stageHook?.(`inside-${state.rooms[r].id}`, best.attempt, state, activeIdxs, r);
        insideQueue.push(...childIdxs);
    }

    polishWinningLayout(state, activeIdxs);
    if (observe) opts.stageHook?.("final-polish", best.attempt, state, activeIdxs);
    if (observe) opts.stageHook?.("final", best.attempt, state, activeIdxs);

    const stats = collectStats(state);
    const verdicts = deliveredRequirements(state, activeIdxs, stats, true);
    return {
        state,
        activeIdxs,
        ascii: renderAscii(state, activeIdxs, stats, verdicts),
        attempt: best.attempt,
        shapeUnsatisfied: verdicts.failedShapes,
        requiredTotal: verdicts.ruleRows.length + verdicts.shapeRows.length,
        unsatisfied: [...verdicts.ruleRows, ...verdicts.shapeRows].filter(row => !row.ok).map(row => row.text),
        warnings,
        seed,
    };
}

const verifiedArraySome = new WeakSet();

function isArraySome(method) {
    if (typeof method !== "function") return false;
    if (verifiedArraySome.has(method)) return true;
    // A native method can come from another realm. Match native function
    // syntax without depending on the engine's whitespace or calling user code.
    if (!/^function\s+some\s*\(\s*\)\s*\{\s*\[\s*native\s+code\s*\]\s*\}$/.test(Function.prototype.toString.call(method))) return false;
    // Typed-array `some` has the same spelling but rejects ordinary arrays.
    try {
        if (Reflect.apply(method, [], [Boolean]) !== false) return false;
    } catch { return false; }
    verifiedArraySome.add(method);
    return true;
}

function hasRequiredShape(config, modules) {
    function recursive(config, modules) {
        return modules.some(room => roomRequiresRectangle(room, config)
            || (room.inside && recursive(room.inside.config, room.inside.modules)));
    }
    function* visit(config, modules, visitChild) {
        // A programmatic list can supply its own synchronous predicate method.
        // Its callback decides when a child must be inspected.
        const some = modules.some;
        if (!isArraySome(some)) {
            return Reflect.apply(some, modules, [room => roomRequiresRectangle(room, config) ||
                (room.inside && visitChild({ room, config: room.inside.config, inside: room.inside }))]);
        }
        // Array#some captures the length at entry and skips missing indices.
        const list = Object(modules);
        const length = Math.min(Math.floor(+list.length), Number.MAX_SAFE_INTEGER);
        for (let i = 0; i < length; i++) {
            if (!(i in list)) continue;
            const room = list[i];
            if (roomRequiresRectangle(room, config)) return true;
            if (room.inside) {
                const required = yield { room, config: room.inside.config, inside: room.inside };
                if (required) return true;
            }
        }
        return false;
    }
    return walkInsideScopes(config, modules, visit, recursive);
}

function invalidRoomArea(modules) {
    function recursive(modules) {
        for (const room of modules) {
            if (room.area !== undefined && (!Number.isFinite(room.area) || room.area <= 0)) {
                return `grid: room '${room.id}' area must be finite and greater than zero`;
            }
            if (room.inside) {
                const error = recursive(room.inside.modules);
                if (error) return error;
            }
        }
        return null;
    }
    function* visit(_config, modules) {
        for (const room of modules) {
            if (room.area !== undefined && (!Number.isFinite(room.area) || room.area <= 0)) {
                return `grid: room '${room.id}' area must be finite and greater than zero`;
            }
            if (room.inside) {
                const error = yield { room, inside: room.inside };
                if (error) return error;
            }
        }
    }
    return walkInsideScopes(undefined, modules, visit, (_config, children) => recursive(children)) ?? null;
}

function optimizeGrid(parsed, opts = {}) {
    const areaError = invalidRoomArea(parsed.modules);
    if (areaError) return { error: areaError, warnings: [] };
    const limits = geometryLimitInputs();
    // Decide the observation policy once. Inactive instrumentation must not
    // invoke getters throughout ordinary retries or their hot loops.
    const observeSingleStream = opts.debug || opts.debugDump !== undefined || opts.stageHook;
    const initialSeed = opts.seed ?? parsed.config.seed ?? 42;
    if (observeSingleStream) {
        return optimizeGridOnce(parsed, opts, limits, initialSeed, true);
    }
    const retryLimit = parsed.modules.length > MAX_COARSE_CELLS ? 0 : hasRequiredShape(parsed.config, parsed.modules)
        ? REQUIRED_SHAPE_SEED_RETRIES
        : REQUIRED_SEED_RETRIES;
    let best = null;
    for (let offset = 0; offset <= retryLimit; offset++) {
        // Retry offsets belong to the generator's uint32 domain. Preserve the
        // authored seed spelling when its numeric sum still names that stream.
        const stream = ((initialSeed >>> 0) + offset) >>> 0;
        const ordinarySeed = initialSeed + offset;
        const seed = (ordinarySeed >>> 0) === stream ? ordinarySeed : stream;
        const result = optimizeGridOnce(parsed, opts, limits, seed, false);
        if (result.error) {
            if (!best) {
                best = result;
            }
            continue;
        }
        const score = softCost(result.state, result.activeIdxs, undefined, undefined, true);
        const candidate = {
            result,
            shapeUnsatisfied: result.shapeUnsatisfied,
            unsatisfied: result.unsatisfied.length,
            score,
        };
        if (!best || best.error || candidate.shapeUnsatisfied < best.shapeUnsatisfied
            || (candidate.shapeUnsatisfied === best.shapeUnsatisfied && candidate.unsatisfied < best.unsatisfied)
            || (candidate.shapeUnsatisfied === best.shapeUnsatisfied
                && candidate.unsatisfied === best.unsatisfied && candidate.score < best.score)) {
            best = candidate;
        }
        if (candidate.unsatisfied === 0) {
            return result;
        }
    }
    return best.result || best;
}

function roomPath(rooms, roomIdx) {
    const ids = [];
    let current = roomIdx;
    while (current >= 0) {
        ids.push(rooms[current].id);
        current = rooms[current].parent;
    }
    return ids.reverse().join(" / ");
}

// Keep integer endpoints until every vertically adjacent row is merged. A
// single board pass preserves each owner's first-encounter part order.
function gridParts(state, activeIdxs) {
    const { W, H, cellW, cellH, cells } = state;
    const regions = new Map(activeIdxs.map(owner => [owner,
        { parts: [], x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }]));
    let previousRuns = new Map();
    for (let y = 0; y < H; y++) {
        const currentRuns = new Map();
        let start = 0, owner = cells[y * W];
        for (let x = 1; x <= W; x++) {
            const next = x < W ? cells[y * W + x] : undefined;
            if (x < W && next === owner) continue;
            const region = regions.get(owner);
            if (region) {
                const key = `${owner}:${start}:${x}`;
                let part = previousRuns.get(key);
                if (part) part.y1 = y + 1;
                else {
                    part = { x0: start, y0: y, x1: x, y1: y + 1 };
                    region.parts.push(part);
                }
                currentRuns.set(key, part);
                region.x0 = Math.min(region.x0, start);
                region.y0 = Math.min(region.y0, y);
                region.x1 = Math.max(region.x1, x);
                region.y1 = y + 1;
            }
            owner = next;
            start = x;
        }
        previousRuns = currentRuns;
    }
    // Identical captured integer-index/pitch products give identical rounded
    // edges without allocating a dense coordinate array for a long solid bar.
    for (const region of regions.values()) {
        const parts = [];
        for (const run of region.parts) {
            const pending = [run];
            while (pending.length) {
                const part = pending.pop();
                const x = part.x0 * cellW, y = part.y0 * cellH;
                const xe = part.x1 * cellW, ye = part.y1 * cellH;
                const w = xe - x, h = ye - y;
                // Some rounded endpoint pairs cannot be expressed as one x/w
                // or y/h pair. Split only that axis at an actual grid line.
                // Each split reduces the integer span; cells bound the output.
                if (x + w !== xe && part.x1 - part.x0 > 1) {
                    const mid = Math.floor((part.x0 + part.x1) / 2);
                    pending.push({ ...part, x0: mid }, { ...part, x1: mid });
                } else if (y + h !== ye && part.y1 - part.y0 > 1) {
                    const mid = Math.floor((part.y0 + part.y1) / 2);
                    pending.push({ ...part, y0: mid }, { ...part, y1: mid });
                } else parts.push({ x, y, w, h });
            }
        }
        region.parts = parts;
        region.x0 *= cellW;
        region.y0 *= cellH;
        region.x1 *= cellW;
        region.y1 *= cellH;
    }
    return regions;
}

function gridMidpoint(lo, hi) {
    const sum = lo + hi;
    return Number.isFinite(sum) ? sum / 2 : lo / 2 + hi / 2;
}

function gridResultToLayout(result, parserWarnings = []) {
    const { state, activeIdxs } = result;
    const breakdown = {};
    const cost = softCost(state, activeIdxs, undefined, breakdown, true);
    const regions = gridParts(state, activeIdxs);
    const rooms = activeIdxs.map(roomIdx => {
        // A single public bounding box is rounded from authoritative lattice
        // extrema. Its parts retain exact reconstructible shared endpoints.
        const { parts, x0: x, y0: y, x1: xe, y1: ye } = regions.get(roomIdx);
        return {
            id: `grid-room-${roomIdx}`,
            sourceId: state.rooms[roomIdx].id,
            name: roomPath(state.rooms, roomIdx),
            x,
            y,
            w: xe - x,
            h: ye - y,
            centerX: gridMidpoint(x, xe),
            centerY: gridMidpoint(y, ye),
            parts,
        };
    });
    return {
        schemaVersion: 1,
        algo: "grid",
        geometry: "grid",
        cost,
        breakdown,
        rooms,
        canvasW: state.W * state.cellW,
        canvasH: state.H * state.cellH,
        attempt: result.attempt,
        seed: result.seed,
        unsatisfied: result.unsatisfied,
        warnings: [...new Set([...parserWarnings, ...result.warnings])],
        ruleReport: {
            availability: "unavailable",
            metric: null,
            percentBasis: null,
            scopes: [],
            reason: "Grid refinement score does not expose stable per-rule penalty terms. Unsupported grid semantics remain warnings, not satisfied rules.",
        },
    };
}

if (typeof module !== "undefined" && module.exports) {
    module.exports = { optimizeGrid, gridResultToLayout, _internals };
} else {
    Object.assign(globalThis, { optimizeGrid, gridResultToLayout, _internals });
}
})();
