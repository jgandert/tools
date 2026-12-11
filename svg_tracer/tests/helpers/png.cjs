/* Copyright 2026 Joschua Gandert - SPDX-License-Identifier: Apache-2.0 */
'use strict';
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readChunk(buffer, offset) {
    assert(offset + 12 <= buffer.length, 'Truncated PNG chunk');
    const length = buffer.readUInt32BE(offset);
    assert(length <= 0x7fffffff, 'PNG chunk length exceeds 31 bits');
    const start = offset + 8, end = start + length;
    assert(end + 4 <= buffer.length, 'Truncated PNG chunk');
    const type = buffer.toString('latin1', offset + 4, start);
    assert(/^[A-Za-z]{4}$/.test(type), 'PNG chunk type must be four ASCII letters');
    assert.equal(zlib.crc32(buffer.subarray(offset + 4, end)), buffer.readUInt32BE(end), `PNG ${type} CRC`);
    return { type, data: buffer.subarray(start, end), next: end + 4 };
}

function readImageChunks(buffer, expectedDimensions) {
    assert(buffer.subarray(0, 8).equals(signature), 'PNG signature');
    const header = readChunk(buffer, 8);
    assert.equal(header.type, 'IHDR', 'First PNG chunk must be IHDR');
    assert.equal(header.data.length, 13, 'PNG IHDR length');
    const width = header.data.readUInt32BE(0), height = header.data.readUInt32BE(4);
    assert(width > 0 && width <= 0x7fffffff && height > 0 && height <= 0x7fffffff,
        'PNG dimensions must be positive 31-bit integers');
    assert.equal(header.data[8], 8, 'Only 8-bit PNG fixtures are supported');
    const colorType = header.data[9];
    assert(colorType === 2 || colorType === 6, 'Only RGB/RGBA PNG fixtures are supported');
    const channels = colorType === 2 ? 3 : 4;
    assert.equal(header.data[10], 0, 'PNG compression method');
    assert.equal(header.data[11], 0, 'PNG filter method');
    assert.equal(header.data[12], 0, 'Interlaced PNG fixtures are unsupported');
    if (expectedDimensions !== undefined) {
        const suffix = expectedDimensions.filename ? `: ${expectedDimensions.filename}` : '';
        assert.equal(width, expectedDimensions.width, `Decoded width${suffix}`);
        assert.equal(height, expectedDimensions.height, `Decoded height${suffix}`);
    }

    const compressed = [];
    let previous = header.type;
    let hasPalette = false;
    let transparency = null;
    for (let offset = header.next; offset < buffer.length;) {
        const { type, data, next } = readChunk(buffer, offset);
        if (type === 'IDAT') {
            assert(compressed.length === 0 || previous === 'IDAT', 'PNG IDAT chunks must be consecutive');
            compressed.push(data);
        } else if (type === 'PLTE') {
            assert(!hasPalette && transparency === null && compressed.length === 0,
                'PNG PLTE must appear once before tRNS and IDAT');
            assert(data.length > 0 && data.length <= 256 * 3 && data.length % 3 === 0, 'PNG PLTE length');
            hasPalette = true;
        } else if (type === 'tRNS') {
            assert.equal(channels, 3, 'PNG tRNS requires RGB without alpha');
            assert(transparency === null && compressed.length === 0, 'PNG tRNS must appear once before IDAT');
            assert.equal(data.length, 6, 'PNG tRNS length');
            transparency = [data[1], data[3], data[5]];
        } else if (type === 'IEND') {
            assert.equal(data.length, 0, 'PNG IEND length');
            assert.equal(next, buffer.length, 'Trailing bytes after PNG IEND');
            assert(compressed.length > 0, 'Missing PNG IDAT');
            return { width, height, channels, compressed, transparency };
        } else {
            assert.notEqual(type, 'IHDR', 'Duplicate PNG IHDR');
            assert(type[0] >= 'a', `Unsupported critical PNG chunk: ${type}`);
        }
        previous = type;
        offset = next;
    }
    assert.fail('Missing PNG IEND');
}

/**
 * Decode a standalone, noninterlaced 8-bit RGB/RGBA fixture PNG.
 * @param {Buffer} buffer
 * @param {{width: number, height: number, filename?: string}} [expectedDimensions]
 */
function decodePNG(buffer, expectedDimensions) {
    const { width, height, channels, compressed, transparency } = readImageChunks(buffer, expectedDimensions);
    const stride = width * channels;
    const scanlineBytes = (stride + 1) * height;
    assert(Number.isSafeInteger(scanlineBytes), 'PNG scanline length exceeds exact integer range');
    const input = compressed.length === 1 ? compressed[0] : Buffer.concat(compressed);
    const filtered = zlib.inflateSync(input, { maxOutputLength: scanlineBytes });
    assert.equal(filtered.length, scanlineBytes, 'PNG scanline length');
    // After reading a row's filter, each source byte is y + 1 ahead of its RGB destination.
    const samples = channels === 3 ? filtered : Buffer.alloc(stride * height);
    const paeth = (a, b, c) => {
        const p = a + b - c, da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
        return da <= db && da <= dc ? a : db <= dc ? b : c;
    };
    for (let y = 0; y < height; y++) {
        const filter = filtered[y * (stride + 1)];
        assert(filter <= 4, 'PNG row filter');
        for (let x = 0; x < stride; x++) {
            const at = y * stride + x;
            const left = x >= channels ? samples[at - channels] : 0;
            const up = y ? samples[at - stride] : 0;
            const upperLeft = y && x >= channels ? samples[at - stride - channels] : 0;
            const prediction = filter === 1 ? left : filter === 2 ? up : filter === 3
                ? Math.floor((left + up) / 2) : filter === 4 ? paeth(left, up, upperLeft) : 0;
            samples[at] = (filtered[at + y + 1] + prediction) & 255;
        }
    }
    if (channels === 4) {
        return { width, height, data: new Uint8ClampedArray(samples.buffer, samples.byteOffset, samples.byteLength) };
    }
    const data = new Uint8ClampedArray(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel++) {
        const at = pixel * 3, output = pixel * 4;
        const r = samples[at], g = samples[at + 1], b = samples[at + 2];
        data[output] = r; data[output + 1] = g; data[output + 2] = b;
        const matchesKey = transparency !== null && r === transparency[0] && g === transparency[1] && b === transparency[2];
        data[output + 3] = matchesKey ? 0 : 255;
    }
    return { width, height, data };
}

module.exports = { decodePNG };
