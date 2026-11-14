// Original analytic controls. Pixel colors average a fixed 16-by-16 grid;
// geometry measurements use the authored curves, independently of the tracer.
export function junctionSource({
    rotation = 1.13,
    bendRadius = 0,
    slope = .5,
    shadeLength = 32,
    cutBend = 0,
    paints = [[255, 255, 255], [37, 116, 201], [74, 145, 218]],
    island = null,
} = {}) {
    const width = 96;
    const height = 96;
    const center = { x: 48.23, y: 40.17 };
    const cosine = Math.cos(rotation);
    const sine = Math.sin(rotation);
    const shadeWidth = 3;
    const edge = x => slope * (Math.sqrt(x * x + bendRadius * bendRadius) - bendRadius);
    const local = point => ({
        x: cosine * (point.x - center.x) + sine * (point.y - center.y),
        y: -sine * (point.x - center.x) + cosine * (point.y - center.y),
    });
    const world = point => ({
        x: center.x + cosine * point.x - sine * point.y,
        y: center.y + sine * point.x + cosine * point.y,
    });
    const paintAt = point => {
        if (island && Math.hypot(point.x - island.x, point.y - island.y) < island.radius) return 0;
        const depth = point.y - edge(point.x);
        if (depth < 0) return 0;
        return point.x >= cutBend * depth * depth && point.x < shadeLength && depth < shadeWidth ? 2 : 1;
    };
    const grid = 16;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const masses = [0, 0, 0];
            for (let sy = 0; sy < grid; sy++) {
                for (let sx = 0; sx < grid; sx++) {
                    const point = local({ x: x + (sx + .5) / grid, y: y + (sy + .5) / grid });
                    // The separate swatch makes the three source paints explicit.
                    const paint = x >= 2 && x < 10 && y >= 2 && y < 10 ? 2 : paintAt(point);
                    masses[paint]++;
                }
            }
            const at = 4 * (y * width + x);
            for (let channel = 0; channel < 3; channel++) {
                data[at + channel] = Math.round(masses.reduce((sum, mass, paint) =>
                    sum + mass * paints[paint][channel], 0) / (grid * grid));
            }
            data[at + 3] = 255;
        }
    }
    return { input: { width, height, data }, local, world, edge, paints, shadeWidth, island };
}

export const paintHex = rgb => "#" + rgb.map(value => value.toString(16).padStart(2, "0")).join("");

export function interfaceChains(result, shape, first, second = null) {
    const a = result.stats.palette.indexOf(paintHex(shape.paints[first]));
    const b = second === null ? null : result.stats.palette.indexOf(paintHex(shape.paints[second]));
    return result.debug.chains.filter(chain => {
        if (chain.left < 0 || chain.right < 0) return false;
        const colors = [chain.left, chain.right].map(id => result.debug.faces[id].color);
        return colors.includes(a) && (b === null || colors.includes(b));
    });
}

export function sourceDistance(point, polylines) {
    let distance = Infinity;
    for (const points of polylines) {
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1];
            const b = points[i];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) /
                (dx * dx + dy * dy || 1)));
            distance = Math.min(distance, Math.hypot(point.x - a.x - t * dx, point.y - a.y - t * dy));
        }
    }
    return distance;
}

export function junctionEndpoint(result, shape) {
    const chains = interfaceChains(result, shape, 0);
    const endpoints = chains.flatMap(chain => [chain.segments[0].a, chain.segments.at(-1).b].map(shape.local));
    return endpoints.reduce((best, point) =>
        Math.hypot(point.x, point.y) < Math.hypot(best.x, best.y) ? point : best);
}

export function contourError(result, shape) {
    const contours = interfaceChains(result, shape, 0).map(chain => chain.flat.map(shape.local));
    return Math.max(...Array.from({ length: 49 }, (_, i) => {
        const x = -3 + i / 8;
        return sourceDistance({ x, y: shape.edge(x) }, contours);
    }));
}
