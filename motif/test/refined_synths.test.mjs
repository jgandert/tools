import assert from "node:assert/strict";
import test from "node:test";
import { Motif, Ramp, Track } from "../motif.js";
import { ensureSynthWorklet } from "../src/TrackVoiceManager.js";
import { refinedSynths } from "../src/synths/RefinedSynths.js";

// Use the original function source in a fresh lexical scope, just as a new
// synth worklet does. Render through Float32 before measuring the signal.
const voices = Object.fromEntries(Object.keys(refinedSynths).map(id => {
    const fn = Motif.synthRegistry.get(id);
    assert.equal(fn, refinedSynths[id], `public registration for ${id}`);
    const source = Function.prototype.toString.call(fn);
    return [id, new Function("return (" + source + ")")()];
}));

function render(id, frequency, { sampleRate = 48000, seconds = 1, fixedTime, velocity, target, ramp = seconds, hold = 0 } = {}) {
    const ctx = { t: 0, p: 0, freq: frequency, state: {}, channel: 0, sampleRate, velocity };
    const data = new Float32Array(Math.round(seconds * sampleRate));
    for (let i = 0; i < data.length; i++) {
        const time = i / sampleRate;
        ctx.t = fixedTime ?? time;
        if (target !== undefined) ctx.freq = frequency + (target - frequency) * Math.max(0, Math.min(1, (time - hold) / ramp));
        data[i] = voices[id](ctx);
        ctx.p += ctx.freq / sampleRate;
        ctx.p -= Math.floor(ctx.p);
    }
    return data;
}

function stats(data) {
    let sum = 0;
    let squares = 0;
    let peak = 0;
    for (const x of data) {
        assert.ok(Number.isFinite(x), "non-finite sample");
        sum += x;
        squares += x * x;
        peak = Math.max(peak, Math.abs(x));
    }
    return { mean: sum / data.length, power: squares / data.length, peak };
}

function binPower(data, hz, sampleRate) {
    const angle = 2 * Math.PI * hz / sampleRate;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    let re = 0, im = 0, x = 1, y = 0;
    for (let i = 0; i < data.length; i++) {
        re += data[i] * x;
        im += data[i] * y;
        const next = x * cos - y * sin;
        y = y * cos + x * sin;
        x = next;
    }
    return 2 * (re * re + im * im) / (data.length * data.length);
}

function residualDb(data, frequencies) {
    // Each fundamental and harmonic occupies an exact integer-Hz bin in one
    // second. Parseval leaves all foldback outside the allowed combs.
    const { mean, power } = stats(data);
    const ac = power - mean * mean;
    const bins = new Set();
    for (const hz of frequencies) {
        for (let h = 1; h * hz < 24000; h++) bins.add(Math.round(h * hz));
    }
    let intended = 0;
    for (const hz of bins) intended += binPower(data, hz, 48000);
    return 10 * Math.log10(Math.max(1e-14, (ac - intended) / ac));
}

test("pulse duties stay distinct, centered and bandlimited across both edges", () => {
    for (const [id, width] of [["pulse", 0.15], ["chip-pulse", 0.25]]) {
        const data = render(id, 1733);
        assert.ok(Math.abs(stats(data).mean) < 0.001, id);
        assert.ok(residualDb(data, [1733]) < -57, id);
        const low = render(id, 240, { seconds: 0.25 });
        const second = Math.sqrt(binPower(low, 480, 48000) / binPower(low, 240, 48000));
        assert.ok(Math.abs(second - Math.cos(Math.PI * width)) < 0.015, id);
    }
    const narrow = render("pwm-sweep", 1733, { fixedTime: Math.PI / 6 });
    assert.ok(Math.abs(stats(narrow).mean) < 0.001);
    assert.ok(residualDb(narrow, [1733]) < -56);
    const moving = render("pwm-sweep", 200, { seconds: 2 });
    for (let i = 0; i < moving.length; i += 2400) {
        assert.ok(Math.abs(stats(moving.subarray(i, i + 2400)).mean) < 0.012);
    }
});

test("supersaw retains five independently audible tones and a staggered onset", () => {
    const roots = [3000, 3021, 2979, 3045, 2955];
    const data = render("supersaw", roots[0]);
    assert.ok(residualDb(data, roots) < -75);
    for (const hz of roots) assert.ok(binPower(data, hz, 48000) > 0.0012, String(hz));
    const low = render("supersaw", 440, { seconds: 0.01 });
    assert.ok(Math.abs(low[0]) < 0.015);
});

test("electric pianos change strike spectrum, decay and suppress folded tines", () => {
    for (const id of ["fm-epiano", "keys-fm-hq"]) {
        const top = render(id, 1760, { fixedTime: 0 });
        assert.ok(residualDb(top, [1760]) < -80, id);
        const highPower = v => {
            const data = render(id, 240, { fixedTime: 0, velocity: v, seconds: 0.25 });
            let upper = 0;
            for (let h = 6; h <= 15; h++) upper += binPower(data, 240 * h, 48000);
            return upper / stats(data).power;
        };
        assert.ok(highPower(1) > 8 * highPower(0.25), id);
        const sustained = render(id, 240, { seconds: 1.3 });
        assert.ok(stats(sustained.subarray(57600)).power < 0.35 * stats(sustained.subarray(1800, 6600)).power, id);
    }
});

test("constant-peak choir formants keep the vowel swell inside the single-voice headroom", () => {
    for (const sampleRate of [8000, 44100, 48000, 96000]) {
        for (const hz of [32.7, 130.81, 261.63, 440, 698.46, 730, 1046.50, 1090]) {
            const data = render("pad-choir", hz, { sampleRate, seconds: 1.15 });
            assert.equal(data[0], 0);
            assert.ok(stats(data).peak < 0.95, `choir peak at ${hz} Hz / ${sampleRate}`);
            assert.ok(stats(data.subarray(Math.round(0.55 * sampleRate))).power > 0.004);
        }
    }
});

function pitchErrorCents(data, sampleRate, expected, start = 0.055) {
    const n = Math.round(0.145 * sampleRate);
    const offset = Math.round(start * sampleRate);
    const window = Float64Array.from({ length: n }, (_, i) =>
        data[offset + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / n)));
    const spacing = sampleRate / (2 * n);
    let best = expected;
    let peak = 0;
    for (let hz = expected * 0.90; hz <= expected * 1.10 + spacing; hz += spacing) {
        const p = binPower(window, hz, sampleRate);
        if (p > peak) {
            peak = p;
            best = hz;
        }
    }
    let low = best - spacing, high = best + spacing;
    for (let i = 0; i < 17; i++) {
        const a = (2 * low + high) / 3;
        const b = (low + 2 * high) / 3;
        if (binPower(window, a, sampleRate) > binPower(window, b, sampleRate)) high = b;
        else low = a;
    }
    return 1200 * Math.log2((0.5 * (low + high)) / expected);
}

test("feedback string stays in tune on sustained notes and after wide glides", () => {
    for (const sampleRate of [8000, 44100, 48000, 96000]) {
        for (const hz of [110, 220, 440, 880, 1046.5023, 1760, 2093.0045]) {
            const data = render("karplus-strong", hz, { sampleRate, seconds: 0.24 });
            const cents = pitchErrorCents(data, sampleRate, hz);
            assert.ok(Math.abs(cents) < 5, `${hz} Hz / ${sampleRate} (error ${cents} cents)`);
        }
        for (const [from, to] of [[110, 880], [1760, 82.4]]) {
            const data = render("karplus-strong", from, { target: to, ramp: 0.18, sampleRate, seconds: 0.46 });
            assert.ok(Math.abs(pitchErrorCents(data, sampleRate, to, 0.24)) < 5, `${from} to ${to} Hz / ${sampleRate}`);
        }
    }
    // At these short delay lengths a dispersive allpass can concentrate an
    // unfiltered noise burst into an over-full-scale spike within five ms.
    for (const [sampleRate, hz] of [[8000, 750.32436], [44100, 4671.73224], [48000, 3375.75003]]) {
        const attack = render("karplus-strong", hz, { sampleRate, seconds: 0.085 });
        assert.ok(stats(attack).peak < 0.96, `short-string attack at ${hz} Hz / ${sampleRate}`);
    }
    for (const [from, to, ramp] of [[3300, 52, 0.003], [1760, 82.4, 0.15]]) {
        const hold = 0.065, sampleRate = 8000, start = hold + ramp + 0.03;
        const data = render("karplus-strong", from, { target: to, hold, ramp, sampleRate, seconds: 0.48 });
        assert.ok(Math.abs(pitchErrorCents(data, sampleRate, to, start)) < 5);
        assert.ok(stats(data.subarray(Math.round(start * sampleRate), Math.round((start + 0.145) * sampleRate))).power > 0.0004);
    }
});

test("studio voices retain their acoustic roles after level-matching", () => {
    for (const id of ["studio-felt-piano", "studio-finger-bass"]) {
        function strikeSpectrum(velocity) {
            const data = render(id, 180, { velocity, seconds: 1.5 });
            const strike = data.subarray(576, 5376);
            const total = stats(strike).power;
            let upper = 0;
            for (let h = 3; h <= 10; h++) upper += binPower(strike, 180 * h, 48000);
            const tail = stats(data.subarray(62400)).power;
            assert.ok(tail < 0.045 * total, id);
            return upper / total;
        }
        assert.ok(strikeSpectrum(1) > 2.4 * strikeSpectrum(0.25), id);
    }

    function evenLevel(frequency) {
        const data = render("studio-clarinet", frequency, { velocity: 0.8, seconds: 0.35, fixedTime: 0.13 });
        const held = data.subarray(4800);
        return binPower(held, 2 * frequency, 48000) / binPower(held, 3 * frequency, 48000);
    }
    assert.ok(evenLevel(180) < 0.025);
    assert.ok(evenLevel(840) > 10 * evenLevel(180));
});

test("all refined worklet callbacks return finite scalar samples across a pitch ramp", () => {
    for (const id of Object.keys(voices)) {
        for (const sampleRate of [8000, 44100, 96000]) {
            const data = render(id, 32.7, { target: 0.485 * sampleRate, sampleRate, seconds: 0.27 });
            const { power, peak } = stats(data);
            assert.ok(power > 0.00001 && peak < 1.01, `${id} / ${sampleRate}, peak ${peak}`);
        }
    }
});

test("gliding down from either side of a silent frequency boundary preserves note age and phase", () => {
    const boundaries = {
        "supersaw": 0.51, "strings-ensemble": 0.51, "bass-reese": 1,
        "pad-choir": 0.5, "studio-clarinet": 0.5, "karplus-strong": 0.5,
        "studio-felt-piano": 0.5, "studio-finger-bass": 0.5,
    };
    for (const sampleRate of [8000, 48000]) {
        const hold = 0.371, ramp = 0.003;
        const options = { sampleRate, hold, ramp, seconds: hold + 0.16, target: 311.127 };
        for (const [id, ratio] of Object.entries(boundaries)) {
            const hz = sampleRate * ratio;
            const below = render(id, hz - 0.0005, options);
            const above = render(id, hz + 0.0005, options);
            const start = Math.round(hold * sampleRate);
            assert.equal(stats(below.subarray(0, start)).peak, 0, id);
            assert.equal(stats(above.subarray(0, start)).peak, 0, id);
            let power = 0, error = 0;
            for (let i = start; i < above.length; i++) {
                power += below[i] ** 2;
                error += (above[i] - below[i]) ** 2;
            }
            assert.ok(power > 1e-5 && error < 0.001 * power, id + " at " + sampleRate);
        }
    }

    for (const [id, fn] of Object.entries(voices)) {
        const ctx = { t: 0, p: 0, sampleRate: 48000, state: {} };
        for (const hz of [-440, 0, NaN, -Infinity, Infinity]) {
            ctx.freq = hz;
            assert.equal(fn(ctx), 0, id);
        }
        assert.deepEqual(ctx.state, {}, id + " initialized on an invalid frequency");
    }
});

test("a silent PWM excursion keeps the moving edge's previous width", () => {
    const sampleRate = 8000, hold = 3200;
    function firstAudibleSample(highHz) {
        const ctx = { t: 0, p: 0.5, freq: 100, sampleRate, state: {} };
        voices["pwm-sweep"](ctx);
        for (let i = 1; i <= hold; i++) {
            ctx.t = i / sampleRate;
            ctx.freq = highHz;
            assert.ok(voices["pwm-sweep"](ctx) === 0);
        }
        ctx.t = (hold + 1) / sampleRate;
        ctx.freq = 100;
        // Inspect both histories at the same point beside the falling edge.
        ctx.p = 0.5 + 0.4 * Math.sin(3 * ctx.t) + 0.004;
        return voices["pwm-sweep"](ctx);
    }
    const below = firstAudibleSample(3960), above = firstAudibleSample(11960);
    assert.ok(Math.abs(above) > 0.01 && Math.abs(above - below) < 1e-10);
});

test("bow noise tapers as the upper strings leave the passband", () => {
    for (const sampleRate of [8000, 48000]) {
        function bowPower(ratio) {
            const data = render("strings-ensemble", ratio * sampleRate, { sampleRate, seconds: 0.85 });
            let power = 0;
            // Four two-point averages reject the near-Nyquist saws while
            // passing the lower-frequency bow noise. Measure after the swell.
            for (let i = Math.round(0.55 * sampleRate); i < data.length; i++) {
                const low = (data[i] + 4 * data[i - 1] + 6 * data[i - 2] + 4 * data[i - 3] + data[i - 4]) / 16;
                power += low * low;
            }
            return power;
        }
        const low = bowPower(0.43), middle = bowPower(0.46), high = bowPower(0.485);
        assert.ok(middle > 0.03 * low && middle < 0.4 * low && high > 0 && high < 0.01 * middle);
    }
});

test("a fast upward bend fades filter memory before the last audible boundary", () => {
    for (const sampleRate of [8000, 48000]) {
        for (const [id, ratio] of [["strings-ensemble", 0.5], ["bass-reese", 1], ["karplus-strong", 0.5]]) {
            const hold = 0.215, ramp = 0.003;
            const data = render(id, 330, { sampleRate, hold, ramp, seconds: 0.25, target: ratio * sampleRate - 0.0005 });
            assert.ok(stats(data.subarray(Math.round(0.18 * sampleRate), Math.round(0.21 * sampleRate))).power > 1e-6);
            assert.ok(stats(data.subarray(Math.ceil((hold + ramp) * sampleRate))).peak < 1e-9, id + " at " + sampleRate);
        }
    }
});

test("held felt and finger strings keep their slow modes and finish without subnormal state", () => {
    const sampleRate = 8000, hz = 440;
    for (const id of ["studio-felt-piano", "studio-finger-bass"]) {
        const ctx = { t: 0, p: 0, freq: hz, sampleRate, state: {}, velocity: 0.8 };
        let lastNonzeroTime = 0, lastNonzeroSample = 0, coupledPeak = 0;
        for (let i = 0; i < 30 * sampleRate; i++) {
            ctx.t = i / sampleRate;
            // A later bend cannot strike a finished string again.
            if (i === 27 * sampleRate) ctx.freq = 110;
            const value = voices[id](ctx);
            ctx.p = (ctx.p + ctx.freq / sampleRate) % 1;
            if (value !== 0) {
                lastNonzeroTime = ctx.t;
                lastNonzeroSample = value;
            }
            if (ctx.t > 9 && ctx.t < 9.1) coupledPeak = Math.max(coupledPeak, Math.abs(value));
            if (i % sampleRate === 0) {
                for (const field of Object.values(ctx.state)) {
                    for (const x of ArrayBuffer.isView(field) ? field : [field]) {
                        assert.ok(x === 0 || Math.abs(x) >= 2 ** -1022, id + " at second " + ctx.t);
                    }
                }
            }
        }
        assert.ok(lastNonzeroTime > 5 && lastNonzeroTime < 24 && Math.abs(lastNonzeroSample) < 1e-9, id);
        if (id === "studio-felt-piano") assert.ok(coupledPeak > 2e-7, "lost the longer-lived paired string");
    }
});

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const audio = backend ? await import(backend) : globalThis;
const audioTest = audio.OfflineAudioContext ? test : test.skip;

audioTest("a Track frequency Ramp spends a single strike while it is above Nyquist", async () => {
    const original = globalThis.AudioWorkletNode;
    globalThis.AudioWorkletNode = audio.AudioWorkletNode || original;
    try {
        for (const id of ["studio-felt-piano", "studio-finger-bass", "karplus-strong"]) {
            const tailPowers = [];
            for (const rate of [8000, 48000]) {
                Track.clearRegistry();
                const ctx = new audio.OfflineAudioContext(1, Math.round(2.5 * rate), rate);
                Motif.ctx = ctx;
                Motif.tempo = 120;
                Motif._tempoMap = null;
                Motif.masterGain = ctx.createGain();
                Motif.masterGain.connect(ctx.destination);
                await ensureSynthWorklet(ctx);
                Track(id).synth(id).freq([Ramp(12000, 220, 3)]).stepLength(3.25)
                    .envelope({ attack: 0, decay: 0, sustain: 1, release: 0 })._schedule(3.25);
                // Allow the native adapter to transfer the note's worklet messages.
                await new Promise(resolve => setTimeout(resolve, 30));
                const data = (await ctx.startRendering()).getChannelData(0);
                const attack = stats(data.subarray(Math.round(0.08 * rate), Math.round(0.12 * rate)));
                assert.ok(rate === 8000 ? attack.peak === 0 : attack.power > 0.001, id);
                const tail = stats(data.subarray(Math.round(2.33 * rate), Math.round(2.45 * rate)));
                assert.ok(tail.power > 1e-14 && tail.power < 1e-7, id + " at " + rate);
                tailPowers.push(tail.power);
            }
            assert.ok(Math.abs(10 * Math.log10(tailPowers[0] / tailPowers[1])) < 6, id);
        }
    } finally {
        globalThis.AudioWorkletNode = original;
        Track.clearRegistry();
    }
});
