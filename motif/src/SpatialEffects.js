import { mulberry32, safeDisconnect, safeStop } from "./helpers.js";

// Each tuple is [default, minimum, maximum]. Delay lengths are in seconds.
const reverbControls = {
    mix: [.18, 0, 1], decay: [1.65, .15, 6], preDelay: [.018, 0, .25],
    damping: [.55, 0, 1], width: [.85, 0, 1], lowCut: [85, 20, 1200],
};
const chorusControls = {
    mix: [.22, 0, 1], rate: [.34, .05, 3], depth: [.0028, 0, .008],
    width: [.85, 0, 1], lowCut: [135, 20, 1200],
};
const controlFade = .016;
const roomFade = .045;
const impulseCaches = new WeakMap();
let interpolationKernels;

function readControls(name, definitions, previous, options) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError(`${name} expects an options object.`);
    }
    const result = {};
    for (const [key, [initial, min, max]] of Object.entries(definitions)) {
        const value = options[key] === undefined ? previous?.[key] ?? initial : options[key];
        if (!Number.isFinite(value) || value < min || value > max) {
            throw new RangeError(`${name}.${key} must be between ${min} and ${max}.`);
        }
        result[key] = value;
    }
    return result;
}

// Twelve-tap windowed sinc interpolation preserves the reflection spectrum at
// fractional sample positions (e.g. 32 kHz to 44.1 kHz). Each phase has unity DC.
function writeImpulseChannel(source, dest, ratio) {
    if (ratio === 1) { dest.set(source); return; }
    const taps = 12, phases = 256;
    if (!interpolationKernels) {
        interpolationKernels = new Float32Array(taps * phases);
        for (let phase = 0; phase < phases; phase++) {
            let total = 0;
            const offset = phase * taps;
            for (let j = 0; j < taps; j++) {
                const x = j - 5 - phase / phases;
                const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
                const window = .5 + .5 * Math.cos(Math.PI * x / 6);
                interpolationKernels[offset + j] = sinc * window;
                total += interpolationKernels[offset + j];
            }
            for (let j = 0; j < taps; j++) interpolationKernels[offset + j] /= total;
        }
    }
    const padded = new Float32Array(source.length + taps);
    padded.set(source, 5);
    for (let i = 0; i < dest.length; i++) {
        const pos = i * ratio, index = Math.floor(pos);
        const offset = Math.floor((pos - index) * phases) * taps;
        let value = 0;
        for (let j = 0; j < taps; j++) value += padded[index + j] * interpolationKernels[offset + j];
        // A discrete impulse at the output rate represents a shorter interval.
        dest[i] = value * ratio;
    }
}

// The same physical reflections are sampled at each device rate. Building at
// a fixed acoustic bandwidth also bounds the cost of the diffusion model.
function makeImpulse(ctx, decay, damping) {
    const modelRate = Math.min(32000, ctx.sampleRate);
    const frames = Math.ceil((.06 + decay * 1.12) * modelRate);
    const left = new Float32Array(frames), right = new Float32Array(frames);
    const random = mulberry32(0x6d6f7466);
    const roomScale = Math.min(1, .40 + 1.3 * decay);
    const tailStart = Math.round(.011 * roomScale * modelRate);
    // At short settings the reflection buildup occupies a measurable share of
    // the decay. Leave room for it in the requested combined RT60.
    const tailDecay = decay - .32 * Math.max(0, .25 - decay);
    const bodyStep = .001 ** (1 / (tailDecay * modelRate));
    const brightStep = .001 ** (1 / (tailDecay * (.875 - .625 * damping) * modelRate));
    const air = 1 - Math.exp(-2 * Math.PI * Math.min(10000 - 2400 * damping, .42 * modelRate) / modelRate);
    const crossover = 1 - Math.exp(-2 * Math.PI * (2200 - 750 * damping) / modelRate);
    let midAir = 0, sideAir = 0;
    let midLow1 = 0, midLow2 = 0, midLow3 = 0, sideLow1 = 0, sideLow2 = 0, sideLow3 = 0;
    let body = 1, bright = 1, power = 0;
    for (let i = tailStart; i < frames; i++) {
        const time = (i - tailStart) / modelRate;
        const rise = Math.min(1, time / (.026 * roomScale));
        const density = Math.min(1, .075 + time / (.075 * roomScale));
        const midNoise = (random() * 2 - 1) * (random() < density);
        const sideNoise = (random() * 2 - 1) * (random() < density);
        midAir += air * (midNoise - midAir);
        sideAir += air * (sideNoise - sideAir);
        midLow1 += crossover * (midAir - midLow1);
        midLow2 += crossover * (midLow1 - midLow2);
        midLow3 += crossover * (midLow2 - midLow3);
        sideLow1 += crossover * (sideAir - sideLow1);
        sideLow2 += crossover * (sideLow1 - sideLow2);
        sideLow3 += crossover * (sideLow2 - sideLow3);
        const mid = .80 * (body * midLow3 + bright * (midAir - midLow3));
        const side = .60 * (body * sideLow3 + bright * (sideAir - sideLow3));
        const envelope = rise * rise * (3 - 2 * rise);
        left[i] = (mid + side) * envelope;
        right[i] = (mid - side) * envelope;
        power += (left[i] * left[i] + right[i] * right[i]) * .5;
        body *= bodyStep;
        bright *= brightStep;
    }
    // Keep room level comparable across decay times. Early reflections have
    // their own energy budget and survive short, heavily damped settings.
    const tailGain = Math.sqrt(.70 / power);
    for (let i = tailStart; i < frames; i++) {
        left[i] *= tailGain;
        right[i] *= tailGain;
    }
    const leftTimes = [.0051, .0107, .0159, .0223, .0311, .0417, .0553];
    const rightTimes = [.0067, .0093, .0181, .0257, .0289, .0463, .0521];
    const levels = [.24, -.20, .17, .14, -.115, .085, -.067];
    for (let i = 0; i < levels.length; i++) {
        left[Math.round(leftTimes[i] * roomScale * modelRate)] += levels[i];
        right[Math.round(rightTimes[i] * roomScale * modelRate)] += levels[i];
    }
    const ratio = modelRate / ctx.sampleRate;
    const buffer = ctx.createBuffer(2, Math.ceil(frames / ratio), ctx.sampleRate);
    for (const [ch, source] of [left, right].entries()) {
        writeImpulseChannel(source, buffer.getChannelData(ch), ratio);
    }
    return buffer;
}

function roomImpulse(ctx, decay, damping) {
    let cache = impulseCaches.get(ctx);
    if (!cache) { cache = new Map(); impulseCaches.set(ctx, cache); }
    const key = decay + "/" + damping;
    let buffer = cache.get(key);
    if (buffer) cache.delete(key);
    else buffer = makeImpulse(ctx, decay, damping);
    cache.set(key, buffer);
    // LRU, bounded in both entries and bytes. A high-rate long room may be
    // used by its convolver without also being retained in the cache.
    let bytes = 0;
    for (const value of cache.values()) bytes += value.length * 8;
    while (cache.size > 3 || bytes > 12 * 1024 * 1024) {
        const [oldKey, old] = cache.entries().next().value;
        cache.delete(oldKey);
        bytes -= old.length * 8;
    }
    return buffer;
}

function mono(gain) {
    gain.channelCount = 1;
    gain.channelCountMode = "explicit";
    gain.channelInterpretation = "speakers";
    return gain;
}

class StereoInsert {
    constructor(ctx, sourceWidth) {
        this.ctx = ctx;
        this.created = ctx.currentTime;
        this.nodes = [];
        this.ramps = new Map();
        this.input = this.keep(ctx.createGain());
        this.output = this.keep(ctx.createGain());
        this.dry = this.keep(ctx.createGain());
        this.wet = this.keep(ctx.createGain());
        this.input.connect(this.dry).connect(this.output);
        this.wet.connect(this.output);

        this.lowCut = this.keep(ctx.createBiquadFilter());
        this.lowCut.type = "highpass";
        this.lowCut.Q.value = Math.SQRT1_2;
        this.input.connect(this.lowCut);
        const direct = this.keep(ctx.createGain());
        const cross = mono(this.keep(ctx.createGain()));
        direct.gain.value = sourceWidth;
        cross.gain.value = 1 - sourceWidth;
        this.feed = this.keep(ctx.createGain());
        // Duplicate a mono source before any discrete ChannelSplitter.
        this.feed.channelCount = 2;
        this.feed.channelCountMode = "explicit";
        this.lowCut.connect(direct).connect(this.feed);
        this.lowCut.connect(cross).connect(this.feed);

        this.stereo = this.keep(ctx.createGain());
        this.center = mono(this.keep(ctx.createGain()));
        this.stereo.connect(this.wet);
        this.center.connect(this.wet);
    }

    keep(node) {
        this.nodes.push(node);
        return node;
    }

    returnWet(node) {
        node.connect(this.stereo);
        node.connect(this.center);
    }

    change(param, value) {
        const now = this.ctx.currentTime;
        const ramp = this.ramps.get(param);
        if (!ramp || now === this.created) {
            param.setValueAtTime(value, now);
            this.ramps.set(param, { from: value, to: value, start: now, end: now });
            return;
        }
        const moving = now < ramp.end;
        const held = moving ? ramp.from + (ramp.to - ramp.from) * (now - ramp.start) / (ramp.end - ramp.start) : ramp.to;
        param.cancelScheduledValues(now);
        if (moving && now > ramp.start) param.linearRampToValueAtTime(held, now);
        param.setValueAtTime(held, now);
        const end = now + controlFade;
        param.linearRampToValueAtTime(value, end);
        this.ramps.set(param, { from: held, to: value, start: now, end });
    }

    setCommon(options) {
        if (options.mix !== this.settings?.mix) {
            this.change(this.dry.gain, options.mix === 1 ? 0 : Math.cos(options.mix * Math.PI / 2));
            this.change(this.wet.gain, Math.sin(options.mix * Math.PI / 2));
        }
        if (options.width !== this.settings?.width) {
            this.change(this.stereo.gain, options.width);
            this.change(this.center.gain, 1 - options.width);
        }
        if (options.lowCut !== this.settings?.lowCut) {
            this.change(this.lowCut.frequency, options.lowCut);
        }
    }

    // The wet high-pass has an IIR response. Budget six periods of its
    // fixed-Q ring-down at the lowest cutoff during the final excitation.
    filterTailAt(inputEnd) {
        const ramp = this.ramps.get(this.lowCut.frequency);
        const hz = inputEnd < ramp.end ? Math.min(ramp.from, ramp.to) : ramp.to;
        return 6 / hz;
    }

    get wetUntil() {
        const ramp = this.ramps.get(this.wet.gain);
        return ramp.to !== 0 ? Infinity : ramp.from !== 0 ? ramp.end : -Infinity;
    }

    dispose() {
        for (const node of this.nodes) safeDisconnect(node);
        this.nodes.length = 0;
        this.ramps.clear();
    }
}

class Chorus extends StereoInsert {
    constructor(ctx) {
        super(ctx, .66);
        const splitter = this.keep(ctx.createChannelSplitter(2));
        const merger = this.keep(ctx.createChannelMerger(2));
        this.feed.connect(splitter);
        this.returnWet(merger);
        this.taps = [];
        for (let ch = 0; ch < 2; ch++) {
            const delay = this.keep(ctx.createDelay(.04));
            delay.delayTime.value = ch ? .0213 : .0147;
            const osc = this.keep(ctx.createOscillator());
            if (ch) {
                const phase = 1.19;
                osc.setPeriodicWave(ctx.createPeriodicWave(
                    new Float32Array([0, Math.sin(phase)]), new Float32Array([0, Math.cos(phase)]),
                    { disableNormalization: true },
                ));
            }
            const depth = this.keep(ctx.createGain());
            osc.connect(depth).connect(delay.delayTime);
            splitter.connect(delay, ch);
            delay.connect(merger, 0, ch);
            this.taps.push({ osc, depth });
        }
    }

    update(options) {
        this.setCommon(options);
        this.taps.forEach(({ osc, depth }, ch) => {
            if (options.rate !== this.settings?.rate) this.change(osc.frequency, options.rate * (ch ? 1.173 : 1));
            if (options.depth !== this.settings?.depth) this.change(depth.gain, options.depth * (ch ? .88 : 1));
        });
        if (!this.settings) {
            const start = this.ctx.currentTime;
            for (const { osc } of this.taps) osc.start(start);
        }
        this.settings = options;
    }

    tailEnd(inputEnd, includeMuted = false) {
        const wetUntil = includeMuted ? Infinity : this.wetUntil;
        if (inputEnd <= this.created || wetUntil <= inputEnd) return inputEnd;
        // The later right tap is at most 21.3 ms + .88 * 8 ms.
        const end = inputEnd + this.filterTailAt(inputEnd) + .029;
        return Math.max(inputEnd, Math.min(end, wetUntil));
    }

    dispose() {
        for (const { osc } of this.taps) safeStop(osc);
        super.dispose();
    }
}

class Reverb extends StereoInsert {
    constructor(ctx) {
        super(ctx, .56);
        this.preDelay = this.keep(ctx.createDelay(.25));
        this.feed.connect(this.preDelay);
        this.returns = this.keep(ctx.createGain());
        this.returnWet(this.returns);
        this.active = null;
        this.retiring = null;
        this.clock = null;
        this.pending = null;
    }

    disconnectRoom(branch) {
        if (!branch) return;
        safeDisconnect(this.preDelay, branch.convolver);
        safeDisconnect(branch.convolver);
        safeDisconnect(branch.gain);
    }

    setRoom(decay, damping, savedImpulse) {
        const same = this.active?.decay === decay && this.active?.damping === damping;
        if (this.retiring) {
            // Automation can issue many changes during one transition. Keep
            // only the latest settings; generate that impulse when needed.
            this.pending = same ? null : { decay, damping };
            return;
        }
        if (same) return;
        const buffer = savedImpulse ?? roomImpulse(this.ctx, decay, damping);
        const old = this.active;
        const convolver = this.ctx.createConvolver();
        convolver.normalize = false;
        convolver.buffer = buffer;
        const gain = this.ctx.createGain();
        const now = this.ctx.currentTime;
        const fading = old && old.since !== now;
        const end = now + roomFade;
        if (fading) {
            gain.gain.setValueAtTime(0, now);
            gain.gain.linearRampToValueAtTime(1, end);
            old.gain.gain.setValueAtTime(1, now);
            old.gain.gain.linearRampToValueAtTime(0, end);
        }
        this.preDelay.connect(convolver).connect(gain).connect(this.returns);
        this.active = { convolver, gain, decay, damping, since: now };
        if (!fading) {
            this.disconnectRoom(old);
            return;
        }
        this.retiring = old;
        // A scheduled silent source follows the audio clock through suspends.
        const clock = this.ctx.createBufferSource();
        this.clock = clock;
        clock.onended = () => {
            if (this.clock !== clock) return;
            clock.onended = null;
            this.clock = null;
            this.disconnectRoom(this.retiring);
            this.retiring = null;
            const pending = this.pending;
            this.pending = null;
            if (pending) this.setRoom(pending.decay, pending.damping);
        };
        clock.start(now);
        clock.stop(end);
    }

    update(options, savedImpulse) {
        if (options.decay !== this.settings?.decay || options.damping !== this.settings?.damping) {
            this.setRoom(options.decay, options.damping, savedImpulse);
        }
        if (options.preDelay !== this.settings?.preDelay) this.change(this.preDelay.delayTime, options.preDelay);
        this.setCommon(options);
        this.settings = options;
    }

    tailEnd(inputEnd, includeMuted = false) {
        const wetUntil = includeMuted ? Infinity : this.wetUntil;
        if (inputEnd <= this.created || wetUntil <= inputEnd || !this.active) return inputEnd;
        const delay = this.ramps.get(this.preDelay.delayTime);
        const preDelay = inputEnd < delay.end ? Math.max(delay.from, delay.to) : delay.to;
        const feedEnd = inputEnd + this.filterTailAt(inputEnd) + preDelay;
        const active = this.active;
        let end = feedEnd > active.since ? feedEnd + active.convolver.buffer.duration : inputEnd;
        if (this.retiring && feedEnd > this.retiring.since) {
            const oldEnd = feedEnd + this.retiring.convolver.buffer.duration;
            end = Math.max(end, Math.min(oldEnd, active.since + roomFade));
        }
        return Math.max(inputEnd, Math.min(end, wetUntil));
    }

    dispose() {
        if (this.clock) { this.clock.onended = null; safeStop(this.clock); this.clock = null; }
        this.disconnectRoom(this.active);
        this.disconnectRoom(this.retiring);
        this.active = this.retiring = this.pending = null;
        super.dispose();
    }
}

export function configureChorus(ctx, stage, options = {}) {
    const controls = readControls("chorus", chorusControls, stage?.settings, options);
    stage ??= new Chorus(ctx);
    stage.update(controls);
    return stage;
}

export function configureReverb(ctx, stage, options = {}) {
    const controls = readControls("reverb", reverbControls, stage?.settings, options);
    stage ??= new Reverb(ctx);
    stage.update(controls);
    return stage;
}

// Native delay lines, biquads and convolvers have no history-clear method.
// On a hard stop, replacing the inserts preserves the owner's faders,
// public input/output, modulation taps and send nodes.
export function resetSpatialEffects(owner) {
    const chorus = owner._chorus, room = owner._reverb;
    if (!chorus && !room) return;
    const ctx = (room || chorus).ctx;
    if ((!chorus || ctx.currentTime === chorus.created) && (!room || ctx.currentTime === room.created)) return;
    let newChorus = null, newRoom = null;
    try {
        if (chorus) {
            newChorus = new Chorus(ctx);
            newChorus.update(chorus.settings);
        }
        if (room) {
            const { decay, damping } = room.settings;
            const branch = [room.active, room.retiring].find(b => b?.decay === decay && b.damping === damping);
            newRoom = new Reverb(ctx);
            newRoom.update(room.settings, branch?.convolver.buffer);
        }
    } catch (error) {
        newChorus?.dispose();
        newRoom?.dispose();
        throw error;
    }
    owner._disposeSpatialEffects();
    owner._chorus = newChorus;
    owner._reverb = newRoom;
    owner._rebuildSignalChain();
}
