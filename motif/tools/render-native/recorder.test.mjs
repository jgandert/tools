import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as audio from "node-web-audio-api";
import { prepareStereoRecorder } from "../../src/StereoRecorder.js";
import { encodeWav } from "../../src/WavEncoder.js";
import { Motif } from "../../motif.js";

function context(frames, rate) {
    const ctx = new audio.OfflineAudioContext(2, frames, rate);
    const addModule = ctx.audioWorklet.addModule.bind(ctx.audioWorklet);
    ctx.audioWorklet.addModule = url => addModule(String(url).startsWith("file:") ? fileURLToPath(url) : url);
    return ctx;
}

function source(ctx, destination) {
    const buffer = ctx.createBuffer(2, ctx.length, ctx.sampleRate);
    for (let frame = 0; frame < ctx.length; frame++) {
        const t = frame / ctx.sampleRate;
        buffer.getChannelData(0)[frame] = 1.4 * Math.sin(2 * Math.PI * 231 * t) + 0.3 * Math.sin(2 * Math.PI * 5100 * t);
        buffer.getChannelData(1)[frame] = -0.5 * Math.sin(2 * Math.PI * 557 * t);
    }
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(destination);
    node.start(0);
}

async function matchesPlayback(recording, rendered, frames) {
    assert.equal(recording.frames, frames);
    const stereo = [0, 1].map(channel => rendered.getChannelData(channel).subarray(0, frames));
    assert.deepEqual(Buffer.from(await recording.blob.arrayBuffer()), Buffer.from(encodeWav(stereo, rendered.sampleRate)));
}

test("actual recorder captures the post-master stereo output bit-for-bit with a silent monitor", { timeout: 15000 }, async () => {
    Object.assign(globalThis, audio);
    globalThis.window = globalThis;
    const ctx = context(24576, 48000);
    globalThis.AudioContext = function() { return ctx; };
    Motif.init();
    await Motif._masterLimiterReady;
    Motif._assertMasterReady();
    Motif.master({ gain: 1.6, limiter: { ceiling: -3, release: 0.06 }, eq: { low: 3, mid: -4, high: 2 } });
    const recorder = prepareStereoRecorder(Motif.masterOutput, { maxSeconds: 0.25 });
    assert.equal(await recorder.ready, true);
    // Edits to the master after attaching the recorder must preserve the branch.
    Motif.master({ compressor: { threshold: -18, ratio: 2, attack: 0.01, release: 0.1 } });
    Motif.master({ compressor: false });
    source(ctx, Motif.masterGain);
    assert.equal(recorder.start(), true);
    const rendered = await ctx.startRendering();
    const recording = await recorder.finished;
    assert.equal(recording.reason, "cap");
    const peak = Math.max(...rendered.getChannelData(0).map(Math.abs));
    assert.ok(peak > 0.4 && peak < 0.708, `master peak ${peak}`);
    await matchesPlayback(recording, rendered, 12000);
});

test("stopping while suspended transfers the partial chunk before the context resumes", { timeout: 15000 }, async () => {
    globalThis.AudioWorkletNode = audio.AudioWorkletNode;
    const ctx = context(16384, 44100);
    const tap = ctx.createGain();
    tap.gain.value = 0.5;
    tap.connect(ctx.destination);
    source(ctx, tap);
    const recorder = prepareStereoRecorder(tap);
    assert.equal(await recorder.ready, true);
    assert.equal(recorder.start(), true);
    const stopFrame = 8192 + 3 * 128;
    const pause = ctx.suspend(stopFrame / ctx.sampleRate);
    await delay(20);
    const rendering = ctx.startRendering();
    await pause;
    const first = recorder.stop();
    assert.equal(recorder.stop(), first);
    let recording;
    try {
        recording = await first;
        assert.equal(ctx.state, "suspended");
        assert.equal(recording.reason, "stopped");
    } finally {
        await ctx.resume();
    }
    await matchesPlayback(recording, await rendering, stopFrame);
});
