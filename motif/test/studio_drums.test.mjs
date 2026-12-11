import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mulberry32 } from "../src/helpers.js";
import { createStudioDrums } from "../src/samples/StudioDrums.js";
import { MockAudioContext } from "./mock_webaudio.js";

const seconds = {
    "kick-electronic": 0.5, "kick-acoustic": 0.5, "kick-lofi": 0.4,
    "snare-electronic": 0.35, "snare-acoustic": 0.32, "snare-micro": 0.1, "break-snare-ghost": 0.2,
    "tom-electronic": 0.6, "rimshot": 0.15, "hihat-closed": 0.15, "hihat-open": 0.7,
    "hihat-pedal": 0.13, "cymbal-ride": 1.5, "cymbal-crash": 2.2, "cymbal-reverse": 1.8,
    "shaker-soft": 0.25, "clap-vintage": 0.3, "cowbell-808": 0.4,
    "tambourine": 0.28, "conga": 0.4, "bongo": 0.2,
    "studio-hat-half-open": 0.36, "studio-ride-bell": 1.4, "studio-snare-brush": 0.36,
    "studio-cross-stick": 0.17, "studio-tom-rack": 0.62, "studio-tom-floor": 0.92,
};

function kit(rate, seed = 0) {
    const engine = { ctx: new MockAudioContext(), _sampleSeed: seed };
    engine.ctx.sampleRate = rate;
    return { engine, samples: createStudioDrums(engine, mulberry32) };
}

function digest(data) {
    return createHash("sha256").update(Buffer.from(data.buffer, data.byteOffset, data.byteLength)).digest("hex");
}

function rms(data, rate, from, to) {
    const begin = Math.round(from * rate), end = Math.min(data.length, Math.round(to * rate));
    let energy = 0;
    for (let i = begin; i < end; i++) energy += data[i] * data[i];
    return Math.sqrt(energy / (end - begin));
}

function energyTime(data, rate, fraction) {
    let total = 0;
    for (const value of data) total += value * value;
    let cumulative = 0;
    for (let i = 0; i < data.length; i++) {
        cumulative += data[i] * data[i];
        if (cumulative >= fraction * total) return i / rate;
    }
    return data.length / rate;
}

// Independently measure high-band energy with a linear-phase FIR. Centering
// the window keeps the earliest few milliseconds of a beater at their onset.
function fractionAbove(data, rate, hz, secondsToMeasure = data.length / rate) {
    const radius = Math.max(38, Math.ceil(1.7 * rate / hz));
    const lowpass = new Float64Array(2 * radius + 1);
    let sum = 0;
    for (let j = -radius; j <= radius; j++) {
        const x = 2 * Math.PI * hz * j / rate;
        const hann = 0.5 + 0.5 * Math.cos(Math.PI * j / radius);
        const coefficient = hann * (x === 0 ? 1 : Math.sin(x) / x);
        lowpass[j + radius] = coefficient;
        sum += coefficient;
    }
    for (let j = 0; j < lowpass.length; j++) lowpass[j] /= sum;
    let highEnergy = 0, energy = 0;
    const end = Math.min(data.length, Math.round(secondsToMeasure * rate));
    for (let i = 0; i < end; i++) {
        let low = 0;
        const first = Math.max(-radius, -i), last = Math.min(radius, data.length - 1 - i);
        for (let j = first; j <= last; j++) low += lowpass[j + radius] * data[i + j];
        highEnergy += (data[i] - low) ** 2;
        energy += data[i] ** 2;
    }
    return highEnergy / energy;
}

test("the lazy drum map follows the current context and sample seed", () => {
    const engine = { ctx: null, _sampleSeed: 0 };
    const samples = createStudioDrums(engine, mulberry32);
    assert.deepEqual(Object.keys(samples).sort(), Object.keys(seconds).sort());
    for (const generate of Object.values(samples)) assert.equal(generate(), null);
    engine.ctx = new MockAudioContext();
    engine.ctx.sampleRate = 48000;
    for (const [name, generate] of Object.entries(samples)) {
        engine._sampleSeed = 42;
        const a = digest(generate().getChannelData(0));
        engine._sampleSeed = 0;
        const b = digest(generate().getChannelData(0));
        engine._sampleSeed = 42;
        assert.equal(digest(generate().getChannelData(0)), a, name + " replays after reseeding");
        if (name === "cowbell-808" || name === "kick-lofi") assert.equal(a, b, name);
        else assert.notEqual(a, b, name + " varies its strike with the seed");
    }
});

test("every frame, endpoint, duration and finite-buffer mean across five rates", () => {
    for (const rate of [8000, 16000, 44100, 48000, 96000]) {
        for (const seed of [0, 42]) {
            const { samples } = kit(rate, seed);
            for (const [name, generate] of Object.entries(samples)) {
                const buffer = generate(), data = buffer.getChannelData(0);
                const id = name + " @ " + rate + " / seed " + seed;
                assert.equal(buffer.numberOfChannels, 1, id);
                assert.equal(buffer.sampleRate, rate, id);
                assert.equal(data.length, Math.floor(seconds[name] * rate), id);
                assert.equal(data[0], 0, id);
                assert.equal(data.at(-1), 0, id);
                assert.ok(Math.abs(data.at(-2)) < 0.0007, id + " rounded exit");
                let sum = 0, peak = 0;
                for (const value of data) {
                    sum += value;
                    peak = Math.max(peak, Math.abs(value));
                }
                assert.ok(peak >= 0.025 && peak <= 0.875, id + " finite, audible, with headroom");
                assert.ok(Math.abs(sum / data.length) < 1e-8, id + " DC");
            }
        }
    }
});

test("the drumheads, beaters, wires and hats retain distinct mix roles", () => {
    const rate = 48000;
    for (const seed of [0, 42]) {
        const { samples } = kit(rate, seed);
        const pcm = name => samples[name]().getChannelData(0);
        const kick = pcm("kick-acoustic"), electronic = pcm("kick-electronic"), lofi = pcm("kick-lofi");
        assert.ok(fractionAbove(kick, rate, 1000, 0.010) > 0.033, "audible acoustic beater");
        assert.ok(fractionAbove(electronic, rate, 1000, 0.010) > 0.012, "electronic click");
        assert.ok(fractionAbove(lofi, rate, 1000, 0.010) < 0.005, "muted lo-fi contact");
        assert.ok(fractionAbove(kick, rate, 1000, 0.1) < 0.04, "low-frequency kick body");
        for (const id of ["snare-acoustic", "snare-electronic"]) {
            const snare = pcm(id);
            const wire = fractionAbove(snare, rate, 2000);
            assert.ok(wire > 0.17 && wire < 0.52, id + " head and wire balance");
            assert.ok(fractionAbove(snare, rate, 8000) < 0.18, id + " controlled top octave");
        }
        const closed = pcm("hihat-closed"), half = pcm("studio-hat-half-open"), open = pcm("hihat-open");
        const shaker = pcm("shaker-soft"), snare = pcm("snare-acoustic");
        assert.ok(energyTime(closed, rate, 0.9) < 0.5 * energyTime(half, rate, 0.9));
        assert.ok(energyTime(half, rate, 0.9) < 0.67 * energyTime(open, rate, 0.9));
        const first = x => rms(x, rate, 0, 0.1);
        assert.ok(first(kick) > 1.18 * first(snare));
        assert.ok(first(snare) > 1.28 * first(open));
        assert.ok(first(open) > 1.6 * first(shaker) && first(closed) > first(shaker));
        assert.ok(rms(shaker, rate, 0.012, 0.040) > 1.8 * rms(shaker, rate, 0, 0.004));
        // The previous rational square bank repeated every 5 ms. Test a
        // neighborhood of lags so a nearby metrical ring also gets caught.
        const frames = Math.round(rate * 0.045);
        for (let lag = Math.round(0.002 * rate); lag < Math.round(0.010 * rate); lag++) {
            let cross = 0, e1 = 0, e2 = 0;
            for (let i = lag; i < frames; i++) {
                cross += closed[i] * closed[i - lag];
                e1 += closed[i] ** 2;
                e2 += closed[i - lag] ** 2;
            }
            assert.ok(Math.abs(cross) < 0.5 * Math.sqrt(e1 * e2), "aperiodic closed hat");
        }
        const clap = pcm("clap-vintage");
        assert.ok(rms(clap, rate, 0.010, 0.014) > 2.5 * rms(clap, rate, 0.006, 0.009));
        assert.ok(rms(clap, rate, 0.060, 0.105) > 0.035, "clap room after the hand strikes");
        const reverse = pcm("cymbal-reverse");
        assert.ok(rms(reverse, rate, 1.65, 1.77) > 16 * rms(reverse, rate, 0.0, 0.1));
    }
});

test("plate high-pass, ultrasonic suppression and seeded strikes at studio rates", () => {
    const kits = [44100, 48000, 96000].map(rate => kit(rate, 42).samples);
    for (const name of ["cymbal-ride", "cymbal-crash", "hihat-closed", "studio-snare-brush"]) {
        const [low, reference, high] = kits.map(samples => samples[name]().getChannelData(0));
        if (name.startsWith("cymbal")) {
            assert.ok(fractionAbove(reference, 48000, 2000) > 0.79, name + " low-mid rejection");
            assert.ok(fractionAbove(high, 96000, 20000) < 0.006, name + " bounded ultrasonic energy");
        }
        // 147 samples at 44.1 kHz occupy exactly 160 samples at 48 kHz.
        // Compare matching physical instants, independently of peak trim.
        for (const [candidate, step] of [[low, 147], [high, 320]]) {
            let cross = 0, e1 = 0, e2 = 0;
            for (let i = 0; i * 160 < reference.length && i * step < candidate.length; i++) {
                const a = reference[i * 160], b = candidate[i * step];
                cross += a * b;
                e1 += a * a;
                e2 += b * b;
            }
            assert.ok(cross > 0.995 * Math.sqrt(e1 * e2), name + " same physical strike across rates");
            assert.ok(Math.abs(10 * Math.log10(e1 / e2)) < 1.5, name + " level across rates");
        }
    }
});

test("the alternate strokes offer distinct pitches, attacks and damping", () => {
    const rate = 48000, { samples } = kit(rate, 42);
    const pcm = name => samples[name]().getChannelData(0);
    const settledPitch = name => {
        const x = pcm(name);
        const crossings = [];
        for (let i = Math.round(0.102 * rate); i < 0.19 * rate; i++) {
            if (x[i - 1] <= 0 && x[i] > 0) crossings.push(i);
        }
        return (crossings.length - 1) * rate / (crossings.at(-1) - crossings[0]);
    };
    const rack = settledPitch("studio-tom-rack"), floor = settledPitch("studio-tom-floor");
    assert.ok(rack > 140 && rack < 155 && floor > 78 && floor < 91);
    const brush = pcm("studio-snare-brush"), stick = pcm("studio-cross-stick");
    assert.ok(rms(brush, rate, 0.012, 0.045) > 1.35 * rms(brush, rate, 0, 0.004));
    assert.ok(energyTime(brush, rate, 0.9) > 3 * energyTime(stick, rate, 0.9));
    assert.ok(rms(stick, rate, 0, 0.1) < 0.85 * rms(pcm("rimshot"), rate, 0, 0.1));
    const bell = pcm("studio-ride-bell"), bow = pcm("cymbal-ride");
    assert.ok(fractionAbove(bell, rate, 8000) < 0.3 * fractionAbove(bow, rate, 8000));
    assert.ok(energyTime(bell, rate, 0.9) > 0.25, "pitched cup sustains after the stick contact");
});
