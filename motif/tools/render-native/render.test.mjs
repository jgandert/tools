import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { encodeWav } from "../../src/WavEncoder.js";

const program = fileURLToPath(new URL("./render.mjs", import.meta.url));
const execute = promisify(execFile);
const render = (song, output, seconds = 0.5, rate = 48000) =>
    execute(process.execPath, [program, song, output, String(seconds), String(rate)], { timeout: 30000 });

async function directory(t) {
    const path = await mkdtemp(join(tmpdir(), "motif native export "));
    t.after(() => rm(path, { recursive: true, force: true }));
    return path;
}

function peak(wav, begin, end) {
    let magnitude = 0;
    for (let frame = begin; frame < end; frame++) {
        for (let channel = 0; channel < 2; channel++) {
            magnitude = Math.max(magnitude, Math.abs(wav.readIntLE(44 + frame * 6 + channel * 3, 3)) / 8388608);
        }
    }
    return magnitude;
}

test("rapid worklet onsets, finite arrangement and delay tail repeat byte-for-byte", async t => {
    const dir = await directory(t);
    const song = join(dir, "early worklets.js");
    await writeFile(song, `
        Motif.setTempo(240);
        Motif.sampleSeed(137);
        Motif.master({ gain: 0.6, limiter: false });
        const left = Track("tick").dsp(c => 0.25 * Math.sin(2 * Math.PI * c.p) * Math.exp(-c.t * 160))
            .freq([600, 900, 1200, 750]).pan(-0.65).stepLength("1/64")
            .envelope({ attack: 0, decay: 0.001, sustain: 0.7, release: 0.01 });
        const right = Track("tock").dsp(c => 0.25 * Math.sin(2 * Math.PI * c.p) * Math.exp(-c.t * 100))
            .freq([440, 550, 660]).pan(0.65).stepLength("1/48")
            .envelope({ attack: 0, decay: 0.001, sustain: 0.65, release: 0.025 });
        right.delay({ time: 0.12, feedback: 0, wet: 0.25 });
        Arrange([{ bars: 0.25, tracks: [left, right] }]);
        await Motif.start();
    `);
    const first = join(dir, "first take.wav"), second = join(dir, "second take.wav");
    const { stdout } = await render(song, first);
    await render(song, second);
    const stats = JSON.parse(stdout.trim().split("\n").at(-1));
    assert.equal(stats.frames, 24000);
    assert.equal(stats.clippedSamples, 0);
    const wav = await readFile(first);
    assert.deepEqual(wav, await readFile(second));
    assert.equal(wav.readUInt16LE(20), 1);
    assert.equal(wav.readUInt16LE(22), 2);
    assert.equal(wav.readUInt32LE(24), 48000);
    assert.equal(wav.readUInt16LE(34), 24);
    assert.equal(wav.length, 44 + 24000 * 6);
    assert.ok(peak(wav, 0, 128) > 0.05, "first render quantum contains the attack");
    assert.ok(peak(wav, 14400, 16800) > 0.01, "delay tail remains after the 0.25 s arranged section");
    assert.ok(peak(wav, 20160, 24000) < 0.000001, "no new onsets after the arranged part and its tail");
    await assert.rejects(render(song, first), error => error.stderr.includes("already exists"));
    assert.deepEqual(await readFile(first), wav);
});

test("resolves a local sample manifest and WAV paths with spaces relative to the song", async t => {
    const dir = await directory(t);
    const assetDir = join(dir, "audio files");
    await mkdir(assetDir);
    const source = Float32Array.from({ length: 2205 }, (_, i) => 0.2 * Math.sin(i * 2 * Math.PI / 44));
    await writeFile(join(assetDir, "tone one.wav"), new Uint8Array(encodeWav([source], 22050, { bitDepth: 16, dither: false })));
    await writeFile(join(dir, "local samples.json"), JSON.stringify({ fixture: "audio files/tone%20one.wav" }));
    const song = join(dir, "sample score.js");
    await writeFile(song, `
        Motif.master({ gain: 0.4, limiter: false });
        await Motif.loadSamples("local samples.json");
        Track("hit").sample("fixture").note([60, null]).stepLength("1/1");
    `);
    const wavPath = join(dir, "sample mix.wav");
    await render(song, wavPath, 0.12, 96000);
    const wav = await readFile(wavPath);
    assert.equal(wav.readUInt32LE(24), 96000);
    assert.equal(wav.readUInt32LE(40), 11520 * 6);
    assert.ok(peak(wav, 0, 9000) > 0.01);
});

test("integer decimal durations and final suspension boundaries retain the requested frames", async t => {
    const dir = await directory(t);
    const song = join(dir, "frame boundaries.js");
    await writeFile(song, 'Motif.master({ gain: .25, limiter: false }); Track("tone").synth("sine").freq([440]);');
    for (const [rate, seconds, expected] of [
        [44100, "0.14", 6174], [48000, "0.035", 1680], [96000, "0.035", 3360],
        [44100, "1.21", 53361], [48000, "0.1680625", 8067], [96000, "0.16803125", 16131],
        [48000, "0.03501", 1681], [48000, "0.00000001", 1],
    ]) {
        const output = join(dir, `${rate}-${seconds}.wav`);
        const { stdout } = await render(song, output, seconds, rate);
        const stats = JSON.parse(stdout.trim().split("\n").at(-1));
        const wav = await readFile(output);
        assert.equal(stats.frames, expected, `${rate} Hz, ${seconds} seconds`);
        assert.equal(wav.readUInt32LE(40), expected * 6);
        assert.equal(wav.length, 44 + expected * 6);
        if (expected >= 128) assert.ok(peak(wav, expected - 128, expected) > .01,
            "the final partial quantum contains the continuing tone");
    }
});

test("score, asynchronous resource, processor and validation errors leave no export behind", async t => {
    const dir = await directory(t);
    const song = join(dir, "failure.js");
    const output = join(dir, "failure.wav");
    for (const [source, expected] of [
        ['window.setTimeout(() => {}, 1);', "offline timing"],
        ['Track("missing").sample("missing asset.wav").note("C4");', "missing asset.wav"],
        ['Track("bad").dsp(() => { throw new Error("invalid DSP fixture"); }).freq([440]);', "invalid DSP fixture"],
        ['const fn = { tone(c) { return c.p; } }; Track("bad").dsp(fn.tone).freq([440]);', "Cannot compile callback"],
        ['Track("bad").dsp(() => NaN).freq([440]);', "finite sample"],
        ['Track("test").synth("sine").freq([440]); Motif.schedule(0.05, () => { throw new Error("failed change"); });', "failed change"],
    ]) {
        await writeFile(song, source);
        await assert.rejects(render(song, output, 0.12), error => error.code === 1 && error.stderr.includes(expected));
        assert.deepEqual(await readdir(dir), ["failure.js"]);
    }
    await assert.rejects(render(song, output, 301), error => error.stderr.includes("300 seconds"));
    await assert.rejects(render(song, output, 1, 0), error => error.stderr.includes("Sample rate"));
    assert.deepEqual(await readdir(dir), ["failure.js"]);
});


test("concurrent saves cannot replace the winning WAV or leave staging files behind", async t => {
    const dir = await directory(t);
    const song = join(dir, "race.js"), output = join(dir, "winner.wav");
    await writeFile(song, 'Motif.master({ gain: 0.1, limiter: false }); Track("tone").synth("sine").freq([440]);');
    const results = await Promise.allSettled([render(song, output, 0.08), render(song, output, 0.08)]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const loser = results.find(result => result.status === "rejected");
    assert.match(loser.reason.stderr, /already exists|EEXIST/);
    const wav = await readFile(output);
    assert.equal(wav.length, 44 + 3840 * 6);
    assert.ok(peak(wav, 0, 3840) > 0.001);
    assert.deepEqual((await readdir(dir)).sort(), ["race.js", "winner.wav"]);
});
