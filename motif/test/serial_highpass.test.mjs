import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Bus, LFO, Motif, Track } from "../motif.js";
import { MockAudioContext } from "./mock_webaudio.js";

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const OfflineContext = globalThis.OfflineAudioContext || (backend && (await import(backend)).OfflineAudioContext);
const audioTest = OfflineContext ? test : test.skip;
const frequencies = [80, 900, 6000];
const low = { type: "lowpass", cutoff: 1800, resonance: 0 };
const high = { cutoff: 320, resonance: 0 };
const envelope = { attack: .001, decay: .001, sustain: 1, release: .005 };

function use(ctx) {
    Track.clearRegistry();
    Bus.clearRegistry();
    Motif.ctx = ctx;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
    return ctx;
}

function rms(buffer, channel, start, end) {
    const samples = buffer.getChannelData(channel);
    const first = Math.round(start * buffer.sampleRate), last = Math.round(end * buffer.sampleRate);
    let sum = 0;
    for (let i = first; i < last; i++) sum += samples[i] ** 2;
    return Math.sqrt(sum / (last - first));
}

function maxDifference(actual, reference, scale = 1) {
    let peak = 0;
    for (let ch = 0; ch < actual.numberOfChannels; ch++) {
        const a = actual.getChannelData(ch), b = reference.getChannelData(ch);
        for (let i = 0; i < a.length; i++) peak = Math.max(peak, Math.abs(a[i] - scale * b[i]));
    }
    return peak;
}

test("highpass validates both controls before installing or updating its one serial node", () => {
    const ctx = use(new MockAudioContext());
    const t = Track("part");
    for (const options of [null, [], 42, { frequency: 100 }, { cutoff: null }, { cutoff: "100" },
        { cutoff: NaN }, { cutoff: -1 }, { cutoff: ctx.sampleRate / 2 + 1 },
        { cutoff: { connect() {} } }, { resonance: Infinity }, { resonance: -800 }]) {
        assert.throws(() => t.highpass(options), /highpass/);
        assert.equal(t.highpassNode, null);
    }
    assert.equal(t.highpass(), t);
    const node = t.highpassNode;
    assert.equal(node.type, "highpass");
    assert.equal(node.frequency.value, 350);
    assert.equal(node.Q.value, 1);
    t.highpass({ cutoff: 0, resonance: -2 }).highpass({ cutoff: ctx.sampleRate / 2 });
    assert.equal(node.frequency.value, ctx.sampleRate / 2);
    assert.equal(node.Q.value, -2);
    assert.throws(() => t.highpass({ cutoff: 80, resonance: NaN }), /resonance/);
    const rejected = { connect() { throw new Error("rejected connection"); }, disconnect() {} };
    assert.throws(() => t.highpass({ cutoff: rejected, resonance: 7 }), /rejected connection/);
    const circular = { connect() {}, disconnect() {} };
    circular.output = { output: circular, connect() {}, disconnect() {} };
    assert.throws(() => t.highpass({ cutoff: circular, resonance: 7 }), /circular Signal/);
    assert.equal(node.frequency.value, ctx.sampleRate / 2);
    assert.equal(node.Q.value, -2);
    t.filter(low).distort(1).pan(0).eq({}).compress().volume(-4).sidechain(Track("kick"));
    t.highpass(high).highpass({ resonance: 0 }).filter({ cutoff: 1400 });
    assert.equal(t.highpassNode, node);
    assert.equal(node.frequency.value, high.cutoff);
    const path = [t.trackInputNode, t.filterNode, node, t.distortionNode, t.pannerNode,
        t.eqLowNode, t.eqMidNode, t.eqHighNode, t.compressorNode, t.preFaderNode, t.volumeNode,
        t.duckGainNode, t.muteGainNode, Motif.masterGain];
    assert.deepEqual(t._chainConnections, path.slice(1).map((next, i) => [path[i], next]));
    t.splitStereo(right => assert.equal(right.highpassNode, null));
    t._rightTrack.highpass({ cutoff: 40 });
    assert.notEqual(t._rightTrack.highpassNode, node);
    assert.equal(node.frequency.value, high.cutoff);
});

test("shared cutoff replacement and track retirement detach only their own signal edges", () => {
    const ctx = use(new MockAudioContext());
    const sweep = LFO.sine({ min: 70, max: 900, frequency: 1 });
    let stops = 0;
    sweep.osc.stop = sweep.constantSource.stop = () => { stops++; };
    const outputs = new Set();
    sweep.output.connect = target => outputs.add(target);
    sweep.output.disconnect = target => {
        assert.ok(target, "only a targeted disconnect is valid");
        outputs.delete(target);
    };
    const t = Track("part").highpass({ cutoff: sweep }).synth("sine").envelope(envelope);
    const other = Track("keep").highpass({ cutoff: sweep }).filter({ cutoff: sweep });
    const own = t.highpassNode.frequency;
    const keep = [other.highpassNode.frequency, other.filterNode.frequency];
    t.highpass({ cutoff: { output: sweep.output } }).highpass({ resonance: -1 });
    assert.equal(own.value, 0);
    assert.deepEqual(outputs, new Set([own, ...keep]));
    assert.throws(() => t.highpass({ cutoff: { connect() { throw Error("unusable"); }, disconnect() {} } }), /unusable/);
    assert.throws(() => t.highpass({ cutoff: 80, resonance: NaN }), /resonance/);
    assert.deepEqual(outputs, new Set([own, ...keep]));
    t.highpass({ cutoff: 120 });
    assert.equal(own.value, 120);
    assert.deepEqual(outputs, new Set(keep));

    t.highpass({ cutoff: sweep })._playEvent({ value: 60 }, 0, .1);
    const [voice] = t._activeVoices.values();
    assert.ok(voice.endTime >= .1 && voice.endTime < .12);
    ctx.currentTime = .12;
    t._cleanupActiveVoices();
    assert.equal(t._activeVoices.size, 0);
    const replacement = Track("part");
    assert.ok(replacement._retiringTracks.has(t));
    assert.deepEqual(outputs, new Set([own, ...keep]));
    const cold = Track("never-initialized");
    const superseded = Track("replaced-before-first-note");
    superseded._schedule(.13);
    Track(superseded.id);
    assert.equal(superseded._playbackStartTime, .12);
    let editCompleted = false;
    Motif.schedule(.3, () => {
        t.highpass({ cutoff: sweep });
        cold.highpass({ cutoff: sweep });
        superseded.highpass({ cutoff: sweep });
        editCompleted = true;
    });
    Track.pruneExcept([other.id]);
    ctx.currentTime = .3;
    Motif._tick();
    assert.equal(editCompleted, true);
    assert.deepEqual(outputs, new Set(keep));
    assert.equal(cold.trackInputNode, null);
    assert.equal(superseded.trackInputNode, null);
    assert.equal(t._chainConnections.length, 0);
    assert.equal(t._paramModulationBindings.size, 0);
    Track.clearRegistry();
    assert.equal(outputs.size, 0);
    assert.equal(stops, 0);
});

test("the finite score releases its voice, drains its room and finishes with a running cutoff LFO", () => {
    const ctx = use(new MockAudioContext());
    Motif.isPlaying = true;
    const t = Track("room-tone").synth("sine").note([null]).start(0).stop(.12)
        .envelope(envelope).highpass({ cutoff: LFO.sine({ min: 70, max: 900 }) })
        .reverb({ decay: .35, preDelay: .028, lowCut: 1000, mix: 1 });
    t._playbackStartTime = 0;
    t._playEvent({ value: 60 }, 0, .1);
    const [voice] = t._activeVoices.values();
    const end = voice.endTime + t._reverb.active.convolver.buffer.duration + .028 + 6 / 1000;
    ctx.currentTime = .13;
    Motif.tick();
    assert.equal(t._activeVoices.size, 0);
    ctx.currentTime = end - .00001;
    Motif.tick();
    assert.equal(Motif.isPlaying, true);
    ctx.currentTime = end + .00001;
    Motif.tick();
    assert.equal(Motif.isPlaying, false);
    assert.equal(t._retiredVoices.size, 0);
});

// The sample has independent amplitude and phase in each channel. Both sources
// play the same three quarter-second pitches through the actual Track voice path.
async function bandRender(rate, kind, mode) {
    const ctx = use(new OfflineContext(2, Math.ceil(.8 * rate), rate));
    const t = Track("tone").gain(.2).envelope(envelope);
    if (mode === "serial") {
        t.highpass({ cutoff: 150 }).filter(low).highpass(high).volume(0);
    } else if (mode === "reference") {
        const lp = ctx.createBiquadFilter(), hp = ctx.createBiquadFilter();
        lp.type = "lowpass"; hp.type = "highpass";
        lp.frequency.value = 1800; hp.frequency.value = 320;
        lp.Q.value = hp.Q.value = 0;
        Motif.masterGain.disconnect();
        Motif.masterGain.connect(lp).connect(hp).connect(ctx.destination);
    }
    if (kind === "sample") {
        const buffer = ctx.createBuffer(2, .75 * rate, rate);
        for (let ch = 0; ch < 2; ch++) {
            const out = buffer.getChannelData(ch);
            for (let i = 0; i < out.length; i++) {
                const hz = frequencies[Math.floor(4 * i / rate)];
                out[i] = (1 - .4 * ch) * Math.sin(2 * Math.PI * hz * i / rate + .7 * ch);
            }
        }
        Motif.sampleRegistry.set("serial-filter-test-buffer", buffer);
        try {
            t.sample("serial-filter-test-buffer").note([60]).stepLength(.75);
            await t._sampleLoading;
        } finally {
            Motif.sampleRegistry.delete("serial-filter-test-buffer");
        }
    } else {
        t.synth("sine").freq(frequencies).stepLength(.25);
    }
    t._schedule(.749);
    return ctx.startRendering();
}

audioTest("serial PCM matches two independent biquads for synth and stereo sample at 44.1 and 48 kHz", async testContext => {
    for (const rate of [44100, 48000]) {
        for (const kind of ["synth", "sample"]) {
            const dry = await bandRender(rate, kind, "dry");
            const reference = await bandRender(rate, kind, "reference");
            const result = await bandRender(rate, kind, "serial");
            const error = maxDifference(result, reference);
            assert.ok(error < 2e-6, "maximum absolute sample error " + error);
            for (let ch = 0; ch < 2; ch++) {
                const db = frequencies.map((_, i) => {
                    const start = i * .25 + .10, end = start + .10;
                    return 20 * Math.log10(rms(result, ch, start, end) / rms(dry, ch, start, end));
                });
                assert.ok(db[0] < -22 && Math.abs(db[1]) < 2 && db[2] < -19, db.join(", "));
                assert.ok(rms(result, ch, .78, .8) < 1e-8, "released voice and filter settle");
                if (ch === 0) testContext.diagnostic([rate, kind, ...db.map(n => n.toFixed(3)), "max error", error].join(" "));
            }
        }
    }
});

async function mixRender(mode) {
    const rate = 48000;
    const ctx = use(new OfflineContext(2, .42 * rate, rate));
    const key = Track("key").synth("sine").gain(0);
    const t = Track("tone").synth("sine").freq(frequencies).gain(.2).envelope(envelope).filter(low).highpass(high);
    if (mode === "duck" || mode === "send") t.sidechain(key, { depthDb: 20, attack: .008, release: .2 });
    if (mode === "mute" || mode === "send") t.mute(true);
    if (mode === "send") t.volume(-Infinity).send(Bus("return"), 1);
    if (mode === "levels") t.gain(.1).volume(20 * Math.log10(.5));
    for (const hz of frequencies) t._playEvent({ value: hz }, 0, .4);
    key._playEvent({ value: 60 }, .1, .01);
    return ctx.startRendering();
}

audioTest("filtered main output follows its fader, mute and musical duck while the send receives both bands", async testContext => {
    const baseline = await mixRender("direct");
    const duck = await mixRender("duck");
    const muted = await mixRender("mute");
    const send = await mixRender("send");
    const levels = await mixRender("levels");
    for (let ch = 0; ch < 2; ch++) {
        assert.ok(rms(baseline, ch, .03, .08) > .04);
        const relative = (a, b) => 20 * Math.log10(rms(duck, ch, a, b) / rms(baseline, ch, a, b));
        assert.ok(Math.abs(relative(.03, .08)) < .001);
        assert.ok(relative(.108, .110) < -19.5 && relative(.108, .110) > -20.1);
        assert.ok(Math.abs(relative(.33, .38)) < .001);
        if (ch === 0) testContext.diagnostic("duck after attack " + relative(.108, .110).toFixed(3) + " dB");
    }
    assert.equal(maxDifference(muted, baseline, 0), 0);
    assert.ok(maxDifference(send, baseline) < 1e-6);
    assert.ok(maxDifference(levels, baseline, .25) < 1e-6);
});

audioTest("a live split cutoff edit leaves the other side on its shared LFO and rejects foreign signals atomically", async () => {
    const rate = 48000;
    const foreign = use(new OfflineContext(1, 128, rate));
    const foreignSweep = LFO.sine({ min: 80, max: 1000 });
    const ctx = use(new OfflineContext(2, rate, rate));
    const t = Track("stereo").splitStereo();
    const right = t._rightTrack;
    const sweep = LFO.sine({ frequency: 4, min: 80, max: 1000 });
    const carrier = ctx.createOscillator();
    carrier.frequency.value = 320;
    for (const side of [t, right]) {
        side.highpass({ cutoff: sweep, resonance: 0 });
        carrier.connect(side.trackInputNode);
    }
    right.highpass({ cutoff: { output: sweep } });
    carrier.start();
    const mark = ctx.suspend(.5);
    await wait(25);
    const rendering = ctx.startRendering();
    await mark;
    try {
        t.highpass({ cutoff: 1000 });
        assert.throws(() => t.highpass({ cutoff: foreign.createGain(), resonance: -10 }));
        assert.throws(() => t.highpass({ cutoff: { output: foreignSweep }, resonance: -10 }));
        assert.throws(() => right.highpass({ cutoff: { output: foreign.createGain() }, resonance: -10 }));
        t.highpass({ resonance: -2 }).volume(0);
    } finally {
        await wait(25);
        await ctx.resume();
    }
    const result = await rendering;
    for (let ch = 0; ch < 2; ch++) {
        assert.ok(rms(result, ch, .175, .20) > 5 * rms(result, ch, .05, .075));
    }
    // A whole two LFO periods later the surviving side reproduces its earlier
    // envelope; the edited side now has a fixed response at both phases.
    const reference = foreign.createBiquadFilter();
    reference.type = "highpass";
    reference.frequency.value = 1000;
    reference.Q.value = -2;
    const magnitude = new Float32Array(1);
    reference.getFrequencyResponse(Float32Array.of(320), magnitude, new Float32Array(1));
    for (const start of [.05, .175]) {
        const fixed = rms(result, 0, start + .5, start + .525);
        assert.ok(Math.abs(fixed - magnitude[0] / Math.SQRT2) < .00002);
        const earlier = rms(result, 1, start, start + .025);
        const later = rms(result, 1, start + .5, start + .525);
        assert.ok(Math.abs(later / earlier - 1) < .002);
    }
});
