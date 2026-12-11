'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { loadCapture, main } = require('./verify-sharp-raster.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Temporary synthetic rasters exercise capture integrity with authored pixel values.
function syntheticPNG(width, height, compressed, transparency = null) {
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
    const chunks = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header)];
    if (transparency) chunks.push(chunk('tRNS', transparency));
    return Buffer.concat([...chunks, chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}
function whiteRows(width, height) {
    const stride = width * 3 + 1;
    const rows = Buffer.alloc(stride * height, 255);
    for (let row = 0; row < height; row++) rows[row * stride] = 0;
    return rows;
}
assert.throws(() => main([]), /Usage:/);
assert.throws(() => main(['one', 'two']), /Usage:/);
const directory = fs.mkdtempSync(path.join(__dirname, '.sharp-manifest-test-'));
try {
    const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'sharp_geometric_test.png'));
    let opaqueKeyedHash;
    const manifest = {
        schemaVersion: 1, source: 'sharp_geometric_test.png', sourceSHA256: hash(source),
        sourceWidth: source.readUInt32BE(16), sourceHeight: source.readUInt32BE(20),
        browserName: 'chromium', chromium: '1.0.0.0', userAgent: 'Synthetic reader test Chrome/1.0.0.0',
        platform: 'synthetic-platform', architecture: 'synthetic-architecture',
        captureMethod: 'canvas.drawImage', completeImage: true, imageSmoothingEnabled: true, imageSmoothingQuality: 'high',
        records: [1024, 2000].map(size => {
            const rows = whiteRows(size, size), rgba = Buffer.alloc(size * size * 4, 255);
            const transparency = size === 1024 ? Buffer.from([0, 17, 0, 68, 0, 201]) : null;
            if (transparency) {
                rows.set([17, 68, 201, 17, 68, 200], 1);
                rgba.set([17, 68, 201, 255, 17, 68, 200, 255]);
                opaqueKeyedHash = hash(rgba);
                rgba[3] = 0;
            }
            const png = syntheticPNG(size, size, zlib.deflateSync(rows), transparency);
            const filename = `sharp-${size}-chromium.png`;
            fs.writeFileSync(path.join(directory, filename), png);
            return { filename, width: size, height: size, pngSHA256: hash(png), rgbaSHA256: hash(rgba) };
        }),
    };
    const write = value => fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(value));
    write(manifest);
    assert.equal(loadCapture(directory).images.size, 2, 'Reader accepts internally consistent records; provenance is not authentication');
    const bound = structuredClone(manifest);
    for (const record of bound.records) {
        const canonical = path.join(directory, record.filename);
        record.filename = `sharp-${record.width}-chromium-${record.pngSHA256}.png`;
        fs.copyFileSync(canonical, path.join(directory, record.filename));
    }
    write(bound);
    assert.equal(loadCapture(directory).images.size, 2, 'Both digest-bound PNGs verify');
    const linked = path.join(directory, bound.records[0].filename);
    fs.unlinkSync(linked);
    fs.symlinkSync(path.join(__dirname, 'fixtures', 'sharp_geometric_test.png'), linked);
    assert.throws(() => loadCapture(directory), /must remain in its capture directory/);
    for (const pngSHA256 of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(64) + '\n', 12, null]) {
        write({ ...manifest, records: [{ ...manifest.records[0], pngSHA256 }, manifest.records[1]] });
        assert.throws(() => loadCapture(directory), /Lowercase hexadecimal PNG SHA-256/);
    }
    for (const [change, expected] of [
        [m => { m.schemaVersion = 0; }, /manifest schema/],
        [m => { m.sourceSHA256 = '0'.repeat(64); }, /Source PNG SHA-256/],
        [m => { m.sourceWidth--; }, /Original source width/],
        [m => { m.browserName = 'skia'; }, /browser must be Chromium/],
        [m => { m.chromium = ''; }, /Chromium version/],
        [m => { m.userAgent = 'Skia diagnostic'; }, /Chromium user agent/],
        [m => { delete m.platform; }, /Recorded platform/],
        [m => { m.platform = ' \t'; }, /Recorded platform/],
        [m => { m.platform = 42; }, /Recorded platform/],
        [m => { delete m.architecture; }, /Recorded architecture/],
        [m => { m.architecture = ' \t'; }, /Recorded architecture/],
        [m => { m.architecture = 42; }, /Recorded architecture/],
        [m => { m.captureMethod = 'resize'; }, /Adapter canvas/],
        [m => { m.completeImage = false; }, /uncropped/],
        [m => { m.imageSmoothingQuality = 'low'; }, /smoothing quality/],
        [m => { m.records.pop(); }, /Exactly two/],
        [m => { m.records[1].width = 1024; }, /Both working dimensions/],
        [m => { m.records[0].filename = '../other.png'; }, /Capture filename/],
        [m => { m.records[0].filename = `sharp-1024-chromium-${'0'.repeat(64)}.png`; }, /Capture filename/],
        [m => { m.records[0].filename = bound.records[1].filename; }, /Capture filename/],
        [m => { m.records[0].pngSHA256 = '0'.repeat(64); }, /PNG SHA-256/],
        [m => { m.records[0].rgbaSHA256 = opaqueKeyedHash; }, /RGBA SHA-256/],
    ]) {
        const changed = structuredClone(manifest); change(changed); write(changed);
        assert.throws(() => loadCapture(directory), expected);
    }
    const tiny = syntheticPNG(2, 2, zlib.deflateSync(whiteRows(2, 2)));
    const invalidZlib = syntheticPNG(1024, 1, Buffer.from([0xff]));
    for (const { png, rgbaSHA256, diagnostic } of [
        { png: tiny, rgbaSHA256: hash(Buffer.alloc(2 * 2 * 4, 255)), diagnostic: /Decoded width: sharp-1024-chromium\.png/ },
        { png: invalidZlib, rgbaSHA256: manifest.records[0].rgbaSHA256, diagnostic: /Decoded height: sharp-1024-chromium\.png/ },
    ]) {
        const changed = structuredClone(manifest), record = changed.records[0];
        fs.writeFileSync(path.join(directory, record.filename), png);
        record.pngSHA256 = hash(png);
        record.rgbaSHA256 = rgbaSHA256;
        write(changed);
        assert.throws(() => loadCapture(directory), diagnostic);
    }
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
console.log('Sharp raster reader controls passed: arguments, complete source, browser metadata, dimensions, paths, PNG and RGBA integrity.');
