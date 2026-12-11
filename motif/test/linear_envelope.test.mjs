import assert from "node:assert/strict";
import test from "node:test";
import { Motif, Tie, Track } from "../motif.js";
import { MockAudioContext } from "./mock_webaudio.js";

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const OfflineContext = globalThis.OfflineAudioContext || (backend && (await import(backend)).OfflineAudioContext);
const audioTest = OfflineContext ? test : test.skip;
const rate = 48000;

function use(ctx) {
    Track.clearRegistry();
    Motif.ctx = ctx;
    Motif.tempo = 120;
    Motif._tempoMap = null;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
    return ctx;
}

function near(actual, expected, tolerance = 1e-6) {
    assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected} ± ${tolerance}, received ${actual}`);
}

async function source(ctx, kind = "sample") {
    const track = Track("envelope-probe");
    if (kind === "synth") return track.synth("sine");
    const buffer = ctx.createBuffer(2, ctx.length, ctx.sampleRate);
    buffer.getChannelData(0).fill(1);
    buffer.getChannelData(1).fill(-0.5);
    Motif.sampleRegistry.set("envelope-input", buffer);
    try {
        if (kind === "sampler") {
            track.sampler({ urls: { C4: "envelope-input" } });
            await track._samplerLoading;
        } else {
            track.sample("envelope-input");
            await track._sampleLoading;
        }
    } finally {
        Motif.sampleRegistry.delete("envelope-input");
    }
    return track;
}

test("curve selection validates atomically and gives finite releases when scheduling stops", () => {
    use(new MockAudioContext());
    const env = { attack: 0, decay: 0.5, sustain: 0, release: 2 };
    for (const curve of [undefined, "exponential", "linear"]) {
        const track = Track("selection-" + curve).velocity(0.8).gain(0.5);
        assert.equal(track.envelope({ ...env, curve }), track);
        for (const invalid of ["log", "", null, 1]) {
            assert.throws(() => track.envelope({ curve: invalid }), /curve/);
        }
        track.freq([440, Tie]).stepLength(0.25)._schedule(0.1);
        const [voice] = track._activeVoices.values();
        near(voice.tieGainValue, curve === "linear" ? 0.4 : 0.008);
        near(voice.endTime, 2.25);
        assert.equal(voice.gainValue, 0.8);
        assert.equal(track.trackInputNode.gain.value, 0.5);

        track.envelope({ curve: curve === "linear" ? "exponential" : "linear", release: 0.05 })._schedule(0.3);
        near(voice.endTime, 2.5);
    }
});

test("quietest uses each voice's linear decay or release at the replacement onset", () => {
    for (const { phase, decay, sustain, gate, arrival } of [
        { phase: "decay", decay: 1, sustain: 0, gate: 2, arrival: 0.5 },
        { phase: "release", decay: 0, sustain: 1, gate: 0.125, arrival: 0.625 },
        { phase: "zero sustain", decay: 1, sustain: 0, gate: 1.125, arrival: 1.25 },
    ]) {
        use(new MockAudioContext());
        const track = Track("stealing").voices(2, "quietest");
        track.envelope({ curve: "linear", attack: 0, decay, sustain, release: 1 });
        track._playEvent({ value: 60, velocity: 0.8 }, 0, gate);
        const [older] = track._activeVoices.values();
        track.envelope({ attack: 0, decay: 0, sustain: 1, release: 1 });
        track._playEvent({ value: 62, velocity: 0.2 }, 0.25, 2);
        const younger = [...track._activeVoices.values()][1];
        track._playEvent({ value: 64 }, arrival, 0.1);
        // Halfway through either ramp, the older voice is at 0.4. After a
        // completed zero-sustain decay its scheduled level is exactly zero.
        const stolen = phase === "zero sustain" ? older : younger;
        assert.deepEqual([...track._retiredVoices], [stolen], phase);
        assert.equal(stolen.endTime, arrival);
    }
});

audioTest("native synth, sample and sampler release linearly from an interrupted decay for two seconds", async t => {
    for (const kind of ["synth", "sample", "sampler"]) {
        const ctx = use(new OfflineContext(2, rate * 2.5, rate));
        const track = await source(ctx, kind);
        if (kind === "synth") track.freq([250]);
        else track.note([60]);
        track.gain(0.5).velocity(0.75).stepLength(0.25)
            .envelope({ curve: "linear", attack: 0.125, decay: 0.5, sustain: 0, release: 2 })._schedule(0.1);
        const pcm = await ctx.startRendering();
        let maxError = 0;
        for (let ch = 0; ch < 2; ch++) {
            const samples = pcm.getChannelData(ch);
            for (let i = 0; i < samples.length; i++) {
                const time = i / rate;
                let level = 0;
                if (time < 0.125) level = time / 0.125;
                else if (time < 0.25) level = 1 - (time - 0.125) / 0.5;
                else if (time < 2.25) level = 0.75 * (1 - (time - 0.25) / 2);
                const input = kind === "synth" ? Math.sin(2 * Math.PI * 250 * time) : ch === 0 ? 1 : -0.5;
                maxError = Math.max(maxError, Math.abs(samples[i] - input * level * 0.75 * 0.5));
            }
        }
        t.diagnostic(`${kind}, 120000 stereo frames, maximum absolute error ${maxError}`);
        assert.ok(maxError < (kind === "synth" ? 0.0001 : 0.000001), `${kind} envelope error ${maxError}`);
    }
});

audioTest("an early gate freezes the attack and Ties retain its velocity and linear release through live edits", async () => {
    const ctx = use(new OfflineContext(2, rate, rate));
    const track = await source(ctx);
    const shape = { attack: 0.25, decay: 0.25, sustain: 0, release: 0.5 };
    track.note([60, Tie, Tie, null]).stepLength(0.125).velocity(0.8).gain(0.5)
        .envelope({ ...shape, curve: "linear" })._schedule(0.0625);
    track.envelope({ curve: "exponential", release: 0.05 }).velocity(0.1)._schedule(0.2);
    const [voice] = track._activeVoices.values();
    near(voice.endTime, 0.75);
    track.envelope(null)._schedule(0.3);
    assert.deepEqual([...track._activeVoices.values()], [voice]);
    near(voice.endTime, 0.875);
    const samples = (await ctx.startRendering()).getChannelData(0);
    for (const [t, level] of [[0, 0], [0.0625, 0.1], [0.125, 0.2], [0.1875, 0.2],
        [0.25, 0.2], [0.375, 0.2], [0.5, 0.15], [0.625, 0.1], [0.75, 0.05], [0.875, 0]]) {
        near(samples[t * rate], level);
    }
});

audioTest("linear decay to zero stays silent through its gate and release, and zero-length phases act immediately", async () => {
    const ctx = use(new OfflineContext(2, rate, rate));
    const track = await source(ctx);
    track.envelope({ curve: "linear", attack: 0, decay: 0.125, sustain: 0, release: 0.25 });
    track._playEvent({ value: 60 }, 0, 0.25);
    track.envelope({ curve: "linear", attack: 0, decay: 0, sustain: 0.5, release: 0 });
    track._playEvent({ value: 60 }, 0.625, 0.125);
    const samples = (await ctx.startRendering()).getChannelData(0);
    near(samples[0], 1);
    near(samples[0.0625 * rate], 0.5);
    assert.ok(samples.subarray(0.125 * rate, 0.625 * rate).every(v => v === 0));
    near(samples[0.625 * rate], 0.5);
    near(samples[0.75 * rate - 1], 0.5);
    assert.ok(samples.subarray(0.75 * rate).every(v => v === 0));
});

audioTest("stealing reconstructs a linear decay or release before its 3 ms fade with cancelScheduledValues", async () => {
    for (const phase of ["decay", "release"]) {
        const ctx = use(new OfflineContext(2, rate, rate));
        const track = await source(ctx);
        const decay = phase === "decay";
        track.voices(1, "oldest")
            .envelope({ curve: "linear", attack: 0, decay: decay ? 1 : 0, sustain: decay ? 0 : 1, release: 1 });
        track._playEvent({ value: 60 }, 0, decay ? 1 : 0.125);
        const [voice] = track._activeVoices.values();
        Object.defineProperty(voice.gainNode.gain, "cancelAndHoldAtTime", { value: undefined });
        const cutoff = decay ? 0.5 : 0.625;
        track.synth("sine")._playEvent({ value: 69 }, cutoff, 0.125);
        assert.equal(voice.endTime, cutoff);
        const pcm = await ctx.startRendering();
        const left = pcm.getChannelData(0), right = pcm.getChannelData(1);
        const start = decay ? 0 : 0.125;
        const fade = cutoff - 0.003;
        for (const [t, expected] of [[start + 0.25, 0.75], [fade, 0.503],
            [cutoff - 0.0015, 0.2515], [cutoff, 0], [cutoff + 0.01, 0]]) {
            const frame = Math.round(t * rate);
            // Subtract the identical sine in both channels to isolate the retired stereo sample.
            near((left[frame] - right[frame]) / 1.5, expected);
        }
    }
});
