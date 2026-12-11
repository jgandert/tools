import assert from "node:assert/strict";
import test from "node:test";
import { Bus, Motif, Track, busRegistry, trackRegistry } from "../motif.js";
import { MockAudioContext } from "./mock_webaudio.js";

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const OfflineContext = globalThis.OfflineAudioContext || (backend && (await import(backend)).OfflineAudioContext);
const audioTest = OfflineContext ? test : test.skip;
const rate = 48000;
const wait = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

function use(ctx) {
    Track.clearRegistry();
    Bus.clearRegistry();
    Motif._stopScheduler();
    Motif.isPlaying = false;
    Motif._masterLimiterEnabled = false;
    Motif.ctx = ctx;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
    return ctx;
}

const offline = seconds => use(new OfflineContext(2, Math.ceil(seconds * rate), rate));

function feed(ctx, track) {
    const source = ctx.createConstantSource();
    source.offset.value = 1;
    source.connect(track.trackInputNode);
    source.start(ctx.currentTime);
}

function close(actual, expected, tolerance, label) {
    assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected}, received ${actual}`);
}

// Fail at the first incorrect sample on either channel, with its audio time.
function compare(buffer, expected, tolerance = 0.00002) {
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const samples = buffer.getChannelData(ch);
        for (let frame = 0; frame < samples.length; frame++) {
            const time = frame / buffer.sampleRate;
            const value = expected(time, ch);
            if (!(Math.abs(samples[frame] - value) <= tolerance)) {
                assert.fail(`channel ${ch}, time ${time}: expected ${value}, received ${samples[frame]}`);
            }
        }
    }
}

// Arm every native suspension before starting the renderer. The brief yields
// allow the native render/audio-control queues to exchange graph edits. Resume
// even after a failed assertion so the backend isn't left waiting on this test.
async function renderEdits(ctx, edits) {
    const marks = edits.map(([time]) => ctx.suspend(time));
    await wait();
    const rendering = ctx.startRendering();
    let failure;
    for (let i = 0; i < edits.length; i++) {
        await marks[i];
        await wait();
        try {
            if (!failure) await edits[i][1](ctx.currentTime);
        } catch (error) {
            failure = error;
        }
        await wait();
        await ctx.resume();
    }
    const result = await rendering;
    await wait();
    if (failure) throw failure;
    return result;
}

test("pruning releases every retiring owner, shadow, send and deadline exactly once", () => {
    const ctx = use(new MockAudioContext());
    const clocks = [];
    ctx.createConstantSource = () => {
        const clock = { onended: null, start() {}, stop(time) { this.stopTime = time; }, disconnect() {} };
        clocks.push(clock);
        return clock;
    };
    const a = Track("echo").delay().splitStereo(right => right.delay());
    const leftBus = a._delayBus, rightBus = a._rightTrack._delayBus;
    ctx.currentTime = .2;
    const b = Track("echo").delay().splitStereo(right => right.delay());
    ctx.currentTime = .45;
    const c = Track("echo").delay();
    const owners = [a, a._rightTrack, b, b._rightTrack, c];
    assert.equal(leftBus._delayOwners.size, 3);
    assert.equal(rightBus._delayOwners.size, 2);
    assert.deepEqual(clocks.map(clock => clock.stopTime), [1.2, 1.45]);
    const alreadyQueued = clocks.map(clock => clock.onended);
    Track.pruneExcept([c.id]);
    Bus.pruneExcept([]);
    assert.equal(trackRegistry.has("echo_right"), false, "the retired shadow leaves the scheduler");
    assert.equal(rightBus._delayOwners.size, 2, "its old audio can complete the fade");
    Track.pruneExcept([]);
    Track.clearRegistry();
    Bus.pruneExcept([]);
    assert.equal(trackRegistry.size, 0);
    assert.equal(busRegistry.size, 0);
    for (const owner of owners) {
        assert.equal(owner._sends.size, 0);
        assert.equal(owner._sendRoutes.size, 0);
        assert.equal(owner._delayBus, null);
        assert.equal(owner._retireAt, null);
        assert.equal(owner._chainConnections.length, 0);
    }
    for (const bus of [leftBus, rightBus]) {
        assert.equal(bus._delayOwners.size, 0);
        assert.equal(bus._senders.size, 0);
        assert.equal(bus._chainConnections.length, 0);
    }
    assert.ok(clocks.every(clock => clock.onended === null));
    const fresh = Track("echo").delay();
    alreadyQueued.forEach(callback => callback());
    assert.equal(busRegistry.get("echo__delay"), fresh._delayBus);
    assert.equal(fresh._delayBus._delayOwners.size, 1);
    Track.clearRegistry();
});

audioTest("stop and restart clear both active and queued ducking; pause and resume retain both", async () => {
    for (const action of ["stop", "pause"]) {
        for (const fallback of [false, true]) {
            const ctx = offline(.32);
            const key = Track("key").synth("sine").volume(-Infinity);
            const receiver = Track("bass").sidechain(key, { attack: .025, release: .03, depthDb: 24 });
            if (fallback) receiver.duckGainNode.gain.cancelAndHoldAtTime = undefined;
            feed(ctx, receiver);
            const hit = time => key._playEvent({ value: 60 }, time, .004);
            hit(.09);
            hit(.225);
            const result = await renderEdits(ctx, [[.10, async () => {
                // The offline renderer is already suspended at this sample. Its
                // native no-argument resume is issued by renderEdits after the
                // production transport and the new voice have been installed.
                const suspend = ctx.suspend, resume = ctx.resume;
                ctx.suspend = ctx.resume = async () => {};
                try {
                    Motif[action]();
                    await Motif.start();
                    assert.equal(Motif.isPlaying, true);
                    if (action === "stop") hit(.145);
                } finally {
                    Motif._stopScheduler();
                    ctx.suspend = suspend;
                    ctx.resume = resume;
                }
            }]]);
            for (let ch = 0; ch < 2; ch++) {
                const at = time => result.getChannelData(ch)[Math.round(time * rate)];
                close(at(.098), 10 ** (-24 * .008 / .025 / 20), .00003, "the initial attack sounded");
                const bottom = 10 ** (-24 / 20);
                close(at(.115), action === "stop" ? 1 : bottom, .00003, "active envelope at its original bottom");
                close(at(.170), action === "stop" ? bottom : 1, .00003, "the restart retains its source subscription");
                close(at(.250), action === "stop" ? 1 : bottom, .00003, "old lookahead at its original bottom");
            }
        }
    }
});

audioTest("a private delay survives its first retirement until the last audible owner leaves", async () => {
    const ctx = offline(1.82);
    const original = Track("line").volume(-Infinity).delay({ time: .05, feedback: 0, wet: 1 });
    const bus = original._delayBus;
    feed(ctx, original);
    let middle, firstEdit, secondEdit;
    const result = await renderEdits(ctx, [
        [.1, now => {
            firstEdit = now;
            middle = Track("line").volume(-Infinity).delay({ wet: 1 });
            assert.equal(middle._delayBus, bus);
            feed(ctx, middle);
        }],
        [.6, now => {
            secondEdit = now;
            Track("line").volume(-Infinity);
            Track.pruneExcept(["line"]);
            Bus.pruneExcept([]);
            assert.equal(bus._delayOwners.size, 2);
        }],
        [1.17, () => {
            assert.equal(original._delayBus, null);
            assert.equal(middle._delayBus, bus);
            assert.equal(bus._delayOwners.size, 1);
            assert.equal(busRegistry.get(bus.id), bus);
        }],
        [1.72, () => {
            assert.equal(middle._delayBus, null);
            assert.equal(busRegistry.has(bus.id), false);
            assert.equal(bus._delayOwners.size, 0);
            assert.equal(bus._senders.size, 0);
        }],
    ]);
    const heldMiddle = secondEdit - firstEdit;
    for (const time of [.4, .9, 1.099, 1.105, 1.18, 1.36, 1.54]) {
        const input = time - .05;
        const expected = input < secondEdit ? 1 : Math.max(0, 1 - (input - firstEdit)) + heldMiddle * (1 - (input - secondEdit));
        close(result.getChannelData(0)[Math.round(time * rate)], expected, .00005, `delayed handover at ${time}`);
    }
    close(result.getChannelData(0)[1.74 * rate], 0, .00001, "abandoned return is silent");
});

audioTest("holding the context suspended beyond a handover preserves every frame and still retires the old send", async () => {
    const ctx = offline(1.35);
    const bus = Bus("fx");
    const old = Track("live").volume(-Infinity).send(bus, 1);
    feed(ctx, old);
    const result = await renderEdits(ctx, [[.1, async now => {
        const live = Track("live").volume(-Infinity).send(bus, 1);
        feed(ctx, live);
        await wait(1100);
        assert.equal(ctx.currentTime, now);
        assert.equal(old._sends.size, 1);
        assert.equal(live._retiringTracks.has(old), true);
    }]]);
    compare(result, () => 1);
    assert.equal(old._sends.size, 0);
    assert.equal(bus._senders.size, 1);
});

audioTest("four overlapping live edits preserve aggregate sends and apply a send-amount edit independently", async () => {
    const ctx = offline(2.15), bus = Bus("return");
    const generations = [];
    let level = 1, amountEdit;
    const replace = () => {
        const track = Track("shared").volume(-Infinity).mute(true).send(bus, level);
        feed(ctx, track);
        generations.push(track);
    };
    replace();
    const result = await renderEdits(ctx, [
        [.1, replace], [.32, replace], [.6, replace],
        [.71, now => {
            amountEdit = now;
            level = .37;
            for (const track of generations) track.send(bus, level);
        }],
        [.82, replace],
    ]);
    compare(result, time => time < amountEdit ? 1 : level);
    assert.ok(generations.slice(0, -1).every(track => track._sends.size === 0));
    assert.equal(bus._senders.size, 1);
});

audioTest("overlapping replacements of equal dry feeds preserve every sample", async () => {
    const ctx = offline(2);
    const replace = () => feed(ctx, Track("dry").gain(.8).volume(20 * Math.log10(.5)));
    replace();
    const result = await renderEdits(ctx, [[.1, replace], [.4, replace], [.6, replace], [.77, replace]]);
    compare(result, () => .4);
});

audioTest("split handovers obey independent mute and volume edits while the send and modulation tap stay pre-fader", async () => {
    const ctx = offline(1.45), bus = Bus("send");
    const carrier = Track("control-probe").volume(-Infinity);
    feed(ctx, carrier);
    function replace() {
        const left = Track("pair").gain(.8).volume(20 * Math.log10(.5)).splitStereo(right => {
            right.gain(.65).volume(0).send(bus, .1);
        });
        feed(ctx, left);
        feed(ctx, left._rightTrack);
        return left;
    }
    replace();
    let active, edit, quieter, mute1, unmute1, mute2, unmute2;
    const result = await renderEdits(ctx, [
        [.1, now => {
            edit = now;
            active = replace();
            carrier.modulate("volume", active._rightTrack, { depth: .1 });
        }],
        [.32, now => { mute1 = now; active._rightTrack.mute(true); }],
        [.46, now => { quieter = now; active.volume(20 * Math.log10(.25)); }],
        [.55, now => { unmute1 = now; active._rightTrack.unmute(); }],
        [.73, now => { mute2 = now; active._rightTrack.mute(true); }],
        [1.25, now => { unmute2 = now; active._rightTrack.unmute(); }],
    ]);
    compare(result, (time, ch) => {
        const weight = Math.max(0, Math.min(1, time - edit));
        const aux = .065;
        const mod = time >= edit ? .065 : 0;
        if (ch === 0) {
            const currentVolume = time < quieter ? .5 : .25;
            return .8 * ((1 - weight) * .5 + weight * currentVolume) + aux + mod;
        }
        const muted = (time >= mute1 && time < unmute1) || (time >= mute2 && time < unmute2);
        return .65 * (muted ? 1 - weight : 1) + aux + mod;
    });
});

audioTest("a hard stop midway through a handover releases old returns and restores the retained send level", async () => {
    const ctx = offline(.6), bus = Bus("mix");
    const old = Track("live").volume(-Infinity).send(bus, 1).delay({ wet: 0 });
    const privateId = old._delayBus.id;
    feed(ctx, old);
    let active, edit, stop;
    const result = await renderEdits(ctx, [
        [.1, now => {
            edit = now;
            active = Track("live").volume(-Infinity).send(bus, .6);
            feed(ctx, active);
        }],
        [.35, now => {
            stop = now;
            const suspend = ctx.suspend;
            ctx.suspend = async () => {};
            try { Motif.stop(); } finally { ctx.suspend = suspend; }
            assert.equal(busRegistry.has(privateId), false);
            assert.equal(old._sends.size, 0);
            assert.equal(active._retiringTracks, null);
            assert.equal(bus._senders.size, 1);
        }],
    ]);
    compare(result, time => time < edit ? 1 : time < stop ? 1 - .4 * (time - edit) : .6);
});

audioTest("public bus recreation reconnects just the selected send and same-input edits reuse its gain", async () => {
    const ctx = offline(.13);
    const aux = Bus("aux"), neighbor = Bus("neighbor");
    const t = Track("source").volume(-Infinity).send(aux, .4).send(neighbor, .2);
    const neighborNode = t._sends.get(neighbor.id);
    feed(ctx, t);
    let removed, rebound;
    const result = await renderEdits(ctx, [
        [.035, now => { removed = now; Bus.pruneExcept([neighbor.id]); }],
        [.075, now => {
            rebound = now;
            const fresh = Bus(aux.id);
            assert.notEqual(fresh, aux);
            t.send(fresh, .65);
            const node = t._sends.get(fresh.id);
            t.send(fresh.id, .7);
            assert.equal(t._sends.get(fresh.id), node);
            assert.equal(t._sends.get(neighbor.id), neighborNode);
            assert.equal(aux._senders.size, 0);
        }],
    ]);
    compare(result, time => time < removed ? .6 : time < rebound ? .2 : .9);
});

audioTest("a send detects an input swap on a caller-supplied bus object", async () => {
    const ctx = offline(.09);
    const first = ctx.createGain(), second = ctx.createGain();
    first.gain.value = .25;
    first.connect(ctx.destination);
    second.connect(ctx.destination);
    const facade = { id: "facade", input: first };
    const t = Track("sender").volume(-Infinity).send(facade, .4);
    feed(ctx, t);
    let swap;
    const result = await renderEdits(ctx, [[.04, now => {
        swap = now;
        const oldNode = t._sends.get(facade.id);
        const foreign = new OfflineContext(1, 128, rate);
        assert.throws(() => t.send({ id: facade.id, input: foreign.createGain() }, .9));
        assert.throws(() => t.send(facade, NaN), TypeError);
        assert.equal(t._sends.get(facade.id), oldNode);
        assert.equal(t._sendRoutes.get(facade.id).amount, .4);
        facade.input = second;
        t.send(facade, .7);
    }]]);
    compare(result, time => time < swap ? .1 : .7);
});

audioTest("private delay wet and time edits preserve zero, nondefault and initial default feedback", async () => {
    for (const feedback of [0, .62, undefined]) {
        const ctx = offline(.14);
        const t = Track("echo").volume(-Infinity).delay({ time: .025, wet: .55, feedback });
        t.delay({ wet: .4 }).delay({ time: .04 }).delay();
        const src = ctx.createBufferSource();
        const impulse = ctx.createBuffer(1, 1, rate);
        impulse.getChannelData(0)[0] = 1;
        src.buffer = impulse;
        src.connect(t.trackInputNode);
        src.start();
        const result = await ctx.startRendering();
        for (let ch = 0; ch < 2; ch++) {
            const samples = result.getChannelData(ch);
            close(samples[0], 0, .000001, "closed dry path");
            for (let echo = 1; echo <= 3; echo++) {
                close(samples[Math.round(.04 * rate * echo)], .4 * (feedback ?? .3) ** (echo - 1), .0003, `echo ${echo}`);
            }
        }
    }
});

audioTest("a zero-release attack keeps its full left-hand ramp at a retrigger on its exact endpoint", async () => {
    for (const fallback of [false, true]) {
        for (const reversed of [false, true]) {
            const ctx = offline(.25);
            const a = Track("a"), b = Track("b");
            const t = Track("r").sidechain(a, { attack: .05, release: 0, depthDb: 12 })
                .sidechain(b, { attack: .02, release: .1, depthDb: 6 });
            if (fallback) t.duckGainNode.gain.cancelAndHoldAtTime = undefined;
            const hits = [[a, .05], [b, .1]];
            if (reversed) hits.reverse();
            for (const [source, time] of hits) source._sidechainListeners[0](time);
            feed(ctx, t);
            const result = await ctx.startRendering();
            compare(result, time => {
                let reduction = 0;
                if (time >= .05 && time < .1) reduction = 12 * (time - .05) / .05;
                else if (time >= .1 && time < .12) reduction = 6 * (time - .1) / .02;
                else if (time >= .12 && time < .22) reduction = 6 * (1 - (time - .12) / .1);
                return 10 ** (-reduction / 20);
            });
        }
    }
});
