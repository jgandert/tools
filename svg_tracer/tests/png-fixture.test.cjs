'use strict';
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { decodePNG } = require('./helpers/png.cjs');

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const png = (...chunks) => Buffer.concat([signature, ...chunks]);
/** @param {string} name @param {ArrayLike<number>} [bytes] */
function chunk(name, bytes = []) {
    const payload = Buffer.from(bytes), result = Buffer.alloc(12 + payload.length);
    result.writeUInt32BE(payload.length);
    result.write(name, 4, 4, 'latin1');
    payload.copy(result, 8);
    result.writeUInt32BE(zlib.crc32(result.subarray(4, -4)), result.length - 4);
    return result;
}
function header(width = 1, height = 1, colorType = 2) {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(width);
    data.writeUInt32BE(height, 4);
    data[8] = 8;
    data[9] = colorType;
    return chunk('IHDR', data);
}
const idat = rows => chunk('IDAT', zlib.deflateSync(Buffer.from(rows)));
const end = chunk('IEND');

function checkPixels(bytes, width, height, expected) {
    const original = Buffer.from(bytes);
    const image = decodePNG(bytes, { width, height });
    assert.deepEqual([image.width, image.height], [width, height]);
    assert.deepEqual(image.data, Uint8ClampedArray.from(expected));
    assert.equal(image.data.byteOffset, 0);
    assert.equal(image.data.buffer.byteLength, width * height * 4);
    assert.deepEqual(bytes, original, 'Decoding preserves the source bytes');
}

// Encode differences from authored, unmodified rows. Paeth chooses the nearest
// sample in left, above, corner order, including ties.
function filteredRows(rows, channels, firstFilter) {
    return Buffer.concat(rows.map((row, y) => {
        const filter = (firstFilter + y) % 5, previous = rows[y - 1] || [];
        const deltas = row.map((value, x) => {
            const left = row[x - channels] ?? 0, above = previous[x] ?? 0;
            const corner = previous[x - channels] ?? 0, target = left + above - corner;
            const paeth = [left, above, corner].reduce((best, sample) =>
                Math.abs(best - target) <= Math.abs(sample - target) ? best : sample);
            const prediction = [0, left, above, Math.floor((left + above) / 2), paeth][filter];
            return (value - prediction) & 255;
        });
        return Buffer.from([filter, ...deltas]);
    }));
}
for (const width of [1, 2, 7]) {
    for (const channels of [3, 4]) {
        const rows = Array.from({ length: 7 }, (_, y) => Array.from({ length: width * channels },
            (_, x) => (37 + x * 73 + y * 151 + x * y * 29 + x * x * 17) & 255));
        const expected = [];
        for (const row of rows) {
            for (let x = 0; x < row.length; x += channels) {
                expected.push(row[x], row[x + 1], row[x + 2], channels === 4 ? row[x + 3] : 255);
            }
        }
        for (let firstFilter = 0; firstFilter < 5; firstFilter++) {
            const file = png(header(width, rows.length, channels === 4 ? 6 : 2),
                idat(filteredRows(rows, channels, firstFilter)), end);
            checkPixels(file, width, rows.length, expected);
        }
    }
}

const blackKey = chunk('tRNS', Buffer.alloc(6));
checkPixels(png(header(4), blackKey, idat([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), end),
    4, 1, [0, 0, 0, 0, 1, 0, 0, 255, 0, 1, 0, 255, 0, 0, 1, 255]);

const palette = chunk('PLTE', [9, 8, 7]), ancillary = chunk('vpAg', [5]);
const keyed = zlib.deflateSync(Buffer.from([0, 17, 68, 201, 17, 68, 200]));
const lastData = Buffer.concat([keyed.subarray(2), Buffer.from([0xde, 0xad])]);
checkPixels(png(header(2), palette, chunk('tRNS', [1, 17, 2, 68, 3, 201]), ancillary,
    chunk('IDAT'), chunk('IDAT', keyed.subarray(0, 2)), chunk('IDAT'), chunk('IDAT', lastData), ancillary, end),
    2, 1, [17, 68, 201, 0, 17, 68, 200, 255]);
checkPixels(png(header(1, 1, 6), chunk('PLTE', Buffer.alloc(256 * 3)), idat([0, 31, 201, 8, 119]), end),
    1, 1, [31, 201, 8, 119]);

const rgbHeader = header(), pixel = idat([0, 1, 2, 3]);
const wrongCRC = Buffer.from(ancillary);
wrongCRC[wrongCRC.length - 1] ^= 1;
const oversized = Buffer.from(ancillary);
oversized.writeUInt32BE(0x80000000);
/** @type {Array<[Buffer[], RegExp]>} */
const malformed = [
    [[pixel, rgbHeader, end], /First PNG chunk must be IHDR/],
    [[chunk('IHDR', [0]), pixel, end], /IHDR length/],
    [[rgbHeader, rgbHeader, pixel, end], /Duplicate PNG IHDR/],
    [[chunk('\xc9HDR', rgbHeader.subarray(8, -4)), pixel, end], /chunk type/],
    [[rgbHeader, chunk('vp0g'), pixel, end], /chunk type/],
    [[rgbHeader, chunk('VpAg'), pixel, end], /critical PNG chunk/],
    [[rgbHeader, wrongCRC, pixel, end], /vpAg CRC/],
    [[rgbHeader, oversized], /chunk length exceeds 31 bits/],
    [[rgbHeader, pixel.subarray(0, -1)], /Truncated PNG chunk/],
    [[rgbHeader, pixel, end.subarray(0, 5)], /Truncated PNG chunk/],
    [[rgbHeader, palette, palette, pixel, end], /PNG PLTE/],
    [[rgbHeader, blackKey, palette, pixel, end], /PNG PLTE/],
    [[rgbHeader, pixel, palette, end], /PNG PLTE/],
    [[rgbHeader, blackKey, blackKey, pixel, end], /PNG tRNS/],
    [[rgbHeader, pixel, blackKey, end], /PNG tRNS/],
    [[rgbHeader, chunk('tRNS', [0]), pixel, end], /tRNS length/],
    [[header(1, 1, 6), blackKey, pixel, end], /tRNS requires RGB without alpha/],
    [[rgbHeader, chunk('IDAT'), ancillary, pixel, end], /IDAT chunks must be consecutive/],
    [[rgbHeader, end], /Missing PNG IDAT/],
    [[rgbHeader, pixel], /Missing PNG IEND/],
    [[rgbHeader, pixel, chunk('IEND', [0])], /IEND length/],
    [[rgbHeader, pixel, end, Buffer.from([0])], /Trailing bytes after PNG IEND/],
];
for (const [parts, diagnostic] of malformed) {
    assert.throws(() => decodePNG(png(...parts)), diagnostic);
}
for (const length of [0, 4, 257 * 3]) {
    assert.throws(() => decodePNG(png(rgbHeader, chunk('PLTE', Buffer.alloc(length)), pixel, end)), /PLTE length/);
}
for (const [w, h] of [[0, 1], [1, 0], [0x80000000, 1], [1, 0x80000000]]) {
    assert.throws(() => decodePNG(png(header(w, h), pixel, end)), /positive 31-bit/);
}
assert.throws(() => decodePNG(png(header(0x7fffffff, 0x7fffffff), pixel, end)), /exact integer range/);
/** @type {Array<[number, number, RegExp]>} */
const unsupportedFields = [
    [8, 16, /Only 8-bit/], [9, 3, /Only RGB\/RGBA/], [10, 1, /compression method/],
    [11, 1, /filter method/], [12, 1, /Interlaced/],
];
for (const [offset, value, diagnostic] of unsupportedFields) {
    const data = Buffer.from(rgbHeader.subarray(8, -4));
    data[offset] = value;
    assert.throws(() => decodePNG(png(chunk('IHDR', data), pixel, end)), diagnostic);
}
assert.throws(() => decodePNG(Buffer.alloc(8)), /PNG signature/);
assert.throws(() => decodePNG(png(rgbHeader, idat([0, 1, 2]), end)), /PNG scanline length/);
assert.throws(() => decodePNG(png(rgbHeader, idat([0, 1, 2, 3, 4]), end)), { code: 'ERR_BUFFER_TOO_LARGE' });
assert.throws(() => decodePNG(png(rgbHeader, idat([5, 1, 2, 3]), end)), /PNG row filter/);
const invalidZlib = png(rgbHeader, chunk('IDAT', [0xff]), end);
assert.throws(() => decodePNG(invalidZlib, { width: 2, height: 1 }), /Decoded width/);
assert.throws(() => decodePNG(invalidZlib, { width: 1, height: 2 }), /Decoded height/);
console.log('PNG fixture controls passed for filters, transparency, chunk structure and decode bounds.');
