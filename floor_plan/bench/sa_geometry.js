// The maintained solver owns area targets and effective physical limits even
// when an audit measures the layout returned by a separately selected snapshot.
const { prepareDeliveredGeometryTargets, measureDeliveredRoomGeometry } = require("../sa_optimized.js");

function prepareGeometryScope(modules, config = {}) {
    const byId = new Map();
    const targets = prepareDeliveredGeometryTargets(modules, config);
    for (const [index, target] of targets.entries()) {
        if (byId.has(target.id)) throw new Error(`Duplicate declared room '${target.id}'`);
        byId.set(target.id, { module: modules[index], target });
    }
    return { byId, config };
}

function visitDeliveredRooms(rooms, byId, label, visit) {
    if (!Array.isArray(rooms)) throw new Error(`${label}: missing delivered rooms`);
    const seen = new Set();
    for (const room of rooms) {
        const id = room?.id;
        const entry = byId.get(id);
        if (!entry) throw new Error(`${label}: unexpected delivered room '${id}'`);
        if (seen.has(id)) throw new Error(`${label}: duplicate delivered room '${id}'`);
        if (!(Number.isFinite(room.w) && room.w > 0 && Number.isFinite(room.h) && room.h > 0)) {
            throw new Error(`${label}: invalid delivered dimensions for '${id}'`);
        }
        seen.add(id);
        visit(room, entry);
    }
    if (seen.size !== byId.size) for (const id of byId.keys()) {
        if (!seen.has(id)) throw new Error(`${label}: missing delivered room '${id}'`);
    }
}

function emptyGeometryMetrics() {
    return { rooms: 0, geometryViolations: 0, aspectViol: 0, sideViol: 0, sideMaxViol: 0, areaMinViol: 0,
        worstAspectExcess: 0, worstSideShort: 0, areaTargets: 0, areaErrorCm2: 0, scaledAreaErrorM: null };
}

function areaErrorM(metrics) {
    return metrics.scaledAreaErrorM ?? metrics.areaErrorCm2 / 1e6;
}

function addAreaError(metrics, cm2, scaled = null) {
    const sum = metrics.areaErrorCm2 + cm2;
    if (metrics.scaledAreaErrorM === null && scaled === null && Number.isFinite(sum)) {
        metrics.areaErrorCm2 = sum;
        return;
    }
    metrics.scaledAreaErrorM = areaErrorM(metrics) + (scaled ?? cm2 / 1e6);
    if (!Number.isFinite(metrics.scaledAreaErrorM)) throw new RangeError("Area error exceeds the report's numeric range in million cm²");
}

function measureGeometry(scope, rooms, label, observe = null) {
    const metrics = emptyGeometryMetrics();
    visitDeliveredRooms(rooms, scope.byId, label, (room, { module, target }) => {
        const detail = measureDeliveredRoomGeometry(room, target);
        metrics.rooms++;
        if (detail.violatesAspect) {
            if (!Number.isFinite(detail.aspectExcess)) throw new RangeError(`${label}: aspect excess exceeds the numeric range for '${room.id}'`);
            metrics.aspectViol++;
            metrics.worstAspectExcess = Math.max(metrics.worstAspectExcess, detail.aspectExcess);
        }
        if (detail.violatesSideMin) {
            metrics.sideViol++;
            metrics.worstSideShort = Math.max(metrics.worstSideShort, detail.sideShort);
        }
        if (detail.violatesSideMax) metrics.sideMaxViol++;
        if (detail.violatesAreaMin) metrics.areaMinViol++;
        if (detail.violatesAspect || detail.violatesSideMin || detail.violatesSideMax || detail.violatesAreaMin) metrics.geometryViolations++;
        const area = room.w * room.h;
        if (target.area !== null) {
            metrics.areaTargets++;
            if (!Number.isFinite(target.area)) throw new RangeError(`${label}: unrepresentable target area for '${room.id}'`);
            if (Number.isFinite(area)) addAreaError(metrics, Math.abs(area - target.area));
            else {
                // A finite difference in million cm² can survive a cm² product
                // overflow. Use a power of two to retain near-equal endpoints.
                const scale = 2 ** 20;
                const actual = (Math.max(room.w, room.h) / scale) * Math.min(room.w, room.h);
                addAreaError(metrics, 0, Math.abs(actual - target.area / scale) * (scale / 1e6));
            }
        }
        observe?.(room, module, target, detail, area);
    });
    return metrics;
}

function addGeometryMetrics(total, local) {
    for (const key of ["rooms", "geometryViolations", "aspectViol", "sideViol", "sideMaxViol", "areaMinViol", "areaTargets"]) total[key] += local[key];
    total.worstAspectExcess = Math.max(total.worstAspectExcess, local.worstAspectExcess);
    total.worstSideShort = Math.max(total.worstSideShort, local.worstSideShort);
    addAreaError(total, local.areaErrorCm2, local.scaledAreaErrorM);
}

module.exports = { prepareGeometryScope, visitDeliveredRooms, emptyGeometryMetrics, measureGeometry, addGeometryMetrics, areaErrorM };
