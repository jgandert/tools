import assert from "node:assert/strict";
import test from "node:test";
import { Motif, Track, Bus, busRegistry } from "../motif.js";
import { MockAudioContext } from "./mock_webaudio.js";

// The standard suite uses the shared graph mock. The same Track and Bus tests
// can additionally render samples with any module exporting OfflineAudioContext.
const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const OfflineContext = globalThis.OfflineAudioContext ||
    (backend && (await import(backend)).OfflineAudioContext);
const audioTest = OfflineContext ? test : test.skip;
// Some Node backends post suspend and graph edits from separate native
// threads. Let those messages arrive before a fast offline render resumes.
const settleOffline = () => new Promise(resolve => setTimeout(resolve, 25));

function useContext(ctx) {
    Track.clearRegistry();
    Bus.clearRegistry();
    Motif.ctx = ctx;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
}

function close(actual, expected, tolerance, label) {
    assert.ok(Math.abs(actual - expected) <= tolerance,
        `${label}: expected ${expected} ± ${tolerance}, received ${actual}`);
}

async function render(rate, seconds, build) {
    const ctx = new OfflineContext(2, Math.ceil(rate * seconds), rate);
    useContext(ctx);
    await build(ctx);
    return ctx.startRendering();
}

function play(ctx, dest, length, sample) {
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
        const samples = buffer.getChannelData(ch);
        for (let i = 0; i < length; i++) samples[i] = sample(i, ch);
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(dest);
    source.start();
}

function energy(samples, start = 0, end = samples.length) {
    let sum = 0;
    for (let i = start; i < end; i++) sum += samples[i] * samples[i];
    return sum;
}

function identical(left, right, label) {
    assert.equal(left.length, right.length);
    const index = left.findIndex((value, i) => value !== right[i]);
    assert.equal(index, -1, label + ": first differing frame " + index);
}

// Two cascaded bandpasses followed by backward energy integration. Fit the
// -5 to -25 dB slope, then extrapolate 60 dB from that regression (T20).
function bandRT60(buffer, hz) {
    const rate = buffer.sampleRate;
    const omega = 2 * Math.PI * hz / rate, alpha = Math.sin(omega) / 2;
    const b0 = alpha / (1 + alpha), a1 = -2 * Math.cos(omega) / (1 + alpha), a2 = (1 - alpha) / (1 + alpha);
    const power = new Float64Array(buffer.length);
    for (let ch = 0; ch < 2; ch++) {
        let data = buffer.getChannelData(ch);
        for (let pass = 0; pass < 2; pass++) {
            const filtered = new Float64Array(buffer.length);
            let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
            for (let i = 0; i < data.length; i++) {
                const x = data[i], y = b0 * (x - x2) - a1 * y1 - a2 * y2;
                filtered[i] = y;
                x2 = x1; x1 = x; y2 = y1; y1 = y;
            }
            data = filtered;
        }
        for (let i = 0; i < data.length; i++) power[i] += data[i] * data[i];
    }
    for (let i = power.length - 2; i >= 0; i--) power[i] += power[i + 1];
    let n = 0, t = 0, db = 0, tt = 0, tDb = 0;
    for (let i = 0; i < power.length; i += 32) {
        const level = 10 * Math.log10(power[i] / power[0]);
        if (level > -5 || level < -25) continue;
        const time = i / rate;
        n++; t += time; db += level; tt += time * time; tDb += time * level;
    }
    return -60 * (n * tt - t * t) / (n * tDb - t * db);
}

function toneComponents(samples, rate, hz) {
    // Measure the complex fundamental in adjacent 200 ms windows. Its
    // changing amplitude/phase captures the slow chorus sidebands.
    const size = Math.round(.2 * rate), vectors = [];
    for (let first = size; first + size <= samples.length; first += size) {
        let re = 0, im = 0;
        for (let i = first; i < first + size; i++) {
            const phase = 2 * Math.PI * hz * i / rate;
            re += samples[i] * Math.cos(phase);
            im += samples[i] * Math.sin(phase);
        }
        vectors.push([re * 2 / size, im * 2 / size]);
    }
    const real = vectors.reduce((sum, v) => sum + v[0], 0) / vectors.length;
    const imaginary = vectors.reduce((sum, v) => sum + v[1], 0) / vectors.length;
    const spread = vectors.reduce((sum, [re, im]) => sum + (re - real) ** 2 + (im - imaginary) ** 2, 0);
    return [Math.hypot(real, imaginary), Math.sqrt(spread / vectors.length)];
}

test("track and bus spatial controls are chainable, validate before changing an effect, and prune", () => {
    useContext(new MockAudioContext());
    const track = Track("keys");
    const bus = Bus("room");
    for (const owner of [track, bus]) {
        assert.equal(owner.chorus({ rate: .37, depth: .002 }), owner);
        assert.equal(owner.reverb({ decay: .8, mix: 1 }), owner);
        assert.throws(() => owner.reverb({ mix: .1, decay: NaN }), RangeError);
        assert.throws(() => owner.chorus({ rate: 0 }), RangeError);
        assert.throws(() => owner.chorus({ width: Infinity }), RangeError);
        owner.eq({ low: -1 }).volume(-2).pan(0).reverb({ preDelay: .023 });
    }
    assert.equal(track.delay({ wet: .28 })._sends.get("keys__delay").gain.value, .28);
    assert.throws(() => track.delay({ wet: -1 }), RangeError);
    track.delay({ feedback: 0 });
    assert.equal(track._sends.get("keys__delay").gain.value, .28);
    Track.pruneExcept([]);
    assert.ok(!busRegistry.has("keys__delay"));
    Bus.pruneExcept([]);
});

test("drive curve is odd and maps silence to digital zero", () => {
    useContext(new MockAudioContext());
    const t = Track("drive").distort(100);
    const curve = t.distortionNode.curve;
    const center = (curve.length - 1) / 2;
    assert.equal(curve[center], 0);
    for (const i of [1, 23, 137, center]) assert.equal(curve[center - i], -curve[center + i]);
});

test("rebuilds preserve the room and chorus; pruning and replacement detach the old receiver and stop its oscillators", () => {
    const ctx = new MockAudioContext();
    const oscillators = [], convolvers = [];
    const makeOscillator = ctx.createOscillator.bind(ctx), makeConvolver = ctx.createConvolver.bind(ctx);
    ctx.createOscillator = () => {
        const osc = makeOscillator();
        osc.stop = () => { osc.stopped = true; };
        oscillators.push(osc);
        return osc;
    };
    ctx.createConvolver = () => {
        const convolver = makeConvolver();
        convolver.disconnect = () => { convolver.disconnected = true; };
        convolvers.push(convolver);
        return convolver;
    };
    useContext(ctx);
    const kick = Track("key");
    const old = Track("part").chorus().reverb().delay().sidechain(kick);
    old.sidechain("never-created");
    old.chorus({ rate: .8 }).reverb({ mix: .1 }).eq({ mid: 1 }).volume(-3);
    assert.equal(oscillators.length, 2);
    assert.equal(convolvers.length, 1);
    assert.equal(convolvers[0].normalize, false);
    const send = Bus("send").reverb({ mix: 1 });
    assert.equal(convolvers[0].buffer, convolvers[1].buffer, "identical rooms share only their impulse");
    const { width } = old._reverb.settings;
    assert.throws(() => old.reverb({ width: 0, decay: -5 }), RangeError);
    assert.equal(old._reverb.settings.width, width);

    let retire;
    const realTimer = globalThis.setTimeout;
    globalThis.setTimeout = cb => { retire = cb; };
    try { Track("part").chorus(); } finally { globalThis.setTimeout = realTimer; }
    assert.ok(oscillators.every(osc => !osc.stopped), "old and new coexist during the handover");
    retire();
    assert.deepEqual(oscillators.map(osc => !!osc.stopped), [true, true, false, false]);
    assert.ok(convolvers[0].disconnected);
    assert.ok(!convolvers[1].disconnected);
    assert.ok(!busRegistry.has("part__delay"), "replacement omitted its former delay");
    assert.equal(kick._sidechainListeners.length, 0);
    assert.ok(!globalThis._pendingSidechains.has("never-created"));
    Bus.pruneExcept([]);
    assert.ok(convolvers[1].disconnected);
    assert.equal(send._reverb, null);
    Track.pruneExcept([]);
    assert.ok(oscillators.every(osc => osc.stopped));
});

test("a fresh invalid delay leaves no registered return, valid delay preserves feedback and wet on rejection", () => {
    useContext(new MockAudioContext());
    const t = Track("snare");
    assert.throws(() => t.delay({ time: 61 }), RangeError);
    assert.ok(!busRegistry.has("snare__delay"));
    t.delay({ time: .25, feedback: .4, wet: .55 });
    assert.throws(() => t.delay({ time: 0, feedback: .9, wet: .2 }), RangeError);
    assert.equal(t._delayBus.feedbackDelayNode.delayTime.value, .25);
    assert.equal(t._delayBus.feedbackGainNode.gain.value, .4);
    assert.equal(t._sends.get("snare__delay").gain.value, .55);
});

test("the production default sidechain listener preserves the truncated release on hosts without cancelAndHold", () => {
    const ctx = new MockAudioContext();
    useContext(ctx);
    const kick = Track("trig");
    const bass = Track("duck");
    bass._initAudio();
    bass.duckGainNode = ctx.createGain();
    const events = [];
    bass.duckGainNode.gain = {
        cancelScheduledValues(time) {
            for (let i = events.length - 1; i >= 0; i--) if (events[i].time >= time) events.splice(i, 1);
        },
        setValueAtTime(value, time) { events.push({ type: "set", time, value }); },
        exponentialRampToValueAtTime(value, time) { events.push({ type: "ramp", time, value }); },
    };
    bass.sidechain(kick);
    kick._sidechainListeners[0](.5);
    close(events.find(e => e.type === "ramp").value, .0001, 1e-10, "unchanged isolated floor");
    kick._sidechainListeners[0](.625);
    for (const type of ["ramp", "set"]) {
        const held = events.find(e => e.type === type && e.time === .625);
        close(held.value, 10 ** (-32 / 20), 1e-8, type + " at overlapping onset");
    }
    const count = events.length;
    kick._sidechainListeners[0](.625);
    assert.equal(events.length, count, "a chord shares one duck at a coincident onset");
});

audioTest("a private pre-fader delay returns full first echo; the public bus retains its direct output", async () => {
    for (const rate of [44100, 48000, 96000]) {
        const delayFrames = Math.round(.05 * rate);
        for (const [feedback, volume, expected] of [[.4, 0, [1, .5, .2, .08]], [0, -Infinity, [0, .5, 0, 0]]]) {
            const result = await render(rate, .2, ctx => {
                const t = Track("echo").volume(volume).delay({ time: delayFrames / rate, feedback });
                t._delayBus.volume(0);
                play(ctx, t.trackInputNode, 1, () => 1);
            });
            const samples = result.getChannelData(0);
            expected.forEach((value, i) => close(samples[i * delayFrames], value, .001, `private echo ${i} at ${rate}`));
        }
        const result = await render(rate, .2, ctx => {
            const bus = Bus("aux").feedback({ time: delayFrames / rate, amount: .4 });
            play(ctx, bus.input, 1, () => 1);
        });
        const samples = result.getChannelData(0);
        close(samples[0], 1, 1e-6, "public bus direct");
        close(samples[delayFrames], .4, .001, "public bus first repeat");
    }
});

audioTest("sidechain overlapping, coincident and out-of-order notes follow continuous exponential gain", async () => {
    const rate = 48000;
    for (const fallback of [false, true]) {
        const result = await render(rate, .45, ctx => {
            const a = Track("kick"), b = Track("rim");
            const receiver = Track("bass").sidechain(a, { attack: .02, release: .2, depthDb: 12 })
                .sidechain(b, { attack: .02, release: .2, depthDb: 12 });
            if (fallback) receiver.duckGainNode.gain.cancelAndHoldAtTime = undefined;
            a._sidechainListeners[0](.05);
            a._sidechainListeners[0](.18);
            b._sidechainListeners[0](.12);
            b._sidechainListeners[0](.12);
            play(ctx, receiver.trackInputNode, ctx.length, () => 1);
        });
        const samples = result.getChannelData(0);
        // At .12 the first envelope has recovered for .05 of its .20 s
        // release, reaching -9 dB. At .18 it is .04 into the next release.
        for (const [t, db] of [[.05, 0], [.06, -6], [.07, -12], [.12, -9],
            [.13, -10.5], [.14, -12], [.18, -9.6], [.19, -10.8], [.20, -12], [.40, 0]]) {
            close(samples[Math.round(t * rate)], 10 ** (db / 20), .0005, `sidechain at ${t} (fallback=${fallback})`);
        }
        for (const t of [.12, .18]) {
            const i = Math.round(t * rate);
            assert.ok(Math.abs(samples[i] - samples[i - 1]) < .001);
        }
    }
});

audioTest("zero mix passes the original stereo samples exactly through chained inserts", async () => {
    const signal = (i, ch) => Math.fround(.33 * Math.sin(.371 * i + .8 * ch) + .21 * Math.cos(.192 * i + ch));
    for (const rate of [44100, 48000, 96000]) {
        const result = await render(rate, .09, ctx => {
            const track = Track("dry").chorus().reverb().reverb({ mix: 0 }).chorus({ mix: 0 }).volume(0);
            play(ctx, track.trackInputNode, ctx.length, signal);
        });
        for (let ch = 0; ch < 2; ch++) {
            const channel = result.getChannelData(ch);
            const wrong = channel.findIndex((value, i) => value !== signal(i, ch));
            assert.equal(wrong, -1, `dry channel ${ch}, rate ${rate}, differing frame ${wrong}`);
        }
    }
});

audioTest("inserting and rebuilding effects preserves an existing track modulation tap", async () => {
    const result = await render(48000, .03, ctx => {
        const source = Track("control").volume(-Infinity);
        const carrier = Track("carrier").volume(-Infinity).modulate("volume", source, { depth: .23 });
        source.chorus({ mix: 0 }).reverb({ mix: 0 }).eq({ mid: 0 });
        play(ctx, source.trackInputNode, ctx.length, () => 1);
        play(ctx, carrier.trackInputNode, ctx.length, () => 1);
    });
    close(result.getChannelData(0)[750], .23, .00001, "pre-fader modulation reaches its original target");
});

audioTest("a live track handover crossfades its pre-fader sends without doubling the bus", async () => {
    const rate = 48000, ctx = new OfflineContext(2, 65000, rate);
    useContext(ctx);
    const bus = Bus("shared");
    const old = Track("live-send").volume(-Infinity).send(bus, 1);
    play(ctx, old.trackInputNode, ctx.length, () => 1);
    const edit = ctx.suspend(.10);
    await settleOffline();
    const done = ctx.startRendering();
    await edit;
    const replacement = Track("live-send").volume(-Infinity).send(bus, 1);
    play(ctx, replacement.trackInputNode, ctx.length, () => 1);
    await settleOffline();
    await ctx.resume();
    const result = await done;
    await settleOffline();
    assert.equal(old._sends.size, 0, "the audio-clock deadline disconnects the old send");
    const samples = result.getChannelData(0);
    for (let frame = 256; frame < samples.length - 128; frame += 47) {
        close(samples[frame], 1, .0001, "shared send during handover");
    }
});

audioTest("reverb has repeatable early reflections, band-dependent decay and a stereo return that folds to mono", async () => {
    const rates = [44100, 48000, 96000];
    async function room(rate, left, right, width = .85) {
        return render(rate, 1.94, ctx => {
            const bus = Bus("room").reverb({ decay: 1.65, preDelay: .018, mix: 1, width });
            play(ctx, bus.input, 1, (_, ch) => ch ? right : left);
        });
    }
    for (const rate of rates) {
        const center = await room(rate, 1, 1);
        const l = center.getChannelData(0).slice(), r = center.getChannelData(1).slice();
        assert.ok(l.every(Number.isFinite) && r.every(Number.isFinite));
        assert.ok(l.findIndex(v => Math.abs(v) > 1e-5) / rate > .018);
        assert.ok(l.findIndex(v => Math.abs(v) > 1e-5) / rate < .030);
        close(bandRT60(center, 900), 1.65, .33, "midband RT60");
        assert.ok(bandRT60(center, 7000) < .85 * bandRT60(center, 900));
        const start = Math.round(.09 * rate);
        let mid = 0, stereo = 0;
        for (let i = start; i < l.length; i++) {
            mid += ((l[i] + r[i]) / 2) ** 2;
            stereo += (l[i] * l[i] + r[i] * r[i]) / 2;
        }
        assert.ok(10 * Math.log10(mid / stereo) > -5);
        assert.ok(10 * Math.log10(mid / stereo) < -.5, "distinct late left and right");
        for (const hardLeft of [true, false]) {
            const hard = await room(rate, hardLeft ? 1 : 0, hardLeft ? 0 : 1);
            const left = energy(hard.getChannelData(0)), right = energy(hard.getChannelData(1));
            const crossDb = 10 * Math.log10(hardLeft ? right / left : left / right);
            assert.ok(crossDb < -5 && crossDb > -18, `contralateral return ${crossDb} dB`);
        }
        const mono = await room(rate, 1, 0, 0);
        identical(mono.getChannelData(0), mono.getChannelData(1), "zero wet width");
        const repeat = await room(rate, 1, 1);
        identical(l, repeat.getChannelData(0), "room independent of context and creation order");
    }
});

audioTest("chorus adds distinct modulated sidebands and retains the bass and 440 Hz center at each sample rate", async () => {
    const reference = new Map();
    for (const rate of [44100, 48000, 96000]) {
        for (const hz of [55, 440]) {
            const result = await render(rate, 6, ctx => {
                const t = Track("strings").chorus();
                play(ctx, t.trackInputNode, ctx.length, i => .25 * Math.sin(2 * Math.PI * i * hz / rate));
            });
            const left = result.getChannelData(0), right = result.getChannelData(1);
            const center = left.map((v, i) => (v + right[i]) / 2);
            const [carrier, sideband] = toneComponents(center, rate, hz);
            assert.ok(carrier > .20 && carrier < .31);
            if (hz === 55) assert.ok(sideband / carrier < .09, "wet high-pass protects bass center");
            else {
                assert.ok(sideband / carrier > .12 && sideband / carrier < .55);
                const side = left.map((v, i) => (v - right[i]) / 2);
                assert.ok(energy(side) / energy(center) > .015, "stereo movement");
            }
            if (!reference.has(hz)) reference.set(hz, [carrier, sideband]);
            close(carrier, reference.get(hz)[0], .0015, "sample-rate-independent carrier");
            close(sideband, reference.get(hz)[1], .0015, "sample-rate-independent sidebands");
        }
        const pulse = await render(rate, .05, ctx => {
            const bus = Bus("chorus").chorus({ mix: 1, width: 1 });
            play(ctx, bus.input, 1, (_, ch) => ch ? 0 : 1);
        });
        [0, 1].forEach(ch => {
            const samples = pulse.getChannelData(ch);
            const max = samples.reduce((best, x, i) => Math.abs(x) > Math.abs(samples[best]) ? i : best, 0);
            close(max / rate, ch ? .02364 : .01479, .0003, "wet tap arrival");
            assert.ok(energy(samples, 0, Math.round(.005 * rate)) < 1e-18);
        });
    }
});

audioTest("repeated live room changes retire old convolvers on the audio clock", async () => {
    const ctx = new OfflineContext(2, 48000, 48000);
    useContext(ctx);
    const t = Track("live").reverb({ decay: .35, mix: .4 });
    play(ctx, t.trackInputNode, ctx.length, i => .1 * Math.sin(2 * Math.PI * 220 * i / 48000));
    const edits = ctx.suspend(.10);
    const settled = ctx.suspend(.75);
    await settleOffline();
    const done = ctx.startRendering();
    await edits;
    t.reverb({ decay: .55 }).reverb({ decay: .65 }).reverb({ decay: .70 }).reverb({ preDelay: .009 });
    assert.equal(t._reverb.active.decay, .55);
    assert.equal(t._reverb.pending.decay, .70);
    await settleOffline();
    await ctx.resume();
    await settled;
    await settleOffline();
    await ctx.resume();
    const result = await done;
    // Offline engines may deliver ended events immediately after rendering.
    await settleOffline();
    assert.equal(t._reverb.active.decay, .70);
    assert.equal(t._reverb.pending, null);
    assert.equal(t._reverb.retiring, null);
    assert.ok(result.getChannelData(0).every(Number.isFinite));
});
