import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import vm from "node:vm";
import { Motif, Parallel, Tie, Track, trackRegistry } from "../motif.js";
import { ensureSynthWorklet } from "../src/TrackVoiceManager.js";
import { MockAudioContext, MockAudioNode, MockAudioParam } from "./mock_webaudio.js";

const backend = process.env.MOTIF_OFFLINE_AUDIO_MODULE;
const audio = backend ? await import(backend) : globalThis;
const audioTest = audio.OfflineAudioContext ? test : test.skip;
const rate = 48000;

function useContext(ctx) {
    Track.clearRegistry();
    Motif.ctx = ctx;
    Motif.tempo = 120;
    Motif._tempoMap = null;
    Motif.masterGain = ctx.createGain();
    Motif.masterGain.connect(ctx.destination);
}

function near(actual, expected, tolerance = 0.00001) {
    assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected} ± ${tolerance}, received ${actual}`);
}

// Load the exact worklet module the engine sends to AudioWorklet.addModule.
// The graph mock only transports messages. The processor executes real samples.
async function withKernel(check) {
    const ctx = new MockAudioContext();
    ctx.sampleRate = rate;
    useContext(ctx);
    let Processor;
    const scope = vm.createContext({
        currentTime: 0,
        sampleRate: rate,
        registerProcessor(_name, Class) { Processor = Class; },
        AudioWorkletProcessor: class {
            constructor() { this.port = { postMessage() {} }; }
        },
    });
    ctx.audioWorklet.addModule = async url => vm.runInContext(await (await fetch(url)).text(), scope);
    await ensureSynthWorklet(ctx);
    const original = globalThis.AudioWorkletNode;
    const nodes = [];
    globalThis.AudioWorkletNode = class extends MockAudioNode {
        constructor(_context, _name, options) {
            super();
            this.processor = new Processor();
            this.channels = options.outputChannelCount[0];
            this.parameters = new Map([["frequency", new MockAudioParam(440)]]);
            this.port = { postMessage: message => {
                if (message.type === "START") this.onset = message.startTime;
                this.processor.port.onmessage({ data: message });
            } };
            nodes.push(this);
        }

        render(frames, input = [], offset = 0) {
            const nearest = Math.round(this.onset * rate);
            const first = nearest / rate < this.onset ? nearest + 1 : nearest;
            scope.currentFrame = first + offset;
            scope.currentTime = scope.currentFrame / rate;
            const output = Array.from({ length: this.channels }, () => new Float32Array(frames));
            const frequency = Float32Array.of(this.parameters.get("frequency").value);
            this.processor.process([input], [output], { frequency });
            return output;
        }
    };
    try {
        await check(nodes, scope);
    } finally {
        globalThis.AudioWorkletNode = original;
        Track.clearRegistry();
    }
}

test("velocity follows unswung top-level steps through rests, subdivisions, chords and cycle boundaries", async () => {
    await withKernel(nodes => {
        Motif.synthRegistry.set("velocity-probe", c => c.velocity);
        const pattern = [.25, .4, .7];
        const track = Track("intensity").synth("velocity-probe")
            .freq([Parallel(220, 330), null, [440, 550], 660]).stepLength(.1).swing(.5)
            .every(1, events => events.map(e => e.value === 550 ? { ...e, velocity: .9 } : e));
        assert.equal(track.velocity(pattern), track);
        pattern.fill(0);
        for (const invalid of [-.01, 1.01, "1", false, undefined, [], [.6, NaN], [Infinity], [null], Array(2)]) {
            assert.throws(() => track.velocity(invalid), /velocity/i);
        }
        track._schedule(.401);
        const levels = nodes.map(node => node.render(1)[0][0]);
        assert.equal(levels.length, 7);
        [.25, .25, .7, .9, .25, .4, .4].forEach((value, i) => near(levels[i], value));

        track.velocity(.2)._schedule(.605);
        near(nodes.at(-1).render(1)[0][0], .2);
        assert.equal(track.velocity(null), track);
        track._schedule(.75);
        near(nodes.at(-1).render(1)[0][0], 1);
        Motif.synthRegistry.delete("velocity-probe");
    });
});

test("a silent onset consumes no polyphony or sidechain trigger, and a silent Tie step continues its note", async () => {
    await withKernel(nodes => {
        Motif.synthRegistry.set("held-probe", c => c.velocity);
        const track = Track("held").synth("held-probe")
            .freq([Parallel(220, 330), Tie, 440, null]).stepLength(.05)
            .velocity([.6, 0, 0, 0]).voices(1, "quietest")
            .every(1, events => events.map(e => e.value === 220 ? { ...e, velocity: 0 } : e));
        const triggers = [];
        track._sidechainListeners.push(time => triggers.push(time));
        track._schedule(.19);
        assert.deepEqual(triggers, [0]);
        assert.equal(nodes.length, 1);
        assert.equal(nodes[0].parameters.get("frequency").value, 330);
        near(nodes[0].render(1, [], Math.round(.08 * rate))[0][0], .6);
        near(nodes[0].render(1, [], Math.round(.12 * rate))[0][0], 0);
        Motif.synthRegistry.delete("held-probe");
    });
});

test("registered stereo and DSP callbacks receive independent empty channel state with shared time and phase", async () => {
    await withKernel((nodes, scope) => {
        const stereo = c => {
            if (c.state.frame === undefined) {
                if (Object.keys(c.state).length) throw new Error("state was prefilled");
                c.state.frame = 0;
            }
            const frame = c.state.frame++;
            if (Math.abs(c.t * c.sampleRate - frame) > 1e-8 ||
                Math.abs(c.p - (frame * c.freq / c.sampleRate) % 1) > 1e-8) throw new Error("channel clock drift");
            return (c.channel ? -1 : 1) * (c.velocity + frame / 1000);
        };
        stereo.stereo = true;
        Motif.synthRegistry.set("stereo-probe", stereo);
        const track = Track("probe").synth("stereo-probe").freq([375]).velocity(.3)
            .dsp(c => {
                if (c.state.n === undefined) {
                    if (Object.keys(c.state).length) throw new Error("transform state was prefilled");
                    c.state.n = 0;
                }
                return c.i * (1 + c.velocity) + ++c.state.n / 10000;
            });
        track._schedule(.01);
        assert.equal(nodes.length, 2);
        for (const offset of [0, 128, 256]) {
            const source = nodes[0].render(128, [], offset);
            const transformed = nodes[1].render(128, source, offset);
            for (let i = 0; i < 128; i++) {
                const frame = offset + i;
                near(source[0][i], .3 + frame / 1000);
                near(source[1][i], -(.3 + frame / 1000));
                near(transformed[0][i], source[0][i] * 1.3 + (frame + 1) / 10000);
                near(transformed[1][i], source[1][i] * 1.3 + (frame + 1) / 10000);
            }
        }
        Motif.synthRegistry.set("mono-probe", c => {
            globalThis.calls = (globalThis.calls || 0) + 1;
            if (c.velocity !== 1 || c.channel !== 0) throw new Error("mono context changed");
            return globalThis.calls / 1000;
        });
        Track("mono").synth("mono-probe").freq([440])._schedule(.01);
        const [left, right] = nodes.at(-1).render(128);
        assert.equal(scope.calls, 128);
        assert.deepEqual(left, right);
        Motif.synthRegistry.delete("stereo-probe");
        Motif.synthRegistry.delete("mono-probe");
    });
});

test("a callback compilation failure reaches the host and retires the worklet voice", async () => {
    await withKernel(nodes => {
        Track("registration").dsp(c => c.p).freq([440])._schedule(0.01);
        const processor = nodes[0].processor;
        const messages = [];
        processor.port.postMessage = message => messages.push(message);
        const callback = { invalid(c) { return c.p; } }.invalid;
        processor.port.onmessage({ data: { type: "REGISTER_SYNTH", code: callback.toString() } });
        assert.deepEqual(messages.map(message => message.type), ["SYNTH_ERROR", "VOICE_ENDED"]);
        assert.match(messages[0].message, /Cannot compile callback/);
        processor.port.onmessage({ data: { type: "START", startTime: 0 } });
        assert.equal(processor.process([], [], {}), false);
    });
});

test("worklet voices retire at the musical cutoff; an attacking voice yields to an older sustain", async () => {
    await withKernel(nodes => {
        Motif.synthRegistry.set("steal-probe", c => c.freq);
        const track = Track("choice").synth("steal-probe").freq([220, 330, 440]).stepLength(.1)
            .every(1, events => events.map((e, i) => ({ ...e, startTime: [.1, .4, .45][i], duration: .65 })))
            .envelope({ attack: .08, decay: .01, sustain: .7, release: .15 })
            .velocity([.65, 1, .7]).voices(2, "quietest");
        track._schedule(.2);
        assert.equal(nodes.length, 3);
        const at = (node, t) => node.render(1, [], Math.round((t - node.onset) * rate))[0][0];
        assert.equal(at(nodes[1], .13), 330);
        assert.equal(at(nodes[1], .145), 0);
        assert.equal(at(nodes[0], .145), 220);
        assert.equal(at(nodes[2], .145), 440);
        Motif.synthRegistry.delete("steal-probe");
    });
});

async function render(seconds, build, sampleRate = rate) {
    const ctx = new audio.OfflineAudioContext(2, Math.ceil(seconds * sampleRate), sampleRate);
    useContext(ctx);
    const original = globalThis.AudioWorkletNode;
    const VoiceNode = audio.AudioWorkletNode || original;
    const ports = [];
    globalThis.AudioWorkletNode = class extends VoiceNode {
        constructor(context, name, options) {
            super(context, name, options);
            if (name === "motif-synth-voice") ports.push(this.port);
        }
    };
    try {
        await ensureSynthWorklet(ctx);
        await build(ctx);
        const tracks = [...trackRegistry.values()];
        await Promise.all(tracks.flatMap(track => [track._sampleLoading, track._samplerLoading, track._dspReady]));
        for (const track of tracks) track._schedule(seconds);
        // Construction can finish before REGISTER_SYNTH, START and STOP_AT arrive.
        // Each reply follows those messages on the same voice's FIFO port.
        await Promise.all(ports.map(async port => {
            const reply = once(port, "message", { signal: AbortSignal.timeout(5000) });
            port.postMessage({ type: "SYNC" });
            const [message] = await reply;
            const data = message.data ?? message;
            assert.equal(data.type, "SYNCED", data.message);
        }));
        return await ctx.startRendering();
    } finally {
        globalThis.AudioWorkletNode = original;
    }
}

function buffer(ctx, left, right, duration = .3) {
    const result = ctx.createBuffer(2, Math.round(duration * ctx.sampleRate), ctx.sampleRate);
    result.getChannelData(0).fill(left);
    result.getChannelData(1).fill(right);
    return result;
}

function sample(rendered, time, channel = 0) {
    return rendered.getChannelData(channel)[Math.round(time * rendered.sampleRate)];
}

audioTest("a stereo sample's full-scale attack survives; velocity, ADSR and track gain each act once", async () => {
    const rendered = await render(.25, ctx => {
        Motif.sampleRegistry.set("sample-level", buffer(ctx, .5, -.25, .025));
        Track("levels").sample("sample-level").note([60, 60, 60, 60, null]).stepLength(.05)
            .gain(.4).velocity([1, .5, 0, .25])
            .envelope({ attack: 0, decay: 0, sustain: 1, release: 0 });
    });
    for (const [step, intensity] of [1, .5, 0, .25].entries()) {
        near(sample(rendered, step * .05), .5 * .4 * intensity);
        near(sample(rendered, step * .05 + .01, 1), -.25 * .4 * intensity);
        near(sample(rendered, step * .05 + .035), 0);
    }
});

audioTest("default synth attack smooths a nonzero first sample; an explicit instantaneous attack remains available", async () => {
    Motif.synthRegistry.set("constant-strike", () => .8);
    try {
        for (const [sampleRate, explicit] of [[44100, false], [48000, false], [96000, false], [48000, true]]) {
            const rendered = await render(.09, () => {
                const track = Track("strike").synth("constant-strike").freq([null, 440, null]).stepLength(.03);
                if (explicit) track.envelope({ attack: 0, decay: 0, sustain: 1, release: 0 });
            }, sampleRate);
            near(sample(rendered, .0299), 0);
            near(sample(rendered, .033), .8);
            const samples = rendered.getChannelData(0);
            const start = Math.round(.03 * sampleRate);
            let largestStep = 0;
            for (let frame = start - 1; frame < start + .003 * sampleRate; frame++) {
                largestStep = Math.max(largestStep, Math.abs(samples[frame] - samples[frame - 1]));
            }
            assert.ok(explicit ? largestStep > .79 : largestStep < .02, `attack discontinuity ${largestStep}`);
        }
    } finally {
        Motif.synthRegistry.delete("constant-strike");
    }
});

audioTest("a stereo generator and channel-dependent transform keep their physical channels and velocities after splitting", async () => {
    const stereo = c => c.channel ? -.5 : .25;
    stereo.stereo = true;
    Motif.synthRegistry.set("stereo-strike", stereo);
    try {
        for (const split of [false, true]) {
            for (const transformed of [false, true]) {
                const rendered = await render(.09, () => {
                    const track = Track("stereo").synth("stereo-strike").freq([null, 440]).stepLength(.05).velocity(.4);
                    if (transformed) track.dsp(c => (c.channel === 1 ? -c.i : c.i) * (1 + c.velocity));
                    if (split) track.splitStereo(right => right.stepLength(.05).velocity(.2));
                });
                const rightVelocity = split ? .2 : .4;
                near(sample(rendered, .07), .25 * .4 * (transformed ? 1.4 : 1));
                near(sample(rendered, .07, 1), -.5 * rightVelocity * (transformed ? -(1 + rightVelocity) : 1));
            }
        }
    } finally {
        Motif.synthRegistry.delete("stereo-strike");
    }
});

audioTest("a transform receives the assigned speaker and buffer channel for a split stereo sample", async () => {
    try {
        const rendered = await render(.09, ctx => {
            Motif.sampleRegistry.set("physical-sample", buffer(ctx, .25, -.5, .04));
            Track("sample-speakers").sample("physical-sample").note([null, 60]).stepLength(.05).velocity(.4)
                .dsp(c => c.channel === 1 ? -2 * c.i : c.i)
                .splitStereo(right => right.stepLength(.05).velocity(.2));
        });
        near(sample(rendered, .07), .1);
        near(sample(rendered, .07, 1), .2);
    } finally {
        Motif.sampleRegistry.delete("physical-sample");
    }
});

audioTest("overlapping stereo notes start their own channel state, time and phase on staggered frames", async () => {
    const clock = c => {
        const frame = c.state.frame ?? 0;
        c.state.frame = frame + 1;
        return (c.channel ? -.5 : 1) * (.125 + c.t + .25 * c.p + frame / 100000);
    };
    clock.stereo = true;
    Motif.synthRegistry.set("voice-clock", clock);
    try {
        const rendered = await render(.07, () => {
            Track("clock").synth("voice-clock").freq([null, 375, 750, null, null, null]).stepLength(1 / 64)
                .every(1, events => events.map(e => ({ ...e, duration: 1 / 3 })))
                .envelope({ attack: 0, decay: 0, sustain: 1, release: 0 });
        });
        const left = rendered.getChannelData(0), right = rendered.getChannelData(1);
        for (let frame = 0; frame < rendered.length; frame++) {
            let expected = 0;
            for (const [start, hz] of [[750, 375], [1500, 750]]) {
                const age = frame - start;
                if (age >= 0 && age < 1500) {
                    expected += .125 + age / rate + .25 * (age * hz / rate % 1) + age / 100000;
                }
            }
            near(left[frame], expected);
            near(right[frame], -.5 * expected);
        }
    } finally {
        Motif.synthRegistry.delete("voice-clock");
    }
});

audioTest("a one-frame gate preserves the attack at exact sample positions inside a render quantum", async () => {
    const starts = [133, 143, 154, 167, 182, 193, 218, 243];
    const rendered = await render(.01, () => {
        // Eight 1/8-second steps make the event fractions equal absolute seconds.
        Track("single-frames").freq(starts.map(() => 440)).stepLength(1 / 8)
            .every(1, events => events.map((e, i) => ({ ...e, startTime: starts[i] / rate, duration: 1 / rate })))
            .envelope({ attack: 0, decay: 0, sustain: 1, release: 0 }).dsp(c => c.t === 0 ? .625 : 0);
    });
    const expected = new Float32Array(rendered.length);
    for (const frame of starts) expected[frame] = .625;
    assert.deepEqual(rendered.getChannelData(0), expected);
    assert.deepEqual(rendered.getChannelData(1), expected);
});

function channelZones(ctx) {
    Motif.sampleRegistry.set("older-left", buffer(ctx, 1, 0, .5));
    Motif.sampleRegistry.set("younger-right", buffer(ctx, 0, 1, .5));
    Motif.sampleRegistry.set("replacement", buffer(ctx, 0, 0, .5));
    return Track("poly").sampler({ urls: { C4: "older-left", D4: "younger-right", E4: "replacement" } })
        .voices(2, "quietest");
}

for (const stage of ["attack", "decay", "release"]) {
    audioTest(`quietest stealing compares the ${stage} levels at the incoming onset and fades to the cutoff`, async () => {
        const onset = stage === "attack" ? .144 : .20;
        const rendered = await render(.25, ctx => {
            const starts = [.032, .132, onset];
            const gates = [.25, stage === "release" ? .027 : .15, .02];
            const track = channelZones(ctx).note([60, 62, 64]).stepLength(.1).velocity([.6, .9, .8])
                .envelope({ attack: stage === "attack" ? .08 : 0, decay: stage === "decay" ? .1 : .01,
                    sustain: stage === "decay" ? .05 : .8, release: .12 });
            track.every(1, events => events.map((e, i) => ({ ...e, startTime: starts[i] / .3, duration: gates[i] / .3 })));
        });
        // The younger note is quieter during its attack/release. During decay
        // the older note has reached sustain while the younger decay continues.
        const stolenChannel = stage === "decay" ? 0 : 1;
        const loudChannel = 1 - stolenChannel;
        assert.ok(sample(rendered, onset - .004, stolenChannel) > .005);
        assert.ok(sample(rendered, onset + .005, loudChannel) > .025);
        near(sample(rendered, onset + .001, stolenChannel), 0);
        const data = rendered.getChannelData(stolenChannel);
        const cutoff = Math.round(onset * rate);
        assert.ok(Math.abs(data[cutoff - 1] - data[cutoff]) < .002, "no abrupt cut at replacement onset");
        assert.ok(sample(rendered, onset - .0025, stolenChannel) > 2 * sample(rendered, onset - .0005, stolenChannel));
    });
}

audioTest("a quiet new note yields to an older tie extending through a zero-velocity step", async () => {
    const rendered = await render(.26, ctx => {
        channelZones(ctx).note([60, Parallel(Tie, [62, 64]), null]).stepLength(.12)
            .velocity([.7, 0, 1]).envelope({ attack: 0, decay: 0, sustain: 1, release: .1 })
            .every(1, events => events.map(e => e.value === 62 || e.value === 64 ? { ...e, velocity: .3 } : e));
    });
    near(sample(rendered, .16), .7);
    near(sample(rendered, .16, 1), .3);
    near(sample(rendered, .20), .7);
    near(sample(rendered, .20, 1), 0);
});

audioTest("a finished native sample frees its slot while a DSP transform producing through the gate stays eligible", async () => {
    for (const transformed of [false, true]) {
        const rendered = await render(.19, ctx => {
            Motif.sampleRegistry.set("long-left", buffer(ctx, 1, 0));
            Motif.sampleRegistry.set("short-right", buffer(ctx, 0, 1, .025));
            Motif.sampleRegistry.set("empty-zone", buffer(ctx, 0, 0));
            const track = Track("samples").sampler({ urls: { C4: "long-left", D4: "short-right", E4: "empty-zone" } })
                .note([60, 62, 64]).stepLength(.1).voices(2, "quietest")
                .envelope({ attack: 0, decay: 0, sustain: 1, release: .025 })
                .every(1, events => events.map((e, i) => ({
                    ...e, startTime: [.02, .07, .14][i] / .3, duration: .8, velocity: [.2, .7, 1][i],
                })));
            if (transformed) track.dsp(c => c.i + (c.channel === 1 ? .1 : 0));
        });
        near(sample(rendered, .15), transformed ? 0 : .2);
        near(sample(rendered, .15, 1), transformed ? .17 : 0);
    }
});

audioTest("a stopped slice frees its DSP voice and an intact Tie can extend the generating transform", async () => {
    try {
        for (const tied of [false, true]) {
            const rendered = await render(.095, ctx => {
                Motif.sampleRegistry.set("short-slices", buffer(ctx, .5, -.25, .08));
                Track("chopped").sample("short-slices").chop(8).note(tied ? [60, Tie, 60, null] : [60, 60, null])
                    .stepLength(.04).voices(1, "none").dsp(c => .125 + c.i);
            });
            near(sample(rendered, .005), .625);
            near(sample(rendered, .025), tied ? .125 : 0);
            const second = tied ? .085 : .045;
            near(sample(rendered, second), .625);
            near(sample(rendered, second, 1), -.125);
        }
    } finally {
        Motif.sampleRegistry.delete("short-slices");
    }
});

audioTest("stealing preserves the preceding envelope on engines that only support cancelScheduledValues", async () => {
    // Keep an owned PCM snapshot across the next offline render.
    const copyLeft = buffer => {
        const samples = new Float32Array(buffer.length);
        buffer.copyFromChannel(samples, 0);
        return samples;
    };
    for (const phase of ["attack", "decay", "release"]) {
        const onset = phase === "attack" ? .094 : .19;
        const make = async limited => render(.21, ctx => {
            const createGain = ctx.createGain.bind(ctx);
            ctx.createGain = () => {
                const node = createGain();
                Object.defineProperty(node.gain, "cancelAndHoldAtTime", { value: undefined });
                return node;
            };
            const track = channelZones(ctx).note([60, 64]).stepLength(.12)
                .envelope({ attack: .08, decay: .15, sustain: .25, release: .25 })
                .every(1, events => events.map((e, i) => ({
                    ...e, startTime: (i ? onset : .04) / .24,
                    duration: (phase === "release" ? .13 : .2) / .24,
                })));
            if (limited) track.voices(1, "oldest");
        });
        const reference = copyLeft(await make(false));
        const stolen = copyLeft(await make(true));
        const beginFade = Math.round((onset - .003) * rate);
        let error = 0;
        for (let i = 0; i < beginFade; i++) error = Math.max(error, Math.abs(reference[i] - stolen[i]));
        assert.ok(error < .00015, `${phase} changed before fade by ${error}`);
        assert.equal(stolen[Math.round((onset + .001) * rate)], 0);
    }
});

audioTest("a steal submitted at the audio clock preserves the new onset and smooths the old voice", { timeout: 5000 }, async () => {
    const ctx = new audio.OfflineAudioContext(2, 9600, rate);
    useContext(ctx);
    const onset = 5120 / rate;
    const track = channelZones(ctx).note([60, 62, null]).stepLength(onset)
        .envelope({ attack: 0, decay: 0, sustain: 1, release: .08 }).voices(1, "oldest");
    await track._samplerLoading;
    track._schedule(onset / 2);
    const pause = ctx.suspend(onset);
    // Let the native offline backend arm the suspension before rendering starts.
    await new Promise(resolve => setImmediate(resolve));
    const rendering = ctx.startRendering();
    await pause;
    near(ctx.currentTime, onset, 1 / rate);
    track._schedule(onset + .015);
    await ctx.resume();
    const rendered = await rendering;
    near(sample(rendered, onset - .001), 1);
    assert.ok(sample(rendered, onset + .001) > .5 && sample(rendered, onset + .001) < .8);
    near(sample(rendered, onset + .004), 0);
    near(sample(rendered, onset + 1 / rate, 1), 1);
});

test("oneShot validates flags, copies to a split, and reuses a completed voice inside the lookahead window", async () => {
    const ctx = new MockAudioContext();
    useContext(ctx);
    const starts = [];
    const createSource = ctx.createBufferSource.bind(ctx);
    ctx.createBufferSource = () => {
        const node = createSource();
        const record = {};
        node.start = time => { record.start = time; starts.push(record); };
        node.stop = time => { record.stop = time; };
        return node;
    };
    Motif.sampleRegistry.set("short-stereo", buffer(ctx, .5, .25, .05));
    const track = Track("ones").sample("short-stereo").note([72, 72, null, null]).stepLength(.025);
    assert.equal(track.oneShot(true), track);
    for (const bad of [0, "true", null, []]) assert.throws(() => track.oneShot(bad), /boolean/);
    track.splitStereo(right => right.stepLength(.025).voices(1, "none"));
    track.oneShot(false);
    await track._sampleLoading;
    await trackRegistry.get("ones_right")._sampleLoading;
    trackRegistry.get("ones_right")._schedule(.07);
    assert.equal(starts.length, 2);
    near(starts[0].start, 0);
    near(starts[0].stop, .025);
    near(starts[1].start, .025);
    near(starts[1].stop, .05);
    track._schedule(.022);
    near(starts.at(-1).stop, .03);
});

audioTest("plain-sample oneShot plays the pitched natural tail; explicit gates, slices, fit and samplers keep their gates", async () => {
    for (const mode of ["default", "whole", "frequency", "off", "adsr", "tie", "chop", "pattern", "fit", "sampler"]) {
        const rendered = await render(.145, ctx => {
            Motif.sampleRegistry.set("natural-tail", buffer(ctx, .5, -.25, .12));
            const track = Track("tail");
            if (mode === "sampler") track.sampler({ urls: { C4: "natural-tail" }, release: 0 });
            else track.sample("natural-tail");
            const pattern = [null, 72, mode === "tie" ? Tie : null, null, null, null, null, null];
            if (mode === "frequency") track.freq(pattern.map(value => value === 72 ? 523.2511306011972 : value));
            else track.note(pattern);
            track.stepLength(.025).velocity(.5);
            if (mode !== "default") track.oneShot();
            if (mode === "off") track.oneShot(false);
            if (mode === "adsr") track.envelope({ attack: 0, decay: 0, sustain: .6, release: 0 });
            if (mode === "chop") track.chop(2);
            if (mode === "pattern") track.pattern([null, 0, null, null, null, null, null, null]);
            if (mode === "fit") track.fit(.18, { mode: "rate" });
        });
        const whole = mode === "whole" || mode === "frequency";
        near(sample(rendered, .026), mode === "adsr" ? .15 : .25);
        near(sample(rendered, .059), whole || mode === "tie" ? .25 : 0);
        near(sample(rendered, .081, 1), whole ? -.125 : 0);
        near(sample(rendered, .086), 0);
    }
});
