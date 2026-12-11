const DEFAULT_SEED = 0x4d4f5446;

function channelFrames(channels) {
    if (!Array.isArray(channels) || channels.length < 1 || channels.length > 32) {
        throw new TypeError("WAV requires between one and 32 channel arrays.");
    }
    const frames = channels[0]?.length;
    if (!Number.isSafeInteger(frames) || frames < 0 || channels.some(channel => !channel || channel.length !== frames)) {
        throw new TypeError("WAV channel arrays must have equal lengths.");
    }
    return frames;
}

function format(channelCount, sampleRate, { bitDepth = 24, dither = true, seed = DEFAULT_SEED } = {}) {
    if (bitDepth !== 16 && bitDepth !== 24) throw new RangeError("WAV bit depth must be 16 or 24.");
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError("WAV sample rate must be a positive integer.");
    const blockAlign = channelCount * bitDepth / 8;
    if (sampleRate * blockAlign > 0xffffffff) throw new RangeError("WAV exceeds the RIFF size limit.");
    return { channelCount, sampleRate, bitDepth, blockAlign, dither, randomState: (seed >>> 0) || DEFAULT_SEED };
}

function dataSize(frames, settings) {
    const bytes = frames * settings.blockAlign;
    if (!Number.isSafeInteger(frames) || frames < 0 || !Number.isSafeInteger(bytes) || bytes + bytes % 2 > 0xffffffff - 36) {
        throw new RangeError("WAV exceeds the RIFF size limit.");
    }
    return bytes;
}

function writeHeader(view, bytes, { channelCount, sampleRate, bitDepth, blockAlign }) {
    function text(offset, value) {
        for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    }
    text(0, "RIFF");
    view.setUint32(4, 36 + bytes + bytes % 2, true);
    text(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitDepth, true);
    text(36, "data");
    view.setUint32(40, bytes, true);
}

function writePcm(view, offset, channels, frames, settings) {
    const { bitDepth, dither } = settings;
    let randomState = settings.randomState;
    const random = () => {
        randomState ^= randomState << 13;
        randomState ^= randomState >>> 17;
        randomState ^= randomState << 5;
        return (randomState >>> 0) / 4294967296;
    };
    const scale = 2 ** (bitDepth - 1);
    for (let frame = 0; frame < frames; frame++) {
        for (const channel of channels) {
            const sample = channel[frame];
            if (typeof sample !== "number" || !Number.isFinite(sample)) throw new TypeError("WAV contains a non-finite sample.");
            // TPDF dither is one LSB peak in either direction.
            const noise = dither ? random() - random() : 0;
            const value = Math.max(-scale, Math.min(scale - 1, Math.round(Math.max(-1, Math.min(1, sample)) * scale + noise)));
            if (bitDepth === 16) {
                view.setInt16(offset, value, true);
            } else {
                view.setUint8(offset, value & 255);
                view.setUint8(offset + 1, (value >> 8) & 255);
                view.setUint8(offset + 2, (value >> 16) & 255);
            }
            offset += bitDepth / 8;
        }
    }
    // A rejected chunk leaves both its frame count and dither sequence untouched.
    settings.randomState = randomState;
}

/** Encode finite, equal-length channel arrays as interleaved integer PCM WAV. */
export function encodeWav(channels, sampleRate, { bitDepth = 24, dither = true, seed = DEFAULT_SEED } = {}) {
    const frames = channelFrames(channels);
    const settings = format(channels.length, sampleRate, { bitDepth, dither, seed });
    const bytes = dataSize(frames, settings);
    const buffer = new ArrayBuffer(44 + bytes + bytes % 2);
    const view = new DataView(buffer);
    writeHeader(view, bytes, settings);
    writePcm(view, 44, channels, frames, settings);
    return buffer;
}

/** Encode successive channel blocks with one continuous dither sequence. */
export function createWavEncoder(channelCount, sampleRate, options = {}) {
    if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 32) {
        throw new TypeError("WAV requires between one and 32 channel arrays.");
    }
    const settings = format(channelCount, sampleRate, options);
    let encodedFrames = 0;
    return {
        get frames() { return encodedFrames; },

        encodeChunk(channels) {
            const frames = channelFrames(channels);
            if (channels.length !== channelCount) throw new TypeError("WAV channel count changed between chunks.");
            dataSize(encodedFrames + frames, settings);
            const buffer = new ArrayBuffer(frames * settings.blockAlign);
            writePcm(new DataView(buffer), 0, channels, frames, settings);
            encodedFrames += frames;
            return buffer;
        },

        // RIFF pads the end of the data chunk to a word boundary.
        padding() { return new ArrayBuffer((encodedFrames * settings.blockAlign) % 2); },

        // Offline renders know the frame count before the first block arrives.
        header(frames = encodedFrames) {
            const buffer = new ArrayBuffer(44);
            writeHeader(new DataView(buffer), dataSize(frames, settings), settings);
            return buffer;
        },
    };
}
