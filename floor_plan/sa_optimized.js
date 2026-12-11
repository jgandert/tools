/**
 * Helper to yield control to the browser's event loop to prevent UI freezing.
 */
function yieldToMain() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

const isOperator = (c) => c === "H" || c === "V";
const isOperand = (c) => !isOperator(c);

// Plain-data escapes keep the two room IDs distinct from cuts across workers and JSON.
const NPE_ROOM_H = Object.freeze({ room: "H" });
const NPE_ROOM_V = Object.freeze({ room: "V" });

function npeOperand(id) {
    if (id === "H") return NPE_ROOM_H;
    if (id === "V") return NPE_ROOM_V;
    return id;
}

function npeRoomId(token) {
    if (token === null || typeof token !== "object") return token;
    if (token === NPE_ROOM_H || token === NPE_ROOM_V) return token.room;
    // Plain records can come from another realm or have a null prototype.
    const prototype = Object.getPrototypeOf(token);
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return token;
    const keys = Reflect.ownKeys(token);
    if (keys.length !== 1 || keys[0] !== "room") return token;
    const field = Object.getOwnPropertyDescriptor(token, "room");
    return field?.enumerable && isOperator(field.value) ? field.value : token;
}

function saBindingKey(id) {
    return typeof id === "symbol" ? id : String(id);
}

const PENALTIES = {
    // Spatial penalties (connect, close, canvas overflow) are normalized by canvasDiag²
    // so they're dimensionless ratios in [0,1] before applying the base. This makes the
    // cost function scale-invariant — same weights work whether canvas is 500cm or 5000cm.
    // `far` was already canvas-normalized (canvasDiag/(d+1)) and is left alone.
    CONNECT_BASE: 1000000,  // base multiplier for connect/close/at/cwc rules (post-normalize)
    CWL_SHORT: 1000000,     // shared-wall-length-too-short, normalized by canvasDiag
    AT_CORNER: 1000000,     // at-rule corner orientation mismatch, normalized by canvasDiag
    NOT_AT_EDGE: 100000000, // not_at edge penetration normalized by canvasDiag²
    CANVAS: 100000000,      // canvas overflow normalized by (canvasW², canvasH²) → dimensionless
    ASPECT: 10000,          // layout aspect ratio > 2.0 per unit
    AREA_MISFIT: 0.5,       // room area absolute error per cm²
    ROOM_ASPECT: 2500000,   // room aspect ratio excess, linear + quadratic
    ROOM_SIZE_LIMIT: 10000000, // relative area/side limit miss, linear + quadratic
    INVALID_SOFT: 500000,   // crossing invalid NPE states (allows transitions)
    INVALID_HARD: 10000000, // hard-invalid NPE in best tracking
    DEFAULT_SIDE_MIN: 50,   // fallback for module.sideMin (cm)
    REQUIRED_BOOST: 50,    // weight multiplier for required rules (bypasses uwm ramp)
};

const CONNECT_VIOLATION_FLOOR = 0.1;

// Required attempts are still ranked first. This only keeps advisory connections competitive while SA searches.
const SOFT_CONNECT_VIOLATION_FLOOR = 8;

const SOFT_RULE_WEIGHT_CAP = PENALTIES.REQUIRED_BOOST / 2;

// Advisory far reaches zero at its configured distance cutoff. Required far retains the inverse-distance curve.
const FAR_MAX_DISTANCE_FRACTION = 1;
const FAR_CUTOFF_FRACTION_WITH_SOFT_CONNECT = 0.5;

const MIN_ACCEPT_RATE = 0.05;
const FREEZE_T_FRACTION = 0.01;
const INITIAL_DELTA_FALLBACK = 10000;
const CWM_CAP = 100;
const REPAIR_MAX_MOVES = 300;
const LONG_RANGE_MOVE_PROBABILITY = 0.2;
const GEOMETRY_EPSILON = 1e-6;
const SA_MIN_NORMAL = 2 ** -1022;

// A natural required-rule success with adequate frontage opens this many extra
// attempts. The selection policy can then improve delivered geometry or cost.
const SATISFIED_LOOKAHEAD = 3;
const DEFAULT_REQUIRED_RETRIES = 10;

const _OPTIMIZER_MODULE_PATH = (typeof __filename !== "undefined") ? __filename : null;
const WORKER_POOL_SIZE = Math.max(1, (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4);
const WORKER_TASK_WINDOW = Math.max(WORKER_POOL_SIZE, DEFAULT_REQUIRED_RETRIES + 1);

function checkSaAbort(signal) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
}

// Raw settings are checked at every exported execution boundary, including the
// worker runner. Derived effort is checked where the actual schedule is known.
function validateSaConfig(config) {
    if (!config || typeof config !== "object") throw new TypeError("SA config must be an object");
    for (const name of ["k", "iter", "initial_t", "min_t"]) {
        const value = config[name];
        if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
            throw new RangeError(`SA ${name} must be a finite positive number`);
        }
    }
    const rate = config.cooling_rate;
    if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0 || rate >= 1)) {
        throw new RangeError("SA cooling_rate must be finite and strictly between zero and one");
    }
    for (const name of ["requiredMaxRetries", "restarts"]) {
        const value = config[name];
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0
            || (name === "requiredMaxRetries" && value === Number.MAX_SAFE_INTEGER))) {
            throw new RangeError(`SA ${name} must be a nonnegative integer with an exactly representable run count`);
        }
    }
    if (config.seed !== undefined && (!Number.isFinite(config.seed) || !Number.isInteger(config.seed))) {
        throw new RangeError("SA seed must be a finite integer");
    }
}

async function yieldSaIfDue(signal, cadence) {
    checkSaAbort(signal);
    if (performance.now() - cadence.lastYield >= 8) {
        await yieldToMain();
        cadence.lastYield = performance.now();
        checkSaAbort(signal);
    }
}

function deriveSaSeed(base, index, increment) {
    return ((base >>> 0) + Math.imul(index, increment)) >>> 0;
}

// Diagnostics and both execution paths must enumerate the same retry streams.
function requiredAttemptConfig(config, attempt, baseSeed = config.seed ?? 0xDEADBEEF) {
    return attempt === 0 ? config : {
        ...config,
        seed: deriveSaSeed(baseSeed, attempt, 0x17A4B3C1),
    };
}

// Worker body: loads this optimizer (importScripts in a browser worker, require in
// bun/node) and runs one `_runWithRestarts` attempt, posting the plain-data result.
const WORKER_SOURCE = `
self.addEventListener("messageerror", function() {
    self.postMessage({ ok: false, error: "SA worker could not decode its task" });
});
self.onmessage = function(e) {
    var d = e.data;
    try {
        var runner = (typeof _runWithRestarts !== "undefined") ? _runWithRestarts : null;
        if (!runner && typeof importScripts === "function") {
            importScripts(d.scriptUrl);
            runner = _runWithRestarts;
        }
        if (!runner && typeof require === "function") {
            runner = require(d.scriptUrl)._runWithRestarts;
        }
        Promise.resolve(runner(d.modules, d.config, null, d.phantoms)).then(function(result) {
            self.postMessage({ ok: true, result: result });
        }).catch(function(err) {
            self.postMessage({ ok: false, error: String(err && err.stack || err) });
        });
    } catch (err) {
        self.postMessage({ ok: false, error: String(err && err.stack || err) });
    }
};
`;

// Each cut combines two available subtrees. A caller that will score the
// expression can capture these same indexed values, including accessor reads.
function readNormalizedNpe(npe, copy = null) {
    if (!Array.isArray(npe)) return false;
    let depth = 0;
    let previous;
    const length = npe.length;
    for (let i = 0; i < length; i++) {
        if (!Object.hasOwn(npe, i)) return false;
        let token = npe[i];
        if (isOperator(token)) {
            if (depth < 2 || token === previous) return false;
            depth--;
        } else {
            if (token !== null && typeof token === "object") {
                const id = npeRoomId(token);
                if (id === token) return false;
                token = npeOperand(id);
            }
            depth++;
        }
        if (copy) copy.push(token);
        previous = token;
    }
    return depth === 1;
}

function isValidNPE(npe) {
    return readNormalizedNpe(npe);
}

/**
 * Move M1: Swap two adjacent operands.
 * Returns move info { type: 'M1', positions: [i, i+1] } or null if no candidate.
 */
function applyM1(npe, randomFn = Math.random) {
    let count = 0, chosen = -1;
    for (let i = 0; i < npe.length - 1; i++) {
        if (isOperand(npe[i]) && isOperand(npe[i + 1])) {
            count++;
            if (count === 1 || randomFn() * count < 1) {
                chosen = i;
            }
        }
    }
    if (chosen === -1) {
        return null;
    }
    const tmp = npe[chosen];
    npe[chosen] = npe[chosen + 1];
    npe[chosen + 1] = tmp;
    return { type: "M1", positions: [chosen, chosen + 1] };
}

/**
 * Move M2: Complement a maximal chain of operators.
 * Converts sequences like 'H V H' into 'V H V'.
 * Returns { type: 'M2', positions: [start, ..., end] } or null if no chain.
 */
function applyM2(npe, randomFn = Math.random) {
    let count = 0, chosenStart = -1, chosenEnd = -1;
    let chainStart = -1;

    for (let i = 0; i <= npe.length; i++) {
        if (i < npe.length && isOperator(npe[i])) {
            if (chainStart === -1) {
                chainStart = i;
            }
        } else if (chainStart !== -1) {
            count++;
            if (count === 1 || randomFn() * count < 1) {
                chosenStart = chainStart;
                chosenEnd = i - 1;
            }
            chainStart = -1;
        }
    }

    if (chosenStart === -1) {
        return null;
    }
    const positions = [];
    for (let idx = chosenStart; idx <= chosenEnd; idx++) {
        npe[idx] = npe[idx] === "H" ? "V" : "H";
        positions.push(idx);
    }
    return { type: "M2", positions };
}

/**
 * Move M3: Swap two adjacent operand and operator.
 * Incremental validity check: O(n) scan and O(1) extra space.
 *
 * Let diffs[i] = (operands - operators) over npe[0..i] in original sequence.
 *
 * Case A (operand at i, operator at i+1, swap → operator at i):
 *   - Balloting at position i becomes diffs[i] - 2; need > 0, i.e. diffs[i] > 2.
 *   - Skewed: if i > 0 and npe[i-1] is operator equal to npe[i+1], invalid.
 *
 * Case B (operator at i, operand at i+1, swap → operand at i):
 *   - Balloting auto-holds (original valid → new prefix increases by 2).
 *   - Skewed: if i+2 < n and npe[i+2] is operator equal to npe[i], invalid.
 *
 * Positions outside [i, i+1] are unaffected (sum of swapped pair unchanged).
 */
function m3OperandIndex(npe, index, balance, operandAtLeft) {
    const right = index + 1;
    if (operandAtLeft === isOperand(npe[right])) return -1;
    if (operandAtLeft) {
        if (balance <= 2 || npe[index - 1] === npe[right]) return -1;
        return index;
    }
    return npe[index + 2] === npe[index] ? -1 : right;
}

function applyM3(npe, randomFn = Math.random) {
    let balance = 0;
    let count = 0, chosen = -1;
    for (let i = 0; i < npe.length - 1; i++) {
        const operandAtLeft = isOperand(npe[i]);
        balance += operandAtLeft ? 1 : -1;
        if (m3OperandIndex(npe, i, balance, operandAtLeft) < 0) continue;
        count++;
        if (count === 1 || randomFn() * count < 1) {
            chosen = i;
        }
    }

    if (chosen === -1) {
        return null;
    }
    const tmp = npe[chosen];
    npe[chosen] = npe[chosen + 1];
    npe[chosen + 1] = tmp;
    return { type: "M3", positions: [chosen, chosen + 1] };
}

/**
 * Move M4: Swap two non-neighboring operands in operand order.
 * Operand-only swaps preserve both NPE balloting and skewed properties.
 */
function applyM4(npe, randomFn = Math.random) {
    const operandPositions = [];
    for (let i = 0; i < npe.length; i++) {
        if (isOperand(npe[i])) {
            operandPositions.push(i);
        }
    }

    const count = operandPositions.length;
    if (count < 3) return null;

    // Sample the lexicographically ordered pairs without allocating the whole
    // quadratic list. Row i contains count - i - 2 non-neighboring partners.
    const pairCount = (count - 1) * (count - 2) / 2;
    let rank = Math.floor(randomFn() * pairCount);
    if (!(rank >= 0 && rank < pairCount)) throw new RangeError("M4 random value must be in [0, 1)");
    let row = 0;
    let width = count - 2;
    while (rank >= width) {
        rank -= width;
        row++;
        width--;
    }
    const positions = [operandPositions[row], operandPositions[row + 2 + rank]];
    const [first, second] = positions;
    const tmp = npe[first];
    npe[first] = npe[second];
    npe[second] = tmp;
    return { type: "M4", positions };
}

function applyRandomMove(npe, randomFn = Math.random) {
    const roll = randomFn();
    if (roll < LONG_RANGE_MOVE_PROBABILITY) {
        return applyM4(npe, randomFn) ?? applyM1(npe, randomFn);
    }

    const localMove = Math.floor(((roll - LONG_RANGE_MOVE_PROBABILITY)
        / (1 - LONG_RANGE_MOVE_PROBABILITY)) * 3);
    if (localMove === 0) {
        return applyM1(npe, randomFn);
    }
    if (localMove === 1) {
        return applyM2(npe, randomFn);
    }
    return applyM3(npe, randomFn);
}

// A finite leaf axis can overflow only after summation. An array NPE has at most
// 2^31 leaves, so summing their axes in these units leaves room below overflow.
// Ordinary finite axes retain their original arithmetic and representation.
const SA_AXIS_UNIT = 2 ** 32;
function saScaledShapeAxis(shape, axis) {
    return shape[axis] === Infinity ? (axis === "w" ? shape.scaledW : shape.scaledH) ?? Infinity : shape[axis] / SA_AXIS_UNIT;
}
/** Prunes a curve to keep Pareto-optimal shapes (minimizing both axes). */
function pruneCurve(curve) {
    const pareto = [];
    let previous = null, ordered = true;
    for (let i = 0; i < curve.length; i++) {
        const point = curve[i];
        ordered = previous
            ? (previous.w < point.w || (previous.w === Infinity && point.w === Infinity && previous.scaledW < point.scaledW))
                && (previous.h > point.h || (previous.h === Infinity && point.h === Infinity && previous.scaledH > point.scaledH))
            : point.h < Infinity || (point.h === Infinity && Number.isFinite(point.scaledH));
        if (!ordered) break;
        pareto.push(point);
        previous = point;
    }
    // Merges usually already produce a strict front. Keep the independent
    // result array and point identities without another sort in that case.
    // Indexed copying also keeps a plain, independent array for subclasses
    // and inputs with a caller-owned slice method or iterator.
    if (ordered) return pareto;
    curve.sort((a, b) => (a.w === Infinity && b.w === Infinity
        ? (a.scaledW ?? Infinity) - (b.scaledW ?? Infinity) : a.w - b.w)
        || (a.h === Infinity && b.h === Infinity
            ? (a.scaledH ?? Infinity) - (b.scaledH ?? Infinity) : a.h - b.h));

    pareto.length = 0;
    let lowest = null;
    for (let i = 0; i < curve.length; i++) {
        const point = curve[i];
        if (lowest ? point.h < lowest.h || (point.h === Infinity && lowest.h === Infinity && point.scaledH < lowest.scaledH)
            : point.h < Infinity || (point.h === Infinity && Number.isFinite(point.scaledH))) {
            pareto.push(point);
            lowest = point;
        }
    }
    return pareto;
}

// A tiny child's proportion can round to zero before the assigned span
// restores its scale. Preserve the ordinary operation order on normal ratios.
function saCutLength(span, child, parent) {
    const proportion = child / parent;
    if (proportion >= SA_MIN_NORMAL) return span * proportion;
    if (span === parent) return child;
    const scale = span / parent;
    if (scale >= SA_MIN_NORMAL && Number.isFinite(scale)) return child * scale;
    const product = span * child;
    return Number.isFinite(product) && product >= SA_MIN_NORMAL
        ? product / parent : span * proportion;
}

function saShapeCutLength(span, child, parent, axis, factors = null) {
    if (parent[axis] !== Infinity) {
        const numerator = child[axis], denominator = parent[axis];
        if (factors) factors.push({ numerator, denominator, wide: false, markedChild: false });
        return saCutLength(span, numerator, denominator);
    }
    const denominator = saScaledShapeAxis(parent, axis);
    const markedChild = child[axis] === Infinity;
    const childAxis = markedChild ? saScaledShapeAxis(child, axis) : child[axis];
    if (factors) factors.push({ numerator: childAxis, denominator, wide: true, markedChild });
    return saWideCutLength(span, childAxis, denominator, markedChild);
}

function saWideCutLength(span, childAxis, denominator, markedChild) {
    // Scale the larger factor so a tiny finite child's contribution survives.
    const cut = markedChild ? saCutLength(span, childAxis, denominator)
        : saCutLength(Math.min(span, childAxis), Math.max(span, childAxis) / SA_AXIS_UNIT, denominator);
    if (cut >= 2 * SA_MIN_NORMAL || !Number.isFinite(span) || !Number.isFinite(childAxis) || !Number.isFinite(denominator)) return cut;
    // A rounded intermediate ratio can cross a subnormal rounding midpoint.
    // The stored axes define one exact fraction, for either kind of child.
    const numerator = saRelationUnits(span) * saRelationUnits(childAxis);
    const divisor = saRelationUnits(denominator) * SA_RELATION_UNIT * (markedChild ? 1n : 1n << 32n);
    return saRoundedFraction(numerator, divisor);
}

// Shallow left branches can use native frames. At this fixed depth, switch
// to an explicit stack. Right branches always run in a loop.
const SA_TREE_RECURSION_LIMIT = 256;

/** Assign coordinates in left-to-right leaf order. */
function assignCoordinates(node, shape, x, y, W, H) {
    const rooms = [];
    saAssignSlicingFrame(node, shape, x, y, W, H, rooms, null, null, false);
    return rooms;
}

/** Update existing room objects in the caller's lookup map. */
function assignCoordinatesInPlace(node, shape, x, y, W, H, layoutMap, remaining = SA_TREE_RECURSION_LIMIT, visited = null) {
    saAssignSlicingFrame(node, shape, x, y, W, H, null, layoutMap, visited, false, false, remaining);
}

// Private trees and destinations are stable. Only run their recorded walk
// after a failed fast write. A public live tree must capture its actual first
// traversal: a left leaf or coordinate setter can change the pending sibling.
function saAssignSlicingFrame(node, shape, x, y, W, H, rooms, layoutMap, visited, stable, diagnostic = false, remaining = SA_TREE_RECURSION_LIMIT) {
    if (W === undefined) W = shape.w;
    if (H === undefined) H = shape.h;
    // Each advancing cut establishes both child extents. A stable leaf
    // inherits two already-verified axes from its ancestors or the root.
    const east = x + W, south = y + H;
    const rootAdvances = x < east && y < south && Number.isFinite(east) && Number.isFinite(south);
    if (stable && rootAdvances) {
        const ok = rooms ? writeSlicingCoordinates(node, shape, x, y, W, H, rooms, layoutMap)
            : saWriteStableCoordinates(node, shape, x, y, W, H, layoutMap, remaining);
        if (ok) return true;
        if (rooms) rooms.length = 0;
    }
    // Finish the original writes before any repair. Public geometry diagnostics
    // can use the complete raw result when this mode has no representable frame.
    const trace = [];
    const complete = writeSlicingCoordinates(node, shape, x, y, W, H, rooms, layoutMap, visited, trace);
    if (!rootAdvances) return false;
    if (complete) return true;
    // Public cost and pin diagnostics expose an independently rounded zero
    // length, including a leaf omitted from a partial caller cache. A positive
    // child lost at coordinate addition remains eligible for ordinary repair.
    if (diagnostic && trace.some(n => n.factors && (n.left === 0 || n.right === 0))) return false;
    return saRecoverSlicingFrame(trace, x, y, W, H);
}

function saCutAdvances(origin, span, left, right) {
    const cut = origin + left, end = cut + right;
    return origin < cut && cut < origin + span && cut < end && Number.isFinite(end);
}

function saWriteStableCoordinates(node, shape, x, y, W, H, layoutMap, remaining) {
    if (remaining === 0) return writeSlicingCoordinates(node, shape, x, y, W, H, null, layoutMap);
    while (true) {
        if (node.type === "leaf") {
            // The private cached sweep owns complete plain destinations.
            const room = layoutMap[node.id];
            if (room) {
                room.x = x; room.y = y; room.w = W; room.h = H;
                room.centerX = x + W / 2; room.centerY = y + H / 2;
            }
            return true;
        }

        const leftShape = shape.leftShape;
        const rightShape = shape.rightShape;
        if (node.type === "H") {
            const leftHeight = saShapeCutLength(H, leftShape, shape, "h");
            const rightHeight = saShapeCutLength(H, rightShape, shape, "h");
            if (!saCutAdvances(y, H, leftHeight, rightHeight)
                || !saWriteStableCoordinates(node.left, leftShape, x, y, W, leftHeight, layoutMap, remaining - 1)) return false;
            node = node.right;
            y += leftHeight;
            H = rightHeight;
        } else {
            const leftWidth = saShapeCutLength(W, leftShape, shape, "w");
            const rightWidth = saShapeCutLength(W, rightShape, shape, "w");
            if (!saCutAdvances(x, W, leftWidth, rightWidth)
                || !saWriteStableCoordinates(node.left, leftShape, x, y, leftWidth, H, layoutMap, remaining - 1)) return false;
            node = node.right;
            x += leftWidth;
            W = rightWidth;
        }
        shape = rightShape;
    }
}

function writeCachedCoordinates(node, x, y, W, H, layoutMap, visited, recording) {
    const id = node.id;
    const room = layoutMap[id];
    if (room) {
        room.x = x;
        room.y = y;
        room.w = W;
        room.h = H;
        room.centerX = x + W / 2;
        room.centerY = y + H / 2;
    }
    // A partial public cache deliberately skips absent destinations. Its
    // scored array stays unchanged, but physical pins still see that leaf.
    const destination = room || ((visited || recording) ? { id, x, y, w: W, h: H } : null);
    if (visited) visited.push({ id, room: destination });
    return destination;
}

function writeSlicingCoordinates(node, shape, x, y, W, H, rooms, layoutMap, visited = null, trace = null) {
    let pending = null, complete = true, first = true;
    while (true) {
        // A public shape can omit an inherited dimension. The root was read
        // by the caller; an unresolved child still gets its own visible axis.
        if (!first) {
            if (W === undefined) W = shape.w;
            if (H === undefined) H = shape.h;
        }
        first = false;
        if (node.type !== "leaf") {
            const leftShape = shape.leftShape;
            const rightShape = shape.rightShape;
            // A live left subtree can replace its right sibling. Save the
            // selected shapes and spans here and read parent.right on resumption.
            const horizontal = node.type === "H", axis = horizontal ? "h" : "w";
            const origin = horizontal ? y : x, span = horizontal ? H : W;
            const factors = trace ? [] : null;
            const left = saShapeCutLength(span, leftShape, shape, axis, factors);
            const right = saShapeCutLength(span, rightShape, shape, axis, factors);
            const collapsed = !saCutAdvances(origin, span, left, right);
            if (collapsed && !trace) return false;
            complete &&= !collapsed;
            const record = trace ? { horizontal, origin, span, left, right, factors, rightIndex: 0,
                badW: !horizontal && collapsed, badH: horizontal && collapsed } : null;
            if (trace) trace.push(record);
            pending = { next: pending, parent: node, shape: rightShape,
                x: horizontal ? x : x + left, y: horizontal ? y + left : y,
                w: horizontal ? W : right, h: horizontal ? right : H, record };
            if (horizontal) H = left;
            else W = left;
            node = node.left;
            shape = leftShape;
            continue;
        }

        const room = rooms ? { id: node.id, x, y, w: W, h: H, centerX: x + W / 2, centerY: y + H / 2 }
            : writeCachedCoordinates(node, x, y, W, H, layoutMap, visited, !!trace);
        if (rooms) rooms.push(room);
        if (trace) {
            const badW = !(x < x + W && Number.isFinite(x + W)), badH = !(y < y + H && Number.isFinite(y + H));
            complete &&= !badW && !badH;
            trace.push({ room, x, y, w: W, h: H, badW, badH });
        }
        if (!pending) return complete;
        const right = pending;
        pending = right.next;
        if (right.record) right.record.rightIndex = trace.length;
        node = right.parent.right;
        shape = right.shape;
        x = right.x;
        y = right.y;
        W = right.w;
        H = right.h;
    }
}

// Adjacent finite binary64 coordinates differ by one rank, including across
// zero. Only exceptional slicing frames need integer coordinate arithmetic.
function saCoordinateRank(value) {
    SA_RELATION_BITS.setFloat64(0, Math.abs(value));
    const rank = SA_RELATION_BITS.getBigUint64(0);
    return value < 0 ? -rank : rank;
}

function saCoordinateAt(rank) {
    SA_RELATION_BITS.setBigUint64(0, rank < 0n ? (1n << 63n) - rank : rank);
    return SA_RELATION_BITS.getFloat64(0);
}

function saReservedCut(origin, span, left, right, nl, nr) {
    const end = origin + span;
    if (!(origin < end && Number.isFinite(origin) && Number.isFinite(end))) return null;
    const low = saCoordinateRank(origin) + BigInt(nl), high = saCoordinateRank(end) - BigInt(nr);
    if (low > high) return null;
    const cut = origin + left, far = cut + right;
    if (origin < cut && cut < end && Number.isFinite(far) && saCoordinateRank(cut) >= low
        && saCoordinateRank(far) - saCoordinateRank(cut) >= BigInt(nr)) return { left, right };

    const target = Math.max(saCoordinateAt(low), Math.min(saCoordinateAt(high), cut));
    const wanted = target - origin;
    // At a nonzero origin the nearest width may add back to a different cut.
    // Nearby signed coordinates have exact differences. A much wider frame
    // leaves ample room at its midpoint for the NPE's at most 2^31 leaves.
    const widths = [];
    if (Number.isFinite(wanted)) {
        const wantedRank = saCoordinateRank(wanted);
        const below = saCoordinateAt(wantedRank - 1n), above = saCoordinateAt(wantedRank + 1n);
        const reached = origin + wanted;
        if (cut === target) widths.push(left);
        else if (reached !== target) {
            const toward = reached < target ? above : below;
            if (origin + toward === target) widths.push(toward);
        }
        widths.push(wanted, below, above);
    }
    widths.push(span / 2);
    for (const width of widths) {
        const seam = origin + width;
        if (!(width > 0 && width < span && Number.isFinite(seam))) continue;
        const rank = saCoordinateRank(seam);
        if (rank < low || rank > high) continue;
        const complement = span - width;
        const residual = saSumResidual(origin, span, end);
        if (seam + complement === end && saSumResidual(seam, complement, end) === residual) {
            return { left: width, right: complement };
        }
        // The parent and its right child can reach the same rounded endpoint
        // with different physical residuals. Use the closest original endpoint
        // width; at a binade boundary its neighbor may be the only way to
        // reach that rounded wall from this signed origin.
        const remainder = Math.min(Number.MAX_VALUE, residual === 0 ? end - seam
            : saRoundedFraction(saRelationUnits(origin) + saRelationUnits(span) - saRelationUnits(seam), SA_RELATION_UNIT));
        const remainderRank = saCoordinateRank(remainder);
        let best = null, farthest = -Infinity;
        for (const r of [remainder, saCoordinateAt(remainderRank - 1n), saCoordinateAt(remainderRank + 1n)]) {
            const edge = seam + r;
            if (r > 0 && edge <= end && edge > farthest && saCoordinateRank(edge) - rank >= BigInt(nr)) {
                best = { left: width, right: r };
                farthest = edge;
                if (edge === end) break;
            }
        }
        if (best) return best;
    }
    return null;
}

function saReplayCut(span, factor) {
    return factor.wide ? saWideCutLength(span, factor.numerator, factor.denominator, factor.markedChild)
        : saCutLength(span, factor.numerator, factor.denominator);
}

function saRecoverSlicingFrame(trace, x, y, w, h) {
    // A perpendicular cut shares its parent's axis between both children.
    // Reserve the largest simultaneous demand there and sum at a parallel cut.
    for (let i = trace.length - 1; i >= 0; i--) {
        const n = trace[i];
        if (!n.factors) { n.nw = n.nh = 1; continue; }
        if (!n.factors.every(f => f.numerator > 0 && f.denominator > 0
            && Number.isFinite(f.numerator) && Number.isFinite(f.denominator))) return false;
        const l = trace[i + 1], r = trace[n.rightIndex];
        n.nw = n.horizontal ? Math.max(l.nw, r.nw) : l.nw + r.nw;
        n.nh = n.horizontal ? l.nh + r.nh : Math.max(l.nh, r.nh);
        // Prefer repairing each child in its original frame. A clean sibling
        // may already advance by rounding beyond its nominal span; its
        // theoretical slot demand must not displace a usable original cut.
        n.keep = n.horizontal ? !(n.badH || l.badH || r.badH) : !(n.badW || l.badW || r.badW);
        const end = n.origin + n.span;
        const fits = n.keep || (n.origin < end && Number.isFinite(n.origin) && Number.isFinite(end)
            && saCoordinateRank(end) - saCoordinateRank(n.origin) >= BigInt(n.horizontal ? n.nh : n.nw));
        // After this node, each flag says its current axis needs a parent move.
        n.badW = n.horizontal ? l.badW || r.badW : !fits;
        n.badH = n.horizontal ? !fits : l.badH || r.badH;
    }
    const pending = [{ i: 0, x, y, w, h }], finalWrites = new Map();
    while (pending.length) {
        const f = pending.pop(), n = trace[f.i];
        if (!n.factors) {
            const east = f.x + f.w, south = f.y + f.h;
            if (!(f.x < east && f.y < south && Number.isFinite(east) && Number.isFinite(south))) return false;
            // Distinct live cache keys can denote the same destination. Its last
            // original write and last repaired write determine its final fields.
            finalWrites.delete(n.room);
            finalWrites.set(n.room, { previous: n, final: f });
            continue;
        }
        const hCut = n.horizontal, origin = hCut ? f.y : f.x, span = hCut ? f.h : f.w;
        let left = n.left, right = n.right;
        if (span !== n.span) {
            left = saReplayCut(span, n.factors[0]);
            right = saReplayCut(span, n.factors[1]);
        }
        if (origin !== n.origin || span !== n.span || !n.keep) {
            const l = trace[f.i + 1], r = trace[n.rightIndex];
            const cut = saReservedCut(origin, span, left, right, hCut ? l.nh : l.nw, hCut ? r.nh : r.nw);
            if (!cut) return false;
            left = cut.left;
            right = cut.right;
        }
        const a = { ...f, i: f.i + 1 }, b = { ...f, i: n.rightIndex };
        if (hCut) { a.h = left; b.y += left; b.h = right; }
        else { a.w = left; b.x += left; b.w = right; }
        pending.push(b, a);
    }
    // Only a completely representable replay can replace provisional geometry.
    // Do not invoke setters on untouched fields or look up a destination again.
    for (const [room, { previous: p, final: f }] of finalWrites) {
        if (!Object.is(p.x, f.x)) room.x = f.x;
        if (!Object.is(p.y, f.y)) room.y = f.y;
        if (!Object.is(p.w, f.w)) room.w = f.w;
        if (!Object.is(p.h, f.h)) room.h = f.h;
        if (!Object.is(p.x + p.w / 2, f.x + f.w / 2)) room.centerX = f.x + f.w / 2;
        if (!Object.is(p.y + p.h / 2, f.y + f.h / 2)) room.centerY = f.y + f.h / 2;
    }
    return true;
}

// Parent construction estimates cross local coordinate origins. This measure
// is only for those estimates; authored physical checks keep sharedWall.
function rebasedSharedWall(A, B, wallLength = sharedWall(A, B)) {
    if (!(wallLength > 0)) return wallLength;
    const alongY = saAxisAdjacent(A.x, A.w, B.x, B.w)
        && saPositiveWallOverlap(A.y, A.h, B.y, B.h, saWallOverlap(A.y, A.h, B.y, B.h));
    const accurate = alongY ? saAccurateOverlap(A.y, A.h, B.y, B.h) : saAccurateOverlap(A.x, A.w, B.x, B.w);
    // Only a real loss relative to the original rectangle endpoints can relax
    // an inferred width. Translating at a distant endpoint can invent a loss.
    return Math.max(wallLength, accurate);
}

function connectWallRequirement(A, B, rule, config = {}, wallLength = sharedWall(A, B), includeInferred = true) {
    let configured = rule.cwl ?? config.cwl ?? 0;
    // Per-seam reservations can vary by target. A child's external minimum is
    // uniform over its shared operand's exterior IDs, even if its siblings
    // have different minimums. Local alternatives retain the authored width.
    if (rule.cwlByTarget || rule.externalCwl) {
        const id = saBindingKey(B.id);
        const exterior = rule.externalCwl;
        // The child's own effective width is an actual physical obligation.
        configured = Math.max(configured, exterior?.targets.has(id) ? exterior.width : 0);
        let inferred = includeInferred ? rule.cwlByTarget?.get(id) ?? 0 : 0;
        if (inferred > configured && wallLength > 0) {
            // Only a parent inference crosses coordinate origins. Quantify
            // actual lost overlap from the original endpoint intersection.
            const lost = rebasedSharedWall(A, B, wallLength) - wallLength;
            if (lost > 0) inferred -= lost;
        }
        configured = Math.max(configured, inferred);
    }
    if (!rule.insideFrontage) {
        return configured;
    }

    const horizontalAdjacency = saAxisAdjacent(A.x, A.w, B.x, B.w);
    if (horizontalAdjacency) {
        return Math.max(configured, A.h);
    }
    const verticalAdjacency = saAxisAdjacent(A.y, A.h, B.y, B.h);
    if (verticalAdjacency) {
        return Math.max(configured, A.w);
    }
    return configured;
}

function effectiveRuleWeight(rule, uwm = 1) {
    const baseWeight = rule.weight || 1;
    if (rule.required) {
        return baseWeight * PENALTIES.REQUIRED_BOOST;
    }

    const compressedWeight = baseWeight <= 1
        ? baseWeight
        : Math.min(1 + Math.log2(baseWeight), SOFT_RULE_WEIGHT_CAP);
    // At full strength, subtracting a tiny positive target from one first can
    // round it away. Reports and final scoring use this exact endpoint.
    if (uwm === 1) return compressedWeight;
    return 1 + (compressedWeight - 1) * uwm;
}

function advisoryWeightSemantics() {
    const exampleRawWeight = 5;
    const exampleTargetWeight = Math.min(1 + Math.log2(exampleRawWeight), SOFT_RULE_WEIGHT_CAP);
    return {
        mode: "compressed-target-temperature-ramp",
        compressedTargetFormula: `N <= 1 ? N : min(1 + log2(N), ${SOFT_RULE_WEIGHT_CAP})`,
        annealingEffectiveFormula: `1 + (target - 1) * min(initial_t / T / ${CWM_CAP}, 1)`,
        initialOffsetFraction: 1 / CWM_CAP,
        fullTargetTemperatureFraction: 1 / CWM_CAP,
        finalReportUses: "compressed-target",
        requiredWeightFormula: `N * ${PENALTIES.REQUIRED_BOOST}`,
        requiredBypasses: ["compression", "temperature-ramp"],
        example: {
            rawWeight: exampleRawWeight,
            compressedTargetWeight: exampleTargetWeight,
            initialEffectiveWeight: 1 + (exampleTargetWeight - 1) / CWM_CAP,
        },
    };
}

function farPenaltyRatio(distanceRatio, cutoffFraction) {
    if (!cutoffFraction) return 1 / (1 + distanceRatio);
    const cutoffRatio = 1 / (1 + cutoffFraction);
    const shiftedRatio = Math.max(0, 1 / (1 + distanceRatio) - cutoffRatio);
    return shiftedRatio / (1 - cutoffRatio);
}

// Every finite binary64 value is an integer multiple of 2^-1074. Only the
// exceptional cutoff and rounding-boundary comparisons need these exact units.
const SA_RELATION_BITS = new DataView(new ArrayBuffer(8));
const SA_RELATION_UNIT = 1n << 1074n;
function saRelationBitUnits(bits) {
    const exponent = bits >> 52n;
    const mantissa = bits & ((1n << 52n) - 1n);
    return exponent === 0n ? mantissa : ((1n << 52n) | mantissa) << (exponent - 1n);
}
function saRelationUnits(value) {
    SA_RELATION_BITS.setFloat64(0, Math.abs(value));
    const units = saRelationBitUnits(SA_RELATION_BITS.getBigUint64(0));
    return value < 0 ? -units : units;
}

// Round a positive exact fraction once, including the two binary64 range
// boundaries. Exceptional geometry prices use the same integer units as the
// relation checks; ordinary scoring never enters this path.
/** @param {bigint} numerator @param {bigint} denominator */
function saRoundedFraction(numerator, denominator) {
    if (numerator === 0n) return 0;
    let exponent = numerator.toString(2).length - denominator.toString(2).length;
    if (exponent >= 0 ? numerator < (denominator << BigInt(exponent))
        : (numerator << BigInt(-exponent)) < denominator) exponent--;
    if (exponent > 1023) return Infinity;
    if (exponent < -1075) return 0;
    const quantum = Math.max(-1074, exponent - 52);
    if (quantum < 0) numerator <<= BigInt(-quantum);
    else denominator <<= BigInt(quantum);
    let rounded = numerator / denominator;
    const twiceRemainder = (numerator % denominator) * 2n;
    if (twiceRemainder > denominator || (twiceRemainder === denominator && (rounded & 1n))) rounded++;
    return Number(rounded) * 2 ** quantum;
}

function saExactRelationSquares(x, y, targetX, targetY, rootW, rootH) {
    const dx = saRelationUnits(x) - saRelationUnits(targetX);
    const dy = saRelationUnits(y) - saRelationUnits(targetY);
    const w = saRelationUnits(rootW), h = saRelationUnits(rootH);
    return { distance: dx * dx + dy * dy, canvas: w * w + h * h };
}

// Compare the price directly with a rounding midpoint. Squaring both positive
// sides of a comparison removes the square roots from linear and far prices.
function saRelationEndpoint(squares, rule, rawWeight, boost, cwm, floor, cutoff, shortWall, estimate) {
    const { distance, canvas } = squares;
    const base = shortWall ? PENALTIES.CWL_SHORT : PENALTIES.CONNECT_BASE;
    // Express strength and each midpoint over the common denominator
    // 2 * UNIT^3. The direction of each comparison then uses integers alone.
    const strength = (saRelationUnits(rawWeight) * saRelationUnits(Math.abs(cwm)) * BigInt(boost) * BigInt(base)) << 1075n;
    const f = saRelationUnits(floor), cut = saRelationUnits(cutoff);
    function compare(twiceUnits) {
        const threshold = twiceUnits << 2148n;
        if (shortWall) return strength * strength * distance - threshold * threshold * canvas;
        if (rule.type !== "far") return strength * (distance * SA_RELATION_UNIT + f * canvas) - threshold * canvas * SA_RELATION_UNIT;
        let left = strength - threshold, right = threshold;
        if (left < 0n) return -1n;
        if (cutoff) {
            left *= cut;
            right = strength * SA_RELATION_UNIT + threshold * cut;
        }
        return left * left * canvas - right * right * distance;
    }
    // Adjacent positive binary64 encodings are ordered integers. The
    // infinity encoding supplies the exact next endpoint 2^1024 in bit units.
    const infinity = 0x7ff0000000000000n;
    function reaches(bits) {
        const midpoint = saRelationBitUnits(bits) + saRelationBitUnits(bits - 1n);
        const difference = compare(midpoint);
        return difference > 0n || (difference === 0n && (bits & 1n) === 0n);
    }
    SA_RELATION_BITS.setFloat64(0, estimate);
    let bits = SA_RELATION_BITS.getBigUint64(0);
    while (bits > 0n && !reaches(bits)) bits--;
    while (bits < infinity && reaches(bits + 1n)) bits++;
    SA_RELATION_BITS.setBigUint64(0, bits);
    return Math.sign(cwm) * SA_RELATION_BITS.getFloat64(0);
}

// Only exceptional prices use this path. Keep the ratio as a mantissa and
// binary exponent until the weight, boost and multiplier are included.
function scaledRelationPrice(x, y, targetX, targetY, rootW, rootH, rule, weight, cwm, floor, cutoff, shortWall, ordinary) {
    let dx = x - targetX, dy = y - targetY, shift = 0;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        dx = x / 2 - targetX / 2;
        dy = y / 2 - targetY / 2;
        shift = 1;
    }
    const distanceScale = Math.max(Math.abs(dx), Math.abs(dy));
    const canvasScale = Math.max(rootW, rootH);
    const rawWeight = rule.required ? rule.weight || 1 : weight;
    const boost = rule.required ? PENALTIES.REQUIRED_BOOST : 1;
    if (!Number.isFinite(distanceScale) || !(canvasScale > 0) || !Number.isFinite(canvasScale)
        || !(rawWeight > 0) || !Number.isFinite(rawWeight) || !Number.isFinite(cwm)) return ordinary;
    if (cwm === 0) return 0;

    const squared = !shortWall && rule.type !== "far";
    let value = 0, exponent = 0, exactSquares;
    if (distanceScale > 0) {
        const distance = saProductParts(distanceScale, 1), canvas = saProductParts(canvasScale, 1);
        const nx = dx / distanceScale, ny = dy / distanceScale;
        const nw = rootW / canvasScale, nh = rootH / canvasScale;
        const scaleRatio = distance.value / canvas.value;
        exponent = distance.exponent - canvas.exponent + shift;
        if (squared) {
            value = (scaleRatio * scaleRatio) * ((nx * nx + ny * ny) / (nw * nw + nh * nh));
            exponent *= 2;
        } else {
            value = scaleRatio * (Math.hypot(nx, ny) / Math.hypot(nw, nh));
        }
    }
    if (rule.type === "far") {
        if (cutoff) {
            const ratio = value * 2 ** exponent;
            if (Math.abs(ratio - cutoff) <= cutoff / 8) {
                // Rationalize cutoff-r to retain the signed difference when
                // the two independently rounded lengths coincide.
                exactSquares = saExactRelationSquares(x, y, targetX, targetY, rootW, rootH);
                const cut = saRelationUnits(cutoff);
                const difference = cut * cut * exactSquares.canvas - (exactSquares.distance << 2148n);
                if (difference <= 0n) return 0;
                const denominator = exactSquares.canvas << 2148n;
                const nShift = Math.max(0, difference.toString(2).length - 53);
                const dShift = Math.max(0, denominator.toString(2).length - 53);
                value = (Number(difference >> BigInt(nShift)) / Number(denominator >> BigInt(dShift)))
                    / (cutoff * (cutoff + ratio) * (1 + ratio));
                exponent = nShift - dShift;
            } else {
                value = Math.max(0, (cutoff - ratio) / cutoff) / (1 + ratio);
                exponent = 0;
            }
        } else if (exponent > 0) {
            value = 1 / (value + 2 ** -exponent);
            exponent = -exponent;
        } else {
            value = 1 / (1 + value * 2 ** exponent);
            exponent = 0;
        }
    } else if (floor && exponent < 0) {
        value = floor + value * 2 ** exponent;
        exponent = 0;
    } else if (floor) {
        value += floor * 2 ** -exponent;
    }
    if (value === 0) return 0;

    const factors = saProductParts(rawWeight, Math.abs(cwm));
    const base = shortWall ? PENALTIES.CWL_SHORT : PENALTIES.CONNECT_BASE;
    const price = saProductParts(value * factors.value * boost * base, 1);
    exponent += factors.exponent + price.exponent;
    if (price.value < 1) { price.value *= 2; exponent--; }
    const nearLow = (exponent === -1075 && price.value <= 1 + 32 * Number.EPSILON)
        || (exponent === -1076 && price.value >= 2 - 32 * Number.EPSILON);
    const nearHigh = (exponent === 1024 && price.value <= 1 + 32 * Number.EPSILON)
        || (exponent === 1023 && price.value >= 2 - 32 * Number.EPSILON);
    const estimate = exponent < -1022 ? (price.value * 2 ** (exponent + 1022)) * SA_MIN_NORMAL : price.value * 2 ** exponent;
    if (nearLow || nearHigh || exactSquares) {
        exactSquares ??= saExactRelationSquares(x, y, targetX, targetY, rootW, rootH);
        return saRelationEndpoint(exactSquares, rule, rawWeight, boost, cwm, floor, cutoff, shortWall, estimate);
    }
    return Math.sign(cwm) * estimate;
}

const SA_RELATION_SAFE_HIGH = Number.MAX_VALUE * (1 - 32 * Number.EPSILON);
function saTinySquaredAxis(value) {
    return value !== 0 && Math.abs(value) < 2 ** -511;
}

function saDistanceRulePrice(x, y, targetX, targetY, rootW, rootH, diagSq, diag, rule, weight, cwm, floor, cutoff) {
    const dx = x - targetX, dy = y - targetY;
    const square = dx * dx + dy * dy;
    const far = rule.type === "far";
    const distanceRatio = far ? Math.sqrt(square) / diag : 0;
    const ratio = far ? farPenaltyRatio(distanceRatio, cutoff) : floor + square / diagSq;
    // Connect applies the base before its weight; close and far apply the weight first.
    const weighted = floor ? ratio * PENALTIES.CONNECT_BASE * weight : ratio * weight;
    const price = floor ? weighted * cwm : weighted * PENALTIES.CONNECT_BASE * cwm;
    // A single lost component can decide the signed cutoff difference even
    // when the sum of squares is ordinary on both sides.
    const tinyCutoffAxis = cutoff > 0 && Math.abs(distanceRatio - cutoff) <= cutoff / 8
        && (saTinySquaredAxis(rootW) || saTinySquaredAxis(rootH) || saTinySquaredAxis(dx) || saTinySquaredAxis(dy));
    if (!tinyCutoffAxis && diagSq >= SA_MIN_NORMAL && Number.isFinite(diagSq)
        && ((square >= SA_MIN_NORMAL && Number.isFinite(square)) || (dx === 0 && dy === 0))) {
        if (ratio >= SA_MIN_NORMAL && weighted >= SA_MIN_NORMAL && Math.abs(price) > Number.MIN_VALUE
            && Math.abs(price) < SA_RELATION_SAFE_HIGH) return price;
        if (ratio === 0 && (cutoff > 0 || (!far && !floor && dx === 0 && dy === 0))) return 0;
    }

    return scaledRelationPrice(x, y, targetX, targetY, rootW, rootH, rule, weight, cwm, floor, cutoff, false, price);
}

function saShortWallPrice(cwl, wall, rootW, rootH, diag, rule, weight, cwm) {
    const ratio = (cwl - wall) / diag;
    const weighted = ratio * PENALTIES.CWL_SHORT * weight;
    const price = weighted * cwm;
    if (ratio >= SA_MIN_NORMAL && diag >= SA_MIN_NORMAL && Number.isFinite(diag)
        && weighted >= SA_MIN_NORMAL && Math.abs(price) > Number.MIN_VALUE && Math.abs(price) < SA_RELATION_SAFE_HIGH) return price;
    return scaledRelationPrice(cwl, 0, wall, 0, rootW, rootH, rule, weight, cwm, 0, 0, true, price);
}

// An absent witness, a resolved but unpriceable witness, and an infinite
// price have distinct meanings. Numeric ties retain the first authored member.
function lowerSaMinimum(price, current) {
    return price !== undefined && (current === undefined || price < current || (Number.isNaN(current) && !Number.isNaN(price)));
}

function distinctSaOperand(room, target, id) {
    if (!target || target === room) return false;
    const subject = room.id, resolved = target.id;
    if (subject === undefined) return true;
    if (typeof subject === "string" && typeof id === "string" && typeof resolved === "string") return id !== subject && resolved !== subject;
    const key = saBindingKey(subject);
    return saBindingKey(id) !== key && (resolved === undefined || saBindingKey(resolved) !== key);
}

function penaltyRelation(room, rule, layoutMap, config, cwm, uwm, rootW, rootH, diagSq, diag, witness) {
    const weight = effectiveRuleWeight(rule, uwm);
    const connect = rule.type === "connect";
    const floor = connect ? (rule.required ? CONNECT_VIOLATION_FLOOR : SOFT_CONNECT_VIOLATION_FLOOR) : 0;
    const cutoff = rule.type === "far" && !rule.required ? config._farCutoffFraction || FAR_MAX_DISTANCE_FRACTION : 0;
    const targets = rule.target ?? [];
    const groupedAll = !rule.any && rule.subjectAny && rule.subjectGroupId !== undefined;
    // A broken conjunction must not read a width on an earlier usable target.
    if (connect && groupedAll) {
        for (const id of targets) if (!distinctSaOperand(room, layoutMap[id], id)) return undefined;
    }
    let sum = 0, minimum;
    for (const id of targets) {
        const target = layoutMap[id];
        if (groupedAll && !connect && !distinctSaOperand(room, target, id)) return undefined;
        if (!target || (rule.any && !distinctSaOperand(room, target, id))) continue;
        const wall = connect ? sharedWall(room, target) : 0;
        const cwl = connect ? connectWallRequirement(room, target, rule, config, wall) : 0;
        let price;
        if (wall > 0) {
            price = cwl > wall ? saShortWallPrice(cwl, wall, rootW, rootH, diag, rule, weight, cwm) : 0;
        } else {
            price = saDistanceRulePrice(room.centerX, room.centerY, target.centerX, target.centerY,
                rootW, rootH, diagSq, diag, rule, weight, cwm, floor, cutoff);
        }
        if (!rule.any) sum += price;
        else if (lowerSaMinimum(price, minimum)) {
            minimum = price;
            if (witness) witness.target = target.id === undefined ? id : target.id;
        }
    }
    return rule.any ? minimum : sum;
}

function saScopeDiagonal(w, h, square) {
    return square >= SA_MIN_NORMAL && Number.isFinite(square) ? Math.sqrt(square) : Math.hypot(w, h);
}

function saWallBounds(w, h) {
    return { w, h, eastResidual: 0, southResidual: 0 };
}

// Child scopes already carry the immediate parent's delivered dimensions for
// fitting. Only their wall rules use this fixed frame; relation distances and
// compactness retain the candidate's own dimensions.
const saParentWallFrames = new WeakMap();
function saParentWallBounds(config) {
    if (!config._physicalParentWalls) return null;
    const cached = saParentWallFrames.get(config);
    if (cached) return cached;
    const w = config.canvasW, h = config.canvasH;
    const bounds = saWallBounds(w, h);
    // Only private invocation/solve captures are stable. A raw config passed
    // to an internal evaluator can still change between calls.
    if (saParentWallFrames.has(config)) saParentWallFrames.set(config, bounds);
    return bounds;
}

// FastTwoSum, with the larger-magnitude operand first. For a finite sum,
// sum + residual represents the exact endpoint of the two binary64 inputs.
function saSumResidual(a, b, sum) {
    return Math.abs(a) >= Math.abs(b) ? b - (sum - a) : a - (sum - b);
}

function saFarthestWallResidual(previous, previousResidual, origin, size, end) {
    if (end < previous || !Number.isFinite(end)) return previousResidual;
    const residual = saSumResidual(origin, size, end);
    return end === previous ? Math.max(previousResidual, residual) : residual;
}

function saExtendWallBounds(bounds, room) {
    const x = room.x, w = room.w, east = x + w;
    bounds.eastResidual = saFarthestWallResidual(bounds.w, bounds.eastResidual, x, w, east);
    bounds.w = Math.max(bounds.w, east);
    const y = room.y, h = room.h, south = y + h;
    bounds.southResidual = saFarthestWallResidual(bounds.h, bounds.southResidual, y, h, south);
    bounds.h = Math.max(bounds.h, south);
}

// Price ordinary clearances in their established order. At a nonzero
// threshold, endpoint and subtraction roundoff can change the sign even
// on a small axis. Include the reference before rounding an ambiguous margin.
function saFarWallMargin(bound, boundResidual, origin, size, reference, forPrice = false) {
    const end = origin + size, gap = bound - end, margin = gap - reference;
    const scale = Math.max(Math.abs(bound), Math.abs(end));
    if (scale < SA_PRECISE_AXIS_SCALE && (reference === 0
        || (Math.abs(reference) < SA_RELATION_SAFE_HIGH && Math.abs(margin) > Math.max(scale, Math.abs(reference)) * (4 * Number.EPSILON)))) return margin;
    return saPreciseWallMargin(bound, boundResidual, origin, size, reference, end, gap, margin, forPrice);
}

function saPreciseWallMargin(bound, boundResidual, origin, size, reference, end, gap, margin, forPrice) {
    if (!Number.isFinite(bound) || !Number.isFinite(origin) || !Number.isFinite(size) || !Number.isFinite(reference)) return margin;
    if (forPrice && Math.abs(margin) >= SA_RELATION_SAFE_HIGH) return saWallMarginUnits(bound, boundResidual, origin, size, reference);

    if (Number.isFinite(end)) {
        const endResidual = saSumResidual(origin, size, end);
        const residual = boundResidual - endResidual;
        if (reference === 0 && bound === end) return residual;
        if (reference === 0 && boundResidual === endResidual) return gap;
        // When each subtraction is exact, only the final addition rounds.
        if (saSumResidual(bound, -end, gap) === 0) {
            if (boundResidual === endResidual) return margin;
            if (saSumResidual(gap, -reference, margin) === 0 && saSumResidual(boundResidual, -endResidual, residual) === 0) {
                return margin + residual;
            }
        }
    }
    return saRoundedSignedUnits(saWallMarginUnits(bound, boundResidual, origin, size, reference));
}

function saWallMarginUnits(bound, boundResidual, origin, size, reference) {
    return saRelationUnits(boundResidual) - saExactEdgeGapUnits(origin, size, bound) - saRelationUnits(reference);
}

function saNearWallMargin(origin, reference, forPrice) {
    if (origin === undefined) return undefined;
    const margin = origin - reference;
    if (forPrice && Math.abs(margin) >= SA_RELATION_SAFE_HIGH && Number.isFinite(origin) && Number.isFinite(reference)) {
        return saRelationUnits(origin) - saRelationUnits(reference);
    }
    return margin;
}

// Keep the nearest wall's own representation. Two overflowing exclusions
// can have different physical shortfalls even when both round to -Infinity.
function saMinimumWallMargin(north, south, west, east) {
    if (typeof north !== "bigint" && typeof south !== "bigint" && typeof west !== "bigint" && typeof east !== "bigint") {
        return Math.min(north, south, west, east);
    }
    return saMinimumWideWallMargin([north, south, west, east]);
}

function saMinimumWideWallMargin(margins) {
    let minimum = Infinity, minimumUnits = Infinity;
    for (const margin of margins) {
        if (margin === undefined || Number.isNaN(margin)) return NaN;
        const units = Number.isFinite(margin) ? saRelationUnits(margin) : margin;
        if (units < minimumUnits) { minimum = margin; minimumUnits = units; }
    }
    return minimum;
}

function saWallMargin(room, dir, bounds, reference, forPrice = false) {
    switch (dir) {
        case "north": return saNearWallMargin(room.y, reference, forPrice);
        case "south": return saFarWallMargin(bounds.h, bounds.southResidual, room.y, room.h, reference, forPrice);
        case "east": return saFarWallMargin(bounds.w, bounds.eastResidual, room.x, room.w, reference, forPrice);
        case "west": return saNearWallMargin(room.x, reference, forPrice);
        case "edge": return saMinimumWallMargin(saNearWallMargin(room.y, reference, forPrice),
            saFarWallMargin(bounds.h, bounds.southResidual, room.y, room.h, reference, forPrice), saNearWallMargin(room.x, reference, forPrice),
            saFarWallMargin(bounds.w, bounds.eastResidual, room.x, room.w, reference, forPrice));
        default: return undefined;
    }
}

// Diagnostics retain endpoint residuals even where ordinary pricing deliberately
// preserves its established subtraction order below the precise-axis threshold.
function deliveredWallClearance(layout, room, direction) {
    const bounds = saWallBounds(0, 0);
    for (const rectangle of layout) saExtendWallBounds(bounds, rectangle);
    const far = (bound, residual, origin, size) => {
        const end = origin + size, gap = bound - end;
        return saPreciseWallMargin(bound, residual, origin, size, 0, end, gap, gap, false);
    };
    switch (direction) {
        case "north": return room.y;
        case "south": return far(bounds.h, bounds.southResidual, room.y, room.h);
        case "east": return far(bounds.w, bounds.eastResidual, room.x, room.w);
        case "west": return room.x;
        case "edge": return Math.min(room.y, far(bounds.h, bounds.southResidual, room.y, room.h),
            room.x, far(bounds.w, bounds.eastResidual, room.x, room.w));
        default: return undefined;
    }
}

// A finite-input clearance may round to infinity before division by the
// diagonal. Normalize the original units and round the weighted price once.
/** @param {bigint} distance */
function saWideWallPenalty(distance, rootW, rootH, rawWeight, boost, base, cwm, squared) {
    const w = saRelationUnits(rootW), h = saRelationUnits(rootH), canvas = w * w + h * h;
    const strength = saRelationUnits(rawWeight) * saRelationUnits(Math.abs(cwm)) * BigInt(boost) * BigInt(base);
    const unitSq = SA_RELATION_UNIT * SA_RELATION_UNIT;
    if (squared) return Math.sign(cwm) * saRoundedFraction(distance * distance * strength, canvas * unitSq);

    // At each midpoint compare the exact squares of the positive linear
    // price and the threshold. Ordered encodings include zero and infinity.
    const twiceNumerator = 2n * distance * strength;
    const numerator = twiceNumerator * twiceNumerator, denominator = canvas * unitSq;
    let low = 0n, high = 0x7ff0000000000000n;
    while (low < high) {
        const bits = (low + high + 1n) >> 1n;
        const midpoint = saRelationBitUnits(bits) + saRelationBitUnits(bits - 1n);
        const difference = numerator - midpoint * midpoint * denominator;
        if (difference > 0n || (difference === 0n && (bits & 1n) === 0n)) low = bits;
        else high = bits - 1n;
    }
    SA_RELATION_BITS.setBigUint64(0, low);
    return Math.sign(cwm) * SA_RELATION_BITS.getFloat64(0);
}

function saWallPenalty(distance, rootW, rootH, canvasDiag, rule, weight, base, cwm, canvasDiagSq = undefined) {
    if (distance <= 0) return 0;
    const squared = canvasDiagSq !== undefined;
    if (typeof distance === "bigint") {
        if (cwm === 0 || weight === 0) return 0;
        const raw = rule.required ? rule.weight || 1 : weight;
        if (raw > 0 && Number.isFinite(raw) && Number.isFinite(cwm) && Number.isFinite(rootW)
            && Number.isFinite(rootH) && (rootW !== 0 || rootH !== 0)) {
            return saWideWallPenalty(distance, rootW, rootH, raw, rule.required ? PENALTIES.REQUIRED_BOOST : 1, base, cwm, squared);
        }
        distance = saRoundedSignedUnits(distance);
    }
    const numerator = squared ? distance * distance : distance;
    const ratio = numerator / (squared ? canvasDiagSq : canvasDiag);
    const weighted = ratio * weight;
    const cost = weighted * base * cwm;
    if (canvasDiag >= Math.sqrt(SA_MIN_NORMAL) && Number.isFinite(canvasDiag) && numerator >= SA_MIN_NORMAL
        && ratio >= SA_MIN_NORMAL && weighted >= SA_MIN_NORMAL && cost > 0 && Number.isFinite(cost)) return cost;
    if (cwm === 0 || weight === 0) return 0;

    // A squared side, a boosted weight, or the unweighted ratio may overflow
    // or underflow even when the final price is representable. Keep the
    // powers of two separate until the last multiplication on this rare path.
    const scale = Math.max(rootW, rootH);
    const rawWeight = Number.isFinite(weight) ? weight : rule.weight;
    if (!(scale > 0 && rawWeight > 0 && cwm > 0) || !Number.isFinite(scale)
        || !Number.isFinite(rawWeight) || !Number.isFinite(distance) || !Number.isFinite(cwm)) return cost;
    const depth = saProductParts(distance, 1), bounds = saProductParts(scale, 1);
    const weights = saProductParts(rawWeight, cwm);
    const relative = (depth.value / bounds.value) / Math.hypot(rootW / scale, rootH / scale);
    const boost = Number.isFinite(weight) ? 1 : PENALTIES.REQUIRED_BOOST;
    const price = saProductParts((squared ? relative * relative : relative) * weights.value * base * boost, 1);
    let exponent = price.exponent + weights.exponent + (squared ? 2 : 1) * (depth.exponent - bounds.exponent);
    // log2 can round a mantissa immediately below a power of two up to it.
    if (price.value < 1) { price.value *= 2; exponent--; }
    if (exponent < -1022) return (price.value * 2 ** (exponent + 1022)) * SA_MIN_NORMAL;
    return price.value * 2 ** exponent;
}

function penaltyAt(room, rule, bounds, cwm, canvasDiag, uwm = 1) {
    const { w: rootW, h: rootH } = bounds;
    const weight = effectiveRuleWeight(rule, uwm);
    const dirs = rule.dir ?? [];
    let p = 0;
    for (const dir of dirs) {
        const d = saWallMargin(room, dir, bounds, 0, true);
        if (d > 0) p += saWallPenalty(d, rootW, rootH, canvasDiag, rule, weight, PENALTIES.CONNECT_BASE, cwm);
    }
    if (dirs.length >= 2) {
        const first = dirs[0];
        if ((first === "north" || first === "south") && room.h > room.w) {
            p += saWallPenalty(room.h - room.w, rootW, rootH, canvasDiag, rule, weight, PENALTIES.AT_CORNER, cwm);
        } else if ((first === "east" || first === "west") && room.w > room.h) {
            p += saWallPenalty(room.w - room.h, rootW, rootH, canvasDiag, rule, weight, PENALTIES.AT_CORNER, cwm);
        }
    }
    return p;
}

const SA_CARDINAL_WALLS = ["north", "south", "east", "west"];

function penaltyNotAt(room, rule, mod, bounds, cwm, canvasDiagSq, uwm = 1, canvasDiag = Math.sqrt(canvasDiagSq), config = {}) {
    const { w: rootW, h: rootH } = bounds;
    const weight = effectiveRuleWeight(rule, uwm);
    const targetDepth = mod.sideMin ?? (config.sideMinFlexible ? undefined : config.sideMin) ?? PENALTIES.DEFAULT_SIDE_MIN;
    const dirs = rule.dir ?? [];
    if (rule.type === "enclosed" || dirs.includes("edge")) {
        const shortfall = Number.isFinite(targetDepth) ? -saWallMargin(room, "edge", bounds, targetDepth, true)
            : targetDepth - Number(saWallMargin(room, "edge", bounds, 0));
        return saWallPenalty(shortfall, rootW, rootH, canvasDiag, rule, weight, PENALTIES.NOT_AT_EDGE, cwm, canvasDiagSq);
    }

    // Each forbidden wall has a separate linear buffer. Count a repeated
    // cardinal once and sum in a stable order for equivalent direction lists.
    let penalty = 0;
    const walls = dirs.length === 1 ? dirs : SA_CARDINAL_WALLS;
    for (const dir of walls) {
        if (walls !== dirs && !dirs.includes(dir)) continue;
        const margin = saWallMargin(room, dir, bounds, targetDepth, true);
        if (margin < 0) penalty += saWallPenalty(-margin, rootW, rootH, canvasDiag, rule, weight, PENALTIES.CONNECT_BASE, cwm);
    }
    return penalty;
}

function calculateRulePenalty(room, rule, mod, layoutMap, bounds, config, cwm, uwm, canvasDiagSq, canvasDiag, witness = undefined) {
    if (rule.type === "connect" || rule.type === "close" || rule.type === "far") {
        return penaltyRelation(room, rule, layoutMap, config, cwm, uwm, bounds.w, bounds.h, canvasDiagSq, canvasDiag, witness);
    }
    if (rule.type !== "at" && rule.type !== "not_at" && rule.type !== "enclosed") return 0;
    // A public source getter can change another field. Resolve the physical
    // parent only when a directional predicate actually consumes it.
    const parent = saParentWallBounds(config);
    if (parent) {
        bounds = parent;
        canvasDiagSq = parent.square ??= parent.w * parent.w + parent.h * parent.h;
        canvasDiag = parent.diag ??= saScopeDiagonal(parent.w, parent.h, canvasDiagSq);
    }
    if (rule.type === "at") {
        return penaltyAt(room, rule, bounds, cwm, canvasDiag, uwm);
    }
    if (rule.type === "not_at" || rule.type === "enclosed") {
        return penaltyNotAt(room, rule, mod, bounds, cwm, canvasDiagSq, uwm, canvasDiag, config);
    }
    return 0;
}

const REQUIRED_SATISFIED_EPS = 0.1;

// Keep the established ordinary authored-width rounding contract. Once an
// axis's binary64 resolution is material relative to the contact tolerance,
// compare its original origin/extent values without rounding the endpoint.
// Use the binary exponent at which one ULP reaches one eighth of the contact
// tolerance; the selection depends on the physical comparison endpoints.
const SA_PRECISE_AXIS_SCALE = 2 ** (Math.ceil(Math.log2(REQUIRED_SATISFIED_EPS / 8)) + 52);
function saNeedsPreciseAxis(a, aw, b, bw) {
    return Math.abs(a) >= SA_PRECISE_AXIS_SCALE || Math.abs(b) >= SA_PRECISE_AXIS_SCALE
        || Math.abs(aw) >= SA_PRECISE_AXIS_SCALE || Math.abs(bw) >= SA_PRECISE_AXIS_SCALE;
}

function saExactEdgeGapUnits(origin, length, edge) {
    return saRelationUnits(origin) + saRelationUnits(length) - saRelationUnits(edge);
}

/** @param {bigint} units */
function saRoundedSignedUnits(units) {
    return units < 0n ? -saRoundedFraction(-units, SA_RELATION_UNIT) : saRoundedFraction(units, SA_RELATION_UNIT);
}

function saAccurateEdgeGap(origin, length, edge) {
    if (origin === edge) return length;
    if (!Number.isFinite(origin) || !Number.isFinite(length) || !Number.isFinite(edge)) return origin + length - edge;
    // Inferred widths need a correctly rounded intersection even when two
    // compensated residuals straddle the final rounding midpoint.
    return saRoundedSignedUnits(saExactEdgeGapUnits(origin, length, edge));
}

function saAccurateOverlap(a, aw, b, bw) {
    const start = Math.max(a, b);
    return Math.max(0, Math.min(aw, bw, saAccurateEdgeGap(a, aw, start), saAccurateEdgeGap(b, bw, start)));
}

function saNeedsPreciseOverlap(a, aw, b, bw) {
    // The intersection endpoints are invariant when either nonlimiting side
    // changes, including two differently represented but equal exact ends.
    return saNeedsPreciseAxis(Math.max(a, b), 0, Math.min(a + aw, b + bw), 0);
}

function saWallOverlap(a, aw, b, bw) {
    return saNeedsPreciseOverlap(a, aw, b, bw) ? saAccurateOverlap(a, aw, b, bw)
        : Math.max(0, Math.min(a + aw, b + bw) - Math.max(a, b));
}

const SA_CONTACT_EPS_UNITS = saRelationUnits(REQUIRED_SATISFIED_EPS);
function saPositiveWallOverlap(a, aw, b, bw, overlap) {
    if (overlap !== REQUIRED_SATISFIED_EPS) return overlap > REQUIRED_SATISFIED_EPS;
    if (!saNeedsPreciseOverlap(a, aw, b, bw)) return false;
    const aEnd = saRelationUnits(a) + saRelationUnits(aw), bEnd = saRelationUnits(b) + saRelationUnits(bw);
    return (aEnd < bEnd ? aEnd : bEnd) - saRelationUnits(Math.max(a, b)) > SA_CONTACT_EPS_UNITS;
}

function saFacingEdgeAdjacent(origin, length, edge) {
    const end = origin + length;
    if (saNeedsPreciseAxis(end, 0, edge, 0)
        && Number.isFinite(origin) && Number.isFinite(length) && Number.isFinite(edge)) {
        const gap = saExactEdgeGapUnits(origin, length, edge);
        return gap > -SA_CONTACT_EPS_UNITS && gap < SA_CONTACT_EPS_UNITS;
    }
    return Math.abs(end - edge) < REQUIRED_SATISFIED_EPS;
}

function saAxisAdjacent(a, aw, b, bw) {
    return saFacingEdgeAdjacent(a, aw, b) || saFacingEdgeAdjacent(b, bw, a);
}

function sharedWall(A, B) {
    if (A === B || (A.id !== undefined && B.id !== undefined && saBindingKey(A.id) === saBindingKey(B.id))) return 0;
    if (saAxisAdjacent(A.x, A.w, B.x, B.w)) {
        const overlap = saWallOverlap(A.y, A.h, B.y, B.h);
        if (saPositiveWallOverlap(A.y, A.h, B.y, B.h, overlap)) return overlap;
    }
    if (saAxisAdjacent(A.y, A.h, B.y, B.h)) {
        const overlap = saWallOverlap(A.x, A.w, B.x, B.w);
        if (saPositiveWallOverlap(A.x, A.w, B.x, B.w, overlap)) return overlap;
    }
    return 0;
}

function isRoomRectangle(room) {
    return !!room && Number.isFinite(room.x) && Number.isFinite(room.y)
        && room.w > 0 && room.h > 0 && Number.isFinite(room.x + room.w) && Number.isFinite(room.y + room.h);
}

function physicalPairSatisfied(type, room, target, rule, config) {
    if (room === target || !isRoomRectangle(room) || !isRoomRectangle(target)) return false;
    if (room.id !== undefined && target.id !== undefined && saBindingKey(room.id) === saBindingKey(target.id)) return false;
    const length = sharedWall(room, target);
    if (type === "far") return length === 0;
    if (!length) return false;
    if (type === "close") return true;
    const minimum = connectWallRequirement(room, target, rule, config, length, false);
    if (!(length >= minimum - REQUIRED_SATISFIED_EPS)) return false;
    const inferred = rule.cwlByTarget?.get(saBindingKey(target.id)) ?? 0;
    // Apply the existing tolerance once to the original inferred minimum.
    // Adjusting the minimum before subtracting tolerance can admit a wider door.
    return inferred <= minimum || rebasedSharedWall(room, target, length) >= inferred - REQUIRED_SATISFIED_EPS;
}

function isRuleSatisfied(rule, room, layoutMap, globalBounds, config = {}, external = null) {
    rule = captureSaRule(rule, new Map());
    config = captureSaScoreConfig(config);
    const bounds = saWallBounds(globalBounds.w, globalBounds.h);
    return saRuleVerdict(rule, room, layoutMap, bounds, config, external);
}

function saRuleVerdict(rule, room, layoutMap, bounds, config, external) {
    switch (rule.type) {
        case "connect":
        case "close":
        case "far": {
            const targets = rule.target ?? [];
            const ok = id => (room?.id === undefined || saBindingKey(id) !== saBindingKey(room.id)) && physicalPairSatisfied(rule.type, room,
                Object.hasOwn(layoutMap, id) ? layoutMap[id] : external?.[id], rule, config);
            return rule.any ? targets.some(ok) : targets.every(ok);
        }
        case "at":
            bounds = saParentWallBounds(config) ?? bounds;
            return (rule.dir ?? []).every(dir => {
                const margin = saWallMargin(room, dir, bounds, REQUIRED_SATISFIED_EPS);
                return margin === undefined || margin < 0;
            });
        case "not_at":
        case "enclosed": {
            bounds = saParentWallBounds(config) ?? bounds;
            const dirs = rule.dir ?? [];
            if (rule.type === "enclosed" || dirs.includes("edge")) {
                return saWallMargin(room, "edge", bounds, REQUIRED_SATISFIED_EPS) > 0;
            }
            return dirs.every(dir => {
                const margin = saWallMargin(room, dir, bounds, REQUIRED_SATISFIED_EPS);
                return margin === undefined || margin > 0;
            });
        }
        default:
            return true;
    }
}

function requiredConnectPairKey(a, b, symbols) {
    if (typeof a === "symbol" || typeof b === "symbol") {
        const token = id => {
            if (typeof id !== "symbol") return "s" + String(id);
            if (!symbols.has(id)) symbols.set(id, symbols.size);
            return "y" + symbols.get(id);
        };
        a = token(a);
        b = token(b);
        if (a > b) [a, b] = [b, a];
        return "y" + a.length + ":" + a + b;
    }
    a = String(a);
    b = String(b);
    if (a > b) [a, b] = [b, a];
    return a.length + ":" + a + b;
}

// The caller supplies outer rooms from nearest scope to farthest. A declared
// local name shadows every outer binding even in a partial diagnostic layout.
const saCapturedTargetLists = new WeakSet();
function fixedSaTargets(modulesMap, phantoms, ordered = undefined) {
    const external = Object.create(null);
    const captured = saCapturedTargetLists.has(phantoms);
    for (const room of phantoms) {
        const id = room.id;
        if (Object.hasOwn(modulesMap, id) || Object.hasOwn(external, id)) continue;
        let fixed = room;
        if (!captured) {
            // Structured clone only transfers enumerable own data. Capture
            // exactly the geometry visible to the serial solver, on its receiver.
            const { x, y, w, h, centerX, centerY } = room;
            fixed = { id, x, y, w, h, centerX, centerY };
            if ((!Number.isFinite(centerX) || !Number.isFinite(centerY)) && isRoomRectangle(fixed)) {
                if (!Number.isFinite(centerX)) fixed.centerX = x + w / 2;
                if (!Number.isFinite(centerY)) fixed.centerY = y + h / 2;
            }
        }
        external[id] = fixed;
        ordered?.push(fixed);
    }
    return external;
}

function captureSaSolveTargets(modules, phantoms) {
    let targets = phantoms;
    if (!saCapturedTargetLists.has(phantoms)) {
        const local = Object.fromEntries(modules.map(room => [room.id, true]));
        targets = [];
        fixedSaTargets(local, phantoms, targets);
        saCapturedTargetLists.add(targets);
    }
    const pending = saPendingExternalWidths.get(modules);
    if (pending) {
        // Structured clone reads enumerable accessors. Materialize only a width
        // that can apply to a resolved operand. Inactive references disappear
        // from the worker payload without evaluating the source width.
        const visible = new Set(modules.map(room => saBindingKey(room.id)));
        for (const room of targets) visible.add(saBindingKey(room.id));
        const materialized = new Map();
        for (const room of modules) {
            const subject = saBindingKey(room.id);
            for (const rule of room.rules ?? []) {
                const annotation = rule.externalCwl;
                if (!annotation || materialized.has(annotation)) continue;
                const targets = rule.target ?? [];
                if (!rule.any && rule.subjectAny && rule.subjectGroupId !== undefined && targets.some(target => {
                    const id = saBindingKey(target);
                    return id === subject || !visible.has(id);
                })) continue;
                if (targets.some(target => {
                    const id = saBindingKey(target);
                    return (!rule.any || id !== subject) && visible.has(id) && annotation.targets.has(id);
                })) materialized.set(annotation, { targets: annotation.targets, width: annotation.width });
            }
        }
        for (const rule of pending) {
            const annotation = rule.externalCwl;
            if (materialized.has(annotation)) rule.externalCwl = materialized.get(annotation);
            else delete rule.externalCwl;
        }
        saPendingExternalWidths.delete(modules);
    }
    return targets;
}

function saLayoutView(layout, external, modulesMap, expectedCount) {
    const rooms = Object.create(external);
    const bounds = saWallBounds(0, 0);
    let complete = layout.length === expectedCount;
    for (const room of layout) {
        complete &&= Object.hasOwn(modulesMap, room.id) && !Object.hasOwn(rooms, room.id) && isRoomRectangle(room);
        rooms[room.id] = room;
        saExtendWallBounds(bounds, room);
    }
    return { rooms, bounds, complete };
}

// One target-all subject contributes one conjunction. Target-any contributes
// singleton alternatives. A pair is compulsory only if every viable witness
// uses it, which requires a single distinct pair in a target-any subject.
function requiredPairObligations(statement, eligible, compulsoryConnects, symbols, type = null) {
    const mandatory = new Map();
    let viableSubjects = 0;
    let compatible = false;
    for (const member of statement.members) {
        const { id, rule } = member;
        // A heterogeneous subject group is an OR of complete predicates. A
        // viable alternative of another type imposes none of this type's pairs.
        // Still reject missing/self-only relation branches before intersecting.
        if (type !== null && rule.type !== type) {
            let viable = eligible(id);
            if (rule.type === "connect" || rule.type === "close" || rule.type === "far") {
                let hasTarget = false;
                for (const target of rule.target ?? []) {
                    if (saBindingKey(id) === saBindingKey(target) || !eligible(target)) {
                        if (!rule.any) { viable = false; break; }
                        continue;
                    }
                    hasTarget = true;
                }
                if (rule.any && !hasTarget) viable = false;
            }
            if (viable) {
                viableSubjects++;
                mandatory.clear();
                if (compulsoryConnects) compatible = true;
            }
            continue;
        }
        // Once the intersection is empty, later viable subjects cannot restore
        // a compulsory pair. Still inspect their eligibility and far conflicts.
        const needPairs = viableSubjects === 0 || mandatory.size > 0 || (compulsoryConnects && !compatible);
        const pairs = needPairs ? new Map() : null;
        let viable = eligible(id), hasTarget = false;
        for (const target of rule.target ?? []) {
            if (saBindingKey(id) === saBindingKey(target) || !eligible(target)) {
                if (!rule.any) { viable = false; break; }
                continue;
            }
            hasTarget = true;
            if (pairs) pairs.set(requiredConnectPairKey(id, target, symbols), target);
            else if (typeof id === "symbol" || typeof target === "symbol") {
                // Preserve the shared symbol numbering used by later statements.
                requiredConnectPairKey(id, target, symbols);
            }
        }
        if (!viable || (rule.any && !hasTarget)) continue;
        viableSubjects++;
        if (compulsoryConnects && !compatible) {
            compatible = farCanAvoidConnections(rule.any, pairs, compulsoryConnects);
        }
        if (rule.any && pairs && pairs.size > 1) {
            mandatory.clear();
        } else if (viableSubjects === 1) {
            for (const [key, target] of pairs) mandatory.set(key, [{ id, target, rule }]);
        } else {
            for (const [key, witnesses] of mandatory) {
                if (pairs.has(key)) witnesses.push({ id, target: pairs.get(key), rule });
                else mandatory.delete(key);
            }
        }
    }
    return { mandatory, viable: viableSubjects > 0, compatible };
}

function farCanAvoidConnections(any, pairs, compulsoryConnects) {
    for (const pair of pairs.keys()) {
        const blocked = compulsoryConnects.has(pair);
        if (any && !blocked) return true;
        if (!any && blocked) return false;
    }
    return !any;
}

/** @param {(string|symbol)[]} [keys] */
function prepareRequiredScope(modulesMap, external, delivered = null, keys = Reflect.ownKeys(modulesMap)) {
    const bySubject = new Map();
    const groups = new Map();
    const connects = new Set();
    const fars = new Set();
    for (const key of keys) {
        if (delivered && !Object.hasOwn(delivered, key)) continue;
        const mod = modulesMap[key];
        if (!mod) continue;
        const id = mod.id ?? (delivered && Object.hasOwn(delivered, key) ? delivered[key].id : key);
        if (delivered && !Object.hasOwn(delivered, id)) continue;
        for (const [index, original] of (mod.rules ?? []).entries()) {
            if (!original.required) continue;
            const rule = normalizedRuleCopy(original);
            const grouped = rule.subjectAny && rule.subjectGroupId !== undefined;
            let statement = grouped ? groups.get(rule.subjectGroupId) : null;
            if (!statement) {
                statement = { members: [], grouped, residual: null, protectedPairs: null };
                if (grouped) groups.set(rule.subjectGroupId, statement);
            }
            if (rule.type === "connect") connects.add(statement);
            if (rule.type === "far") fars.add(statement);
            const member = { id, original: original[SA_AUTHORED_OPERANDS] ?? original, rule, statement };
            statement.members.push(member);
            const subjectKey = saBindingKey(id);
            if (!bySubject.has(subjectKey)) bySubject.set(subjectKey, new Map());
            bySubject.get(subjectKey).set(index, member);
        }
    }
    const scope = { bySubject, external, count: keys.length };
    if (!connects.size || !fars.size) return scope;
    const eligible = id => delivered ? isRoomRectangle(delivered[id])
        : Object.hasOwn(modulesMap, id) || isRoomRectangle(external[id]);
    const compulsoryConnects = new Set();
    const symbols = new Map();
    for (const statement of connects) {
        statement.protectedPairs = requiredPairObligations(statement, eligible, null, symbols, "connect").mandatory;
        for (const pair of statement.protectedPairs.keys()) compulsoryConnects.add(pair);
    }
    const compulsoryFars = new Set();
    if (compulsoryConnects.size) {
        for (const statement of fars) {
            const { mandatory, viable, compatible } = requiredPairObligations(statement, eligible, compulsoryConnects, symbols, "far");
            for (const pair of mandatory.keys()) compulsoryFars.add(pair);
            if (!viable || compatible) continue;
            // Every physical alternative conflicts. Only independent conditions
            // common to all alternatives remain hard. An empty residual is exempt.
            statement.residual = [];
            for (const [key, witnesses] of mandatory) {
                if (!compulsoryConnects.has(key)) statement.residual.push(witnesses[0]);
            }
        }
    }
    for (const statement of connects) {
        for (const key of statement.protectedPairs.keys()) {
            if (!compulsoryFars.has(key)) statement.protectedPairs.delete(key);
        }
    }
    return scope;
}

// Scoring and whole-layout diagnostics own their binding tables. An
// impossible conjunction cannot use an exterior width on an earlier seam.
// The standalone leaf instead resolves its caller's live targets in order.
function saCapturedRuleVerdict(rule, room, rooms, bounds, config, external) {
    if (rule.type === "connect" && !rule.any && rule.subjectAny && rule.subjectGroupId !== undefined && room
        && !(rule.target ?? []).every(id => distinctSaOperand(room, rooms[id], id))) return false;
    return saRuleVerdict(rule, room, rooms, bounds, config, external);
}

function requiredStatementVerdict(statement, rooms, bounds, config, external) {
    if (statement.residual) {
        if (!statement.residual.length) return null;
        return statement.residual.every(({ id, target, rule }) => physicalPairSatisfied("far", rooms[id], rooms[target], rule, config));
    }
    return statement.members.some(({ id, rule }) => saCapturedRuleVerdict(rule, rooms[id], rooms, bounds, config, external));
}

function failedRequiredStatement(member, rooms, config) {
    const { id, original, statement } = member;
    const violation = { roomId: rooms[id]?.id ?? id, type: member.rule.type, target: original.target, dir: original.dir };
    if (statement.residual) violation.target = statement.residual.map(witness => witness.target);
    if (statement.grouped) {
        violation.subjectAny = true;
        violation.roomIds = [...new Set(statement.members.map(subject => rooms[subject.id]?.id ?? subject.id))];
        const targets = new Set(member.rule.target ?? []);
        const initialSize = targets.size;
        for (const subject of statement.members) {
            for (const target of subject.rule.target ?? []) targets.add(target);
        }
        if (targets.size > initialSize) violation.target = [...targets];
    }
    for (const witnesses of statement.protectedPairs?.values() ?? []) {
        if (witnesses.some(({ id, target, rule }) => physicalPairSatisfied("connect", rooms[id], rooms[target], rule, config))) continue;
        const { id: subject, target: b } = witnesses[0];
        const a = rooms[subject]?.id ?? subject;
        (violation.failedConnectFarPairs ??= []).push(String(a) < String(b) ? [a, b] : [b, a]);
        violation.connectFarConflict = true;
    }
    return violation;
}

function checkRequiredSatisfied(layout, modulesMap, phantoms = [], config = {}, prepared = null) {
    if (!layout?.length) return [];
    const external = prepared?.external ?? fixedSaTargets(modulesMap, phantoms);
    const view = saLayoutView(layout, external, modulesMap, prepared?.count);
    let keys;
    if (!prepared) {
        keys = saReportModuleKeys(modulesMap);
        modulesMap = captureSaModulesById(modulesMap, layout.map(room => room.id));
        config = captureSaScoreConfig(config);
    }
    const scope = view.complete ? prepared : prepareRequiredScope(modulesMap, external, view.rooms, keys);
    const unsatisfied = [];
    const groups = new Map();
    const evaluate = member => {
        if (requiredStatementVerdict(member.statement, view.rooms, view.bounds, config, external) === false) {
            unsatisfied.push(failedRequiredStatement(member, view.rooms, config));
        }
    };
    // Preserve layout order for ungrouped failures and first appearance order
    // for the grouped failures appended afterwards.
    for (const room of layout) {
        for (const member of scope.bySubject.get(saBindingKey(room.id))?.values() ?? []) {
            if (member.statement.grouped) {
                if (!groups.has(member.statement)) groups.set(member.statement, member);
            } else {
                evaluate(member);
            }
        }
    }
    for (const member of groups.values()) evaluate(member);
    return unsatisfied;
}

/**
 * Phase 3: Augmented Cost Function (Topological Penalties)
 */
function calculateTopologicalPenalties(layout, modulesMap, globalBounds, config = {}, connectWeightMultiplier = 1, uwm = 1, layoutMap = null, phantoms = []) {
    let rootW, rootH;
    let cfg = config;
    let cwm = connectWeightMultiplier;
    let u = uwm;
    let lMap = layoutMap;
    let phs = phantoms;

    if (globalBounds && typeof globalBounds === "object") {
        rootW = globalBounds.w;
        rootH = globalBounds.h;
    } else {
        rootW = globalBounds;
        rootH = arguments[3];
        cfg = arguments[4] || {};
        cwm = arguments[5] !== undefined ? arguments[5] : 1;
        u = arguments[6] !== undefined ? arguments[6] : 1;
        lMap = arguments[7];
        phs = arguments[8] || [];
    }

    const rooms = Object.assign(Object.create(fixedSaTargets(modulesMap, phs)), lMap);
    for (const room of layout) rooms[room.id] = room;
    modulesMap = captureSaModulesById(modulesMap, layout.map(room => room.id));
    cfg = saPublicRuleConfig(cfg, modulesMap);
    return scoreLayoutTopology(layout, modulesMap, rootW, rootH, cfg, cwm, u, rooms);
}

// CWC counts any positive overlap. A rounded endpoint equal to the other
// start can hide a positive sub-ULP span even at ordinary coordinates.
function saCwcOverlap(a, aw, b, bw) {
    if (a === b) return true;
    const start = a < b ? a : b, length = a < b ? aw : bw, other = a < b ? b : a;
    const end = start + length;
    if (end !== other) return end > other;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(length) && Number.isSafeInteger(other)) return false;
    return saExactEdgeGapUnits(start, length, other) > 0n;
}

function saCwcNeighbors(a, b) {
    return (saAxisAdjacent(a.x, a.w, b.x, b.w) && saCwcOverlap(a.y, a.h, b.y, b.h))
        || (saAxisAdjacent(a.y, a.h, b.y, b.h) && saCwcOverlap(a.x, a.w, b.x, b.w));
}

// A sparse projection can count each unordered pair once without building
// four face indexes. Abandon the probe after four candidate visits per room
// in total, before charging or checking any pair.
function saCwcTryProjection(layout, indices, axis, size, shortfalls) {
    const order = indices.slice().sort((a, b) => layout[a][axis] - layout[b][axis]);
    const stops = new Uint32Array(order.length);
    let candidates = 0;
    for (let a = 0; a < order.length; a++) {
        const room = layout[order[a]], end = room[axis] + room[size];
        const upper = end + REQUIRED_SATISFIED_EPS + Math.abs(end) * Number.EPSILON;
        let b = a + 1;
        while (b < order.length && layout[order[b]][axis] <= upper) {
            if (++candidates > 4 * order.length) return false;
            b++;
        }
        stops[a] = b;
    }
    const counts = new Uint32Array(layout.length);
    for (let a = 0; a < order.length; a++) {
        const i = order[a];
        for (let b = a + 1; b < stops[a]; b++) {
            const j = order[b];
            if (counts[i] >= shortfalls[i] && counts[j] >= shortfalls[j]) continue;
            if (layout[i] !== layout[j] && saCwcNeighbors(layout[i], layout[j])) { counts[i]++; counts[j]++; }
        }
    }
    for (const i of indices) shortfalls[i] = Math.max(0, shortfalls[i] - counts[i]);
    return true;
}

// Place close facing coordinates in the same band. A query crosses only a
// few bands even when thousands of different coordinates lie within tolerance.
// Perpendicular wall intervals in each band form a balanced, augmented tree.
function saCwcFacePad(edge) {
    return REQUIRED_SATISFIED_EPS + (Math.abs(edge) + REQUIRED_SATISFIED_EPS) * (2 * Number.EPSILON);
}

function saCwcIndexIntervals(walls, low, high) {
    const middle = low + Math.floor((high - low) / 2), wall = walls[middle];
    const left = low < middle ? saCwcIndexIntervals(walls, low, middle) : wall;
    const right = middle + 1 < high ? saCwcIndexIntervals(walls, middle + 1, high) : wall;
    wall.maxEnd = Math.max(wall.end, left.maxEnd, right.maxEnd);
    wall.minEdge = Math.min(wall.edge, left.minEdge, right.minEdge);
    wall.maxEdge = Math.max(wall.edge, left.maxEdge, right.maxEdge);
    return wall;
}

function saCwcFaces(layout, indices, axis, size, along, span, far) {
    const walls = [];
    for (const i of indices) {
        const room = layout[i], edge = far ? room[axis] + room[size] : room[axis];
        if (Number.isFinite(edge)) {
            const start = room[along], end = start + room[span];
            walls.push({ i, edge, start, end, maxEnd: end, minEdge: edge, maxEdge: edge });
        }
    }
    walls.sort((a, b) => a.edge - b.edge);
    const bands = [];
    let band;
    for (const wall of walls) {
        if (!band || wall.edge > band.limit) {
            band = { first: wall.edge, last: wall.edge, limit: wall.edge + saCwcFacePad(wall.edge), walls: [] };
            bands.push(band);
        }
        band.last = wall.edge;
        band.walls.push(wall);
    }
    for (const group of bands) {
        if (group.walls.length < 2) continue;
        group.walls.sort((a, b) => a.start - b.start || a.edge - b.edge);
        saCwcIndexIntervals(group.walls, 0, group.walls.length);
    }
    return { bands, axis, size, along, span, far, walls, firstByRoom: new Uint32Array(layout.length) };
}

function saCwcFacingIndexes(layout, indices, axis, size, along, span) {
    const near = saCwcFaces(layout, indices, axis, size, along, span, false);
    const far = saCwcFaces(layout, indices, axis, size, along, span, true);
    // Opposite positions are already sorted. Locate every query's first band
    // in one forward pass per direction.
    for (const [face, opposite] of [[near, far], [far, near]]) {
        let first = 0;
        for (const wall of opposite.walls) {
            const minEdge = wall.edge - saCwcFacePad(wall.edge);
            while (first < face.bands.length && face.bands[first].last < minEdge) first++;
            face.firstByRoom[wall.i] = first;
        }
    }
    near.walls = far.walls = null;
    return [near, far];
}

function saCwcVisitIntervals(walls, low, high, minEdge, maxEdge, start, end, visit) {
    const middle = low + Math.floor((high - low) / 2), wall = walls[middle];
    if (walls[low].start > end || wall.maxEnd < start || wall.maxEdge < minEdge || wall.minEdge > maxEdge) return false;
    if (wall.start <= end && wall.end >= start && wall.edge >= minEdge && wall.edge <= maxEdge && visit(wall.i)) return true;
    return (low < middle && saCwcVisitIntervals(walls, low, middle, minEdge, maxEdge, start, end, visit))
        || (middle + 1 < high && saCwcVisitIntervals(walls, middle + 1, high, minEdge, maxEdge, start, end, visit));
}

function saCwcVisitFace(face, room, i, visit) {
    // A near-face index is queried with this room's far face and conversely.
    const edge = face.far ? room[face.axis] : room[face.axis] + room[face.size];
    if (!Number.isFinite(edge)) return false;
    const pad = saCwcFacePad(edge), minEdge = edge - pad, maxEdge = edge + pad;
    const start = room[face.along], end = start + room[face.span], bands = face.bands;
    for (let pos = face.firstByRoom[i]; pos < bands.length; pos++) {
        const band = bands[pos];
        if (band.first > maxEdge) break;
        if (saCwcVisitIntervals(band.walls, 0, band.walls.length, minEdge, maxEdge, start, end, visit)) return true;
    }
    return false;
}

function saCwcShortfalls(layout, modules, config) {
    let shortfalls, demanded = 0;
    for (let i = 0; i < layout.length; i++) {
        const count = modules[layout[i].id]?.cwc ?? config.cwc ?? 0;
        if (count > 0) {
            shortfalls ??= new Float64Array(layout.length);
            shortfalls[i] = count;
            demanded++;
        }
    }
    if (!shortfalls) return null;
    const keys = layout.map(room => room.id === undefined ? room : saBindingKey(room.id));
    const indices = [];
    for (let i = 0; i < layout.length; i++) {
        const { x, y, w, h } = layout[i];
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
            && w > 0 && h > 0) indices.push(i);
    }
    if (demanded <= Math.ceil(Math.log2(layout.length + 1))) {
        const neighbors = new Set();
        for (const i of indices) {
            if (!shortfalls[i]) continue;
            neighbors.clear();
            for (const j of indices) {
                if (keys[i] === keys[j] || layout[i] === layout[j]) continue;
                if (saCwcNeighbors(layout[i], layout[j])) neighbors.add(keys[j]);
                if (neighbors.size >= shortfalls[i]) break;
            }
            shortfalls[i] = Math.max(0, shortfalls[i] - neighbors.size);
        }
        return shortfalls;
    }

    if (new Set(keys).size === keys.length && (saCwcTryProjection(layout, indices, "x", "w", shortfalls)
        || saCwcTryProjection(layout, indices, "y", "h", shortfalls))) return shortfalls;
    const faces = [...saCwcFacingIndexes(layout, indices, "x", "w", "y", "h"),
        ...saCwcFacingIndexes(layout, indices, "y", "h", "x", "w")];
    // One stamp per record and canonical ID, even when every room touches
    // every other room. A failed alias cannot mask a later qualifying record.
    const seenRooms = new Uint32Array(layout.length), seenIds = new Map();
    for (const i of indices) {
        const required = shortfalls[i];
        if (!required) continue;
        const stamp = i + 1, room = layout[i];
        seenIds.set(keys[i], stamp);
        let count = 0;
        const visit = j => {
            if (seenRooms[j] === stamp) return false;
            seenRooms[j] = stamp;
            if (seenIds.get(keys[j]) === stamp || room === layout[j] || !saCwcNeighbors(room, layout[j])) return false;
            seenIds.set(keys[j], stamp);
            return ++count >= required;
        };
        for (const face of faces) if (saCwcVisitFace(face, room, i, visit)) break;
        shortfalls[i] = Math.max(0, required - count);
    }
    return shortfalls;
}

function saCwcCharge(shortfall, cwm) {
    const base = shortfall * PENALTIES.CONNECT_BASE;
    if (Number.isFinite(base) || !Number.isFinite(shortfall) || !(Math.abs(cwm) < 1)) return base * cwm;
    // The unweighted amount can overflow before a small multiplier reduces it.
    const numerator = saRelationUnits(shortfall) * saRelationUnits(Math.abs(cwm)) * BigInt(PENALTIES.CONNECT_BASE);
    return Math.sign(cwm) * saRoundedFraction(numerator, SA_RELATION_UNIT * SA_RELATION_UNIT);
}

function scoreLayoutTopology(layout, modulesMap, rootW, rootH, cfg, cwm, u, lMap, bounds = saWallBounds(rootW, rootH)) {
    let penalty = 0;
    const canvasDiagSq = rootW * rootW + rootH * rootH;
    const canvasDiag = saScopeDiagonal(rootW, rootH, canvasDiagSq);

    let subjectAnyMinMap;
    const shortfalls = saCwcShortfalls(layout, modulesMap, cfg);
    for (let i = 0; i < layout.length; i++) {
        const room = layout[i];
        const mod = modulesMap[room.id];
        if (shortfalls?.[i] > 0) penalty += saCwcCharge(shortfalls[i], cwm);

        if (!mod || !mod.rules) {
            continue;
        }

        for (let j = 0; j < mod.rules.length; j++) {
            const rule = normalizedRuleCopy(mod.rules[j]);
            const p = calculateRulePenalty(room, rule, mod, lMap, bounds, cfg, cwm, u, canvasDiagSq, canvasDiag);

            if (rule.subjectAny && rule.subjectGroupId !== undefined) {
                subjectAnyMinMap ??= new Map();
                const prev = subjectAnyMinMap.get(rule.subjectGroupId);
                if (prev === undefined || lowerSaMinimum(p, prev)) {
                    subjectAnyMinMap.set(rule.subjectGroupId, p);
                }
            } else {
                penalty += p ?? 0;
            }
        }
    }

    if (subjectAnyMinMap) {
        for (const p of subjectAnyMinMap.values()) penalty += p ?? 0;
    }

    return penalty;
}

function saRuleDirections(dir) {
    if (dir === undefined || Array.isArray(dir)) return dir;
    const text = typeof dir === "string" ? dir.trim() : "";
    return text ? text.split(/\s+/) : [];
}

const SA_RULE_METADATA = ["type", "any", "required", "weight", "cwl", "subjectAny", "subjectGroupId",
    "crossBoundary", "insideFrontage", "reportOrigin", "cwlByTarget", "externalCwl"];
const SA_MODULE_FIELDS = ["id", "cwc", "sideMin", "area", "areaMin", "w", "h", "ratio", "ratioMax", "curve"];
const SA_SCORE_CONFIG = ["cwc", "cwl", "sideMin", "sideMinFlexible", "ratioMax", "areaMin", "sideMax",
    "canvasW", "canvasH", "canvasFlexible", "_farCutoffFraction", "_physicalParentWalls"];
const SA_SOLVE_CONFIG = [...SA_SCORE_CONFIG, "k", "iter", "seed", "initial_t", "min_t", "cooling_rate",
    "restarts", "requiredMaxRetries", "forceWorkers", "disableWorkers"];

// Public diagnostic inputs can have inherited accessors and private fields.
// Read each field on its source receiver only when a consumer needs it, then
// replace the accessor on this invocation's record with the observed data.
function saInputField(record, key, read) {
    Object.defineProperty(record, key, { configurable: true, enumerable: true, get() {
        const value = read();
        Object.defineProperty(record, key, { configurable: true, enumerable: true, value });
        return value;
    } });
}

function saInputFields(source, keys) {
    const record = Object.create(null);
    for (const key of keys) {
        if (key in source) saInputField(record, key, () => source[key]);
    }
    return record;
}

const SA_AUTHORED_OPERANDS = Symbol("authored SA rule operands");
function captureSaRule(source, copies) {
    const rule = saInputFields(source, SA_RULE_METADATA);
    const authored = Object.create(null);
    Object.defineProperty(rule, SA_AUTHORED_OPERANDS, { value: authored });
    if ("externalCwl" in source) saInputField(rule, "externalCwl", () => {
        const exterior = source.externalCwl;
        if (exterior == null || copies.has(exterior)) return exterior == null ? exterior : copies.get(exterior);
        const targets = exterior.targets;
        if (!copies.has(targets)) copies.set(targets, new Set(targets));
        const captured = { targets: copies.get(targets) };
        saInputField(captured, "width", () => exterior.width);
        copies.set(exterior, captured);
        return captured;
    });
    if ("cwlByTarget" in source) saInputField(rule, "cwlByTarget", () => {
        const widths = source.cwlByTarget;
        if (widths == null) return widths;
        if (!copies.has(widths)) copies.set(widths, new Map(widths));
        return copies.get(widths);
    });
    for (const key of ["target", "dir"]) {
        if (!(key in source)) continue;
        saInputField(authored, key, () => {
            const value = source[key];
            if (!Array.isArray(value)) return value;
            if (!copies.has(value)) copies.set(value, Array.from(value));
            return copies.get(value);
        });
        saInputField(rule, key, () => {
            const value = authored[key];
            if (key === "dir") return saRuleDirections(value);
            return value === undefined || Array.isArray(value) ? value : [value];
        });
    }
    return rule;
}

function captureSaModulesById(source, ids, observation = null) {
    const modules = Object.create(null);
    const captured = observation?.modules ?? modules;
    const ruleCopies = observation?.ruleCopies ?? new WeakMap();
    const operands = observation?.operands ?? new WeakMap();
    for (const id of ids) {
        if (Object.hasOwn(modules, id)) continue;
        if (!Object.hasOwn(captured, id)) {
            if (!Object.hasOwn(source, id)) continue;
            const module = source[id];
            if (!module) {
                if (observation) captured[id] = null;
                continue;
            }
            const record = saInputFields(module, SA_MODULE_FIELDS);
            saInputField(record, "rules", () => Array.from(module.rules ?? [], rule => {
                if (!ruleCopies.has(rule)) ruleCopies.set(rule, captureSaRule(rule, operands));
                return ruleCopies.get(rule);
            }));
            captured[id] = record;
        }
        if (captured[id]) modules[id] = captured[id];
    }
    return modules;
}

function captureSaScoreConfig(config) {
    const captured = saInputFields(config, SA_SCORE_CONFIG);
    saParentWallFrames.set(captured, null);
    return captured;
}

function saPlainFields(source, keys) {
    const copy = {};
    for (const key of keys) if (key in source) copy[key] = source[key];
    return copy;
}

// A solve can cross awaits and native workers. All consumers use the same own
// data properties captured on the source receiver, including inherited fields.
const saCapturedSolveConfigs = new WeakSet();
function captureSaSolveConfig(config) {
    if (!config || typeof config !== "object") throw new TypeError("SA config must be an object");
    if (saCapturedSolveConfigs.has(config)) return config;
    const copied = saPlainFields(config, SA_SOLVE_CONFIG);
    saCapturedSolveConfigs.add(copied);
    saParentWallFrames.set(copied, null);
    return copied;
}

function saScopeRuleConfig(config, modules) {
    if (config._farCutoffFraction !== undefined || !modules.some(module => module?.rules?.some(rule =>
        rule.type === "connect" && !rule.required && rule.reportOrigin !== "derived-inside-frontage-guide"))) return config;
    const scoped = Object.create(config, { _farCutoffFraction: { value: FAR_CUTOFF_FRACTION_WITH_SOFT_CONNECT } });
    if (saParentWallFrames.has(config)) saParentWallFrames.set(scoped, null);
    return scoped;
}

function saPublicRuleConfig(config, modulesMap) {
    return saScopeRuleConfig(captureSaScoreConfig(config), Reflect.ownKeys(modulesMap).map(key => modulesMap[key]));
}

function saReportModuleKeys(source) {
    // Keep ordinary source ordinals, even when earlier declarations are absent
    // from a partial layout. Own hidden declarations follow in source order.
    return [...Object.keys(source), ...Reflect.ownKeys(source).filter(key =>
        typeof key === "symbol" || !Object.prototype.propertyIsEnumerable.call(source, key))];
}

// Snapshot accessor-backed metadata on its original receiver. Independent
// solver and Worker copies need own data fields even for inherited accessors.
function copySaRuleMetadata(rule, copy) {
    for (const key of SA_RULE_METADATA) {
        if (!Object.hasOwn(copy, key) && key in rule) copy[key] = rule[key];
    }
    return copy;
}

function normalizedRuleCopy(rule) {
    if (rule[SA_AUTHORED_OPERANDS]) return rule;
    const { target, dir } = rule;
    const normalizedTarget = target === undefined || Array.isArray(target) ? target : [target];
    const normalizedDir = saRuleDirections(dir);
    if (normalizedTarget === target && normalizedDir === dir) return rule;
    return copySaRuleMetadata(rule, { target: normalizedTarget, dir: normalizedDir });
}

function saReportName(id) {
    const name = String(id);
    return name.includes("[") || name.includes("]") || /[\s,"\\]/u.test(name) ? JSON.stringify(name) : name;
}

function formatRulePredicate(rule) {
    let relationship;
    if (rule.type === "enclosed") {
        relationship = "enclosed";
    } else if (rule.type === "at" || rule.type === "not_at") {
        const verb = rule.type === "not_at" ? "not at" : "at";
        relationship = `${verb} ${(rule.dir ?? []).join(" ")}`;
    } else {
        const targets = rule.target ?? [];
        const targetText = targets.length === 1 ? saReportName(targets[0]) : `[${targets.map(saReportName).join(", ")}]`;
        relationship = `${rule.type}${rule.any ? " any" : ""} ${targetText}`;
    }

    const options = [];
    if (rule.weight !== undefined && rule.weight !== 1) {
        options.push(`weight=${rule.weight}`);
    }
    if (rule.cwl !== undefined) {
        options.push(`cwl=${rule.cwl}`);
    }
    if (rule.required) {
        options.push("required");
    }
    return `${relationship}${options.length ? ` ${options.join(" ")}` : ""}`;
}

function ruleReportOrigin(rule) {
    if (rule.reportOrigin) {
        return rule.reportOrigin;
    }
    if (rule.insideFrontage) {
        return "derived-inside-frontage";
    }
    return "dsl";
}

function addSaTargetParticipants(ids, operands, layoutMap) {
    for (const id of operands ?? []) {
        const target = layoutMap[id];
        ids.add(target?.id === undefined ? id : target.id);
    }
}

function sameSaReportPredicate(a, b) {
    if (a === b) return true;
    if (a.type !== b.type || !!a.any !== !!b.any || !!a.required !== !!b.required
        || (a.weight ?? 1) !== (b.weight ?? 1) || a.cwl !== b.cwl) return false;
    const directions = a.type === "at" || a.type === "not_at";
    const left = directions ? a.dir : a.target, right = directions ? b.dir : b.target;
    if (left === right) return true;
    return (left?.length ?? 0) === (right?.length ?? 0)
        && (!left?.length || left.every((value, index) => value === right[index]));
}

function sortedSaParticipantIds(ids) {
    return [...ids].sort((left, right) => {
        const a = String(left), b = String(right);
        return a < b ? -1 : a > b ? 1 : 0;
    });
}

// A subject disjunction needs every viable branch's bound. Only its floor
// witness contributes distance details to the report.
function requiredFarFloor(row, layoutMap, bounds, details) {
    const { room, rule } = row;
    const { w, h, square, diag, diagonal } = bounds;
    if (rule.type !== "far" || !rule.required || !(diagonal > 0)
        || !Number.isFinite(room.centerX) || !Number.isFinite(room.centerY)
        || room.centerX < 0 || room.centerX > w || room.centerY < 0 || room.centerY > h) return undefined;
    const weight = effectiveRuleWeight(rule, 1);
    const localFloor = saDistanceRulePrice(0, 0, w, h, w, h, square, diag, rule, weight, 1, 0, 0);
    let minimum, sum = 0, count = 0;
    for (const id of rule.target ?? []) {
        const target = layoutMap[id];
        if (!target || (rule.any && !distinctSaOperand(room, target, id))) continue;
        const x = target.centerX, y = target.centerY;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
        const external = !Object.hasOwn(layoutMap, id);
        let floor = localFloor, limit = diagonal;
        if (external) {
            const cornerX = Math.abs(w - x) > Math.abs(x) ? w : 0;
            const cornerY = Math.abs(h - y) > Math.abs(y) ? h : 0;
            floor = saDistanceRulePrice(cornerX, cornerY, x, y, w, h, square, diag, rule, weight, 1, 0, 0);
            if (details) limit = Math.hypot(cornerX - x, cornerY - y);
        } else if (x < 0 || x > w || y < 0 || y > h) {
            return undefined;
        }
        if (!(floor >= 0)) return undefined;
        if (!rule.any) sum += floor;
        else if (lowerSaMinimum(floor, minimum)) {
            minimum = floor;
            if (details) details.target = target.id === undefined ? id : target.id;
        }
        count++;
        if (details) details.floorTerms.push({
            target: id,
            centerDistance: Math.hypot(room.centerX - x, room.centerY - y),
            maximumCenterDistance: limit,
            maximumDistanceBasis: external ? "farthest-scope-corner-from-fixed-external-target" : "scope-canvas-diagonal",
        });
    }
    if (!count) return undefined;
    const floor = rule.any ? minimum : sum;
    if (floor > row.penalty && Number.isFinite(row.penalty)) {
        const roundoff = Math.max(Number.MIN_VALUE, 8 * Number.EPSILON * floor);
        if (!Number.isFinite(floor) || floor - row.penalty > roundoff) return undefined;
        return row.penalty;
    }
    return floor;
}

function saFarWitness(row, selector) {
    const witness = { memberId: row.id, subject: row.room.id, text: saMemberText(row) };
    if (Object.hasOwn(selector, "target")) witness.target = selector.target;
    return witness;
}

function saMemberText(row) {
    return `${saReportName(row.room.id)} ${formatRulePredicate(row.rule)}`;
}

function requiredFarPenaltyDecomposition(floorRow, priceRow, layoutMap, bounds, penalty, showWitnesses) {
    if (!floorRow || floorRow.rule.type !== "far" || !floorRow.rule.required || !Number.isFinite(penalty)) return null;
    const details = { floorTerms: [] };
    let irreduciblePenalty = requiredFarFloor(floorRow, layoutMap, bounds, details);
    if (!Number.isFinite(irreduciblePenalty)) return null;
    if (irreduciblePenalty > penalty) {
        const roundoff = Math.max(Number.MIN_VALUE, 8 * Number.EPSILON * irreduciblePenalty);
        if (irreduciblePenalty - penalty > roundoff) return null;
        irreduciblePenalty = penalty;
    }
    let reduciblePenalty = penalty - irreduciblePenalty;
    if (irreduciblePenalty + reduciblePenalty !== penalty) {
        // Only a rounded subtraction can lose additivity. Choose the smaller
        // certified floor when moving the residual to a representable endpoint.
        if (penalty - reduciblePenalty > irreduciblePenalty) {
            reduciblePenalty = Math.min(penalty, reduciblePenalty + Math.max(Number.MIN_VALUE, Number.EPSILON * reduciblePenalty));
        }
        irreduciblePenalty = penalty - reduciblePenalty;
    }
    const split = {
        mode: "required-inverse-distance-floor",
        penaltyFormula: "requiredWeight * 1000000 / (1 + centerDistance / canvasDiagonal)",
        aggregation: floorRow.rule.any ? "minimum-over-resolved-targets" : "sum-over-resolved-targets",
        distanceBasis: "room-center-to-target-center",
        boundedSubjectAssumption: "subject center lies within scope bounds",
        requiredWeight: effectiveRuleWeight(floorRow.rule, 1),
        penaltyScale: PENALTIES.CONNECT_BASE,
        canvasDiagonal: bounds.diagonal,
        resolvedTargetCount: details.floorTerms.length,
        floorTerms: details.floorTerms,
        irreduciblePenalty,
        reduciblePenalty,
    };
    if (showWitnesses) {
        split.penaltyWitness = saFarWitness(priceRow, priceRow);
        split.floorWitness = saFarWitness(floorRow, details);
    }
    return split;
}

function finishSaSubjectGroup(group, layoutMap, bounds, totalCost) {
    const { rows, entry } = group;
    const first = rows[0];
    const subjects = [], participants = new Set(), seenOperands = new Set();
    let priceRow, hardRow, homogeneous = true, type = first.rule.type, origin = ruleReportOrigin(first.rule);
    for (const row of rows) {
        subjects.push(row.room.id);
        participants.add(row.room.id);
        const operands = row.rule.target;
        if (operands && !seenOperands.has(operands)) {
            addSaTargetParticipants(participants, operands, layoutMap);
            seenOperands.add(operands);
        }
        if (lowerSaMinimum(row.penalty, priceRow?.penalty)) priceRow = row;
        if (row.rule.required) hardRow = row;
        if (row.rule.type !== type) type = "subject-any";
        if (ruleReportOrigin(row.rule) !== origin) origin = "mixed";
        homogeneous &&= sameSaReportPredicate(first.rule, row.rule);
    }
    let text, members;
    if (homogeneous) {
        text = `any [${subjects.map(saReportName).join(", ")}] ${formatRulePredicate(first.rule)}`;
    } else {
        members = rows.map(row => ({ id: row.id, subject: row.room.id, text: saMemberText(row) }));
        text = members.map(member => `(${member.text})`).join(" or ");
    }
    const penalty = priceRow?.penalty ?? 0;
    Object.assign(entry, { text, subjects, participants: sortedSaParticipantIds(participants), type,
        required: !!hardRow, satisfied: hardRow ? hardRow.satisfied : rows.some(row => row.satisfied),
        penalty, percentOfTotal: saPenaltyPercent(penalty, totalCost), origin });
    if (members) entry.members = members;
    if (!hardRow || !priceRow || !Number.isFinite(penalty)) return;

    let floorRow, minimum;
    for (const row of rows) {
        if (row.penalty === undefined) continue;
        const floor = requiredFarFloor(row, layoutMap, bounds);
        if (floor === undefined) return;
        if (lowerSaMinimum(floor, minimum)) { minimum = floor; floorRow = row; }
    }
    const split = requiredFarPenaltyDecomposition(floorRow, priceRow, layoutMap, bounds, penalty,
        rows.length > 1 || (priceRow.rule.any && priceRow.rule.target?.length > 1));
    if (split) entry.farPenaltyDecomposition = split;
}

function saPenaltyPercent(penalty, totalCost) {
    if (!(totalCost > 0)) return 0;
    const ratio = penalty / totalCost;
    if (penalty !== 0 && Number.isFinite(penalty) && Number.isFinite(totalCost) && Math.abs(ratio) < SA_MIN_NORMAL) {
        // Dividing first can erase a representable final percentage or round a
        // subnormal ratio too early. Reports are collected outside the hot loop.
        return Math.sign(penalty) * saRoundedFraction(saRelationUnits(Math.abs(penalty)) * 100n, saRelationUnits(totalCost));
    }
    return ratio * 100;
}

function calculateRuleScores(layout, modulesMap, globalBounds, config = {}, totalCost = 0, topologicalPenalty = undefined, phantoms = []) {
    const external = fixedSaTargets(modulesMap, phantoms);
    const view = saLayoutView(layout, external, modulesMap, undefined);
    const keys = saReportModuleKeys(modulesMap);
    modulesMap = captureSaModulesById(modulesMap, layout.map(room => room.id));
    config = saPublicRuleConfig(config, modulesMap);
    const shortfalls = saCwcShortfalls(layout, modulesMap, config);
    let unreported = 0;
    if (shortfalls) {
        for (const shortfall of shortfalls) if (shortfall > 0) unreported += saCwcCharge(shortfall, 1);
    }
    const layoutMap = view.rooms;
    const bounds = globalBounds == null ? view.bounds : saWallBounds(globalBounds.w, globalBounds.h);
    const { w: rootW, h: rootH } = bounds;
    const canvasDiagSq = rootW * rootW + rootH * rootH;
    const canvasDiag = saScopeDiagonal(rootW, rootH, canvasDiagSq);
    const farBounds = { w: rootW, h: rootH, square: canvasDiagSq, diag: canvasDiag, diagonal: Math.hypot(rootW, rootH) };
    const scope = prepareRequiredScope(modulesMap, external, layoutMap, keys);
    const verdicts = new Map();
    const entries = [];
    const subjectAnyGroups = new Map();
    for (let moduleIndex = 0; moduleIndex < keys.length; moduleIndex++) {
        const key = keys[moduleIndex];
        const mod = modulesMap[key];
        if (!mod) continue;
        const id = mod.id ?? key;
        const room = layoutMap[id];
        if (!Object.hasOwn(layoutMap, id)) {
            continue;
        }
        for (let ruleIndex = 0; ruleIndex < (mod.rules ?? []).length; ruleIndex++) {
            const member = scope.bySubject.get(saBindingKey(id))?.get(ruleIndex);
            const rule = member?.rule ?? normalizedRuleCopy(mod.rules[ruleIndex]);
            const row = { id: `rule:${moduleIndex}:${ruleIndex}`, rule, room };
            row.penalty = calculateRulePenalty(room, rule, mod, layoutMap, bounds, config, 1, 1, canvasDiagSq, canvasDiag,
                rule.type === "far" && rule.required && rule.any ? row : undefined);
            let satisfied;
            if (rule.required) {
                const { statement } = member;
                if (!verdicts.has(statement)) {
                    verdicts.set(statement, requiredStatementVerdict(statement, layoutMap, bounds, config, external));
                }
                satisfied = verdicts.get(statement);
            } else {
                satisfied = saCapturedRuleVerdict(rule, room, layoutMap, bounds, config, external);
            }

            row.satisfied = satisfied;
            if (rule.subjectAny && rule.subjectGroupId !== undefined) {
                let group = subjectAnyGroups.get(rule.subjectGroupId);
                if (!group) {
                    const id = typeof rule.subjectGroupId === "number" ? `group:${rule.subjectGroupId}`
                        : `group-member:${moduleIndex}:${ruleIndex}`;
                    group = { entry: { id }, rows: [] };
                    subjectAnyGroups.set(rule.subjectGroupId, group);
                    entries.push(group.entry);
                }
                group.rows.push(row);
                continue;
            }

            const participants = new Set([room.id]);
            addSaTargetParticipants(participants, rule.target, layoutMap);
            const penalty = row.penalty ?? 0;
            const entry = {
                id: row.id,
                text: rule.subjectAny ? `any [${saReportName(room.id)}] ${formatRulePredicate(rule)}` : saMemberText(row),
                subjects: [room.id],
                participants: sortedSaParticipantIds(participants),
                type: rule.type,
                required: !!rule.required,
                satisfied,
                penalty,
                percentOfTotal: saPenaltyPercent(penalty, totalCost),
                origin: ruleReportOrigin(rule),
            };
            const split = requiredFarPenaltyDecomposition(row, row, layoutMap, farBounds, penalty, rule.any && rule.target?.length > 1);
            if (split) entry.farPenaltyDecomposition = split;
            entries.push(entry);
        }
    }

    for (const group of subjectAnyGroups.values()) finishSaSubjectGroup(group, layoutMap, farBounds, totalCost);

    const reportedPenalty = entries.reduce((sum, entry) => sum + entry.penalty, 0);
    return {
        totalCost,
        topologicalPenalty: topologicalPenalty === undefined ? reportedPenalty + unreported : topologicalPenalty,
        reportedPenalty,
        unreportedTopologicalPenalty: unreported,
        weightSemantics: advisoryWeightSemantics(),
        rules: entries,
    };
}

function saHasRequiredTreeBoundary(rule) {
    return rule.type === "at" && rule.required && !(rule.subjectAny && rule.subjectGroupId !== undefined);
}

const NORTH_EDGE = 1, SOUTH_EDGE = 2, EAST_EDGE = 4, WEST_EDGE = 8;

/**
 * Phase 1.5: Fast-Fail Topological Boundary Check on built tree.
 * Replaces NPE re-traversal — reuses the tree already built in evaluateCost.
 */
function checkBoundariesOnTree(node, north, south, east, west, modulesMap) {
    if (north && typeof north === "object") {
        const boundaries = north;
        modulesMap = south;
        north = boundaries.north;
        south = boundaries.south;
        east = boundaries.east;
        west = boundaries.west;
    }

    const edges = (north ? NORTH_EDGE : 0) | (south ? SOUTH_EDGE : 0) | (east ? EAST_EDGE : 0) | (west ? WEST_EDGE : 0);
    return saWalkBoundaries(node, edges, modulesMap, SA_TREE_RECURSION_LIMIT);
}

function saWalkBoundaries(node, edges, modulesMap, remaining) {
    let pending = null;
    while (true) {
        if (node.type !== "leaf") {
            // A horizontal cut hides south on the left and north on the right.
            // A vertical cut hides east on the left and west on the right.
            const horizontal = node.type === "H";
            const leftEdges = edges & ~(horizontal ? SOUTH_EDGE : EAST_EDGE);
            const rightEdges = edges & ~(horizontal ? NORTH_EDGE : WEST_EDGE);
            if (remaining > 0) {
                if (!saWalkBoundaries(node.left, leftEdges, modulesMap, remaining - 1)) return false;
                node = node.right;
                edges = rightEdges;
            } else {
                pending = { parent: node, edges: rightEdges, next: pending };
                node = node.left;
                edges = leftEdges;
            }
            continue;
        }
        const mod = modulesMap[node.id];
        if (mod?.rules) {
            for (let i = 0; i < mod.rules.length; i++) {
                const rule = mod.rules[i];
                if (!saHasRequiredTreeBoundary(rule)) {
                    continue;
                }
                const dirs = saRuleDirections(rule.dir) ?? [];
                for (let j = 0; j < dirs.length; j++) {
                    const dir = dirs[j];
                    if ((dir === "north" && !(edges & NORTH_EDGE)) || (dir === "south" && !(edges & SOUTH_EDGE))
                        || (dir === "east" && !(edges & EAST_EDGE)) || (dir === "west" && !(edges & WEST_EDGE))
                        || (dir === "edge" && !edges)) return false;
                }
            }
        }
        if (!pending) return true;
        const right = pending;
        pending = right.next;
        node = right.parent.right;
        edges = right.edges;
    }
}

// Composite axes need extra magnitude only when their ordinary sum overflows.
function retainWideShapeAxes(shape, left, right, vertical) {
    if (shape.w === Infinity) {
        const a = saScaledShapeAxis(left, "w"), b = saScaledShapeAxis(right, "w");
        shape.scaledW = vertical ? a + b : Math.max(a, b);
    }
    if (shape.h === Infinity) {
        const a = saScaledShapeAxis(left, "h"), b = saScaledShapeAxis(right, "h");
        shape.scaledH = vertical ? Math.max(a, b) : a + b;
    }
}

/** Linear-time vertical shape-curve merge. */
function mergeVerticalLinear(L, R) {
    const result = [];
    let li = 0;
    let ri = 0;

    while (li < L.length && ri < R.length) {
        const l = L[li];
        const r = R[ri];
        const w = l.w + r.w;
        const h = Math.max(l.h, r.h);
        const point = {
            w: w,
            h: h,
            leftShape: l,
            rightShape: r,
        };
        if (w === Infinity || h === Infinity) retainWideShapeAxes(point, l, r, true);
        result.push(point);

        const order = l.h === Infinity && r.h === Infinity ? l.scaledH - r.scaledH : l.h - r.h;
        if (order > 0) {
            li++;
        } else if (order < 0) {
            ri++;
        } else {
            li++;
            ri++;
        }
    }

    return pruneCurve(result);
}

/**
 * Merges two child curves under H/V operator and prunes to Pareto front.
 * Uses Stockmeyer's linear-time merge algorithm.
 */
function mergeShapes(leftCurve, rightCurve, op) {
    if (op === "V") {
        return mergeVerticalLinear(leftCurve, rightCurve);
    }

    // Descending widths are the horizontal analogue of descending heights in
    // the vertical merge. Keep original child references without transposes.
    const result = [];
    let li = leftCurve.length - 1, ri = rightCurve.length - 1;
    while (li >= 0 && ri >= 0) {
        const left = leftCurve[li], right = rightCurve[ri];
        const point = { w: Math.max(left.w, right.w), h: left.h + right.h, leftShape: left, rightShape: right };
        if (point.w === Infinity || point.h === Infinity) retainWideShapeAxes(point, left, right, false);
        result.push(point);
        const order = left.w === Infinity && right.w === Infinity ? left.scaledW - right.scaledW : left.w - right.w;
        if (order > 0) li--;
        else if (order < 0) ri--;
        else { li--; ri--; }
    }
    return pruneCurve(result.reverse());
}

function buildNpeLeaf(token, position, modulesMap) {
    const id = npeRoomId(token);
    const curve = modulesMap[id].curve.map(c => ({ w: c.w, h: c.h, id }));
    return { type: "leaf", id, curve, npePos: position };
}

/**
 * Bottom-up Stockmeyer shape-curve build over the full NPE.
 * Returns { tree, positionMap }: positionMap[i] is the node created at NPE position i.
 */
function buildTreeFresh(npe, modulesMap) {
    const stack = [];
    const positionMap = new Array(npe.length);
    for (let i = 0; i < npe.length; i++) {
        const item = npe[i];
        let node;
        if (isOperand(item)) {
            node = buildNpeLeaf(item, i, modulesMap);
        } else {
            const right = stack.pop();
            const left = stack.pop();
            node = {
                type: item,
                left,
                right,
                curve: mergeShapes(left.curve, right.curve, item),
                npePos: i,
            };
        }
        positionMap[i] = node;
        stack.push(node);
    }
    return { tree: stack[0], positionMap };
}

/**
 * Incremental shape-curve rebuild. Reuses cached subtrees whose descendants are unaffected.
 *
 * `dirtyPositions` lists NPE indices whose content was directly mutated by the move:
 *   - M1 (operand-operand swap): the two swapped indices.
 *   - M2 (operator chain complement): every flipped operator index.
 *   - M3 (operand-operator swap): the two swapped indices.
 *   - M4 (long-range operand swap): the two swapped indices.
 *
 * A node is rebuilt if its NPE position is in dirty, OR any descendant is dirty (curve changes
 * propagate up). Otherwise the cached node from prevPositionMap is reused by reference.
 *
 * Reuse safety: when both popped children at NPE position j are non-dirty, they are cached
 * references that match what the previous tree popped at j (stack depth and unchanged-NPE
 * tail guarantee identity), so prevPositionMap[j] is structurally equivalent and reusable.
 */
function buildTreeIncremental(prevPositionMap, npe, dirtyPositions, modulesMap) {
    const dirty = new Set(dirtyPositions);
    const stack = [];
    const dirtyStack = [];
    const positionMap = new Array(npe.length);

    for (let i = 0; i < npe.length; i++) {
        const item = npe[i];
        let node, nodeDirty;

        if (isOperand(item)) {
            if (dirty.has(i)) {
                node = buildNpeLeaf(item, i, modulesMap);
                nodeDirty = true;
            } else {
                node = prevPositionMap[i];
                nodeDirty = false;
            }
        } else {
            const right = stack.pop();
            const left = stack.pop();
            const rightDirty = dirtyStack.pop();
            const leftDirty = dirtyStack.pop();
            const childDirty = leftDirty || rightDirty;
            if (dirty.has(i) || childDirty) {
                node = {
                    type: item,
                    left,
                    right,
                    curve: mergeShapes(left.curve, right.curve, item),
                    npePos: i,
                };
                nodeDirty = true;
            } else {
                node = prevPositionMap[i];
                nodeDirty = false;
            }
        }
        positionMap[i] = node;
        stack.push(node);
        dirtyStack.push(nodeDirty);
    }
    return { tree: stack[0], positionMap };
}

/**
 * Evaluates the Floorplan Cost.
 * Performs a bottom-up Stockmeyer shape curve merge and top-down coordinate assignment.
 *
 * Optional `treeBundle` ({tree, positionMap}) lets callers reuse a pre-built tree (e.g. from
 * incremental rebuild). When omitted, a fresh tree is built from `npe`.
 */
/**
 * O(1) part of evaluateLayoutCost (area + aspectPenalty + canvasPenalty). Both
 * topologicalPenalty and roomPenalty are non-negative, so this is a valid lower
 * bound on the full cost — lets evaluateCost's rootShape sweep skip a shape
 * without assigning coordinates or running the topological/room passes.
 */
function computeBaseCost(rootW, rootH, config, cwm) {
    const canvasW = config.canvasW || 500;
    const canvasH = config.canvasH || 500;
    const area = rootW * rootH;
    const aspect = Math.max(rootW / rootH, rootH / rootW);
    const aspectPenalty = aspect > 2.0 ? (aspect - 2.0) * PENALTIES.ASPECT : 0;

    const overW = Math.max(0, rootW - canvasW);
    const overH = Math.max(0, rootH - canvasH);
    let canvasPenalty = 0;
    if ((overW > 0 || overH > 0) && cwm !== 0) {
        const canvasSq = canvasW * canvasW + canvasH * canvasH;
        const overSq = overW * overW + overH * overH;
        const ratioSq = overSq / canvasSq;
        if (Number.isFinite(canvasSq) && canvasSq >= SA_MIN_NORMAL && Number.isFinite(overSq)
            && overSq >= SA_MIN_NORMAL && ratioSq >= SA_MIN_NORMAL && Number.isFinite(ratioSq * PENALTIES.CANVAS)) {
            canvasPenalty = ratioSq * PENALTIES.CANVAS * cwm;
        } else {
            // The absolute squares can overflow or lose precision before their ratio.
            const scale = Math.max(canvasW, canvasH);
            const canvasNorm = Math.hypot(canvasW / scale, canvasH / scale);
            const relative = Math.hypot(overW / scale, overH / scale) / canvasNorm;
            const weight = Math.sqrt(PENALTIES.CANVAS) * Math.sqrt(Math.abs(cwm));
            const preweight = (!Number.isFinite(relative) && weight < 1)
                || (relative < SA_MIN_NORMAL && weight > 1);
            const weighted = preweight
                ? Math.hypot((overW * weight) / scale, (overH * weight) / scale) / canvasNorm : relative * weight;
            canvasPenalty = Math.sign(cwm) * weighted * weighted;
        }
    }

    return { area, aspectPenalty, canvasPenalty, total: area + aspectPenalty + canvasPenalty };
}

function effectiveRoomGeometryLimits(roomModule, config = {}, unprepared = false) {
    // Initialization assigns the unsized default explicitly. Only standalone
    // delivered-layout diagnostics can receive definitions before that step.
    const ratioMax = roomModule.ratio ? Infinity : (roomModule.ratioMax ?? config.ratioMax
        ?? (unprepared && roomModule.area == null && roomModule.curve == null
            && !(roomModule.w != null && roomModule.h != null) ? 6 : 3));
    return {
        ratioMax,
        sideMin: roomModule.sideMin ?? (config.sideMinFlexible ? 0 : (config.sideMin ?? 0)),
        areaMin: roomModule.areaMin ?? config.areaMin ?? 0,
        sideMax: config.sideMax ?? Infinity,
    };
}

// A rounded product can conceal a floor miss, or move its measured shortfall
// across the reporting tolerance. Common integer rectangles and unit axes
// already have an exact product. Infinity exceeds every finite area floor.
function saAreaProductCanRound(w, h, area) {
    return Number.isFinite(area) && w !== 1 && h !== 1
        && !(Number.isSafeInteger(area) && Number.isInteger(w) && Number.isInteger(h));
}

function saNearAreaTolerance(area, deficit, tolerance) {
    return area < SA_MIN_NORMAL || Math.abs(deficit - tolerance) <= 4 * Number.EPSILON * Math.max(area, tolerance);
}

function saAreaShortfallExceeds(w, h, floor, tolerance) {
    if (!(floor > tolerance) || !Number.isFinite(floor)) return false;
    const area = w * h, deficit = floor - area;
    if (saNearAreaTolerance(area, deficit, tolerance) && saAreaProductCanRound(w, h, area)) {
        return (saRelationUnits(floor) - saRelationUnits(tolerance)) * SA_RELATION_UNIT > saRelationUnits(w) * saRelationUnits(h);
    }
    return deficit > tolerance || (deficit === tolerance && saSumResidual(floor, -area, deficit) > 0);
}

function saRelativeSizePrice(miss, reference) {
    const q = miss / reference;
    return (q + q * q) * PENALTIES.ROOM_SIZE_LIMIT;
}

function exceptionalRoomGeometryPenalty(w, h, requestedArea, limits, cwm, ordinary) {
    const { ratioMax, sideMin, areaMin, sideMax } = limits;
    if (!(w > 0 && h > 0) || !Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(cwm)
        || (requestedArea && !Number.isFinite(requestedArea))
        || (!Number.isFinite(ratioMax) && ratioMax !== Infinity) || !Number.isFinite(sideMin)) return ordinary;
    const W = saRelationUnits(w), H = saRelationUnits(h), unit = SA_RELATION_UNIT;
    let numerator = 0n, denominator = 1n;
    /** @param {bigint} n @param {bigint} d @param {bigint} scale */
    function add(n, d, scale) {
        if (n === 0n) return;
        numerator = numerator * d + n * scale * denominator;
        denominator *= d;
    }
    /** @param {bigint} miss @param {bigint} reference */
    function addRelative(miss, reference, weight = PENALTIES.ROOM_SIZE_LIMIT) {
        if (miss > 0n) add(miss * (reference + miss), reference * reference, BigInt(weight));
    }
    if (requestedArea) {
        let difference = W * H - saRelationUnits(requestedArea) * unit;
        if (difference < 0n) difference = -difference;
        add(difference, 2n * unit * unit, 1n); // AREA_MISFIT = 1/2
    }
    if (ratioMax !== Infinity) {
        const short = W < H ? W : H, long = W < H ? H : W;
        const d = short * unit;
        const excess = long * unit - short * saRelationUnits(ratioMax);
        addRelative(excess, d, PENALTIES.ROOM_ASPECT);
    }
    if (sideMin > 0) {
        const minimum = saRelationUnits(sideMin);
        addRelative(minimum - W, minimum);
        addRelative(minimum - H, minimum);
    }
    if (areaMin > 0 && Number.isFinite(areaMin)) {
        const minimum = saRelationUnits(areaMin) * unit;
        addRelative(minimum - W * H, minimum);
    }
    if (sideMax > 0 && Number.isFinite(sideMax)) {
        const maximum = saRelationUnits(sideMax);
        addRelative(W - maximum, W);
        addRelative(H - maximum, H);
    }
    return Math.sign(cwm) * saRoundedFraction(numerator * saRelationUnits(Math.abs(cwm)), denominator * unit);
}

function calculateRoomGeometryPenalty(room, roomModule, config = {}, cwm = 1) {
    if (cwm === 0) return 0;
    let penalty = 0;
    const { w, h } = room;
    const roomArea = w * h, requestedArea = roomModule.area;
    let areaDifference = 0;
    if (requestedArea) {
        areaDifference = Math.abs(roomArea - requestedArea);
        penalty += areaDifference * PENALTIES.AREA_MISFIT;
    }

    const limits = effectiveRoomGeometryLimits(roomModule, config);
    const { ratioMax, sideMin, areaMin, sideMax } = limits;
    const roomAspect = Math.max(w / h, h / w);
    // An authored fixed ratio disables the soft aspect limit, even when the
    // delivered aspect itself exceeds the finite numeric range.
    const aspectExcess = ratioMax === Infinity ? 0 : Math.max(0, roomAspect - ratioMax);
    penalty += (aspectExcess + aspectExcess * aspectExcess) * PENALTIES.ROOM_ASPECT;

    if (sideMin > 0) {
        const shortWidthRatio = Math.max(0, sideMin - w) / sideMin;
        const shortHeightRatio = Math.max(0, sideMin - h) / sideMin;
        penalty += (
            shortWidthRatio + shortWidthRatio * shortWidthRatio
            + shortHeightRatio + shortHeightRatio * shortHeightRatio
        ) * PENALTIES.ROOM_SIZE_LIMIT;
    }
    let preciseFloor = false;
    if (areaMin > 0 && areaMin >= roomArea && Number.isFinite(areaMin)) {
        const deficit = areaMin - roomArea;
        if (deficit > 0) penalty += saRelativeSizePrice(deficit, areaMin);
        // A price needs the size of the deficit, even when its sign is clear.
        // Recover the product if cancellation loses half its significand or
        // its rounding can change the delivered diagnostic at the same floor.
        preciseFloor = (deficit <= roomArea * 2 ** -26 || saNearAreaTolerance(roomArea, deficit, GEOMETRY_EPSILON))
            && saAreaProductCanRound(w, h, roomArea);
    }
    if (sideMax > 0 && sideMax < Infinity) {
        if (w > sideMax) penalty += saRelativeSizePrice(w - sideMax, w);
        if (h > sideMax) penalty += saRelativeSizePrice(h - sideMax, h);
    }

    const ordinary = penalty * cwm;
    const low = 4 * SA_MIN_NORMAL, high = Number.MAX_VALUE / 4;
    const magnitude = Math.abs(ordinary), multiplier = Math.abs(cwm);
    let exceptional = preciseFloor || !Number.isFinite(penalty) || !Number.isFinite(ordinary)
        || (penalty > 0 && penalty <= low) || penalty >= high
        || (penalty > 0 && magnitude <= low) || magnitude >= high;
    if (requestedArea) {
        // An exact product has at most 106 significant bits. At these tiny
        // scales, rounded equality can hide a subnormal half-area residual.
        exceptional ||= roomArea <= 2 ** -915 || (areaDifference > 0 && areaDifference <= low);
        if (areaDifference === 0) {
            const hiddenPriceBound = roomArea * Number.EPSILON * multiplier * PENALTIES.AREA_MISFIT;
            // The same 106-bit product lattice bounds a nonzero half-area
            // residual from below; an upper bound cannot exclude underflow.
            const minimumHiddenPrice = roomArea * 2 ** -107 * multiplier;
            exceptional ||= hiddenPriceBound >= high || minimumHiddenPrice <= low;
        }
    }
    if (ratioMax !== Infinity && roomAspect === ratioMax) {
        // A huge ratio can round onto its limit before a real excess is
        // squared. An extreme multiplier can restore that hidden charge.
        const excessBound = roomAspect * Number.EPSILON;
        const priceBound = (excessBound + excessBound * excessBound) * PENALTIES.ROOM_ASPECT;
        const weightedBound = priceBound * multiplier;
        const minimumHiddenPrice = roomAspect * 2 ** -107 * PENALTIES.ROOM_ASPECT * multiplier;
        exceptional ||= roomAspect > Math.sqrt(Number.MAX_VALUE) || priceBound >= high
            || weightedBound >= high || minimumHiddenPrice <= low;
    }
    if (!exceptional) return ordinary;
    return exceptionalRoomGeometryPenalty(w, h, requestedArea, limits, cwm, ordinary);
}

function countDeliveredGeometryViolations(layout, modulesMap, config = {}) {
    const modules = captureSaModulesById(modulesMap, layout.map(room => room.id));
    return saCountGeometryViolations(layout, modules, captureSaScoreConfig(config));
}

function saCountGeometryViolations(layout, modulesMap, config) {
    let violations = 0;
    for (const room of layout) {
        if (!Object.hasOwn(modulesMap, room.id)) continue;
        const roomModule = modulesMap[room.id];
        if (roomModule && saRoomViolatesGeometry(room, effectiveRoomGeometryLimits(roomModule, config, true))) violations++;
    }
    return violations;
}

function saRoomViolatesGeometry(room, { ratioMax, sideMin, areaMin, sideMax }, details = null) {
    const aspect = Math.max(room.w / room.h, room.h / room.w);
    const aspectExcess = ratioMax === Infinity ? 0 : aspect - ratioMax;
    const violatesAspect = aspectExcess > GEOMETRY_EPSILON;
    const side = Math.min(room.w, room.h), sideShort = sideMin - side;
    const violatesSideMin = sideShort > GEOMETRY_EPSILON;
    let violatesSideMax = false;
    if (sideMax > 0 && sideMax < Infinity) {
        const longest = Math.max(room.w, room.h), excess = longest - sideMax;
        violatesSideMax = excess > GEOMETRY_EPSILON
            || (excess === GEOMETRY_EPSILON && saSumResidual(longest, -sideMax, excess) > 0);
    }
    const violatesSideOrAspect = violatesAspect || violatesSideMin || violatesSideMax;
    if (violatesSideOrAspect && !details) return true;
    const violatesAreaMin = areaMin > 0 && saAreaShortfallExceeds(room.w, room.h, areaMin, GEOMETRY_EPSILON);
    if (details) Object.assign(details, { aspect, side, aspectExcess, sideShort, violatesAspect, violatesSideMin, violatesSideMax, violatesAreaMin });
    return violatesSideOrAspect || violatesAreaMin;
}

function measureDeliveredRoomGeometry(room, limits) {
    const details = Object.create(null);
    saRoomViolatesGeometry(room, limits, details);
    return details;
}

/** @typedef {{total: number, area: number, aspectPenalty: number, canvasPenalty: number, topologicalPenalty: number, roomPenalty: number}} LayoutCostBreakdown */

/**
 * @overload
 * @param {Array} layout
 * @param {number} rootW
 * @param {number} rootH
 * @param {Object} modulesMap
 * @param {Object} config
 * @param {number} cwm
 * @param {number} uwm
 * @param {Array} phantoms
 * @param {Object | null} layoutMap
 * @param {true} onlyTotal
 * @returns {number}
 */
/**
 * @overload
 * @param {Array} layout
 * @param {number} rootW
 * @param {number} rootH
 * @param {Object} modulesMap
 * @param {Object} [config]
 * @param {number} [cwm]
 * @param {number} [uwm]
 * @param {Array} [phantoms]
 * @param {Object | null} [layoutMap]
 * @param {false} [onlyTotal]
 * @param {ReturnType<typeof saWallBounds>} [bounds]
 * @returns {LayoutCostBreakdown}
 */
/**
 * Score a fully-assigned layout against the cost function. Used both inside the
 * rootShape sweep and by the post-SA slack-redistribution check.
 * `rootW, rootH` are the outer bounds the layout fills (rootShape for SA picks,
 * canvas for redistributed layouts).
 */
function evaluateLayoutCost(layout, rootW, rootH, modulesMap, config = {}, cwm = 1, uwm = 1, phantoms = [], layoutMap = null, onlyTotal = false, bounds = undefined) {
    const { area, aspectPenalty, canvasPenalty } = computeBaseCost(rootW, rootH, config, cwm);

    let lMap = layoutMap;
    if (!lMap) {
        lMap = Object.create(fixedSaTargets(modulesMap, phantoms));
        for (const room of layout) lMap[room.id] = room;
    }
    const topologicalPenalty = scoreLayoutTopology(layout, modulesMap, rootW, rootH, config, cwm, uwm, lMap, bounds);

    let roomPenalty = 0;
    for (let i = 0; i < layout.length; i++) {
        const room = layout[i];
        const m = modulesMap[room.id];
        if (!m) {
            continue;
        }
        roomPenalty += calculateRoomGeometryPenalty(room, m, config, cwm);
    }

    const total = area + aspectPenalty + canvasPenalty + topologicalPenalty + roomPenalty;
    if (onlyTotal) {
        return total;
    }
    return { total, area, aspectPenalty, canvasPenalty, topologicalPenalty, roomPenalty };
}

function evaluateCost(npe, modulesMap, config = {}, connectWeightMultiplier = 1, treeBundle = null, uwm = 1, hasAtRules = true, phantoms = [], layoutArray = null, layoutMap = null) {
    const observeTree = !!treeBundle || !!(layoutArray && layoutMap);
    const usedRooms = new Set();
    if (!treeBundle) {
        const indexed = [];
        if (!readNormalizedNpe(npe, indexed)) throw new RangeError("Invalid NPE: expected one complete normalized slicing tree");
        npe = indexed;
        for (let i = 0; i < npe.length; i++) {
            const token = npe[i];
            if (isOperator(token)) continue;
            const key = saBindingKey(npeRoomId(token));
            if (!Object.hasOwn(modulesMap, key)) throw new RangeError(`Unknown NPE room ID '${String(key)}'`);
            if (usedRooms.has(key)) throw new RangeError(`Duplicate NPE room ID '${String(key)}'`);
            usedRooms.add(key);
        }
    } else {
        const pending = [treeBundle.tree];
        while (pending.length) {
            const node = pending.pop();
            if (node.type === "leaf") usedRooms.add(node.id);
            else pending.push(node.right, node.left);
        }
    }
    if (layoutArray && layoutMap) {
        for (const room of layoutArray) usedRooms.add(room.id);
    }
    // Every original declaration still shadows exterior data, including unused
    // local bindings. Capture used modules once before curve and rule intake.
    const targets = [];
    const external = fixedSaTargets(modulesMap, phantoms, targets);
    saCapturedTargetLists.add(targets);
    const observation = observeTree ? { source: modulesMap, modules: Object.create(null),
        ruleCopies: new WeakMap(), operands: new WeakMap(), config: captureSaScoreConfig(config) } : null;
    modulesMap = captureSaModulesById(modulesMap, usedRooms, observation);
    if (!treeBundle) {
        const shapeModules = Object.create(null);
        for (let i = 0; i < npe.length; i++) {
            const token = npe[i];
            if (isOperator(token)) continue;
            const key = saBindingKey(npeRoomId(token));
            const curve = usableSaCurve(key, modulesMap[key].curve);
            // Normalize actual tree leaves only. Extra coordinate-cache rooms
            // can be scored without reading or validating an unused curve.
            shapeModules[key] = { curve: npe.length > 1 ? pruneCurve(curve) : curve };
        }
        treeBundle = buildTreeFresh(npe, shapeModules);
    }
    config = saPublicRuleConfig(observation?.config ?? config, modulesMap);
    // Keep caller-owned local room objects as the in-place destinations.
    if (layoutArray && layoutMap) {
        layoutMap = Object.assign(Object.create(external), layoutMap);
        for (const room of layoutArray) layoutMap[room.id] = room;
    }
    return evaluateNpeCost(npe, modulesMap, config, connectWeightMultiplier, treeBundle, uwm, hasAtRules, targets, layoutArray, layoutMap, observation, true);
}

// A structural exposure bit cannot decide a physical pin within the contact
// tolerance: thin intervening rooms and rounded delivered edges both matter.
function saRequiredBoundaryPins(root, modulesMap) {
    const ids = [], checks = [], pending = [root];
    while (pending.length) {
        const node = pending.pop();
        if (node.type !== "leaf") { pending.push(node.right, node.left); continue; }
        ids.push(node.id);
        for (const rule of modulesMap[node.id]?.rules ?? []) {
            if (saHasRequiredTreeBoundary(rule)) checks.push({ id: node.id, rule });
        }
    }
    return checks.length ? { ids, checks } : null;
}

function saPhysicalBoundaryValid(pins, rooms, bounds = null, config = null) {
    if (!pins) return true;
    if (config) bounds = saParentWallBounds(config) ?? bounds;
    const infer = !bounds;
    bounds ??= saWallBounds(0, 0);
    for (const id of pins.ids) {
        const room = rooms[id];
        if (!isRoomRectangle(room)) return false;
        if (infer) saExtendWallBounds(bounds, room);
    }
    return pins.checks.every(({ id, rule }) => saRuleVerdict(rule, rooms[id], rooms, bounds, {}, null));
}

// Caller-supplied trees may replace a sibling while its left shape is read.
// Observe the writer's actual leaves for that public path; cache-only rooms
// still enter its existing cost but cannot change physical pin bounds.
function saObservedBoundaryValid(observed, modulesMap, bounds = null, config = null) {
    const checks = [];
    for (const { id, room } of observed) {
        for (const rule of modulesMap[id]?.rules ?? []) {
            if (saHasRequiredTreeBoundary(rule)) checks.push({ room, rule });
        }
    }
    // This flag represents boundary pins, not general geometry validity. A
    // public no-pin evaluation keeps its existing zero-width/Infinity behavior.
    if (!checks.length) return { valid: true, hasPins: false };
    if (config) bounds = saParentWallBounds(config) ?? bounds;
    const infer = !bounds;
    bounds ??= saWallBounds(0, 0);
    for (const { room } of observed) {
        if (!isRoomRectangle(room)) return { valid: false, hasPins: true };
        if (infer) saExtendWallBounds(bounds, room);
    }
    return { valid: checks.every(({ room, rule }) => saRuleVerdict(rule, room, null, bounds, {}, null)), hasPins: true };
}

function evaluateNpeCost(npe, modulesMap, config = {}, connectWeightMultiplier = 1, treeBundle = null, uwm = 1, hasAtRules = true, phantoms = [], layoutArray = null, layoutMap = null, observation = null, publicDiagnostic = false) {
    if (!treeBundle) {
        treeBundle = buildTreeFresh(npe, modulesMap);
    }
    const rootNode = treeBundle.tree;
    const positionMap = treeBundle.positionMap;
    const rootCurve = rootNode.curve;

    const liveTree = !!observation;
    const pins = hasAtRules && !liveTree ? saRequiredBoundaryPins(rootNode, modulesMap) : null;
    let hadPins = !!pins;
    let bestCost = Infinity;
    let bestRootShape = null;
    let boundaryValid = false, bestRepresentable = false;

    // Score the same strict-canvas compression as before, and admit each
    // candidate using its own delivered physical boundary contacts. Retain the
    // cheapest invalid fallback only when no admissible shape exists.
    const strictCanvas = config.canvasW && config.canvasH && !config.canvasFlexible;
    const canvasW = config.canvasW, canvasH = config.canvasH;
    const cached = layoutArray && layoutMap;
    for (let i = 0; i < rootCurve.length; i++) {
        const rootShape = rootCurve[i];
        const compress = strictCanvas && (rootShape.w > canvasW || rootShape.h > canvasH);
        const scoreW = compress ? canvasW : rootShape.w;
        const scoreH = compress ? canvasH : rootShape.h;
        // An invalid incumbent cannot prune an unchecked admissible shape.
        // Negative public diagnostic multipliers also invalidate this lower bound.
        if (bestRepresentable && boundaryValid && connectWeightMultiplier >= 0
            && computeBaseCost(scoreW, scoreH, config, connectWeightMultiplier).total >= bestCost) continue;
        const layout = cached ? layoutArray : [];
        let rooms = cached ? layoutMap : null;
        const observed = liveTree ? [] : null;
        const representable = saAssignSlicingFrame(rootNode, rootShape, 0, 0, compress ? scoreW : undefined,
            compress ? scoreH : undefined, cached ? null : layout, rooms, observed, !liveTree, publicDiagnostic);
        if (!representable && !publicDiagnostic) continue;
        if (!cached) {
            if (observed) {
                for (const room of layout) observed.push({ id: room.id, room });
            }
            if (pins) {
                rooms = Object.create(null);
                for (const room of layout) rooms[room.id] = room;
            }
        }
        let activeModules = modulesMap, activeConfig = config;
        if (observation) {
            const ids = new Set(observed.map(leaf => leaf.id));
            if (cached) for (const room of layoutArray) ids.add(room.id);
            activeModules = captureSaModulesById(observation.source, ids, observation);
            activeConfig = saPublicRuleConfig(observation.config, activeModules);
        }
        let valid;
        if (liveTree && hasAtRules) {
            const boundary = saObservedBoundaryValid(observed, activeModules, null, activeConfig);
            valid = boundary.valid;
            hadPins ||= boundary.hasPins;
        } else valid = saPhysicalBoundaryValid(pins, rooms, null, activeConfig);
        const cost = cached
            ? evaluateLayoutCost(layout, scoreW, scoreH, activeModules, activeConfig, connectWeightMultiplier, uwm, phantoms, rooms, true)
            : evaluateLayoutCost(layout, scoreW, scoreH, activeModules, activeConfig, connectWeightMultiplier, uwm, phantoms).total;
        // A public no-pin diagnostic can still inspect a complete zero-size or
        // infinite-price result. Actual solving requires a representable frame.
        if (cost < Infinity && (!bestRootShape || (representable && !bestRepresentable)
            || (representable === bestRepresentable && ((valid && !boundaryValid) || (valid === boundaryValid && cost < bestCost))))) {
            bestCost = cost;
            bestRootShape = rootShape;
            boundaryValid = valid;
            bestRepresentable = representable;
        }
    }
    if (!bestRootShape && !hadPins) boundaryValid = true;

    return {
        cost: bestCost,
        rootNode,
        bestShape: bestRootShape,
        valid: boundaryValid,
        positionMap,
    };
}

function mulberry32(a) {
    a >>>= 0;
    return function() {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ t >>> 15, t | 1);
        t ^= t + Math.imul(t ^ t >>> 7, t | 61);
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}

function buildLinearFallback(modules) {
    const npe = [];
    for (let i = 0; i < modules.length; i++) {
        npe.push(npeOperand(modules[i].id));
        if (i > 0) npe.push(i % 2 === 0 ? "H" : "V");
    }
    return npe;
}

// Recursively bisect an ordered id list into a postorder NPE.
// Alternates operators each depth level starting from baseOp at depth 0.
function orderedToNpe(ids, depth = 0, baseOp = "V") {
    if (ids.length <= 1) return ids.map(npeOperand);
    const mid = Math.ceil(ids.length / 2);
    const left = orderedToNpe(ids.slice(0, mid), depth + 1, baseOp);
    const right = orderedToNpe(ids.slice(mid), depth + 1, baseOp);
    const op = depth % 2 === 0 ? baseOp : (baseOp === "V" ? "H" : "V");
    return [...left, ...right, op];
}

// Builds a set of initial NPE candidates informed by at-rules and connect topology.
// Returns only valid NPEs (passes isValidNPE). Caller evaluates and picks best.
function buildInitialCandidates(modules, modulesMap, randomFn) {
    if (!modules.length) return [];
    if (modules.length === 1) return [[npeOperand(modules[0].id)]];
    // Directional poles from at-rules
    const poles = { north: new Set(), south: new Set(), east: new Set(), west: new Set() };
    for (const m of modules) {
        for (const rule of m.rules ?? []) {
            if (rule.type !== "at") {
                continue;
            }
            const dirs = rule.dir ?? [];
            for (const dir of dirs) {
                if (dir in poles) {
                    poles[dir].add(m.id);
                }
            }
        }
    }

    // Connect adjacency (undirected) and degree for hub detection
    const adj = new Map();
    const deg = new Map();
    for (const m of modules) {
        adj.set(m.id, []);
        deg.set(m.id, 0);
    }
    for (const m of modules) {
        for (const rule of m.rules ?? []) {
            if (rule.type !== "connect") {
                continue;
            }
            const targets = rule.target ?? [];
            for (const t of targets) {
                if (!adj.has(t)) {
                    continue;
                }
                adj.get(m.id).push(t);
                adj.get(t).push(m.id);
                deg.set(m.id, (deg.get(m.id) || 0) + 1);
                deg.set(t, (deg.get(t) || 0) + 1);
            }
        }
    }

    let hub = null, maxDeg = 2;
    for (const [id, d] of deg) {
        if (d > maxDeg) {
            maxDeg = d;
            hub = id;
        }
    }

    // BFS order seeded from hub (or first module)
    const startId = hub ?? modules[0].id;
    const bfsOrder = [];
    const visited = new Set([startId]);
    const queue = [startId];
    while (queue.length > 0) {
        const cur = queue.shift();
        bfsOrder.push(cur);
        for (const nb of adj.get(cur) ?? []) {
            if (!visited.has(nb)) {
                visited.add(nb);
                queue.push(nb);
            }
        }
    }
    for (const m of modules) {
        if (!visited.has(m.id)) {
            bfsOrder.push(m.id);
        }
    }

    // Determine primary cut axis from pole counts
    const nsWeight = poles.north.size + poles.south.size;
    const ewWeight = poles.east.size + poles.west.size;
    const baseOp = (nsWeight >= ewWeight && nsWeight > 0) ? "H" : "V";
    const altOp = baseOp === "V" ? "H" : "V";

    // Split ids into pole buckets; rooms in both opposite poles go to neutral
    function splitBuckets(order) {
        const isFirst = id => baseOp === "H" ? poles.north.has(id) : poles.west.has(id);
        const isLast = id => baseOp === "H" ? poles.south.has(id) : poles.east.has(id);
        const first = [], neutral = [], last = [];
        for (const id of order) {
            const f = isFirst(id), l = isLast(id);
            if (f && !l) {
                first.push(id);
            } else if (l && !f) {
                last.push(id);
            } else {
                neutral.push(id);
            }
        }
        return { first, neutral, last };
    }

    function poleSorted(order) {
        const { first, neutral, last } = splitBuckets(order);
        return [...first, ...neutral, ...last];
    }

    function shuffleNeutral(order) {
        const { first, neutral, last } = splitBuckets(order);
        const m = [...neutral];
        for (let i = m.length - 1; i > 0; i--) {
            const j = Math.floor(randomFn() * (i + 1));
            [m[i], m[j]] = [m[j], m[i]];
        }
        return [...first, ...m, ...last];
    }

    const poleOrder = poleSorted(bfsOrder);
    const raw = [
        orderedToNpe(poleOrder, 0, baseOp),
        orderedToNpe(bfsOrder, 0, baseOp),
        orderedToNpe(bfsOrder, 0, altOp),
        orderedToNpe(shuffleNeutral(bfsOrder), 0, baseOp),
        orderedToNpe(shuffleNeutral(bfsOrder), 0, baseOp),
        orderedToNpe(shuffleNeutral(bfsOrder), 0, baseOp),
    ];

    if (hub !== null) {
        const rest = poleSorted(bfsOrder.filter(id => id !== hub));
        const restNpe = orderedToNpe(rest, 0, baseOp);
        raw.push([npeOperand(hub), ...restNpe, "V"]);
        raw.push([...restNpe, npeOperand(hub), "V"]);
    }

    // Deduplicate then drop invalid candidates
    const seen = new Set();
    const candidates = [];
    for (const c of raw) {
        const key = JSON.stringify(c);
        if (!seen.has(key)) {
            seen.add(key);
            if (isValidNPE(c)) {
                candidates.push(c);
            }
        }
    }
    return candidates;
}

function buildRuleIndex(modules) {
    const connectPairs = [];
    const farPairs = [];
    const polePrefs = new Map();
    const moduleIds = new Set(modules.map(module => module.id));
    for (const m of modules) {
        for (const rule of m.rules ?? []) {
            const r = normalizedRuleCopy(rule);
            if (r.type === "connect" || r.type === "far") {
                const targets = r.target ?? [];
                for (const t of targets) {
                    if (!moduleIds.has(t)) {
                        continue;
                    }
                    (r.type === "connect" ? connectPairs : farPairs).push({ a: m.id, b: t });
                }
            } else if (r.type === "at") {
                const dirs = r.dir ?? [];
                for (const d of dirs) {
                    if (d === "north" || d === "west") {
                        polePrefs.set(m.id, "first");
                    } else if (d === "south" || d === "east") {
                        polePrefs.set(m.id, "last");
                    }
                }
            }
        }
    }
    return { connectPairs, farPairs, polePrefs };
}

function applyGuidedMove(npe, randomFn, ruleIdx) {
    const tries = [];
    if (ruleIdx.connectPairs.length) {
        tries.push("connect");
    }
    if (ruleIdx.polePrefs.size) {
        tries.push("pole");
    }
    if (!tries.length) {
        return null;
    }

    const which = tries[Math.floor(randomFn() * tries.length)];

    if (which === "connect") {
        const pair = ruleIdx.connectPairs[Math.floor(randomFn() * ruleIdx.connectPairs.length)];
        const operandIndex = id => npe.findIndex(token => isOperand(token) && npeRoomId(token) === id);
        const ia = operandIndex(pair.a), ib = operandIndex(pair.b);
        if (ia < 0 || ib < 0 || Math.abs(ia - ib) <= 2) {
            return null;
        }
        const hi = Math.max(ia, ib);
        const j = hi - 1;
        if (!isOperand(npe[j])) return null;
        const tmp = npe[hi];
        npe[hi] = npe[j];
        npe[j] = tmp;
        return { type: "M1", positions: [j, hi] };
    }

    // Record ranks once, then retain preference insertion order so the same
    // random draw selects the same proposal, including blocked neighbors.
    const positions = new Map();
    let count = 0;
    for (let pos = 0; pos < npe.length; pos++) {
        const token = npe[pos];
        if (!isOperand(token)) continue;
        const id = npeRoomId(token);
        if (ruleIdx.polePrefs.has(id) && !positions.has(id)) {
            positions.set(id, { pos, rank: count });
        }
        count++;
    }
    const mid = Math.floor(count / 2);
    const candidatesArr = [];
    for (const [id, pref] of ruleIdx.polePrefs) {
        const room = positions.get(id);
        if (room && ((pref === "first" && room.rank > mid) || (pref === "last" && room.rank < mid))) {
            candidatesArr.push({ pos: room.pos, pref });
        }
    }
    if (!candidatesArr.length) {
        return null;
    }
    const { pos, pref } = candidatesArr[Math.floor(randomFn() * candidatesArr.length)];
    const target = pref === "first" ? pos - 1 : pos + 1;
    if (target < 0 || target >= npe.length) {
        return null;
    }
    if (!isOperand(npe[target])) {
        return null;
    }
    const tmp = npe[pos];
    npe[pos] = npe[target];
    npe[target] = tmp;
    return { type: "M1", positions: [Math.min(pos, target), Math.max(pos, target)] };
}

// Web Worker fan-out is used only in a real browser main thread, or when a caller
// explicitly opts in (`forceWorkers`, e.g. bun end-to-end tests). `disableWorkers`
// (set on the config handed to a worker) prevents nested fan-out.
function _shouldUseWorkers(config) {
    if (config.disableWorkers) {
        return false;
    }
    if (config.forceWorkers) {
        return true;
    }
    return typeof Worker !== "undefined" && typeof document !== "undefined";
}

function _resolveOptimizerScriptUrl() {
    if (typeof document !== "undefined") {
        const el = document.querySelector("script[src*=\"sa_optimized\"]");
        if (el && "src" in el && typeof el.src === "string" && el.src) {
            return el.src;
        }
        return new URL("sa_optimized.js", document.baseURI).href;
    }
    return _OPTIMIZER_MODULE_PATH;
}

// Run independent SA tasks across a worker pool, returning results in task order.
// Each task is one `_runWithRestarts` invocation; the worker runs it with workers
// disabled so nested fan-out never happens. Aborting terminates all workers.
function _runTasksInWorkers(tasks, signal) {
    return new Promise((resolve, reject) => {
        const results = new Array(tasks.length);
        const workers = [];
        let blobUrl;
        let nextIdx = 0;
        let doneCount = 0;
        let settled = false;

        const finish = (fn, arg) => {
            if (settled) {
                return;
            }
            settled = true;
            if (signal) {
                signal.removeEventListener("abort", onAbort);
            }
            for (const { worker } of workers) {
                worker.terminate();
            }
            if (blobUrl !== undefined) URL.revokeObjectURL(blobUrl);
            fn(arg);
        };

        const onAbort = () => finish(reject, new DOMException("Cancelled", "AbortError"));

        if (signal?.aborted) {
            return onAbort();
        }
        if (!tasks.length) {
            return finish(resolve, results);
        }
        if (signal) {
            signal.addEventListener("abort", onAbort, { once: true });
        }

        const dispatch = (slot, scriptUrl) => {
            if (settled || nextIdx >= tasks.length) {
                return;
            }
            const idx = nextIdx++;
            slot.taskIdx = idx;
            const task = tasks[idx];
            // This also runs from onmessage, outside the Promise executor.
            try {
                slot.worker.postMessage({
                    scriptUrl,
                    modules: task.modules,
                    config: { ...task.config, disableWorkers: true, forceWorkers: false },
                    phantoms: task.phantoms ?? [],
                });
            } catch (error) {
                finish(reject, error);
            }
        };

        try {
            const scriptUrl = _resolveOptimizerScriptUrl();
            // All workers execute the same bootstrap. The pool owns its URL even
            // when a constructor fails before the pool is fully populated.
            blobUrl = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
            const poolSize = Math.min(tasks.length, WORKER_POOL_SIZE);
            for (let i = 0; i < poolSize; i++) {
                const worker = new Worker(blobUrl);
                const slot = { worker, taskIdx: -1 };
                workers.push(slot);
                worker.onmessage = (e) => {
                    if (settled) return;
                    const msg = e.data;
                    if (!msg?.ok) {
                        return finish(reject, new Error("SA worker failed: " + (msg?.error ?? "unknown")));
                    }
                    results[slot.taskIdx] = msg.result;
                    doneCount++;
                    if (doneCount === tasks.length) return finish(resolve, results);
                    dispatch(slot, scriptUrl);
                };
                worker.onerror = (err) => finish(reject, new Error("SA worker error: " + (err?.message ?? err)));
                worker.onmessageerror = () => finish(reject, new Error("SA worker result could not be decoded"));
            }
            for (const slot of workers) dispatch(slot, scriptUrl);
        } catch (error) {
            finish(reject, error);
        }
    });
}

// Keep ordinary eleven-attempt solves in one pool. Large requested searches
// release each ordered window before creating more tasks or retaining results.
async function* workerTaskWindows(count, taskAt, signal) {
    for (let start = 0; start < count;) {
        checkSaAbort(signal);
        const length = Math.min(WORKER_TASK_WINDOW, count - start);
        const tasks = Array.from({ length }, (_, offset) => taskAt(start + offset));
        const results = await _runTasksInWorkers(tasks, signal);
        for (let offset = 0; offset < length; offset++) {
            checkSaAbort(signal);
            yield { index: start + offset, result: results[offset] };
        }
        start += length;
    }
}

// A geometric construction preference for already-sampled parent attempts.
// It never changes authored validity or the requested search budget.
function parentFrontageShortfall(modules, external) {
    const groups = [];
    for (const module of modules) {
        for (const rule of module.rules ?? []) {
            if (rule.reportOrigin === "derived-inside-frontage-guide") {
                groups.push({ parent: saBindingKey(module.id), targets: [...new Set(rule.target.map(saBindingKey))],
                    minimum: rule.cwl - REQUIRED_SATISFIED_EPS });
            }
        }
    }
    if (!groups.length) return null;
    return layout => {
        const rooms = Object.create(external);
        for (const room of layout) rooms[room.id] = room;
        return groups.some(group => {
            const parent = rooms[group.parent];
            if (!isRoomRectangle(parent)) return false;
            let available = 0;
            for (const id of group.targets) {
                const target = rooms[id];
                if (!isRoomRectangle(target)) return false;
                const xOverlap = Math.min(parent.x + parent.w, target.x + target.w) - Math.max(parent.x, target.x);
                const yOverlap = Math.min(parent.y + parent.h, target.y + target.h) - Math.max(parent.y, target.y);
                if (xOverlap > REQUIRED_SATISFIED_EPS && yOverlap > REQUIRED_SATISFIED_EPS) return false;
                available += rebasedSharedWall(parent, target);
            }
            const roundoff = Number.EPSILON * Math.max(1, available, group.minimum) * (group.targets.length + 2);
            return available + roundoff < group.minimum;
        });
    };
}

// A restart or retry changes search effort, not local physical obligations.
function saRequiredVerdict(modules, config, phantoms) {
    if (!modules.some(m => m.rules?.some(r => r.required))) return null;
    const modulesMap = Object.fromEntries(modules.map(m => [m.id, m]));
    const external = fixedSaTargets(modulesMap, phantoms);
    const prepared = prepareRequiredScope(modulesMap, external);
    const verdict = layout => checkRequiredSatisfied(layout, modulesMap, phantoms, config, prepared);
    verdict.frontageShortfall = parentFrontageShortfall(modules, external);
    return verdict;
}

async function _runWithRestarts(modules, config = {}, signal = null, phantoms = [], cadence = { lastYield: performance.now() }, requiredVerdict = undefined) {
    checkSaAbort(signal);
    config = captureSaSolveConfig(config);
    validateSaConfig(config);
    modules = cloneSaModules(modules);
    phantoms = captureSaSolveTargets(modules, phantoms);
    const restarts = Math.max(1, config.restarts ?? 1);
    if (restarts === 1 || modules.length < 2) {
        const result = await _runSingleSA(modules, config, signal, phantoms, cadence);
        checkSaAbort(signal);
        return result;
    }

    const baseSeed = config.seed ?? 0xDEADBEEF;
    const innerIter = Math.max(1, (config.iter ?? 1) / restarts);
    const verdict = requiredVerdict === undefined ? saRequiredVerdict(modules, config, phantoms) : requiredVerdict;
    let best = null, bestUnsatisfied = null;
    const consider = result => {
        const unsatisfied = verdict ? verdict(result.layout) : null;
        if (!best || (verdict ? isPreferredRequiredAttempt(result, unsatisfied, best, bestUnsatisfied) : result.cost < best.cost)) {
            best = result;
            bestUnsatisfied = unsatisfied;
        }
    };

    if (_shouldUseWorkers(config)) {
        const taskAt = index => ({
            modules, phantoms, config: {
                ...config,
                seed: deriveSaSeed(baseSeed, index, 0x9E3779B1),
                iter: innerIter,
                restarts: 1,
            },
        });
        for await (const { result } of workerTaskWindows(restarts, taskAt, signal)) {
            consider(result);
        }
        return best;
    }

    for (let r = 0; r < restarts; r++) {
        if (r) await yieldSaIfDue(signal, cadence);
        const innerCfg = { ...config, seed: deriveSaSeed(baseSeed, r, 0x9E3779B1), iter: innerIter };
        const result = await _runSingleSA(modules, innerCfg, signal, phantoms, cadence);
        checkSaAbort(signal);
        consider(result);
    }
    return best;
}

// Replicate the required-retry loop's selection over precomputed, attempt-ordered
// results: preserve explicitly conflicted connections, then prefer fewest
// unsatisfied, adequate estimated parent frontage when guided, fewest delivered
// geometry violations, lowest cost, and lowest attempt index. Natural-success
// lookahead starts only without unsatisfied rules, repair, or a frontage shortfall.
// Guided results retain their capacity estimate, so deterministic per-seed replay
// returns exactly what the sequential loop would.
function _selectRequiredBest(entries) {
    const selection = { best: null, satisfiedAt: -1 };
    let attempt = 0;
    for (const { result, unsatisfied } of entries) {
        if (consumeRequiredAttempt(selection, result, unsatisfied, attempt++)) break;
    }
    return selection.best;
}

// The serial driver and ordered worker replay share the same winner and stop
// policy. Repair or inadequate estimated frontage keeps the existing retry budget
// open; neither condition increases the configured maximum number of attempts.
function consumeRequiredAttempt(selection, result, unsatisfied, attempt, shortFrontage = result.parentFrontageShortfall ?? false) {
    const best = selection.best;
    if (!best || isPreferredRequiredAttempt(result, unsatisfied, best, best.unsatisfied, shortFrontage, selection.shortFrontage)) {
        selection.best = { ...result, unsatisfied };
        selection.shortFrontage = shortFrontage;
    }
    if (selection.satisfiedAt < 0 && unsatisfied.length === 0 && !result.repairAttempted && !shortFrontage) {
        selection.satisfiedAt = attempt;
    }
    return selection.satisfiedAt >= 0 && attempt >= selection.satisfiedAt + SATISFIED_LOOKAHEAD;
}

function requiredAttemptSelectionKey(result, unsatisfied) {
    const unsatisfiedRules = Array.isArray(unsatisfied) ? unsatisfied : [];
    const unsatisfiedCount = Array.isArray(unsatisfied) ? unsatisfied.length : unsatisfied;
    const failedPairs = new Set();
    const symbols = new Map();
    let flagged = 0;
    for (const failure of unsatisfiedRules) {
        if (failure.failedConnectFarPairs) {
            for (const [a, b] of failure.failedConnectFarPairs) failedPairs.add(requiredConnectPairKey(a, b, symbols));
        } else if (failure.connectFarConflict) {
            flagged++;
        }
    }
    return [
        failedPairs.size + flagged,
        unsatisfiedCount,
        result.geometryViolations ?? 0,
        result.cost,
    ];
}

function isPreferredRequiredAttempt(result, unsatisfied, bestResult, bestUnsatisfied, shortFrontage = false, bestShortFrontage = false) {
    const key = requiredAttemptSelectionKey(result, unsatisfied);
    const bestKey = requiredAttemptSelectionKey(bestResult, bestUnsatisfied);
    for (let i = 0; i < key.length; i++) {
        // Authored hard outcomes retain priority. A geometric construction
        // preference can select among the same already-returned attempts.
        if (i === 2 && shortFrontage !== bestShortFrontage) return !shortFrontage;
        if (key[i] === bestKey[i]) {
            continue;
        }
        return key[i] < bestKey[i];
    }
    return false;
}

function collectOffendingIds(unsatisfied) {
    const ids = new Set();
    for (const u of unsatisfied) {
        ids.add(u.roomId);
        for (const id of u.roomIds ?? []) ids.add(id);
        const targets = Array.isArray(u.target) ? u.target : (u.target !== undefined ? [u.target] : []);
        for (const t of targets) {
            ids.add(t);
        }
    }
    return ids;
}

/**
 * Enumerate operand-operand swaps where at least one endpoint is an offending
 * room. Swapping two operands never breaks NPE validity (balloting/skewed depend
 * only on the operand/operator pattern, which is unchanged), so every candidate
 * is a valid NPE relocating an offending room to another leaf slot.
 */
function* offendingOperandSwaps(npe, offendingIds) {
    const operandPos = [];
    const offendingPos = [];
    for (let i = 0; i < npe.length; i++) {
        if (isOperand(npe[i])) {
            operandPos.push(i);
            if (offendingIds.has(npeRoomId(npe[i]))) offendingPos.push(i);
        }
    }
    // Preserve the original lexicographic endpoint order without scanning pairs
    // that cannot move an offender. The consumer stops before unused copies.
    let firstLater = 0;
    for (let a = 0; a < operandPos.length; a++) {
        const pa = operandPos[a];
        const leftOffends = offendingPos[firstLater] === pa;
        if (leftOffends) firstLater++;
        const tails = leftOffends ? operandPos : offendingPos;
        for (let b = leftOffends ? a + 1 : firstLater; b < tails.length; b++) {
            const pb = tails[b];
            if (npeRoomId(npe[pa]) === npeRoomId(npe[pb])) {
                continue;
            }
            const cand = [...npe];
            const tmp = cand[pa];
            cand[pa] = cand[pb];
            cand[pb] = tmp;
            yield cand;
        }
    }
}

/**
 * Enumerate M3 (operand-operator swap) candidates where the operand endpoint is
 * an offending room. Unlike operand swaps these change the tree nesting, so they
 * can move a room onto/off an edge — the structural lever positional rules need.
 * Validity mirrors applyM3 (balloting + skewed) so every candidate is a valid NPE.
 */
function* offendingM3Swaps(npe, offendingIds) {
    let balance = 0;
    for (let i = 0; i < npe.length - 1; i++) {
        const operandAtLeft = isOperand(npe[i]);
        balance += operandAtLeft ? 1 : -1;
        const operand = m3OperandIndex(npe, i, balance, operandAtLeft);
        if (operand < 0 || !offendingIds.has(npeRoomId(npe[operand]))) continue;
        const cand = [...npe];
        const tmp = cand[i];
        cand[i] = cand[i + 1];
        cand[i + 1] = tmp;
        yield cand;
    }
}

/**
 * Post-SA repair: bounded steepest-descent over single operand swaps and M3
 * swaps that touch an offending room, ranked by the required-attempt key.
 * Re-enumerates after each accepted move. Deterministic (no RNG) so satisfied
 * layouts are untouched. `finalizeNpe(npe)` returns { layout, cost, shape } or null.
 */
function repairRequiredLayout(best, finalizeNpe, modulesMap, maxMoves = REPAIR_MAX_MOVES, phantoms = [], config = {}) {
    const prepared = prepareRequiredScope(modulesMap, fixedSaTargets(modulesMap, phantoms));
    const before = checkRequiredSatisfied(best.layout, modulesMap, phantoms, config, prepared);
    if (before.length === 0) {
        return { ...best, attempted: false, unsatisfiedBefore: 0, unsatisfiedAfter: 0 };
    }

    let cur = best;
    let curUnsat = before;
    let budget = maxMoves;
    while (curUnsat.length > 0 && budget > 0) {
        const offendingIds = collectOffendingIds(curUnsat);
        const cands = (function* () {
            yield* offendingOperandSwaps(cur.npe, offendingIds);
            yield* offendingM3Swaps(cur.npe, offendingIds);
        })();
        let pick = cur;
        let pickUnsat = curUnsat;
        // Charge valid candidates before finalizing, including a null result.
        // Check the budget before requesting another iterator item/copy.
        while (budget > 0) {
            const next = cands.next();
            if (next.done) break;
            const candNpe = next.value;
            if (!isValidNPE(candNpe)) continue;
            budget--;
            const cand = finalizeNpe(candNpe);
            if (!cand) {
                continue;
            }
            const candUnsat = checkRequiredSatisfied(cand.layout, modulesMap, phantoms, config, prepared);
            if (isPreferredRequiredAttempt(cand, candUnsat, pick, pickUnsat)) {
                pick = { ...cand, npe: candNpe, geometryViolations: cand.geometryViolations ?? 0 };
                pickUnsat = candUnsat;
            }
        }
        if (pick === cur) break;
        cur = pick;
        curUnsat = pickUnsat;
    }

    return {
        ...cur,
        attempted: true,
        unsatisfiedBefore: before.length,
        unsatisfiedAfter: curUnsat.length,
    };
}

const saCapturedModuleLists = new WeakSet();
const saPendingExternalWidths = new WeakMap();
function cloneSaModules(modules) {
    if (saCapturedModuleLists.has(modules)) return modules;
    // Own mutable solve records while retaining definition-time sharing within
    // this invocation. Equal but separately declared target lists stay separate.
    const rules = new WeakMap(), operands = new WeakMap();
    const pendingWidths = [];
    const copy = modules.map(module => {
        const cloned = saPlainFields(module, SA_MODULE_FIELDS);
        const sourceRules = module.rules;
        if (sourceRules) {
            cloned.rules = sourceRules.map(rule => {
                if (!rules.has(rule)) {
                    const captured = { ...captureSaRule(rule, operands) };
                    if (captured.externalCwl) {
                        if (captured.type === "connect") pendingWidths.push(captured);
                        else delete captured.externalCwl;
                    }
                    rules.set(rule, captured);
                }
                return rules.get(rule);
            });
        }
        if (cloned.curve != null) cloned.curve = usableSaCurve(cloned.id, cloned.curve);
        return cloned;
    });
    saCapturedModuleLists.add(copy);
    if (pendingWidths.length) saPendingExternalWidths.set(copy, pendingWidths);
    return copy;
}

async function wongLiuSimulatedAnnealing(modules, config = {}, signal = null, phantoms = [], cadence = { lastYield: performance.now() },
    allowLeafFrontageRepair = false) {
    checkSaAbort(signal);
    config = captureSaSolveConfig(config);
    validateSaConfig(config);
    const clonedModules = cloneSaModules(modules);
    phantoms = captureSaSolveTargets(clonedModules, phantoms);
    const verdict = saRequiredVerdict(clonedModules, config, phantoms);
    let best;
    if (!verdict) {
        best = await _runWithRestarts(clonedModules, config, signal, phantoms, cadence, null);
        checkSaAbort(signal);
        return attachRuleScores(best, clonedModules, config, phantoms);
    }

    const maxRetries = config.requiredMaxRetries ?? DEFAULT_REQUIRED_RETRIES;
    const baseSeed = config.seed ?? 0xDEADBEEF;
    const annotateAttempt = result => verdict.frontageShortfall
        ? { ...result, parentFrontageShortfall: verdict.frontageShortfall(result.layout) } : result;
    best = null;
    if (_shouldUseWorkers(config)) {
        const taskAt = attempt => ({
            modules: clonedModules, phantoms, config: requiredAttemptConfig(config, attempt, baseSeed),
        });
        const selection = { best: null, satisfiedAt: -1 };
        for await (const { index, result } of workerTaskWindows(maxRetries + 1, taskAt, signal)) {
            const unsatisfied = verdict(result.layout);
            if (consumeRequiredAttempt(selection, annotateAttempt(result), unsatisfied, index)) break;
        }
        best = selection.best;
    } else {
        const selection = { best: null, satisfiedAt: -1 };

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (attempt) await yieldSaIfDue(signal, cadence);
            const attemptConfig = requiredAttemptConfig(config, attempt, baseSeed);
            const result = await _runWithRestarts(clonedModules, attemptConfig, signal, phantoms, cadence, verdict);
            checkSaAbort(signal);

            const unsatisfied = verdict(result.layout);
            if (consumeRequiredAttempt(selection, annotateAttempt(result), unsatisfied, attempt)) break;
        }
        best = selection.best;
    }

    checkSaAbort(signal);
    // The recursive caller knows whether this fixed frame has descendants. Only
    // a terminal scope can replace its ordinary layout without moving another
    // child solve. Keep the retry winner unless every actual hard rule passes.
    if (allowLeafFrontageRepair && config._physicalParentWalls && best.unsatisfied?.length) {
        const modulesMap = Object.fromEntries(clonedModules.map(room => [room.id, room]));
        const external = fixedSaTargets(modulesMap, phantoms);
        const frame = saScopeRuleConfig(config, clonedModules);
        const stripe = saChildFrontageCandidate(clonedModules, frame, external, (npe, state) => {
            const proposal = materializeSaCandidate(npe, state, modulesMap, frame, external, clonedModules.length, true);
            return proposal && verdict(proposal.layout).length === 0 ? proposal : null;
        });
        if (stripe) {
            best = { ...best, ...annotateAttempt(stripe), repairAttempted: true, unsatisfied: [] };
        }
    }
    if (best.unsatisfied?.length > 0) {
        console.warn(`Required constraints unsatisfied after ${maxRetries + 1} attempts:`,
            best.unsatisfied.map(u => `${String(u.roomId)}.${u.type}`).join(", "));
    }
    // Public violations own their exposed operand vectors independently even
    // when the private solver rules share one named target definition.
    best.unsatisfied = best.unsatisfied.map(violation => ({
        ...violation,
        ...(Array.isArray(violation.target) ? { target: [...violation.target] } : {}),
    }));
    return attachRuleScores(best, clonedModules, config, phantoms);
}

function attachRuleScores(result, modules, config, phantoms) {
    const modulesMap = Object.fromEntries(modules.map(module => [module.id, module]));
    const totalCost = result.breakdown?.total ?? result.cost;
    const topologicalPenalty = result.breakdown?.topologicalPenalty ?? 0;
    return {
        ...result,
        ruleScores: calculateRuleScores(result.layout, modulesMap, null, config, totalCost, topologicalPenalty, phantoms),
    };
}

function positiveSaShape(shape) {
    return shape && shape.w > 0 && shape.h > 0
        && (Number.isFinite(shape.w) || (shape.w === Infinity && Number.isFinite(shape.scaledW) && shape.scaledW > 0))
        && (Number.isFinite(shape.h) || (shape.h === Infinity && Number.isFinite(shape.scaledH) && shape.scaledH > 0));
}

function usableSaCurve(id, points) {
    if (!Array.isArray(points)) throw new TypeError(`Room '${String(id)}' curve must be an array of shapes.`);
    const usable = [];
    const length = points.length;
    for (let i = 0; i < length; i++) {
        const point = points[i];
        if (!point) continue;
        const w = point.w;
        if (!Number.isFinite(w) || w <= 0) continue;
        const h = point.h;
        if (Number.isFinite(h) && h > 0) usable.push({ w, h });
    }
    if (!usable.length) throw new RangeError(`Room '${String(id)}' has no shape with finite positive width and height.`);
    return usable;
}

function saWidthFromArea(area, ratio, divide) {
    const square = divide ? area / ratio : area * ratio;
    if (Number.isFinite(square) && square >= SA_MIN_NORMAL) return Math.sqrt(square);
    const side = Math.sqrt(area), factor = Math.sqrt(ratio);
    return divide ? side / factor : side * factor;
}

function saHeightFromArea(area, width) {
    const height = area / width;
    // A rounded quotient at the top of the finite range can multiply back
    // to Infinity, even though the requested area itself is representable.
    return Number.isFinite(area) && Number.isFinite(height) && width * height === Infinity
        ? height * (1 - Number.EPSILON / 2) : height;
}

function buildSaRoomCurve(room, config) {
    let points;
    if (room.w && room.h) {
        points = [{ w: room.w, h: room.h }, { w: room.h, h: room.w }];
    } else if (room.ratio) {
        const w = saWidthFromArea(room.area, room.ratio, false);
        const h = saHeightFromArea(room.area, w);
        points = [{ w, h }, { w: h, h: w }];
    } else {
        const { ratioMax, sideMin, sideMax } = effectiveRoomGeometryLimits(room, config);
        let maxWidth = saWidthFromArea(room.area, ratioMax, false);
        let minWidth = saWidthFromArea(room.area, ratioMax, true);
        if (sideMin > 0) {
            minWidth = Math.max(minWidth, sideMin);
            maxWidth = Math.min(maxWidth, room.area / sideMin);
            if (minWidth > maxWidth) minWidth = maxWidth = Math.sqrt(room.area);
        }
        const samples = ratioMax <= 1.5 ? 3 : ratioMax <= 2.5 ? 5 : ratioMax <= 4 ? 7 : 10;
        const step = maxWidth === minWidth ? 0 : (maxWidth - minWidth) / (samples - 1);
        points = [];
        for (let i = 0; i < samples; i++) {
            const w = minWidth + i * step;
            points.push({ w, h: saHeightFromArea(room.area, w) });
        }
        if (sideMax > 0 && sideMax < Infinity && !saAreaShortfallExceeds(sideMax, sideMax, room.area, 0)
            && !points.some(point => point.w <= sideMax && point.h <= sideMax)) {
            const side = Math.sqrt(room.area);
            points.push({ w: side, h: side });
        }
    }
    return pruneCurve(usableSaCurve(room.id, points));
}

function saAreaInUnits(w, h, unit) {
    const area = w * h;
    return Number.isFinite(area) ? area / unit : (Math.max(w, h) / unit) * Math.min(w, h);
}

// Compare otherwise unrepresentable products in the same binary exponent
// range. Each power is representable, including for subnormal input sides.
function saProductParts(w, h) {
    const ew = Math.min(1023, Math.floor(Math.log2(w)));
    const eh = Math.min(1023, Math.floor(Math.log2(h)));
    return { value: (w / 2 ** ew) * (h / 2 ** eh), exponent: ew + eh };
}

function measuredSaCurveArea(curve, unit) {
    const first = curve[0];
    if (curve.length === 1) return saAreaInUnits(first.w, first.h, unit);
    const raw = first.w * first.h;
    // Products of alternative widths and their rounded complementary heights
    // can differ by an ulp even when all describe the same requested area.
    const ordinary = Number.isFinite(raw) && raw >= SA_MIN_NORMAL
        && curve.every(({ w, h }) => Number.isFinite(w * h) && w * h >= SA_MIN_NORMAL);
    const base = ordinary ? { value: raw, exponent: 0 } : saProductParts(first.w, first.h);
    let low = base.value, high = base.value;
    for (const { w, h } of curve) {
        let value = w * h;
        if (!ordinary) {
            const part = saProductParts(w, h);
            value = part.value * 2 ** (part.exponent - base.exponent);
        }
        if (!Number.isFinite(value) || value <= 0) return 0;
        low = Math.min(low, value);
        high = Math.max(high, value);
        // Independent rounded heights can place one product on either side
        // of the common area, each within one relative machine epsilon.
        if (high - low > (2 * Number.EPSILON) * high) return 0;
    }
    const midpoint = low + (high - low) / 2;
    if (ordinary) return midpoint / unit;
    // Use the first actual sides to scale the agreed measurement, without
    // forming a possibly overflowing power of two.
    return saAreaInUnits(first.w, first.h, unit) * (midpoint / base.value);
}

function inferSaRoomTargets(modules, config) {
    // Direct API canvases can have representable sides and an overflowing area.
    // Use the larger canvas side as the area unit only then, so known and available
    // areas can still leave a finite positive share or the ordinary floor.
    const areaUnit = config.canvasW * config.canvasH === Infinity ? Math.max(config.canvasW, config.canvasH) : 1;
    let definedArea = 0;
    const unsized = [];
    for (const room of modules) {
        if (room.curve != null) room.curve = usableSaCurve(room.id, room.curve);
        if (room.area != null) {
            definedArea += room.area / areaUnit;
        } else if (room.w != null && room.h != null) {
            definedArea += saAreaInUnits(room.w, room.h, areaUnit);
        } else if (room.curve) {
            // A supplied curve contributes a known area to the residual budget
            // without opting this room into a new area-misfit objective.
            definedArea += measuredSaCurveArea(room.curve, areaUnit);
        } else {
            unsized.push(room);
        }
    }
    if (unsized.length) {
        let share = 10000;
        if (config.canvasW && config.canvasH) {
            const residual = saAreaInUnits(config.canvasW, config.canvasH, areaUnit) - definedArea;
            share = residual <= 10 / areaUnit ? 10 / unsized.length : (residual / unsized.length) * areaUnit;
        }
        for (const room of unsized) {
            room.area = share;
            room.ratioMax ??= config.ratioMax ?? 6;
        }
    }
}

// A supplied curve or pair of dimensions can reserve area for its neighbors
// without acquiring an area-misfit objective of its own.
function prepareDeliveredGeometryTargets(modules, config = {}) {
    // Capture geometry settings before source rooms, in the native field order.
    const settings = saPlainFields(config, SA_SCORE_CONFIG);
    const rooms = modules.map(module => {
        const room = saPlainFields(module, SA_MODULE_FIELDS);
        // A later declaration can reuse a scratch curve returned by this one.
        if (room.curve != null) room.curve = usableSaCurve(room.id, room.curve);
        return room;
    });
    inferSaRoomTargets(rooms, settings);
    return rooms.map(room => ({ id: room.id, area: room.area ?? null, ...effectiveRoomGeometryLimits(room, settings) }));
}

function prepareSaRoomShapes(modules, config) {
    inferSaRoomTargets(modules, config);
    for (const room of modules) {
        if (!room.curve) room.curve = buildSaRoomCurve(room, config);
        // Infer residual area from the full supplied curve first. Dropping a
        // dominated point beforehand could turn a variable-area curve into a
        // false constant-area reservation. Search sees only private frontiers.
        else if (modules.length > 1) room.curve = pruneCurve(room.curve);
    }
}

function meanSaUphillDelta(deltas) {
    if (!deltas.length) return INITIAL_DELTA_FALLBACK;
    const sum = deltas.reduce((total, delta) => total + delta, 0);
    if (Number.isFinite(sum)) return sum / deltas.length;
    const max = Math.max(...deltas); // Calibration samples at most 100 moves.
    const scaledSum = deltas.reduce((total, delta) => total + delta / max, 0);
    return (scaledSum / deltas.length) * max;
}

// Delivery uses leaf order, normalized weights, and the same scope bindings as
// the search. Each rectangle and breakdown belong to the same chosen bounds.
function materializeSaCandidate(npe, result, modulesMap, config, external, roomCount, requireBoundary = false) {
    if (!result?.rootNode) return null;
    const root = result.rootNode;
    const pins = saRequiredBoundaryPins(root, modulesMap);
    const canvasW = config.canvasW || 500;
    const canvasH = config.canvasH || 500;
    const strict = config.canvasW && config.canvasH && !config.canvasFlexible;
    function scored(shape, w, h) {
        const layout = [];
        if (!saAssignSlicingFrame(root, shape, 0, 0, w, h, layout, null, null, true)) return null;
        const view = saLayoutView(layout, external, modulesMap, roomCount);
        if (!view.complete || !layout.every(room => Number.isFinite(room.centerX) && Number.isFinite(room.centerY))) return null;
        const valid = saPhysicalBoundaryValid(pins, view.rooms, view.bounds, config);
        if (requireBoundary && !valid) return null;
        // Price the returned bounds, exactly as hard checks and reports do.
        const breakdown = evaluateLayoutCost(layout, view.bounds.w, view.bounds.h, modulesMap, config, 1, 1, [], view.rooms, false, view.bounds);
        return Number.isFinite(breakdown.total) ? { layout, breakdown, cost: breakdown.total, valid } : null;
    }
    function prefer(candidate, incumbent) {
        return candidate && (!incumbent || (candidate.valid && !incumbent.valid)
            || (candidate.valid === incumbent.valid && candidate.cost < incumbent.cost));
    }
    function deliver(shape) {
        if (!positiveSaShape(shape)) return null;
        const overflow = shape.w > canvasW || shape.h > canvasH;
        if (overflow && strict) return scored(shape, canvasW, canvasH);
        const free = Number.isFinite(shape.w) && Number.isFinite(shape.h) ? scored(shape, shape.w, shape.h) : null;
        if (!overflow) return free;
        const stretched = scored(shape, canvasW, canvasH);
        return prefer(stretched, free) ? stretched : free;
    }
    let winner = pins ? null : deliver(result.bestShape);
    if (pins || !winner) {
        // Delivery can change pin validity in either direction. Inspect the
        // remaining shapes when pins exist, preserving the first exact tie.
        for (const shape of root.curve) {
            if (!pins && shape === result.bestShape) continue;
            const other = deliver(shape);
            if (prefer(other, winner)) winner = other;
        }
    }
    if (!winner) return null;
    const geometryViolations = saCountGeometryViolations(winner.layout, modulesMap, config);
    return { npe, cost: winner.cost, layout: winner.layout, breakdown: winner.breakdown, repairAttempted: false, geometryViolations };
}

// On a fixed parent, a partial exterior wall can end inside the last band.
// Reserve the endpoint offsets and each child's own target-specific door.
function saFrontageStripe(modules, rules, totalArea, parent, target, config) {
    const alongY = saAxisAdjacent(0, parent.w, target.x, target.w)
        && saPositiveWallOverlap(0, parent.h, target.y, target.h, saWallOverlap(0, parent.h, target.y, target.h));
    const alongX = saAxisAdjacent(0, parent.h, target.y, target.h)
        && saPositiveWallOverlap(0, parent.w, target.x, target.w, saWallOverlap(0, parent.w, target.x, target.w));
    if (alongY === alongX) return null;
    const extent = alongY ? parent.h : parent.w;
    const origin = alongY ? target.y : target.x;
    const start = Math.max(0, origin);
    const end = Math.min(extent, origin + (alongY ? target.h : target.w));
    if (!(end > start)) return null;

    // A zero measured wall keeps inferred widths unrelaxed during construction.
    // The native predicate checks the actual overlap on the resulting rectangles.
    const widths = rules.map(rule => connectWallRequirement(parent, target, rule, config, 0));
    if (widths.some(width => !Number.isFinite(width) || width < 0)) return null;
    const available = end - start;
    const hardMinimums = widths.map(width => Math.max(REQUIRED_SATISFIED_EPS, width - REQUIRED_SATISFIED_EPS));
    const hardSlack = available - hardMinimums.reduce((sum, size) => sum + size, 0);
    if (!(hardSlack >= 0)) return null;
    // Physical contact is open (> epsilon), unlike the inclusive door-width
    // tolerance. Bound the local rounding margin by the face's actual slack,
    // including the ordinary tolerance of wider doors when necessary.
    const roundoff = (Number.EPSILON * Math.max(1, start, end)) * (2 * modules.length + 4);
    const openMinimum = REQUIRED_SATISFIED_EPS + Math.min(roundoff, hardSlack / widths.length);
    const minimums = widths.map(width => Math.max(openMinimum, width));
    if (minimums.reduce((sum, size) => sum + size, 0) > available) {
        // Share remaining contact above the hard thresholds. Assigning it only
        // by area can leave a rounded endpoint just below an exact door.
        const margin = hardSlack / widths.length;
        for (let i = 0; i < widths.length; i++) minimums[i] = hardMinimums[i] + margin;
    }
    minimums[0] += start;
    minimums[minimums.length - 1] += extent - end;
    const reserved = minimums.reduce((sum, size) => sum + size, 0);
    if (!Number.isFinite(reserved)) return null;
    const spare = Math.max(0, extent - reserved);
    const unmet = modules.map((room, i) => Math.max(0, extent * (room.area / totalArea) - minimums[i]));
    const totalUnmet = unmet.reduce((sum, size) => sum + size, 0);
    if (!Number.isFinite(totalUnmet)) return null;

    const npe = [], shapes = Object.create(null);
    let used = 0;
    for (let i = 0; i < modules.length; i++) {
        const id = modules[i].id;
        const span = i === modules.length - 1 ? extent - used
            : minimums[i] + (totalUnmet ? spare * (unmet[i] / totalUnmet) : 0);
        if (!(span > 0) || !Number.isFinite(span)) return null;
        used += span;
        shapes[id] = { curve: [{ w: alongY ? parent.w : span, h: alongY ? span : parent.h }] };
        npe.push(npeOperand(id));
        if (i) npe.push(alongY ? "H" : "V");
    }
    const rootNode = buildTreeFresh(npe, shapes).tree;
    const bestShape = rootNode.curve[0];
    if (bestShape.w !== parent.w || bestShape.h !== parent.h) return null;
    return { npe, rootNode, bestShape };
}

function saChildFrontageCandidate(authored, config, external, materialize) {
    const parent = { x: 0, y: 0, w: config.canvasW, h: config.canvasH };
    if (!isRoomRectangle(parent)) return null;
    let common = null, totalArea = 0;
    const rules = [];
    for (const room of authored) {
        if (room.curve != null || room.w != null || room.h != null || room.ratio != null
            || !(room.area > 0) || !Number.isFinite(room.area)) return null;
        const required = (room.rules ?? []).filter(rule => rule.required);
        const rule = required[0];
        if (required.length !== 1 || rule.type !== "connect" || !rule.crossBoundary || rule.subjectAny || rule.insideFrontage
            || !rule.target?.length || (!rule.any && rule.target.length !== 1)) return null;
        const ids = new Set(rule.target.map(saBindingKey));
        for (const id of ids) {
            if (!isRoomRectangle(external[id]) || (common && !common.has(id))) return null;
        }
        if (common && ids.size !== common.size) return null;
        common ??= ids;
        rules.push(rule);
        totalArea += room.area;
    }
    if (!common || !Number.isFinite(totalArea)) return null;
    for (const id of common) {
        const target = external[id];
        const stripe = saFrontageStripe(authored, rules, totalArea, parent, target, config);
        if (!stripe) continue;
        const layout = [];
        if (!saAssignSlicingFrame(stripe.rootNode, stripe.bestShape, 0, 0, parent.w, parent.h, layout, null, null, true)) continue;
        // The stripe's leaf order is the authored room order. Test only its
        // chosen face here: full pricing and ANY validation scan every target.
        if (!layout.every((room, i) => physicalPairSatisfied("connect", room, target, rules[i], config))) continue;
        // Price one physically witnessed stripe. A failed price or full native
        // verdict keeps the ordinary winner without repeating a full scan.
        return materialize(stripe.npe, stripe);
    }
    return null;
}

/**
 * The Async Wong-Liu Simulated Annealing Algorithm (single run).
 */
async function _runSingleSA(modules, config = {}, signal = null, phantoms = [], cadence = { lastYield: performance.now() }) {
    checkSaAbort(signal);
    config = captureSaSolveConfig(config);
    validateSaConfig(config);
    let {
        initial_t,
        min_t = 0.1,
        cooling_rate = 0.85,  // 'r' from the paper (typically 0.85 - 0.90)
        k = 10,              // local neighborhood depth multiplier
        seed = 0xDEADBEEF,
        iter = 1,
    } = config;

    const randomFn = mulberry32(seed);

    modules = cloneSaModules(modules);
    const n = modules.length;
    if (n === 0) {
        return { npe: [], cost: 0, layout: [] };
    }
    phantoms = captureSaSolveTargets(modules, phantoms);
    modules = modules.map(m => ({ ...m }));
    config = saScopeRuleConfig(config, modules);

    prepareSaRoomShapes(modules, config);
    const modulesMap = Object.create(null);
    for (const room of modules) {
        if (Object.hasOwn(modulesMap, room.id)) throw new RangeError(`Duplicate SA room ID '${String(room.id)}'.`);
        modulesMap[room.id] = room;
    }

    for (const m of modules) {
        for (const rule of m.rules ?? []) {
            if (rule.target !== undefined && !Array.isArray(rule.target)) {
                rule.target = [rule.target];
            }
            if (rule.dir !== undefined && !Array.isArray(rule.dir)) {
                rule.dir = saRuleDirections(rule.dir);
            }
        }
    }

    const hasAtRules = modules.some(m => m.rules?.some(saHasRequiredTreeBoundary));
    const layoutArray = [];
    const external = fixedSaTargets(modulesMap, phantoms);
    const layoutMap = Object.create(external);
    for (let i = 0; i < modules.length; i++) {
        const m = modules[i];
        const room = { id: m.id, x: 0, y: 0, w: 0, h: 0, centerX: 0, centerY: 0 };
        layoutArray.push(room);
        layoutMap[m.id] = room;
    }
    const materialize = (npe, result, requireBoundary = false) => materializeSaCandidate(npe, result, modulesMap, config, external, n, requireBoundary);
    const noDelivery = () => new RangeError(`SA could not produce complete finite positive geometry and a finite normalized cost for rooms: ${modules.map(room => String(room.id)).join(", ")}`);
    if (n === 1) {
        const npe = [npeOperand(modules[0].id)];
        const result = evaluateNpeCost(npe, modulesMap, config, 1, null, 1, hasAtRules, phantoms, layoutArray, layoutMap);
        const delivered = materialize(npe, result);
        if (!delivered) throw noDelivery();
        return delivered;
    }
    const ruleIdx = buildRuleIndex(modules);
    // Harder rules (connect, positional) need more exploration than soft proximity rules.
    // Divide by sqrt(n) because k*n already scales moves with room count.
    const weightedRules = modules.reduce((sum, m) => {
        for (const r of m.rules ?? []) {
            if (r.type === "connect") {
                sum += 2;
            } else if (r.type === "at" || r.type === "not_at" || r.type === "enclosed") {
                sum += 1.5;
            } else {
                sum += 1;
            }
        }
        return sum;
    }, 0);
    const defaultIter = Math.max(1, Math.round(weightedRules / Math.sqrt(n)));
    iter = defaultIter * iter;

    const candidates = buildInitialCandidates(modules, modulesMap, randomFn);
    let bestInit = null, bestInitCost = Infinity;
    for (const c of candidates) {
        if (!isValidNPE(c)) continue;
        const r = evaluateNpeCost(c, modulesMap, config, 1, null, 1, hasAtRules, phantoms, layoutArray, layoutMap);
        const cost = r.cost + (r.valid ? 0 : PENALTIES.INVALID_HARD);
        if (cost < bestInitCost) {
            bestInitCost = cost;
            bestInit = c;
        }
    }
    let currentNpe = bestInit ?? buildLinearFallback(modules);

    if (initial_t === undefined) {
        const uphillDeltas = [];
        let testNpe = [...currentNpe];
        const testResult = evaluateNpeCost(testNpe, modulesMap, config, 1, null, 1, hasAtRules, phantoms, layoutArray, layoutMap);
        let testCost = testResult.cost + (testResult.valid ? 0 : PENALTIES.INVALID_HARD);
        for (let i = 0; i < Math.min(n * 5, 100); i++) {
            const nextNpe = [...testNpe];
            applyRandomMove(nextNpe, randomFn);

            const nextResult = evaluateNpeCost(nextNpe, modulesMap, config, 1, null, 1, hasAtRules, phantoms, layoutArray, layoutMap);
            const nextCost = nextResult.cost + (nextResult.valid ? 0 : PENALTIES.INVALID_HARD);
            const delta = nextCost - testCost;
            if (Number.isFinite(delta) && delta > 0) {
                uphillDeltas.push(delta);
            }
            testNpe = nextNpe;
            testCost = nextCost;
        }
        const deltaAvg = meanSaUphillDelta(uphillDeltas);
        initial_t = -deltaAvg / Math.log(0.95);
    }

    if (!Number.isFinite(initial_t) || initial_t <= 0) {
        throw new RangeError("SA calibrated initial_t must be finite and positive");
    }
    const movesAtTemp = k * n * iter;
    if (initial_t > min_t && (!Number.isFinite(movesAtTemp) || movesAtTemp <= 0
        || Math.ceil(movesAtTemp) > Number.MAX_SAFE_INTEGER)) {
        throw new RangeError("SA effective moves per temperature must be positive, finite and incrementable");
    }
    let T = initial_t;
    let totalIterations = 0;

    // Track Global Bests
    let connectWeightMultiplier = Math.min(initial_t / T, CWM_CAP);
    let uwm = Math.min(initial_t / T / CWM_CAP, 1);
    let bestNpe = [...currentNpe];
    let currentResult = evaluateNpeCost(currentNpe, modulesMap, config, connectWeightMultiplier, null, uwm, hasAtRules, phantoms, layoutArray, layoutMap);
    let currentCost = currentResult.cost;
    if (!currentResult.valid) {
        currentCost += PENALTIES.INVALID_HARD;
    }
    let bestCost = currentCost;
    let bestResult = currentResult;
    let firstTemperature = true;

    let stagnation = 0;
    const STAGNATION_LIMIT = Math.max(200, Math.floor(movesAtTemp / 8));
    const STAGNATION_REHEAT = 2.0;
    // Limit total reheats to prevent T oscillating forever when no best can be found.
    const MAX_STAGNATION_RECOVERIES = Math.max(3,
        Math.ceil(Math.log(Math.max(min_t, 1e-9) / initial_t) / Math.log(cooling_rate)) / 4);
    if (initial_t > min_t && !Number.isSafeInteger(Math.ceil(MAX_STAGNATION_RECOVERIES))) {
        throw new RangeError("SA cooling schedule requires an unrepresentable recovery count");
    }
    let stagnationRecoveries = 0;

    console.log(`Starting Annealing... Initial Cost: ${currentCost}`);

    // 2. Cooling Schedule
    while (T > min_t) {
        connectWeightMultiplier = Math.min(initial_t / T, CWM_CAP);
        uwm = Math.min(initial_t / T / CWM_CAP, 1);
        // First temperature uses the identical multipliers already evaluated above.
        if (!firstTemperature) {
            const currentTreeBundle = {
                tree: currentResult.rootNode,
                positionMap: currentResult.positionMap,
            };
            currentResult = evaluateNpeCost(currentNpe, modulesMap, config, connectWeightMultiplier, currentTreeBundle, uwm, hasAtRules, phantoms, layoutArray, layoutMap);
            currentCost = currentResult.cost;
            if (!currentResult.valid) {
                currentCost += PENALTIES.INVALID_HARD;
            }

            const currentMatchesBest = currentNpe.every((item, index) => item === bestNpe[index]);
            if (currentMatchesBest) {
                bestResult = currentResult;
                bestCost = currentCost;
            } else {
                const bestTreeBundle = {
                    tree: bestResult.rootNode,
                    positionMap: bestResult.positionMap,
                };
                bestResult = evaluateNpeCost(bestNpe, modulesMap, config, connectWeightMultiplier, bestTreeBundle, uwm, hasAtRules, phantoms, layoutArray, layoutMap);
                bestCost = bestResult.cost;
                if (!bestResult.valid) {
                    bestCost += PENALTIES.INVALID_HARD;
                }
            }
        }
        firstTemperature = false;

        let acceptedMoves = 0;

        for (let step = 0; step < movesAtTemp; step++) {
            totalIterations++;

            if (performance.now() - cadence.lastYield >= 8) {
                await yieldSaIfDue(signal, cadence);
            }

            const nextNpe = [...currentNpe];

            let move;
            const useGuided = randomFn() < 0.3 && ruleIdx;
            if (useGuided) {
                move = applyGuidedMove(nextNpe, randomFn, ruleIdx);
            }
            if (!move) {
                move = applyRandomMove(nextNpe, randomFn);
            }

            let nextTreeBundle;
            if (move && currentResult.positionMap) {
                nextTreeBundle = buildTreeIncremental(currentResult.positionMap, nextNpe, move.positions, modulesMap);
            } else {
                nextTreeBundle = null; // fresh build inside evaluateCost (no-op move)
            }

            const nextResult = evaluateNpeCost(nextNpe, modulesMap, config, connectWeightMultiplier, nextTreeBundle, uwm, hasAtRules, phantoms, layoutArray, layoutMap);
            let nextCost = nextResult.cost;
            if (!nextResult.valid) {
                nextCost += PENALTIES.INVALID_SOFT;
            } // moderate penalty; allows crossing invalid states

            const delta = nextCost - currentCost;

            // Acceptance Probability
            const prevBest = bestCost;
            if (delta < 0 || randomFn() < Math.exp(-delta / (T * connectWeightMultiplier))) {
                currentNpe = nextNpe;
                currentCost = nextCost;
                currentResult = nextResult;
                acceptedMoves++;

                if (currentCost < bestCost) {
                    bestCost = currentCost;
                    bestNpe = [...currentNpe];
                    bestResult = currentResult;
                }
            }

            if (bestCost < prevBest - 1e-9) {
                stagnation = 0;
            } else {
                stagnation++;
            }
        }

        if (stagnation >= STAGNATION_LIMIT) {
            const dice = randomFn();
            let recovered;
            if (dice < 0.45) {
                recovered = [...bestNpe];
                for (let m = 0; m < 3; m++) {
                    if (m === 0) {
                        applyM2(recovered, randomFn);
                    } else {
                        applyRandomMove(recovered, randomFn);
                    }
                }
            } else if (dice < 0.6) {
                recovered = bestNpe.map(c => c === "H" ? "V" : (c === "V" ? "H" : c));
            } else if (dice < 0.8 && candidates && candidates.length > 0) {
                recovered = [...candidates[Math.floor(randomFn() * candidates.length)]];
            } else {
                recovered = [...currentNpe];
                for (let m = 0; m < 5; m++) {
                    applyRandomMove(recovered, randomFn);
                }
            }
            if (isValidNPE(recovered)) {
                currentNpe = recovered;
                currentResult = evaluateNpeCost(currentNpe, modulesMap, config, connectWeightMultiplier, null, uwm, hasAtRules, phantoms, layoutArray, layoutMap);
                currentCost = currentResult.cost + (currentResult.valid ? 0 : PENALTIES.INVALID_HARD);
                if (stagnationRecoveries++ < MAX_STAGNATION_RECOVERIES) {
                    T = Math.min(initial_t, T * STAGNATION_REHEAT);
                }
            }
            stagnation = 0;
        }

        // Compare after any intentional reheat. Positive subnormals can round
        // back to themselves; such a temperature cannot make further progress.
        const cooled = T * cooling_rate;
        if (!(cooled < T)) break;
        T = cooled;

        // Termination condition: if accept rate < 5% at very low temps
        if ((acceptedMoves / movesAtTemp) < MIN_ACCEPT_RATE && T < (initial_t * FREEZE_T_FRACTION)) {
            break;
        }
    }

    // The incumbent may still fail required rules; the retry layer reports
    // those failures. Flip and repair challengers retain their hard admission.
    let winner = materialize(bestNpe, bestResult);
    const challenger = npe => {
        const res = evaluateNpeCost(npe, modulesMap, config, connectWeightMultiplier, null, uwm, hasAtRules, phantoms, layoutArray, layoutMap);
        return materialize(npe, res, true);
    };
    const flipped = bestNpe.map(token => token === "H" ? "V" : (token === "V" ? "H" : token));
    if (isValidNPE(flipped)) {
        const candidate = challenger(flipped);
        if (candidate && (!winner || candidate.cost < winner.cost)) winner = candidate;
    }
    if (!winner) {
        // Recover another already-generated starting expression only when the
        // chosen expression and its flip have no representable delivery.
        for (const npe of candidates) {
            const candidate = challenger(npe);
            if (candidate && (!winner || candidate.cost < winner.cost)) winner = candidate;
        }
        if (!winner) throw noDelivery();
    }
    const repaired = repairRequiredLayout(winner, challenger, modulesMap, REPAIR_MAX_MOVES, phantoms, config);
    if (repaired.attempted) {
        console.log(`Repair phase: unsatisfied ${repaired.unsatisfiedBefore} → ${repaired.unsatisfiedAfter}, cost ${winner.cost.toExponential(3)} → ${repaired.cost.toExponential(3)}`);
    }
    console.log(`Finished! Total Iterations: ${totalIterations}. Best Cost: ${repaired.cost}`);
    return {
        npe: repaired.npe, cost: repaired.cost, layout: repaired.layout, breakdown: repaired.breakdown,
        repairAttempted: repaired.attempted, geometryViolations: repaired.geometryViolations,
    };
}

// ==========================================
// Example Execution Setup
// ==========================================
async function runFloorplanner() {
    const dummyModules = [
        { id: "LivingRoom", area: 400, ratioMax: 2.0 },
        { id: "Kitchen", area: 150, ratioMax: 2.0 },
        { id: "Bathroom", area: 80, ratioMax: 1.5 },
        { id: "Bedroom1", area: 225, ratioMax: 2.0 },
        { id: "Bedroom2", area: 180, ratioMax: 2.0 },
        { id: "Hallway", area: 100, ratioMax: 4.0 },
    ];

    console.log("Generating floorplan async...");

    const result = await wongLiuSimulatedAnnealing(dummyModules, {
        initial_t: 5000,
        cooling_rate: 0.90,
        k: 15, // Higher allows deeper search per temperature slice
    });

    console.log("Optimal Slicing Tree (Normalized Polish Expression):", result.npe);
}

// Call this from a browser console or a button click!
// runFloorplanner();

if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        wongLiuSimulatedAnnealing, evaluateCost, pruneCurve, assignCoordinates,
        applyM1, applyM2, applyM3, applyM4, isValidNPE, checkBoundariesOnTree,
        calculateTopologicalPenalties, calculateRuleScores, buildInitialCandidates, orderedToNpe,
        buildLinearFallback, buildRuleIndex, applyGuidedMove,
        checkRequiredSatisfied, isRuleSatisfied,
        countDeliveredGeometryViolations, prepareDeliveredGeometryTargets, measureDeliveredRoomGeometry, deliveredWallClearance,
        requiredAttemptSelectionKey,
        requiredAttemptConfig, DEFAULT_REQUIRED_RETRIES,
        _runWithRestarts, _runSingleSA, _selectRequiredBest, _shouldUseWorkers,
    };
}
