/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';

// Measurements come from the original full-size pixels, independently of
// palette discovery, the resized tracing raster and the exported geometry.
function sourceProbes(image) {
    const { width, height, data } = image, size = width * height;
    const white = new Uint8Array(size), queue = new Int32Array(size), holes = [], interiors = [];
    for (let p = 0; p < size; p++) white[p] = data[4 * p] >= 245 && data[4 * p + 1] >= 245 && data[4 * p + 2] >= 245 ? 1 : 0;
    for (let p = 0; p < size; p++) {
        if (!white[p]) continue;
        let head = 0, tail = 1, sumX = 0, sumY = 0, border = false;
        queue[0] = p;
        white[p] = 0;
        const enqueue = q => {
            if (white[q]) {
                white[q] = 0;
                queue[tail++] = q;
            }
        };
        while (head < tail) {
            const q = queue[head++], x = q % width, y = Math.floor(q / width);
            sumX += x + .5;
            sumY += y + .5;
            if (!x || !y || x === width - 1 || y === height - 1) border = true;
            if (x) enqueue(q - 1);
            if (x + 1 < width) enqueue(q + 1);
            if (y) enqueue(q - width);
            if (y + 1 < height) enqueue(q + width);
        }
        // All letter counters are much larger than isolated codec specks.

        if (!border && tail >= 200) holes.push({ x: sumX / tail / width, y: sumY / tail / height });
    }
    const colored = p => Math.max(255 - data[4 * p], 255 - data[4 * p + 1], 255 - data[4 * p + 2]) > 64;
    for (let y = 10; y < height - 4; y += 20) for (let x = 10; x < width - 4; x += 20) {
        let interior = true;
        for (let dy = -4; dy <= 4 && interior; dy++) for (let dx = -4; dx <= 4; dx++) {
            if (!colored((y + dy) * width + x + dx)) {
                interior = false;
                break;
            }
        }
        if (interior) interiors.push({ x: (x + .5) / width, y: (y + .5) / height });
    }
    return { holes, interiors };
}

module.exports = { sourceProbes };
