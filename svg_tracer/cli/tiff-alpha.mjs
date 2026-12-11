import fs from 'node:fs';

// These native conversions lose source opacity in the pinned Sharp/libvips build.
const unsupportedAlphaDepths = new Map([
    ['b-w', ['float', 'int', 'uint']],
    ['srgb', ['short', 'int', 'uint']],
    ['cmyk', ['float', 'ushort', 'short', 'int', 'uint']],
    ['labs', ['short']],
]);
const maxFilePosition = BigInt(Number.MAX_SAFE_INTEGER);

function unsupportedAlpha(reason) {
    return new Error(`Unsupported TIFF alpha (${reason}). Convert the image to an RGB or RGBA PNG.`);
}

function firstDirectoryHasAlpha(fd) {
    const { size } = fs.fstatSync(fd, { bigint: true });

    // Check the whole range before allocating. The next-IFD pointer must fit after
    // the table, but neither its value nor any pointed-to data is needed.
    function read(position, length, requiredAfter = 0) {
        const end = position + BigInt(length + requiredAfter);
        if (end > maxFilePosition) throw new Error('TIFF first directory exceeds the safe file-offset range.');
        if (end > size) throw new Error('Truncated TIFF header or first image directory.');
        const bytes = Buffer.allocUnsafe(length);
        let used = 0;
        while (used < length) {
            const bytesRead = fs.readSync(fd, bytes, used, length - used, Number(position) + used);
            if (bytesRead === 0) throw new Error('Unexpected end of TIFF header or first image directory.');
            used += bytesRead;
        }
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    const header = read(0n, 8);
    const order = header.getUint16(0);
    if (order !== 0x4949 && order !== 0x4d4d) throw new Error('Invalid TIFF byte order.');
    const little = order === 0x4949;
    const version = header.getUint16(2, little);
    const big = version === 43;
    if (!big && version !== 42) throw new Error(`Unsupported TIFF version ${version}.`);
    if (big && (header.getUint16(4, little) !== 8 || header.getUint16(6, little) !== 0)) {
        throw new Error('Invalid BigTIFF offset size or reserved field.');
    }
    const directoryOffset = big ? read(8n, 8).getBigUint64(0, little) : BigInt(header.getUint32(4, little));
    if (directoryOffset < (big ? 16n : 8n)) throw new Error('TIFF first image directory overlaps the header.');
    const countSize = big ? 8 : 2;
    const countField = read(directoryOffset, countSize);
    const entryCount = big ? countField.getBigUint64(0, little) : BigInt(countField.getUint16(0, little));
    if (entryCount > 65535n) throw new Error('TIFF first image directory exceeds the 65,535-entry limit.');
    const entrySize = big ? 20 : 12;
    const entries = read(directoryOffset + BigInt(countSize), Number(entryCount) * entrySize, big ? 8 : 4);

    // TIFF tag 338 names the extra samples. A singleton SHORT is inline in both layouts.
    let extraOffset = -1;
    for (let pos = 0; pos < entries.byteLength; pos += entrySize) {
        if (entries.getUint16(pos, little) !== 338) continue;
        if (extraOffset !== -1) throw unsupportedAlpha('duplicate ExtraSamples tag');
        extraOffset = pos;
    }
    if (extraOffset === -1) return false;
    const type = entries.getUint16(extraOffset + 2, little);
    const valueCount = big ? entries.getBigUint64(extraOffset + 4, little) : BigInt(entries.getUint32(extraOffset + 4, little));
    if (type !== 3 || valueCount !== 1n) throw unsupportedAlpha('ExtraSamples must contain one SHORT value');
    const value = entries.getUint16(extraOffset + (big ? 12 : 8), little);
    if (value !== 1 && value !== 2) throw unsupportedAlpha(`ExtraSamples value ${value} does not declare alpha`);
    return true;
}

export function validateTiffAlpha(filename, metadata) {
    const fd = fs.openSync(filename, 'r');
    let declared;
    let failure;
    try {
        declared = firstDirectoryHasAlpha(fd);
    } catch (error) {
        failure = error;
    } finally {
        try {
            fs.closeSync(fd);
        } catch (error) {
            if (failure) console.warn(`Warning: could not close TIFF ${filename}: ${error.message}`);
            else failure = error;
        }
    }
    if (failure) throw failure;
    if (declared !== metadata.hasAlpha) {
        throw unsupportedAlpha(declared ? 'decoder omitted declared alpha' : 'decoder found alpha without an ExtraSamples tag');
    }
    if (declared && unsupportedAlphaDepths.get(metadata.space)?.includes(metadata.depth)) {
        throw unsupportedAlpha(`decoder loses opacity for ${metadata.space} ${metadata.depth} samples`);
    }
}
