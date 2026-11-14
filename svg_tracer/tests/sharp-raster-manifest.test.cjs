'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { loadCapture, main } = require('./verify-sharp-raster.cjs');
const { decodePNG } = require('./helpers/png.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Temporary all-white synthetic PNGs test the integrity reader only. They were
// not made by Chromium and are never traced or delivered as browser fixtures.
function syntheticPNG(width, height) {
    const chunk = (name, data) => {
        const body = Buffer.concat([Buffer.from(name), data]), output = Buffer.alloc(body.length + 8);
        output.writeUInt32BE(data.length); body.copy(output, 4);
        let crc = 0xffffffff;
        for (const byte of body) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ crc >>> 1 : crc >>> 1;
        }
        output.writeUInt32BE((crc ^ 0xffffffff) >>> 0, output.length - 4);
        return output;
    };
    const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
    const pixels = Buffer.alloc((width * 3 + 1) * height, 255);
    for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
assert.throws(() => main([]), /Usage:/);
assert.throws(() => main(['one', 'two']), /Usage:/);
const directory = fs.mkdtempSync(path.join(__dirname, '.sharp-manifest-test-'));
try {
    const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'sharp_geometric_test.png'));
    const manifest = {
        schemaVersion: 1, source: 'sharp_geometric_test.png', sourceSHA256: hash(source),
        sourceWidth: source.readUInt32BE(16), sourceHeight: source.readUInt32BE(20),
        browserName: 'chromium', chromium: '1.0.0.0', userAgent: 'Synthetic reader test Chrome/1.0.0.0',
        captureMethod: 'canvas.drawImage', completeImage: true, imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
        records: [1024, 2000].map(size => {
            const png = syntheticPNG(size, size), filename = `sharp-${size}-chromium.png`;
            fs.writeFileSync(path.join(directory, filename), png);
            return { filename, width: size, height: size, pngSHA256: hash(png), rgbaSHA256: hash(decodePNG(png).data) };
        }),
    };
    const write = value => fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(value));
    write(manifest);
    assert.equal(loadCapture(directory).images.size, 2, 'Reader accepts internally consistent records; provenance is not authentication');
    for (const [change, expected] of [
        [m => { m.schemaVersion = 0; }, /manifest schema/],
        [m => { m.sourceSHA256 = '0'.repeat(64); }, /Source PNG SHA-256/],
        [m => { m.sourceWidth--; }, /Original source width/],
        [m => { m.browserName = 'skia'; }, /browser must be Chromium/],
        [m => { m.chromium = ''; }, /Chromium version/],
        [m => { m.userAgent = 'Skia diagnostic'; }, /Chromium user agent/],
        [m => { m.captureMethod = 'resize'; }, /Adapter canvas/],
        [m => { m.completeImage = false; }, /uncropped/],
        [m => { m.imageSmoothingQuality = 'low'; }, /smoothing quality/],
        [m => { m.records.pop(); }, /Exactly two/],
        [m => { m.records[1].width = 1024; }, /Both working dimensions/],
        [m => { m.records[0].filename = '../other.png'; }, /Canonical capture filename/],
        [m => { m.records[0].pngSHA256 = '0'.repeat(64); }, /PNG SHA-256/],
        [m => { m.records[0].rgbaSHA256 = '0'.repeat(64); }, /RGBA SHA-256/],
    ]) {
        const changed = structuredClone(manifest); change(changed); write(changed);
        assert.throws(() => loadCapture(directory), expected);
    }
    const tiny = syntheticPNG(2, 2), changed = structuredClone(manifest);
    fs.writeFileSync(path.join(directory, changed.records[0].filename), tiny);
    changed.records[0].pngSHA256 = hash(tiny); changed.records[0].rgbaSHA256 = hash(decodePNG(tiny).data);
    write(changed);
    assert.throws(() => loadCapture(directory), /Decoded width/, 'Correct hashes cannot hide a cropped or mis-sized raster');
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
console.log('Sharp raster reader controls passed: arguments, complete source, browser metadata, dimensions, paths, PNG and RGBA integrity.');
