// Independent holdout: an oblique rectangular opening has a complete thin
// rectangular border. Its four analytic normal widths do not use tracer data.
export function thinRectangle({ rotation = .31, offset = [.17, -.29], shadeWidth = 1.5, paints, fourth = null, interrupted = false }) {
    const width = 112;
    const height = 104;
    const center = { x: width / 2 + offset[0], y: height / 2 + offset[1] };
    const radius = { x: 29, y: 21 };
    const cosine = Math.cos(rotation);
    const sine = Math.sin(rotation);
    const local = p => ({ x: cosine * (p.x - center.x) + sine * (p.y - center.y), y: -sine * (p.x - center.x) + cosine * (p.y - center.y) });
    const world = p => ({ x: center.x + cosine * p.x - sine * p.y, y: center.y + sine * p.x + cosine * p.y });
    const data = new Uint8ClampedArray(width * height * 4);
    const owners = new Int16Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const counts = new Array(paints.length).fill(0);
            for (let sy = 0; sy < 8; sy++) {
                for (let sx = 0; sx < 8; sx++) {
                    const p = local({ x: x + (sx + .5) / 8, y: y + (sy + .5) / 8 });
                    let paint = Math.abs(p.x) <= radius.x && Math.abs(p.y) <= radius.y ? 0 : 1;
                    if (paint === 1 && Math.abs(p.x) <= radius.x + shadeWidth && Math.abs(p.y) <= radius.y + shadeWidth) {
                        paint = interrupted && Math.abs(p.y) < 4 ? 1 : 2;
                    }
                    if (fourth && x >= 4 && x < 4 + fourth && y >= 4 && y < 4 + fourth) paint = 3;
                    counts[paint]++;
                }
            }
            const at = y * width + x;
            owners[at] = counts.indexOf(Math.max(...counts));
            for (let c = 0; c < 3; c++) data[at * 4 + c] = Math.round(counts.reduce((sum, count, color) => sum + count * paints[color][c], 0) / 64);
            data[at * 4 + 3] = 255;
        }
    }
    return { input: { width, height, data }, local, world, radius, paints, owners, shadeWidth };
}

export function rectangleWidths(shape, result) {
    const toHex = rgb => "#" + rgb.map(value => value.toString(16).padStart(2, "0")).join("");
    const colors = shape.paints.map(paint => result.stats.palette.indexOf(toHex(paint)));
    const { faces, chains } = result.debug;
    const byPair = (a, b) => chains.filter(chain => {
        const pair = [faces[chain.left]?.color, faces[chain.right]?.color];
        return pair.includes(colors[a]) && pair.includes(colors[b]);
    }).map(chain => chain.flat.map(shape.local));
    const inner = byPair(0, 2);
    const outer = byPair(1, 2);
    function hit(polylines, origin, normal, expected) {
        let nearest = null;
        for (const points of polylines) for (let i = 1; i < points.length; i++) {
            const a = points[i - 1];
            const b = points[i];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const denominator = normal.x * dy - normal.y * dx;
            if (Math.abs(denominator) < 1e-9) continue;
            const t = ((a.x - origin.x) * dy - (a.y - origin.y) * dx) / denominator;
            const u = ((a.x - origin.x) * normal.y - (a.y - origin.y) * normal.x) / denominator;
            if (u < -1e-8 || u > 1 + 1e-8 || Math.abs(t - expected) > 2) continue;
            if (nearest === null || Math.abs(t - expected) < Math.abs(nearest - expected)) nearest = t;
        }
        return nearest;
    }
    const widths = [];
    for (const normal of [{ x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 }]) {
        for (let i = -8; i <= 8; i++) {
            const origin = { x: normal.x * shape.radius.x - normal.y * i, y: normal.y * shape.radius.y + normal.x * i };
            const a = hit(inner, origin, normal, 0);
            const b = hit(outer, origin, normal, shape.shadeWidth);
            widths.push(a === null || b === null ? null : b - a);
        }
    }
    return widths;
}
