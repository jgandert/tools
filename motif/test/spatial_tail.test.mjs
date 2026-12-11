import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Arrange, Bus, Motif, MotifEngine, Track } from "../motif.js";
import { prepareStereoRecorder } from "../src/StereoRecorder.js";
import { MockAudioContext } from "./mock_webaudio.js";

function reset() {
    Motif._stopScheduler();
    Track.clearRegistry();
    Bus.clearRegistry();
    Object.assign(Motif, new MotifEngine(), { _arrangementEndBeat: undefined, _tempoRamp: null, _tempoMap: null });
}

function mockSession() {
    reset();
    const ctx = new MockAudioContext();
    ctx.suspend = async () => { ctx.state = "suspended"; };
    ctx.resume = async () => { ctx.state = "running"; };
    Motif.ctx = ctx;
    Motif.masterGain = ctx.createGain();
    Motif._masterLimiterEnabled = false;
    Motif.isPlaying = true;
    const finishes = [];
    Motif.onPlaybackFinished = info => finishes.push({ ...info, time: ctx.currentTime });
    const tick = time => { ctx.currentTime = time; Motif.tick(); };
    return { ctx, finishes, tick };
}

function part(id, boundary = .12) {
    const track = Track(id).synth("sine").note([null]).start(0).stop(boundary)
        .envelope({ attack: 0, decay: 0, sustain: 1, release: 0 });
    track._playbackStartTime = 0;
    return track;
}

function play(track, start = 0, duration = .1) {
    track._playEvent({ value: 60 }, start, duration);
}

function finishesAt(session, end) {
    session.tick(end - .00001);
    assert.ok(Motif.isPlaying, "kept the transport running up to " + end);
    assert.equal(session.finishes.length, 0);
    session.tick(end + .00001);
    assert.equal(Motif.isPlaying, false);
    session.tick(end + .2);
    assert.deepEqual(session.finishes, [{ looped: false, time: end + .00001 }]);
}

const shortRoom = { decay: .35, preDelay: .028, lowCut: 1000, mix: 1 };
const chorusTime = .029 + 6 / 1000;
const roomTime = owner => owner._reverb.active.convolver.buffer.duration + .028 + 6 / 1000;

test("dry, bypassed, muted, zero-send and legacy-feedback routes keep their source-only boundary", () => {
    for (const configure of [
        () => {},
        t => t.chorus({ mix: 0 }).reverb({ mix: 0 }),
        t => t.send(Bus("room").reverb(shortRoom), 0),
        t => t.reverb(shortRoom).mute(),
        t => t.reverb(shortRoom).volume(-Infinity),
        t => t.send(Bus("off").reverb(shortRoom).volume(-Infinity), 1),
        t => t.gain(0).reverb(shortRoom),
        t => t.delay({ time: .8, feedback: .9 }).send(Bus("delay").feedback({ time: .4, amount: .99 }), .5),
    ]) {
        const session = mockSession();
        const track = part("source");
        configure(track);
        play(track);
        session.tick(.02);
        finishesAt(session, .12);
    }
});

test("a late cleanup tick preserves the live impulse length, wet predelay and final limiter frames", () => {
    const session = mockSession();
    const track = part("source").reverb(shortRoom);
    Motif._masterLimiterEnabled = true;
    Motif.masterLimiter = {};
    play(track);
    session.tick(.13);
    assert.equal(track._activeVoices.size, 0);
    const latency = (Math.ceil(session.ctx.sampleRate * .005) + 128) / session.ctx.sampleRate;
    finishesAt(session, .1 + roomTime(track) + latency);
});

test("each split side uses its own inserts and pre-fader sends, with the latest return setting the deadline", () => {
    const session = mockSession();
    const room = Bus().chorus({ mix: .3, lowCut: 1000 }).reverb(shortRoom);
    const second = Bus("shorter").chorus({ mix: 1, lowCut: 1000 });
    const parent = part("pair").splitStereo(right =>
        right.envelope({ attack: 0, decay: 0, sustain: 1, release: .02 })
            .chorus({ mix: .4, lowCut: 1000 }).volume(-Infinity).mute()
            .send(room, .5).send(second, .3));
    const early = part("early").send(room, .2);
    play(early, .01, .04);
    play(parent._rightTrack, .03, .08);
    session.tick(.04);
    session.tick(.12);
    finishesAt(session, .13 + chorusTime * 2 + roomTime(room));
});

test("trailing empty arrangement time absorbs a room and bounded feedback counts only a first spatial pass", () => {
    let session = mockSession();
    let track = part("source").reverb(shortRoom);
    Arrange([{ tracks: [track], bars: .06 }, { tracks: [], bars: .74 }]);
    play(track);
    session.tick(.1);
    finishesAt(session, 1.6);

    session = mockSession();
    track = part("source").delay({ time: .3, feedback: .95 });
    const room = Bus("source__delay").reverb(shortRoom);
    play(track);
    session.tick(.1);
    finishesAt(session, .1 + .3 + roomTime(room));

    session = mockSession();
    track = part("source").reverb(shortRoom).volume(-Infinity).delay({ time: .8, feedback: .95 });
    play(track);
    session.tick(.1);
    finishesAt(session, .1 + roomTime(track) + .8);
});

test("track, return and master compressor lookahead drains both dry and spatial first passes", () => {
    for (const mix of [0, 1]) {
        const session = mockSession();
        const comp = 128 * Math.ceil(.006 * session.ctx.sampleRate / 128) / session.ctx.sampleRate;
        const room = Bus("space").compress().chorus({ lowCut: 1000, mix });
        const track = part("source", .1).compress().volume(-Infinity).send(room, .5);
        Motif._masterCompressorEnabled = true;
        play(track);
        session.tick(.09);
        if (mix) session.tick(.1 + comp);
        finishesAt(session, .1 + 3 * comp + (mix ? chorusTime : 0));
    }
});

test("dry compressor latency is serial within a path and parallel between public sends", () => {
    for (const mode of ["none", "track", "master", "returns", "all"]) {
        const session = mockSession();
        const comp = 128 * Math.ceil(.006 * session.ctx.sampleRate / 128) / session.ctx.sampleRate;
        const track = part("source", .1);
        if (mode === "track" || mode === "all") track.compress();
        if (mode === "master" || mode === "all") Motif._masterCompressorEnabled = true;
        if (mode === "returns" || mode === "all") {
            track.send(Bus("a").compress(), .5).send(Bus("b").compress(), .5);
        }
        play(track);
        session.tick(.09);
        const stages = mode === "none" ? 0 : mode === "all" ? 3 : 1;
        finishesAt(session, .1 + stages * comp);
    }
});

test("a short native sample under a longer gate can finish its room during that gate", async () => {
    const session = mockSession();
    Motif.sampleRegistry.set("short", session.ctx.createBuffer(1, 441, 44100));
    const track = part("sample", .9).sample("short").reverb(shortRoom);
    await track._sampleLoading;
    play(track, 0, .9);
    const voice = [...track._activeVoices.values()][0];
    assert.equal(voice.bufferEndTime, .01);
    assert.equal(voice.endTime, .9);
    session.tick(.1);
    finishesAt(session, .9);
});

test("retiring impulse and wet-gain fades end on the audio clock after the last source finishes", () => {
    for (const [edit, fade] of [[{ decay: 2 }, .045], [{ mix: 0 }, .016]]) {
        const session = mockSession();
        const track = part("moving").reverb(shortRoom);
        play(track);
        session.tick(.15);
        session.ctx.currentTime = .22;
        track.reverb(edit);
        finishesAt(session, .22 + fade);
    }
});

test("an excited shared room survives a zeroed send or pruned sender, and pruning the return releases it", () => {
    for (const change of ["zero", "prune track", "prune bus"]) {
        const session = mockSession();
        const room = Bus("shared").reverb(shortRoom);
        part("clock", .2);
        const track = part("source").volume(-Infinity).send(room, 1);
        play(track);
        session.tick(.02);
        session.tick(.11);
        if (change === "zero") track.send(room, 0);
        if (change === "prune track") Track.pruneExcept(["clock"]);
        if (change === "prune bus") {
            Bus.pruneExcept([]);
            Bus("shared").reverb({ decay: 4, mix: 1 });
        }
        finishesAt(session, change === "prune bus" ? .2 : .1 + roomTime(room));
    }
});

test("closing and opening routes between ticks use the input that actually crossed the send", () => {
    for (const edit of ["prune", "close", "gain", "open", "cancel before onset"]) {
        const session = mockSession();
        const room = Bus("room").reverb(shortRoom);
        const track = part("source").send(room, edit === "open" ? 0 : .5);
        part("clock", .12);
        play(track, .01, .008);
        session.tick(0);
        session.ctx.currentTime = edit === "cancel before onset" ? .004 : .020;
        if (edit === "prune" || edit === "cancel before onset") Track.pruneExcept(["clock"]);
        if (edit === "close") track.send(room, 0);
        if (edit === "gain") track.gain(0);
        if (edit === "open") track.send(room, .5);
        session.tick(.025);
        const excited = edit !== "open" && edit !== "cancel before onset";
        finishesAt(session, excited ? .018 + roomTime(room) : .12);
    }
});

test("stealing a long gate early retains only the actual short excitation of its bus", () => {
    const session = mockSession();
    const room = Bus("space").reverb(shortRoom);
    const track = part("source").volume(-Infinity).send(room, .5);
    play(track, 0, 60);
    session.tick(.04);
    track._stealVoice("oldest", .08);
    assert.equal([...track._retiredVoices][0].endTime, .08);
    session.tick(.09);
    finishesAt(session, .08 + roomTime(room));
});

test("a drained bus preserves the remaining master lookahead on sub-quantum scheduler checks", () => {
    const session = mockSession();
    Motif._masterLimiterEnabled = true;
    Motif.masterLimiter = {};
    const room = Bus("space").reverb(shortRoom);
    const track = part("source").volume(-Infinity).send(room, .5);
    const end = .1 + roomTime(room);
    const latency = (Math.ceil(session.ctx.sampleRate * .005) + 128) / session.ctx.sampleRate;
    play(track);
    session.tick(.1);
    session.tick(end + .00001);
    session.tick(end + .00002);
    finishesAt(session, end + latency);
});

test("only a previously excited finite arrangement can finish after every track is cleared", () => {
    for (const restBars of [0, .6]) {
        const session = mockSession();
        const room = Bus("space").reverb(shortRoom);
        const track = part("source").send(room, .5);
        const origin = .35;
        track._playbackStartTime = origin;
        Arrange([{ tracks: [track], bars: .1 }, { tracks: [], bars: restBars }]);
        play(track, origin, .1);
        session.tick(origin + .05);
        session.ctx.currentTime = origin + .11;
        Track.clearRegistry();
        const end = origin + Math.max(.1 + roomTime(room), 2 * (.1 + restBars));
        finishesAt(session, end);
    }

    for (const mode of ["empty", "no section", "never played", "unarranged"]) {
        const session = mockSession();
        if (mode === "no section") Arrange([{ tracks: [], bars: 1 }]);
        if (mode !== "empty" && mode !== "no section") {
            const track = Track("live").synth("sine").send(Bus("space").reverb(shortRoom), .5);
            if (mode === "never played") {
                Arrange([{ tracks: [track], bars: .1 }]);
            } else {
                play(track);
            }
            session.tick(.05);
            Track.clearRegistry();
        }
        session.tick(5);
        assert.ok(Motif.isPlaying, mode);
        assert.deepEqual(session.finishes, []);
    }
});

test("replacing a track caps its inserts at retirement while a surviving auxiliary may ring beyond it", () => {
    for (const withSend of [false, true]) {
        const session = mockSession();
        const old = part("part").reverb({ ...shortRoom, decay: 2 });
        const room = Bus("room").reverb(shortRoom);
        if (withSend) old.send(room, .4);
        play(old);
        session.tick(.05);
        session.ctx.currentTime = .15;
        part("part", .2);
        const retirement = old._retireAt;
        assert.ok(retirement > .2);
        session.tick(.2);
        finishesAt(session, retirement + (withSend ? roomTime(room) : 0));
    }
});

test("dry handovers drain outgoing voices on the main or either form of split shadow", () => {
    for (const mode of ["main", "registered shadow", "replaced shadow", "pruned shadow"]) {
        const session = mockSession();
        const old = part("part", 60);
        const voiceTrack = mode === "main" ? old : old.splitStereo()._rightTrack;
        voiceTrack.envelope({ attack: 0, decay: 0, sustain: 1, release: .3 });
        play(voiceTrack);
        session.tick(.02);
        session.ctx.currentTime = .04;
        const current = part("part");
        if (mode === "replaced shadow") current.splitStereo();
        if (mode === "pruned shadow") Track.pruneExcept(["part"]);
        session.tick(.12);
        finishesAt(session, .4);
        assert.ok(old._disposed && voiceTrack._disposed, mode);
    }
});

test("a superseded split shadow cannot schedule another onset or hold the new score open", () => {
    const session = mockSession();
    const onsets = [];
    part("part", 60).note([null, 60]).stepLength(.13).splitStereo(right => {
        right.stepLength(.13);
        right._sidechainListeners.push(time => onsets.push(time));
    });
    session.tick(0);
    session.ctx.currentTime = .04;
    part("part");
    session.tick(.04);
    finishesAt(session, .12);
    assert.deepEqual(onsets, []);
});

test("an explicitly empty finite replacement can finish after its inherited submission drains", () => {
    for (const disposeBetweenTicks of [false, true]) {
        const session = mockSession();
        const old = part("part");
        play(old, 0, disposeBetweenTicks ? 60 : .4);
        session.ctx.currentTime = .04;
        const current = part("part").note([]);
        if (disposeBetweenTicks) {
            session.ctx.currentTime = old._retireAt;
            old._dispose();
            assert.equal(current._retiringTracks.size, 0);
            session.tick(1.05);
            assert.deepEqual(session.finishes, [{ looped: false, time: 1.05 }]);
        } else {
            session.tick(.12);
            finishesAt(session, .4);
        }
    }
});

test("handovers use the actual sample, stolen gate and submitted lookahead onset", async () => {
    for (const mode of ["live sample", "retiring sample", "stolen", "future", "past retirement"]) {
        const session = mockSession();
        const old = part("part");
        if (mode.endsWith("sample")) {
            Motif.sampleRegistry.set("short", session.ctx.createBuffer(1, 441, 44100));
            old.sample("short");
            await old._sampleLoading;
        }
        const start = mode === "future" ? .2 : mode === "past retirement" ? 5 : 0;
        play(old, start, mode === "future" ? .05 : 60);
        session.tick(.02);
        session.ctx.currentTime = .04;
        if (mode !== "live sample") part("part");
        if (mode === "stolen") old._stealVoice("oldest", .16);
        const end = mode === "future" ? .25 : mode === "stolen" ? .16 : .12;
        finishesAt(session, end);
    }
});

test("a late cleanup tick cannot turn a stolen dry gate into another master lookahead", () => {
    for (const replace of [false, true]) {
        const session = mockSession();
        Motif._masterLimiterEnabled = true;
        Motif.masterLimiter = {};
        const old = part("part").compress().send(Bus("return").compress(), .5);
        play(old, 0, 60);
        session.tick(.02);
        session.ctx.currentTime = .04;
        if (replace) part("part");
        old._stealVoice("oldest", .08);
        session.tick(.25);
        assert.deepEqual(session.finishes, [{ looped: false, time: .25 }]);
    }
});

test("track compression ends at retirement while public-return and master buffers drain beyond it", () => {
    for (const withReturn of [false, true]) {
        const session = mockSession();
        Motif._masterCompressorEnabled = true;
        Motif._masterLimiterEnabled = true;
        Motif.masterLimiter = {};
        const rate = session.ctx.sampleRate;
        const comp = 128 * Math.ceil(.006 * rate / 128) / rate;
        const limiter = (Math.ceil(rate * .005) + 128) / rate;
        const old = part("part").compress();
        if (withReturn) old.volume(-Infinity).send(Bus("room").compress(), .7).send(Bus().compress(), .4);
        // The source ends half a compressor lookahead before the handover.
        // Only the first half of the track compressor's final buffer can pass.
        play(old, 0, 1.04 - comp / 2);
        session.tick(.02);
        session.ctx.currentTime = .04;
        part("part");
        const retirement = old._retireAt;
        session.tick(retirement - comp / 4);
        session.ctx.currentTime = retirement;
        old._dispose(); // Deliver the audio-clock retirement at its known frame.
        session.tick(retirement + .00001);
        finishesAt(session, retirement + (withReturn ? 2 : 1) * comp + limiter);
    }
});

test("closing a dry compressed send between ticks preserves frames already in the return", () => {
    const session = mockSession();
    const comp = 128 * Math.ceil(.006 * session.ctx.sampleRate / 128) / session.ctx.sampleRate;
    const bus = Bus("send").compress();
    const track = part("part", .1).compress().volume(-Infinity).send(bus, .5);
    play(track);
    session.tick(.09);
    const close = .1 + comp / 2;
    session.ctx.currentTime = close;
    track.send(bus, 0);
    session.tick(close + .00001);
    finishesAt(session, close + comp);
});

test("closing the final wet fader retains the remaining master buffer", () => {
    for (const route of ["main", "send"]) {
        const session = mockSession();
        Motif._masterCompressorEnabled = true;
        const comp = 128 * Math.ceil(.006 * session.ctx.sampleRate / 128) / session.ctx.sampleRate;
        const track = part("part").reverb(shortRoom);
        const bus = Bus("room");
        if (route === "send") track.mute().send(bus, .5);
        play(track);
        session.tick(.14);
        session.ctx.currentTime = .16;
        if (route === "main") track.mute();
        else bus.volume(-Infinity);
        session.tick(.16);
        finishesAt(session, .16 + comp);
    }
});

test("pause preserves the room, explicit stop clears it, and loop notifications stay on the musical boundary", async () => {
    let session = mockSession();
    let track = part("source").reverb(shortRoom);
    play(track);
    session.tick(.13);
    Motif.pause();
    await Motif._suspendPromise;
    assert.equal(session.ctx.state, "suspended");
    assert.deepEqual(session.finishes, []);
    await Motif.start();
    Motif._stopScheduler();
    finishesAt(session, .1 + roomTime(track));

    session = mockSession();
    track = part("source").reverb(shortRoom);
    play(track);
    session.tick(.13);
    Motif.stop();
    await Motif._suspendPromise;
    assert.equal(Motif.isPlaying, false);
    assert.deepEqual(session.finishes, []);
    await Motif.start();
    Motif._stopScheduler();
    session.tick(.13);
    finishesAt(session, .25);

    session = mockSession();
    track = part("loop").reverb(shortRoom);
    Motif._arrangementOptions = { loop: true, loopDelay: 3 };
    play(track);
    session.tick(.12);
    assert.deepEqual(session.finishes, [{ looped: true, time: .12 }]);
    assert.ok(Motif._loopTimeout);
    Motif.stop();
});

test("hard stop keeps the requested room during an impulse crossfade and preserves unrelated routing nodes", () => {
    const session = mockSession();
    const bus = Bus("space").reverb(shortRoom);
    const track = part("part").volume(-6).chorus({ mix: .7 }).reverb(shortRoom).send(bus, .4);
    const send = track._sends.get("space"), fader = track.volumeNode, input = bus.input;
    const originalRoom = track._reverb;
    const roomBuffer = bus._reverb.active.convolver.buffer;
    session.ctx.currentTime = .12;
    track.reverb({ decay: .45 }).reverb({ decay: .65 });
    assert.equal(track._reverb.pending.decay, .65);
    Motif.stop();
    assert.equal(originalRoom.active, null);
    assert.equal(originalRoom.clock, null);
    assert.equal(track._reverb.active.decay, .65);
    assert.equal(track._reverb.pending, null);
    assert.equal(track._chorus.settings.mix, .7);
    assert.equal(bus._reverb.active.convolver.buffer, roomBuffer);
    assert.equal(track._sends.get("space"), send);
    assert.equal(track.volumeNode, fader);
    assert.equal(bus.input, input);
});

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const native = backend ? await import(backend) : null;
const nativeTest = native?.AudioContext && native?.AudioWorkletNode ? test : test.skip;
const offlineTest = native?.OfflineAudioContext ? test : test.skip;

offlineTest("natural completion preserves every rendered frame of a replaced dry release and its compressed returns", async t => {
    const rate = 48000;
    async function render(automatic, compressed) {
        reset();
        const ctx = new native.OfflineAudioContext(2, .5 * rate, rate);
        const times = [.04, .12, .25, .39, .406, .418, .43];
        const pauses = times.map(time => ctx.suspend(time));
        // The native offline renderer advances between known scheduler ticks.
        // Natural stop still disconnects voices, runs retirement and notifies.
        ctx.suspend = () => Promise.resolve();
        Motif.ctx = ctx;
        Motif.masterGain = ctx.createGain();
        Motif._masterLimiterEnabled = false;
        Motif.isPlaying = true;
        const unity = { threshold: 0, ratio: 1 };
        if (compressed) {
            const master = ctx.createDynamicsCompressor();
            master.threshold.value = 0;
            master.ratio.value = 1;
            Motif.masterGain.connect(master).connect(ctx.destination);
            Motif._masterCompressorEnabled = true;
        } else {
            Motif.masterGain.connect(ctx.destination);
        }
        const old = Track("lead").synth("sine").note([60]).stepLength(.1).start(0).stop(.09)
            .envelope({ attack: 0, decay: 0, sustain: 1, release: .3 });
        if (compressed) old.compress(unity).volume(-Infinity).send(Bus("return").compress(unity), 1);
        const finishes = [];
        Motif.onPlaybackFinished = () => finishes.push(ctx.currentTime);
        Motif._tick();
        assert.equal([...old._activeVoices.values()][0].endTime, .4);
        const rendering = ctx.startRendering();
        for (let i = 0; i < times.length; i++) {
            await pauses[i];
            if (i === 0) Track("lead").synth("sine").note([null]).start(0).stop(.06);
            if (i === 0 || automatic) Motif._tick();
            await ctx.resume();
        }
        const audio = await rendering;
        Track.clearRegistry();
        Bus.clearRegistry();
        return { audio, finishes };
    }
    for (const compressed of [false, true]) {
        const reference = await render(false, compressed);
        const result = await render(true, compressed);
        const expected = .4 + (compressed ? 3 * 128 * Math.ceil(.006 * rate / 128) / rate : 0);
        assert.equal(result.finishes.length, 1);
        assert.ok(result.finishes[0] >= expected && result.finishes[0] < expected + .012);
        let error = 0, latePeak = 0;
        for (let ch = 0; ch < 2; ch++) {
            const a = reference.audio.getChannelData(ch), b = result.audio.getChannelData(ch);
            for (let i = 0; i < a.length; i++) {
                error = Math.max(error, Math.abs(a[i] - b[i]));
                if (i >= .13 * rate && i < .30 * rate) latePeak = Math.max(latePeak, Math.abs(b[i]));
            }
        }
        assert.ok(latePeak > .1, "the release remains audible after the replacement's rest");
        assert.equal(error, 0, "matches the continuously rendered reference on both channels");
        t.diagnostic(JSON.stringify({ compressed, finish: result.finishes[0], latePeak, maximumError: error }));
    }
});

async function wavPcm(recording) {
    const bytes = Buffer.from(await recording.blob.arrayBuffer());
    assert.equal(bytes.readUInt16LE(22), 2);
    assert.equal(bytes.readUInt16LE(34), 24);
    const samples = new Float32Array(recording.frames);
    for (let i = 0; i < samples.length; i++) {
        const offset = 44 + i * 6;
        samples[i] = Math.max(Math.abs(bytes.readIntLE(offset, 3)), Math.abs(bytes.readIntLE(offset + 3, 3))) / 8388608;
    }
    return samples;
}

function peak(samples, from = 0, to = samples.length) {
    let value = 0;
    for (let i = from; i < Math.min(to, samples.length); i++) value = Math.max(value, samples[i]);
    return value;
}

function realtimeSession(t) {
    reset();
    const ctx = new native.AudioContext({ sampleRate: 48000, sinkId: { type: "none" } });
    const load = ctx.audioWorklet.addModule.bind(ctx.audioWorklet);
    ctx.audioWorklet.addModule = url => load(String(url).startsWith("file:") ? fileURLToPath(url) : url);
    globalThis.AudioContext = function() { return ctx; };
    globalThis.AudioWorkletNode = native.AudioWorkletNode;
    globalThis.window = globalThis;
    t.after(async () => {
        Motif._stopScheduler();
        Track.clearRegistry();
        Bus.clearRegistry();
        await ctx.close();
    });
    Motif.init();
    const buffer = ctx.createBuffer(1, Math.round(.032 * ctx.sampleRate), ctx.sampleRate);
    const data = Float32Array.from({ length: buffer.length }, (_, i) =>
        .22 * (Math.cos(i * .123) + Math.sin(i * .419)) * (1 - i / buffer.length));
    buffer.copyToChannel(data, 0);
    Motif.sampleRegistry.set("hit", buffer);
    return { ctx, buffer };
}

function scheduledHit() {
    return Track("hit").sample("hit").oneShot().note([60]).stepLength(.1).start(.05).stop(.11);
}

nativeTest("real source-only, zero-mix and zero-send playback finish after the final short sample",
    { timeout: 15000 }, async t => {
        const { ctx, buffer } = realtimeSession(t);
        const results = [];
        for (const [label, configure] of [
            ["dry", () => {}],
            ["zero mix", track => track.chorus({ mix: 0 }).reverb({ ...shortRoom, mix: 0 })],
            ["zero send", track => track.send(Bus("room").reverb(shortRoom), 0)],
        ]) {
            Track.clearRegistry();
            Bus.clearRegistry();
            await ctx.resume();
            const track = scheduledHit();
            configure(track);
            let onset;
            track._sidechainListeners.push(time => { onset = time; });
            const recorder = prepareStereoRecorder(Motif.masterOutput, { maxSeconds: 2 });
            assert.ok(await recorder.ready);
            assert.ok(recorder.start());
            const done = new Promise(resolve => {
                Motif.onPlaybackFinished = () => { recorder.stop(); resolve(ctx.currentTime); };
            });
            await Motif.start();
            const finish = await done;
            const afterSource = finish - onset - buffer.duration;
            await Motif._suspendPromise;
            const recording = await recorder.finished;
            assert.equal(recording.reason, "stopped");
            const pcm = await wavPcm(recording);
            assert.ok(peak(pcm) > .2, label + " recorded the real sample");
            // The real interval follows the host scheduler. Leave more than
            // three intervals of jitter while distinguishing the .48 s room.
            assert.ok(afterSource >= 0 && afterSource < .15, label + " finished " + afterSource + " s after source");
            results.push({ route: label, finishAfterSourceSec: afterSource });
        }
        t.diagnostic(JSON.stringify(results));
    });

// A headless real-time AudioContext exercises normal start(), scheduler
// intervals, stop()/suspend(), the actual callback, and the production WAV
// recorder. A second capture checks what would sound after that callback.
nativeTest("natural playback records the final shared room, then yields only dither after resuming the drained graph",
    { timeout: 15000 }, async t => {
        const { ctx, buffer } = realtimeSession(t);
        const rate = ctx.sampleRate;
        const bus = Bus("space").reverb({ ...shortRoom, decay: .55 });
        const track = scheduledHit()
            .chorus({ mix: .3, lowCut: 1000 }).reverb({ ...shortRoom, decay: .25, mix: .4 })
            .volume(-Infinity).send(bus, .8);
        let onset;
        track._sidechainListeners.push(time => { onset = time; });
        const take = prepareStereoRecorder(Motif.masterOutput, { maxSeconds: 4 });
        const spill = prepareStereoRecorder(Motif.masterOutput, { maxSeconds: .12 });
        assert.deepEqual(await Promise.all([take.ready, spill.ready]), [true, true]);
        await Motif._masterLimiterReady;
        Motif._assertMasterReady();
        const done = new Promise(resolve => {
            Motif.onPlaybackFinished = info => {
                take.stop();
                resolve({ info, end: ctx.currentTime });
            };
        });
        assert.ok(take.start());
        const captureStart = ctx.currentTime;
        await Motif.start();
        const { info, end } = await done;
        await Motif._suspendPromise;
        assert.deepEqual(info, { looped: false });
        assert.equal(ctx.state, "suspended");
        const recording = await take.finished;
        assert.equal(recording.reason, "stopped");
        const dryEnd = onset + buffer.duration;
        assert.ok(end >= dryEnd + chorusTime + roomTime(track) + roomTime(bus) - 128 / rate);
        const samples = await wavPcm(recording);
        const body = Math.max(0, Math.round((dryEnd - captureStart + .15) * rate));
        assert.ok(peak(samples, body, body + .15 * rate) > .0005, "recorded audible wet energy after the dry note");

        assert.ok(spill.start());
        await ctx.resume();
        const after = await spill.finished;
        assert.equal(after.reason, "cap");
        const spillPeak = peak(await wavPcm(after));
        assert.ok(spillPeak <= 2 / 8388608, "resumed post-master residual " + spillPeak);
        t.diagnostic(JSON.stringify({ finishAfterSourceSec: end - dryEnd, recordedFrames: recording.frames,
            lateWetPeak: peak(samples, body, body + .15 * rate), postFinishPeak: spillPeak }));
    });

offlineTest("the minimum wet high-pass cutoff has a bounded residual after the chorus and room deadlines",
    async t => {
        const limits = [];
        for (const rate of [44100, 48000, 96000]) {
            for (const effect of ["chorus", "reverb"]) {
                reset();
                const ctx = new native.OfflineAudioContext(2, rate, rate);
                Motif.ctx = ctx;
                Motif.masterGain = ctx.createGain();
                Motif.masterGain.connect(ctx.destination);
                const options = { mix: 1, lowCut: 20 };
                const part = effect === "chorus" ? Track("probe").chorus({ ...options, depth: .008 })
                    : Track("probe").reverb({ ...options, preDelay: .12, decay: .15 });
                const stage = effect === "chorus" ? part._chorus : part._reverb;
                const input = ctx.createBufferSource();
                const buffer = ctx.createBuffer(1, Math.round(.18 * rate), rate);
                buffer.copyToChannel(new Float32Array(buffer.length).fill(.8), 0);
                input.buffer = buffer;
                input.connect(part.trackInputNode);
                input.start(0);
                const deadline = stage.tailEnd(buffer.duration);
                const result = await ctx.startRendering();
                let spill = 0, full = 0;
                for (let ch = 0; ch < 2; ch++) {
                    const samples = result.getChannelData(ch);
                    for (let i = 0; i < samples.length; i++) {
                        full = Math.max(full, Math.abs(samples[i]));
                        if (i >= Math.ceil(rate * deadline)) spill = Math.max(spill, Math.abs(samples[i]));
                    }
                }
                assert.ok(full > .1, effect + " has an audible reference transient");
                assert.ok(spill < .0000001 * full, "residual below -140 dB relative to the rendered peak");
                limits.push({ rate, effect, peakRatio: spill / full });
            }
        }
        t.diagnostic(JSON.stringify(limits));
    });

offlineTest("native hard stop clears spatial delay, filter and convolution history while pause resumes it",
    { timeout: 15000 }, async t => {
        const results = [];
        for (const effect of ["reverb", "chorus"]) {
            for (const route of ["track", "bus"]) {
                for (const transport of ["pause", "stop"]) {
                    reset();
                    const rate = 48000, ctx = new native.OfflineAudioContext(2, .65 * rate, rate);
                    Motif.ctx = ctx;
                    Motif.masterGain = ctx.createGain();
                    Motif.masterGain.connect(ctx.destination);
                    const track = Track("source").volume(0);
                    const bus = Bus();
                    const owner = route === "bus" ? bus : track;
                    if (route === "bus") track.volume(-Infinity).send(bus, 1);
                    if (effect === "reverb") owner.reverb({ mix: 1, decay: .45, preDelay: .02, lowCut: 20 });
                    else owner.chorus({ mix: 1, depth: 0, lowCut: 20 });
                    const pulse = at => {
                        const source = ctx.createBufferSource();
                        const buffer = ctx.createBuffer(1, 1, rate);
                        buffer.copyToChannel(Float32Array.of(1), 0);
                        source.buffer = buffer;
                        source.connect(track.trackInputNode);
                        source.start(at);
                    };
                    pulse(effect === "reverb" ? .025 : .079);
                    const suspended = ctx.suspend(.09);
                    await delay(25);
                    const done = ctx.startRendering();
                    await suspended;
                    const cut = Math.round(ctx.currentTime * rate);
                    // This clock is already suspended at a known frame. The
                    // real-time transport uses a zero-argument suspend().
                    const scheduledSuspend = ctx.suspend;
                    ctx.suspend = () => Promise.resolve();
                    try { Motif[transport](); } finally { ctx.suspend = scheduledSuspend; }
                    pulse(.35);
                    await delay(25);
                    await ctx.resume();
                    const result = await done;
                    let oldPeak = 0, newPeak = 0;
                    for (let ch = 0; ch < 2; ch++) {
                        const stream = result.getChannelData(ch);
                        for (let i = cut; i < .31 * rate; i++) oldPeak = Math.max(oldPeak, Math.abs(stream[i]));
                        for (let i = .35 * rate; i < stream.length; i++) newPeak = Math.max(newPeak, Math.abs(stream[i]));
                    }
                    if (transport === "stop") assert.equal(oldPeak, 0, route + " " + effect + " reset");
                    else assert.ok(oldPeak > .001, route + " " + effect + " resumes its history");
                    assert.ok(newPeak > .02, "the next event uses the preserved routing and settings");
                    results.push({ route, effect, transport, oldPeak, newPeak });
                }
            }
        }
        t.diagnostic(JSON.stringify(results));
    });

offlineTest("real compressor lookahead can place strong dry or spatial samples beyond an uncorrected tap deadline",
    async t => {
        const results = [];
        for (const rate of [44100, 48000, 96000]) for (const mix of [0, 1]) {
            reset();
            const ctx = new native.OfflineAudioContext(2, .35 * rate, rate);
            Motif.ctx = ctx;
            Motif.masterGain = ctx.createGain();
            const master = ctx.createDynamicsCompressor();
            master.threshold.value = 0;
            master.ratio.value = 1;
            Motif.masterGain.connect(master).connect(ctx.destination);
            const room = Bus("space").compress({ threshold: 0, ratio: 1 }).chorus({ lowCut: 1200, depth: 0, mix });
            const track = Track("source").compress({ threshold: 0, ratio: 1 }).volume(-Infinity).send(room, 1);
            const source = ctx.createBufferSource();
            const buffer = ctx.createBuffer(1, Math.round(.15 * rate), rate);
            buffer.copyToChannel(new Float32Array(buffer.length).fill(.8), 0);
            source.buffer = buffer;
            source.connect(track.trackInputNode);
            source.start(0);
            const audio = await ctx.startRendering();
            const plain = room._chorus.tailEnd(buffer.duration);
            const corrected = plain + 3 * 128 * Math.ceil(.006 * rate / 128) / rate;
            let earlier = 0, later = 0;
            for (let ch = 0; ch < 2; ch++) {
                const stream = audio.getChannelData(ch);
                for (let i = Math.ceil(plain * rate); i < stream.length; i++) {
                    earlier = Math.max(earlier, Math.abs(stream[i]));
                    if (i >= Math.ceil(corrected * rate)) later = Math.max(later, Math.abs(stream[i]));
                }
            }
            assert.ok(earlier > .2, "the delayed transient is audible beyond the uncorrected deadline");
            assert.ok(later < 1e-7, "the complete first pass drained the delayed transient");
            results.push({ rate, mix, uncorrectedSpill: earlier, correctedSpill: later });
        }
        t.diagnostic(JSON.stringify(results));
    });
