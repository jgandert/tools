/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const corePath = path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'));
const { createTracer } = require(corePath);

const paints = {
    first: [20, 20, 220],
    second: [220, 220, 20],
    thin: [120, 120, 120],
    remote: [220, 20, 220],
};
const hex = rgb => '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');
const width = 96;
const height = 64;

function makeImage(orientation, reflected) {
    const data = new Uint8ClampedArray(width * height * 4);
    const vertical = orientation === 'vertical';
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const firstSide = vertical ? x < width / 2 : y < height / 2;
            const color = firstSide ? paints.first : paints.second;
            data.set([...color, 255], (y * width + x) * 4);
        }
    }
    const stripeStart = vertical ? 47 : 31;
    const stripeEnd = stripeStart + 1;
    const stripeFirst = 8;
    const stripeLast = (vertical ? height : width) - 8;
    for (let along = stripeFirst; along < stripeLast; along++) {
        for (let across = stripeStart; across <= stripeEnd; across++) {
            const x = vertical ? across : along;
            const y = vertical ? along : across;
            data.set([...paints.thin, 255], (y * width + x) * 4);
        }
    }
    for (let y = 8; y < 20; y++) {
        for (let x = 8; x < 20; x++) data.set([...paints.remote, 255], (y * width + x) * 4);
    }
    if (!reflected) return { width, height, data, vertical, stripeStart, stripeEnd, stripeFirst, stripeLast };

    const mirrored = new Uint8ClampedArray(data.length);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const sourceX = vertical ? width - 1 - x : x;
            const sourceY = vertical ? y : height - 1 - y;
            const source = (sourceY * width + sourceX) * 4;
            mirrored.set(data.subarray(source, source + 4), (y * width + x) * 4);
        }
    }
    return { width, height, data: mirrored, vertical, stripeStart, stripeEnd, stripeFirst, stripeLast };
}

for (const orientation of ['vertical', 'horizontal']) {
    for (const reflected of [false, true]) {
        for (const noise of [0, 5]) {
            const image = makeImage(orientation, reflected);
            const result = createTracer().trace(image, {
                colors: 4,
                noise,
                minArea: 0,
                debug: true,
            });
            const context = `${orientation} stripe, reflected=${reflected}, noise=${noise}`;
            assert.deepEqual(result.stats.palette.slice().sort(), Object.values(paints).map(hex).sort(), `${context}: explicit palette`);
            assert.equal(result.stats.visibleRegions, 4, `${context}: thin paint remains a region`);
            assert.equal(result.stats.fallbackChains, 0, `${context}: no exact fallback`);
            assert.equal(result.stats.sampleFallbackChains, 0, `${context}: no sample fallback`);
            assert.match(result.stats.validation, /^passed/, `${context}: topology validates`);

            let retained = 0;
            const from = image.stripeFirst + 4;
            const to = image.stripeLast - 4;
            for (let along = from; along < to; along++) {
                for (let across = image.stripeStart; across <= image.stripeEnd; across++) {
                    const x = image.vertical ? across : along;
                    const y = image.vertical ? along : across;
                    const label = result.debug.labels[y * width + x];
                    assert.equal(result.stats.palette[label], hex(paints.thin), `${context}: source stripe pixel ${x},${y}`);
                    retained++;
                }
            }
            assert.equal(retained, (to - from) * 2, `${context}: all interior stripe pixels checked`);
        }
    }
}

console.log('PASS collinear explicit thin paints: both orientations, reflections, and noise levels');
