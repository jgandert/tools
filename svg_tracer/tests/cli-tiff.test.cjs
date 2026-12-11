'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const alpha = (value, count = 1, type = 3) => [338, type, count, value];
const unrelated = [65001, 7, 1000000, 0xffff];
const rgba = { hasAlpha: true, space: 'srgb', depth: 'uchar' };
const opaque = { ...rgba, hasAlpha: false };

// Only the header and first image directory are needed for this metadata check.
function directory(big, little, entries) {
    const headerSize = big ? 16 : 8;
    const countSize = big ? 8 : 2;
    const entrySize = big ? 20 : 12;
    const bytes = Buffer.alloc(headerSize + countSize + entries.length * entrySize + (big ? 8 : 4));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint16(0, little ? 0x4949 : 0x4d4d);
    view.setUint16(2, big ? 43 : 42, little);
    if (big) {
        view.setUint16(4, 8, little);
        view.setBigUint64(8, BigInt(headerSize), little);
        view.setBigUint64(headerSize, BigInt(entries.length), little);
    } else {
        view.setUint32(4, headerSize, little);
        view.setUint16(headerSize, entries.length, little);
    }
    let pos = headerSize + countSize;
    for (const [tag, type, count, value] of entries) {
        view.setUint16(pos, tag, little);
        view.setUint16(pos + 2, type, little);
        if (big) view.setBigUint64(pos + 4, BigInt(count), little);
        else view.setUint32(pos + 4, Number(count), little);
        view.setUint16(pos + (big ? 12 : 8), value, little);
        pos += entrySize;
    }
    // Neither the next-directory pointer nor the vendor field is followed.
    bytes.fill(0xff, pos);
    return bytes;
}

function directoryCases(check) {
    for (const big of [false, true]) for (const little of [false, true]) {
        const make = entries => directory(big, little, entries);
        check(make([]), opaque);
        check(make([unrelated]), opaque);
        check(make([alpha(1), unrelated]), rgba);
        check(make([unrelated, alpha(2)]), rgba);
        assert.throws(() => check(make([unrelated]), rgba), /without an ExtraSamples tag.*RGB or RGBA PNG/);
        assert.throws(() => check(make([alpha(2)]), opaque), /omitted declared alpha/);
        for (const value of [0, 3, 65535]) {
            assert.throws(() => check(make([alpha(value)]), opaque), /does not declare alpha/);
        }
        for (const entry of [alpha(2, 0), alpha(2, 2), alpha(0, 2), alpha(2, 1, 4)]) {
            assert.throws(() => check(make([entry]), rgba), /one SHORT/);
        }
        assert.throws(() => check(make([alpha(0), unrelated, alpha(2)]), rgba), /duplicate ExtraSamples/);
        const bytes = make([alpha(2)]);
        for (const cut of [7, (big ? 24 : 10) - 1, bytes.length - (big ? 9 : 5), bytes.length - 1]) {
            assert.throws(() => check(bytes.subarray(0, cut), rgba), /Truncated TIFF/);
        }
    }
    let bytes = directory(true, true, [alpha(2)]);
    bytes.writeUInt16LE(4, 4);
    assert.throws(() => check(bytes, rgba), /BigTIFF offset size or reserved/);
    bytes.writeUInt16LE(8, 4);
    bytes.writeUInt16LE(1, 6);
    assert.throws(() => check(bytes, rgba), /BigTIFF offset size or reserved/);
    bytes.writeUInt16LE(0, 6);
    for (const count of [65536n, 2n ** 63n + 1n]) {
        bytes.writeBigUInt64LE(count, 16);
        assert.throws(() => check(bytes, rgba), /65,535-entry limit/);
    }
    bytes.writeBigUInt64LE(2n ** 53n + 1n, 8);
    assert.throws(() => check(bytes, rgba), /safe file-offset range/);
    bytes.writeBigUInt64LE(16n, 8);
    bytes.writeBigUInt64LE(1n, 16);
    bytes.writeBigUInt64LE(2n ** 32n + 1n, 28);
    assert.throws(() => check(bytes, rgba), /one SHORT/);
    bytes = directory(false, true, []);
    bytes.writeUInt32LE(4, 4);
    assert.throws(() => check(bytes, opaque), /overlaps the header/);
    bytes.writeUInt16LE(44, 2);
    assert.throws(() => check(bytes, opaque), /TIFF version 44/);
    bytes.writeUInt16LE(0, 0);
    assert.throws(() => check(bytes, opaque), /TIFF byte order/);

    const maximum = Array(65535).fill(unrelated);
    maximum[maximum.length - 1] = alpha(2);
    check(directory(true, false, maximum), rgba);
}

function metadataCases(check) {
    const declared = directory(false, true, [alpha(2)]);
    const absent = directory(false, true, []);
    for (const [space, depths] of [
        ['b-w', ['float', 'int', 'uint']], ['srgb', ['short', 'int', 'uint']],
        ['cmyk', ['float', 'ushort', 'short', 'int', 'uint']], ['labs', ['short']],
    ]) for (const depth of depths) {
        const metadata = { hasAlpha: true, space, depth };
        assert.throws(() => check(declared, metadata), /loses opacity.*RGB or RGBA PNG/);
        check(absent, { ...metadata, hasAlpha: false });
    }
    for (const [space, depth] of [
        ['b-w', 'uchar'], ['srgb', 'uchar'], ['cmyk', 'uchar'], ['grey16', 'ushort'],
        ['rgb16', 'ushort'], ['scrgb', 'float'], ['b-w', 'char'], ['srgb', 'char'],
        ['cmyk', 'char'], ['grey16', 'short'],
    ]) check(declared, { hasAlpha: true, space, depth });
}

function ioCases(filename, validate) {
    // Model a sparse BigTIFF without creating a multi-gigabyte file on test hosts.
    const far = 2 ** 32 + 64;
    const bytes = directory(true, false, [alpha(2)]);
    bytes.writeBigUInt64BE(BigInt(far), 8);
    fs.writeFileSync(filename, bytes);
    const { fstatSync, readSync, closeSync } = fs;
    const warn = console.warn;
    const warnings = [];
    const readError = Object.assign(new Error('read fault'), { code: 'EIO' });
    const closeError = Object.assign(new Error('close fault'), { code: 'EBADF' });
    let earlyEOF = false, failRead = false, failClose = false;
    let closes = 0, bytesRead = 0;
    try {
        console.warn = message => warnings.push(message);
        fs.fstatSync = (fd, options) => ({ ...fstatSync(fd, options), size: BigInt(far + bytes.length - 16) });
        fs.readSync = (fd, buffer, start, length, position) => {
            if (failRead) throw readError;
            if (earlyEOF && position > 0) return 0;
            assert.ok(position + length <= 16 || position >= far && position + length <= far + 28);
            const physical = position < 16 ? position : position - far + 16;
            const n = readSync(fd, buffer, start, Math.min(3, length), physical);
            bytesRead += n;
            return n;
        };
        fs.closeSync = fd => {
            closes++;
            closeSync(fd);
            if (failClose) throw closeError;
        };
        validate(filename, rgba);
        assert.equal(bytesRead, 16 + 8 + 20);
        earlyEOF = true;
        assert.throws(() => validate(filename, rgba), /Unexpected end/);
        earlyEOF = false;
        failClose = true;
        assert.throws(() => validate(filename, rgba), error => error === closeError);
        failRead = true;
        assert.throws(() => validate(filename, rgba), error => error === readError);
        assert.equal(closes, 4);
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0].includes('close fault'));
    } finally {
        Object.assign(fs, { fstatSync, readSync, closeSync });
        console.warn = warn;
    }
}

async function main() {
    const { validateTiffAlpha } = await import('../cli/tiff-alpha.mjs');
    const root = fs.mkdtempSync(join(tmpdir(), 'svg-tiff-'));
    const filename = join(root, 'directory.tif');
    const check = (bytes, metadata) => {
        fs.writeFileSync(filename, bytes);
        validateTiffAlpha(filename, metadata);
    };
    try {
        assert.throws(() => validateTiffAlpha(filename, opaque), { code: 'ENOENT' });
        directoryCases(check);
        metadataCases(check);
        ioCases(filename, validateTiffAlpha);
    } finally {
        fs.rmSync(root, { force: true, recursive: true });
    }
    console.log('PASS CLI TIFF first-directory bounds, alpha declarations, decoder metadata, and file cleanup');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
