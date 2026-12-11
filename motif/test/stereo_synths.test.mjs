import assert from "node:assert/strict";
import test from "node:test";
import { Motif, Track, trackRegistry } from "../motif.js";
import { ensureSynthWorklet } from "../src/TrackVoiceManager.js";
import { studioStereoSynths } from "../src/synths/StudioStereoSynths.js";

const ids = ["studio-silk-pad", "studio-glass-keys", "studio-rotor-organ"];
const voices = Object.fromEntries(ids.map(id => {
    const fn = Motif.synthRegistry.get(id);
    assert.equal(fn, studioStereoSynths[id], "public registration for " + id);
    assert.ok(Object.hasOwn(fn, "stereo") && fn.stereo === true, "stereo registration for " + id);
    // AudioWorklet receives only this function's source and an empty state.
    return [id, new Function("return (" + Function.prototype.toString.call(fn) + ")")()];
}));

function render(id, hz, sampleRate, seconds, velocity = 1) {
    const frames = Math.round(seconds * sampleRate);
    const channels = [new Float32Array(frames), new Float32Array(frames)];
    for (let channel = 0; channel < 2; channel++) {
        const ctx = { t: 0, p: 0, freq: 0, i: 0, state: {}, channel, velocity, sampleRate };
        for (let i = 0; i < frames; i++) {
            ctx.freq = typeof hz === "function" ? hz(ctx.t) : hz;
            channels[channel][i] = voices[id](ctx);
            ctx.p = (ctx.p + ctx.freq / sampleRate) % 1;
            ctx.t += 1 / sampleRate;
        }
    }
    return channels;
}

function stereoPower([left, right], start = 0, end = left.length) {
    let mid = 0, side = 0, peak = 0, difference = 0;
    for (let i = start; i < end; i++) {
        const m = 0.5 * (left[i] + right[i]);
        const s = 0.5 * (left[i] - right[i]);
        mid += m * m;
        side += s * s;
        peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
        if (i > start) {
            const prev = 0.5 * (left[i - 1] + right[i - 1]);
            difference += (m - prev) ** 2;
        }
    }
    return { peak, meanPower: (mid + side) / (end - start), fold: mid / (mid + side),
        sideRatio: side / mid, brightness: difference / mid };
}

// Complex amplitude in a Hann window. Windows are given in seconds so pitch,
// stereo pickup and foldback are measured in the same bands at every rate.
function component([left, right], hz, rate, start, end, side = false) {
    const first = Math.round(start * rate);
    const n = Math.round(end * rate) - first;
    const advance = 2 * Math.PI * hz / rate;
    const cos = Math.cos(advance), sin = Math.sin(advance);
    let re = 0, im = 0, x = 1, y = 0;
    for (let i = 0; i < n; i++) {
        const sample = 0.5 * (left[first + i] + (side ? -right[first + i] : right[first + i]));
        const weighted = sample * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
        re += weighted * x;
        im += weighted * y;
        const nextX = x * cos - y * sin;
        y = y * cos + x * sin;
        x = nextX;
    }
    return (re * re + im * im) / (n * n);
}

test("stereo instruments retain the bass in mono and spread audible upper texture", () => {
    const rate = 48000;
    for (const id of ids) {
        const bass = render(id, 55, rate, 1.24);
        const body = component(bass, 55, rate, 0.02, 1.22);
        const bodySide = component(bass, 55, rate, 0.02, 1.22, true);
        assert.ok(body > 0.0004 && bodySide < 0.0025 * body, id + " bass pickup");
        const tone = render(id, 440, rate, 1.24);
        const { peak, fold, sideRatio } = stereoPower(tone, Math.round(0.022 * rate));
        assert.ok(peak < 0.94 && fold > 0.79, id + " stereo headroom/mono fold");
        assert.ok(sideRatio > 0.022, id + " stereo image collapsed");
        assert.ok(Math.abs(tone[0][0]) === 0 && Math.abs(tone[1][0]) === 0, id + " first sample");
    }
});

test("velocity changes normalized color and the three instruments keep distinct note shapes", () => {
    const rate = 44100;
    for (const id of ids) {
        const soft = render(id, 220, rate, 1.5, 0.22);
        const hard = render(id, 220, rate, 1.5, 1);
        const start = Math.round((id === ids[0] ? 0.65 : 0.02) * rate);
        const end = Math.round((id === ids[0] ? 1.45 : 0.16) * rate);
        const change = stereoPower(hard, start, end).brightness / stereoPower(soft, start, end).brightness;
        assert.ok(change > 1.25, id + " velocity changed timbre too little");
        const early = stereoPower(hard, 0, Math.round(0.01 * rate)).meanPower;
        const strike = stereoPower(hard, Math.round(0.02 * rate), Math.round(0.08 * rate)).meanPower;
        const held = stereoPower(hard, Math.round(0.95 * rate), Math.round(1.3 * rate)).meanPower;
        if (id === ids[0]) assert.ok(early < 0.25 * held, "pad swell");
        if (id === ids[1]) assert.ok(held < 0.04 * strike, "mallet decay");
        if (id === ids[2]) assert.ok(held > 0.35 * strike, "organ sustain");
    }
});

test("note and rotor timing agree at common instants from 8 to 96 kHz", () => {
    for (const id of ids) {
        const reference = render(id, 217, 96000, 0.81, 0.75);
        for (const rate of [8000, 16000, 44100, 48000]) {
            const tone = render(id, 217, rate, 0.81, 0.75);
            let delta = 0;
            for (let c = 0; c < 2; c++) {
                for (let i = 0; i <= 80; i++) {
                    delta = Math.max(delta, Math.abs(tone[c][i * rate / 100] - reference[c][i * 960]));
                }
            }
            assert.ok(delta < 0.0003, id + " clock difference at " + rate + " Hz: " + delta);
        }
    }
});

test("high partials fade through Nyquist and wide glides retain the destination pitch", () => {
    // These partials have deliberately crossed Nyquist while the wanted
    // fundamental remains in the passband. Probe both M and S around the
    // first image to include the movement of the sections and rotor.
    const crossing = new Map([[ids[0], 6], [ids[1], 5.386], [ids[2], 8]]);
    for (const rate of [8000, 44100, 48000, 96000]) {
        for (const id of ids) {
            const hz = Math.round(rate * 0.095713);
            const fixed = render(id, hz, rate, 0.85);
            const root = component(fixed, hz, rate, 0.20, 0.83);
            const folded = rate - crossing.get(id) * hz;
            for (const offset of [-12, 0, 12]) {
                const image = component(fixed, folded + offset, rate, 0.20, 0.83)
                    + component(fixed, folded + offset, rate, 0.20, 0.83, true);
                assert.ok(image < 1e-7 * root, id + " folded partial at " + rate);
            }
            const glide = render(id, t => 2680 - 2484 * Math.min(1, Math.max(0, (t - 0.06) / 0.024)), rate, 0.43);
            const during = stereoPower(glide, Math.round(0.061 * rate), Math.round(0.083 * rate));
            const pitch = component(glide, 196, rate, 0.15, 0.42);
            const neighbor = component(glide, 214, rate, 0.15, 0.42);
            assert.ok(during.meanPower > 0.002 && stereoPower(glide).peak < 0.96, id + " pitch glide at " + rate);
            assert.ok(pitch > 0.00018 && pitch > 60 * neighbor, id + " destination pitch at " + rate);
        }
    }
});

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const audio = backend ? await import(backend) : globalThis;
const audioTest = audio.OfflineAudioContext ? test : test.skip;

async function graph(rate, split, velocity) {
    const step = 0.125, duration = step * (ids.length + 1);
    const ctx = new audio.OfflineAudioContext(2, Math.round(duration * rate), rate);
    Track.clearRegistry();
    Motif.ctx = ctx;
    Motif.tempo = 120;
    Motif._tempoMap = null;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
    await ensureSynthWorklet(ctx);
    const configure = track => track.stepLength(step).velocity(velocity)
        .envelope({ attack: 0, decay: 0, sustain: 1, release: 0 });
    for (const [index, id] of ids.entries()) {
        const pattern = Array.from({ length: ids.length + 1 }, (_, i) => index + 1 === i ? 304 : null);
        const track = configure(Track(id).synth(id).freq(pattern));
        if (split) track.splitStereo(configure);
    }
    for (const track of trackRegistry.values()) track._schedule(duration);
    // The native offline adapter transfers worklet messages on a separate
    // thread. Let REGISTER_SYNTH and START arrive before rendering frame 0.
    await new Promise(resolve => setTimeout(resolve, 30));
    return ctx.startRendering();
}

audioTest("registered stereo and both physical split voices match their isolated callbacks through Tracks", async () => {
    const oldNode = globalThis.AudioWorkletNode;
    globalThis.AudioWorkletNode = audio.AudioWorkletNode || oldNode;
    const velocity = 0.65;
    try {
        for (const rate of [8000, 44100, 48000, 96000]) {
            const regular = await graph(rate, false, velocity);
            const split = await graph(rate, true, velocity);
            for (const [index, id] of ids.entries()) {
                const expected = render(id, 304, rate, 0.08, velocity);
                const onset = Math.round((index + 1) * 0.125 * rate);
                for (let c = 0; c < 2; c++) {
                    let delta = 0, splitDelta = 0;
                    const actual = regular.getChannelData(c), physical = split.getChannelData(c);
                    for (let i = 0; i < expected[c].length; i++) {
                        delta = Math.max(delta, Math.abs(actual[onset + i] - expected[c][i] * velocity));
                        splitDelta = Math.max(splitDelta, Math.abs(physical[onset + i] - actual[onset + i]));
                    }
                    assert.ok(delta < 0.000002 && splitDelta < 0.000002,
                        id + " Track at " + rate + " Hz, source delta " + delta + ", split delta " + splitDelta);
                }
            }
        }
    } finally {
        globalThis.AudioWorkletNode = oldNode;
        Track.clearRegistry();
    }
});
