import assert from "node:assert/strict";
import { createWavEncoder, encodeWav } from "../src/WavEncoder.js";

const left = Float64Array.of(-1, -0.5, 0, 0.5, 1);
const right = Float64Array.of(1, 0.5, 0, -0.5, -1);
const pcm24 = Buffer.from(encodeWav([left, right], 48000, { dither: false }));
assert.equal(pcm24.toString("ascii", 0, 4), "RIFF");
assert.equal(pcm24.readUInt32LE(4), 66);
assert.equal(pcm24.toString("ascii", 8, 16), "WAVEfmt ");
assert.equal(pcm24.readUInt16LE(20), 1);
assert.equal(pcm24.readUInt16LE(22), 2);
assert.equal(pcm24.readUInt32LE(24), 48000);
assert.equal(pcm24.readUInt32LE(28), 288000);
assert.equal(pcm24.readUInt16LE(32), 6);
assert.equal(pcm24.readUInt16LE(34), 24);
assert.equal(pcm24.readUInt32LE(40), 30);
assert.equal(pcm24.subarray(44).toString("hex"),
    "000080ffff7f0000c00000400000000000000000400000c0ffff7f000080");

const pcm16 = Buffer.from(encodeWav([left], 44100, { bitDepth: 16, dither: false }));
assert.deepEqual(Array.from({ length: 5 }, (_, i) => pcm16.readInt16LE(44 + 2 * i)), [-32768, -16384, 0, 16384, 32767]);
assert.equal(pcm16.readUInt32LE(28), 88200);
assert.equal(pcm16.length, 54);
assert.throws(() => encodeWav([], 48000));
assert.throws(() => encodeWav([left, right.subarray(1)], 48000));
assert.throws(() => encodeWav([Float32Array.of(NaN)], 48000));
assert.throws(() => encodeWav([Float32Array.of(Infinity)], 48000));
assert.throws(() => encodeWav([left], 48000, { bitDepth: 8 }));
assert.throws(() => encodeWav([left], 0));

// Below-LSB constant levels must survive statistically rather than become a
// deterministic quantization step. The decoder uses signed 24-bit PCM values.
const lsb = 1 / 8388608;
const quiet = new Float64Array(100000).fill(0.3 * lsb);
const dithered = Buffer.from(encodeWav([quiet], 48000, { seed: 777 }));
let sum = 0;
let square = 0;
for (let i = 0; i < quiet.length; i++) {
    const value = dithered.readIntLE(44 + 3 * i, 3);
    sum += value;
    square += (value - 0.3) ** 2;
}
assert.ok(Math.abs(sum / quiet.length - 0.3) < 0.01, "dither preserves the mean of a sub-LSB signal");
assert.ok(square / quiet.length > 0.22 && square / quiet.length < 0.28, "TPDF quantization noise stays within its expected range");
assert.deepEqual(dithered, Buffer.from(encodeWav([quiet], 48000, { seed: 777 })));
assert.notDeepEqual(dithered, Buffer.from(encodeWav([quiet], 48000, { seed: 778 })));

for (const bitDepth of [16, 24]) {
    const options = { bitDepth, seed: 777 };
    const stereo = [quiet, Float32Array.from(quiet, (x, i) => i % 2 ? -x : 0.25)];
    const whole = Buffer.from(encodeWav(stereo, 96000, options));
    const stream = createWavEncoder(2, 96000, options);
    const chunks = [];
    let start = 0;
    for (const end of [0, 1, 257, 8192, 8305, 64441, quiet.length]) {
        chunks.push(Buffer.from(stream.encodeChunk(stereo.map(channel => channel.subarray(start, end)))));
        start = end;
    }
    assert.equal(stream.frames, quiet.length);
    assert.deepEqual(Buffer.concat([Buffer.from(stream.header()), ...chunks]), whole);

    const retry = createWavEncoder(2, 96000, options);
    assert.throws(() => retry.encodeChunk([[0.5, 0.1], [1, NaN]]), /non-finite/);
    assert.throws(() => retry.encodeChunk([[0]]), /count changed/);
    assert.throws(() => retry.header(0xffffffff), /size limit/);
    assert.equal(retry.frames, 0);
    assert.deepEqual(Buffer.from(retry.encodeChunk(stereo)), whole.subarray(44));
    assert.deepEqual(Buffer.from(retry.header(quiet.length)), whole.subarray(0, 44));
}

// Three PCM bytes occupy four RIFF bytes. The data chunk size excludes its pad.
const oddMono = Buffer.from(encodeWav([[0.5]], 48000, { dither: false }));
assert.equal(oddMono.length, 48);
assert.equal(oddMono.readUInt32LE(4), 40);
assert.equal(oddMono.readUInt32LE(40), 3);
assert.deepEqual([...oddMono.subarray(44)], [0, 0, 0x40, 0]);
const oddStream = createWavEncoder(1, 48000, { dither: false });
const oddChunks = [oddStream.encodeChunk([[0.5]]), oddStream.encodeChunk([[]])];
assert.deepEqual(Buffer.concat([oddStream.header(), ...oddChunks, oddStream.padding()].map(part => Buffer.from(part))), oddMono);

console.log("WAV encoder: PCM headers, endpoints, stereo order, RIFF padding, continuous dither and streaming passed.");
