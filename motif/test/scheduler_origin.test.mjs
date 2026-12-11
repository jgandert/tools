import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Bus, Motif, MotifEngine, Track } from "../motif.js";
import { prepareStereoRecorder } from "../src/StereoRecorder.js";
import { MockAudioContext } from "./mock_webaudio.js";

function useContext(ctx) {
    Motif._stopScheduler();
    Track.clearRegistry();
    Bus.clearRegistry();
    Object.assign(Motif, new MotifEngine(), { ctx, _tempoRamp: null, _tempoMap: null, _arrangementEndBeat: undefined });
    Motif._masterLimiterEnabled = false;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
}

function simulatedTransport(t) {
    const ctx = new MockAudioContext();
    ctx.currentTime = 10;
    ctx.suspend = async () => { ctx.state = "suspended"; };
    ctx.resume = async () => { ctx.state = "running"; };
    useContext(ctx);
    const preparations = [], intervals = [];
    t.mock.method(globalThis, "setTimeout", fn => { preparations.push(fn); return fn; });
    t.mock.method(globalThis, "setInterval", fn => { intervals.push(fn); return fn; });
    t.mock.method(globalThis, "clearInterval", () => {});
    return { ctx, preparations, intervals };
}

function observed(id) {
    const track = Track(id).freq([440]).stepLength(.125);
    const onsets = [];
    track._playEvent = (_event, time) => onsets.push(time);
    return { track, onsets };
}

test("one advancing scheduler clock aligns fresh tracks and retains live, split and late-tick origins", async t => {
    const { ctx, preparations, intervals } = simulatedTransport(t);
    const first = observed("first"), last = observed("last");
    const collect = first.track._playEvent;
    first.track._playEvent = (event, time) => {
        collect(event, time);
        ctx.currentTime += .012;
    };
    let callbackTime;
    Motif.schedule(10.03, time => { callbackTime = time; });
    await Motif.start();
    await Motif.start();
    const opening = 10 + Motif.lookaheadIntervalMs / 1000;
    assert.equal(Motif._debugPlaybackStart, opening);
    assert.equal(preparations.length, 1);
    assert.equal(intervals.length, 1);
    assert.deepEqual(first.onsets, []);
    // The setup task begins only 3 ms before its provisional first boundary.
    ctx.currentTime += .022;
    preparations[0]();
    const committed = 10.022 + Motif.lookaheadIntervalMs / 1000;
    assert.equal(callbackTime, undefined);
    assert.ok(ctx.currentTime < committed);
    assert.equal(Motif._debugPlaybackStart, committed);
    assert.deepEqual(first.onsets, [committed]);
    assert.deepEqual(last.onsets, [committed]);
    assert.equal(last.track._playbackStartTime, committed);

    ctx.currentTime = committed + .05;
    intervals[0]();
    assert.equal(callbackTime, 10.03);
    assert.deepEqual(first.onsets, [committed, committed + .125]);
    assert.deepEqual(last.onsets, first.onsets);

    const live = observed("added-live");
    const replacement = observed("explicit");
    replacement.track._playbackStartTime = committed;
    replacement.track.splitStereo(right => right.stepLength(.125));
    const shadowOnsets = [];
    replacement.track._rightTrack._playEvent = (_event, time) => shadowOnsets.push(time);
    const late = committed + .35;
    ctx.currentTime = late;
    intervals[0]();
    assert.deepEqual(first.onsets, [committed, committed + .125, committed + .375]);
    assert.deepEqual(last.onsets, first.onsets);
    assert.deepEqual(live.onsets, [late]);
    assert.deepEqual(replacement.onsets, [committed + .375]);
    assert.deepEqual(shadowOnsets, replacement.onsets);
    Motif.stop();

    ctx.currentTime = 0;
    Motif._tick();
    assert.equal(first.track._playbackStartTime, 0);
    assert.equal(last.track._playbackStartTime, 0);
    assert.equal(last.onsets.at(-1), 0);
});

test("a stopped or paused opening cannot submit voices through an obsolete scheduler interval", async t => {
    const { ctx, preparations } = simulatedTransport(t);
    const { onsets } = observed("launch");
    await Motif.start();
    const original = Motif._debugPlaybackStart;
    Motif.pause();
    preparations[0]();
    assert.deepEqual(onsets, []);
    await Motif.start();
    preparations[1]();
    assert.equal(Motif._debugPlaybackStart, original);
    assert.deepEqual(onsets, [original]);

    Motif.stop();
    ctx.currentTime = 20;
    await Motif.start();
    Motif.stop();
    ctx.currentTime = 21;
    await Motif.start();
    preparations[2]();
    assert.deepEqual(onsets, [original]);
    // The main task ran past the proposed downbeat before any new voice was submitted.
    ctx.currentTime += .040;
    const revised = ctx.currentTime + Motif.lookaheadIntervalMs / 1000;
    preparations[3]();
    assert.equal(Motif._debugPlaybackStart, revised);
    assert.deepEqual(onsets, [original, revised]);
    Motif.stop();

    ctx.currentTime = 30;
    await Motif.start();
    Motif._stopScheduler();
    preparations[4]();
    assert.deepEqual(onsets, [original, revised]);
    ctx.currentTime = 30.015;
    Motif.tick();
    assert.equal(Motif._debugPlaybackStart, ctx.currentTime);
    assert.deepEqual(onsets, [original, revised, ctx.currentTime]);
    Motif.stop();
});

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const native = backend ? await import(backend) : null;
const nativeTest = native?.AudioContext ? test : test.skip;

nativeTest("a recorder armed after start captures aligned first and later half-millisecond stereo hits", { timeout: 10000 }, async t => {
    const rate = 48000, pulse = 24;
    const ctx = new native.AudioContext({ sampleRate: rate, sinkId: { type: "none" } });
    const addModule = ctx.audioWorklet.addModule.bind(ctx.audioWorklet);
    ctx.audioWorklet.addModule = url => addModule(String(url).startsWith("file:") ? fileURLToPath(url) : url);
    const savedNode = globalThis.AudioWorkletNode;
    globalThis.AudioWorkletNode = native.AudioWorkletNode;
    useContext(ctx);
    t.after(async () => {
        Motif._stopScheduler();
        Track.clearRegistry();
        globalThis.AudioWorkletNode = savedNode;
        await ctx.close();
    });
    // Leave room for host jitter while deliberately consuming four audio quanta during setup.
    Motif.lookaheadIntervalMs = 50;
    const left = ctx.createBuffer(2, pulse, rate), right = ctx.createBuffer(2, pulse, rate);
    left.getChannelData(0).fill(.5);
    right.getChannelData(1).fill(.5);
    Motif.sampleRegistry.set("launch-left", left);
    Motif.sampleRegistry.set("launch-right", right);
    const part = name => Track(name).sample(name).oneShot().note([60, null]).stepLength(.0625).start(0).stop(.14);
    const a = part("launch-left"), b = part("launch-right");
    await Promise.all([a._sampleLoading, b._sampleLoading]);
    const leftStarts = [], rightStarts = [];
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    let setupSeconds;
    a._sidechainListeners.push(time => {
        leftStarts.push(time);
        if (leftStarts.length !== 1) return;
        const start = ctx.currentTime, deadline = performance.now() + 1000;
        while (ctx.currentTime - start < 4 * 128 / rate && performance.now() < deadline) Atomics.wait(sleep, 0, 0, 1);
        setupSeconds = ctx.currentTime - start;
    });
    b._sidechainListeners.push(time => rightStarts.push(time));
    const take = prepareStereoRecorder(Motif.masterGain, { maxSeconds: 2 });
    assert.ok(await take.ready);
    await ctx.resume();
    const done = new Promise(resolve => {
        Motif.onPlaybackFinished = () => { take.stop(); resolve(); };
    });
    await Motif.start();
    assert.deepEqual(leftStarts, []);
    assert.ok(take.start());
    await done;
    const recording = await take.finished;
    const bytes = Buffer.from(await recording.blob.arrayBuffer());
    const hits = [[], []];
    for (let frame = 0; frame < recording.frames; frame++) {
        for (let channel = 0; channel < 2; channel++) {
            if (Math.abs(bytes.readIntLE(44 + 6 * frame + 3 * channel, 3)) > 2 ** 20) hits[channel].push(frame);
        }
    }
    assert.ok(setupSeconds >= 4 * 128 / rate);
    assert.equal(leftStarts.length, 2);
    assert.deepEqual(leftStarts, rightStarts);
    assert.deepEqual(hits[0], hits[1]);
    assert.equal(hits[0].length, 2 * pulse);
    const first = hits[0][0];
    assert.deepEqual(hits[0], Array.from({ length: 2 * pulse }, (_, i) =>
        first + (i < pulse ? i : .125 * rate + i - pulse)));
    t.diagnostic(JSON.stringify({ setupSeconds, openingFrame: first, followingFrame: hits[0][pulse], pulseFrames: pulse }));
});
