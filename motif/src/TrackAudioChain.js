import { Motif, Bus } from "../motif.js";
import {
    trackRegistry,
    applyParamModulation,
    connectParamModulation,
    disconnectParamModulation,
    disposeModulationBindings,
    safeDisconnect,
    safeStop,
    CONSTANTS,
    notifySourceReadinessChange,
} from "./helpers.js";

import { ensureSynthWorklet } from "./TrackVoiceManager.js";

let _feedbackWarned = false;

// Linear level of the first echo, relative to the pre-fader signal.
const DELAY_SEND_AMOUNT = 0.5;
// Web Audio's nominal high-pass resonance limit is 20 * log10(maximum single-precision float).
const HIGHPASS_Q_LIMIT_DB = 770.63678;

function highpassSignalSource(value) {
    // A Signal adapter may expose an LFOSignal, which has its own output.
    // Bind the physical node so aliases share an edge and a rejected connect
    // cannot zero the cutoff through LFOSignal.connect().
    const visited = new Set();
    let source = value;
    while (typeof source?.output?.connect === "function" && source.output !== source) {
        if (visited.has(source)) throw new TypeError("highpass.cutoff contains a circular Signal output.");
        visited.add(source);
        source = source.output;
    }
    if (typeof source?.connect !== "function" || typeof source.disconnect !== "function") {
        throw new TypeError("highpass.cutoff expects a frequency in Hz or a Signal.");
    }
    return source;
}

function handoverWeightAt(points, time) {
    if (!points) return 1;
    let left = points[0];
    for (let i = 1; i < points.length; i++) {
        const right = points[i];
        if (time < right.time) {
            const progress = (time - left.time) / (right.time - left.time);
            return left.weight + (right.weight - left.weight) * progress;
        }
        left = right;
    }
    return left.weight;
}

function applyHandoverLevel(node, amount, points, now) {
    const gain = node.gain;
    gain.cancelScheduledValues?.(now);
    gain.setValueAtTime(amount * handoverWeightAt(points, now), now);
    if (amount === 0) return;
    for (const point of points || []) {
        if (point.time > now) gain.linearRampToValueAtTime(amount * point.weight, point.time);
    }
}

function handoverLevels(oldTrack, newTrack, now, end) {
    const previous = oldTrack._handoverFade;
    const held = handoverWeightAt(previous, now);
    const outgoing = end > now
        ? [{ time: now, weight: held }, { time: end, weight: 0 }]
        : [{ time: now, weight: 0 }];

    // Older retiring generations keep their original ramps and deadlines.
    // Divide the predecessor's remaining share between it and the newcomer.
    const points = (previous || []).filter(point => point.time > now);
    if (end > now && !points.some(point => point.time === end)) {
        points.push({ time: end, weight: handoverWeightAt(previous, end) });
        points.sort((a, b) => a.time - b.time);
    }
    const incoming = [{ time: now, weight: end > now ? 0 : held }];
    for (const { time, weight } of points) {
        incoming.push({ time, weight: weight - handoverWeightAt(outgoing, time) });
    }
    newTrack._setHandoverFade(incoming, now);
    newTrack._rightTrack?._setHandoverFade(incoming, now);
    oldTrack._setHandoverFade(outgoing, now);
    oldTrack._rightTrack?._setHandoverFade(outgoing, now);
}

function duckGainAt(hit, time) {
    if (!hit || time >= hit.time + hit.attack + hit.release) return 1;
    const elapsed = time - hit.time;
    if (elapsed < hit.attack) return hit.start * (hit.floor / hit.start) ** (elapsed / hit.attack);
    return hit.floor ** (1 - (elapsed - hit.attack) / hit.release);
}

function scheduleDuck(track, ctx, eventTime, attack, release, targetGain) {
    if (!Number.isFinite(eventTime) || !track._duckHits || targetGain === 1) return;
    const now = ctx.currentTime;
    const time = Math.max(now, eventTime);
    const hits = track._duckHits;
    // Keep the last envelope that can affect now, plus scheduler lookahead.
    let expired = 0;
    while (expired < hits.length) {
        const hit = hits[expired];
        const next = hits[expired + 1];
        if ((!next || next.time >= now) && hit.time + hit.attack + hit.release >= now) break;
        expired++;
    }
    if (expired) hits.splice(0, expired);
    // The usual scheduler order appends in constant time. An earlier source
    // in the same lookahead window only revisits the affected suffix.
    let index = hits.length;
    while (index > 0 && hits[index - 1].time >= time) index--;
    const existing = hits[index];
    if (existing?.time === time) {
        // A chord can emit several onsets at the same instant. Combining
        // coincident sources this way is independent of submission order.
        if (existing.target <= targetGain && existing.attack <= attack && existing.release >= release) return;
        existing.target = Math.min(existing.target, targetGain);
        existing.attack = Math.min(existing.attack, attack);
        existing.release = Math.max(existing.release, release);
    } else {
        hits.splice(index, 0, { time, attack, release, target: targetGain });
    }

    const gain = track.duckGainNode.gain;
    const previous = hits[index - 1];
    let held = duckGainAt(previous, time);
    if (typeof gain.cancelAndHoldAtTime === "function") {
        gain.cancelAndHoldAtTime(time);
    } else {
        gain.cancelScheduledValues(time);
        // Cancelling the endpoint of a future ramp also removes its slope
        // before time. Restore the portion that should already be audible.
        if (previous && time <= previous.time + previous.attack + previous.release) {
            // A zero release jumps to unity at the attack endpoint. Rebuild
            // the part to its left before installing that jump and the new hit.
            const instantRelease = previous.release === 0 && time === previous.time + previous.attack;
            gain.exponentialRampToValueAtTime(instantRelease ? previous.floor : held, time);
        }
    }
    gain.setValueAtTime(held, time);
    for (let i = index; i < hits.length; i++) {
        const hit = hits[i], next = hits[i + 1]?.time ?? Infinity;
        hit.start = held;
        hit.floor = Math.min(held, hit.target);
        const bottom = hit.time + hit.attack;
        const end = bottom + hit.release;
        if (i !== index) gain.setValueAtTime(held, hit.time);
        if (hit.attack === 0) gain.setValueAtTime(hit.floor, hit.time);
        else gain.exponentialRampToValueAtTime(next < bottom ? duckGainAt(hit, next) : hit.floor, Math.min(next, bottom));
        if (next > bottom) {
            if (hit.release === 0) gain.setValueAtTime(1, bottom);
            else gain.exponentialRampToValueAtTime(next < end ? duckGainAt(hit, next) : 1, Math.min(next, end));
        }
        held = duckGainAt(hit, next);
    }
}

/**
 * Registry of dynamic parameter initializers and resolvers for dynamic target modulation.
 * Maps string keys (e.g. 'filter.cutoff') to initializer and resolver functions.
 * @type {Map<string, {init: (inst: Object, ctx: AudioContext, time: number) => void, resolve: (inst: Object) => AudioParam}>}
 * @private
 */
const PARAM_RESOLVERS = new Map();

/**
 * Defines a set of parameters with an initialization function and a resolver function.
 * @param {Array<string>} keys - Parameter string identifiers.
 * @param {(inst: Object, ctx: AudioContext, time: number) => void} initFn - Node initializer.
 * @param {(inst: Object, key: string) => AudioParam} resolveFnMap - Maps instance and key to AudioParam.
 * @private
 */
function defineParams(keys, initFn, resolveFnMap) {
    for (const key of keys) {
        PARAM_RESOLVERS.set(key, {
            init: initFn,
            resolve: (inst) => resolveFnMap(inst, key),
        });
    }
}

// 1. Filter parameters
defineParams(
    ["filter.cutoff", "filter.frequency", "filter.resonance", "filter.Q", "filter.gain"],
    (inst, ctx, time) => {
        if (!inst.filterNode) {
            inst.filterNode = ctx.createBiquadFilter();
            inst.filterNode.type = CONSTANTS.FILTER.DEFAULT_TYPE;
            inst.filterNode.frequency.setValueAtTime(CONSTANTS.FILTER.DEFAULT_CUTOFF, time);
            inst.filterNode.Q.setValueAtTime(CONSTANTS.FILTER.DEFAULT_Q, time);
            inst._rebuildSignalChain();
        }
    },
    (inst, key) => {
        if (key === "filter.resonance" || key === "filter.Q") return inst.filterNode.Q;
        if (key === "filter.gain") return inst.filterNode.gain;
        return inst.filterNode.frequency;
    },
);

// 2. Stereo Panner
defineParams(
    ["pan"],
    (inst, ctx, time) => {
        if (!inst.pannerNode) {
            if (typeof ctx.createStereoPanner !== "function") return;
            inst.pannerNode = ctx.createStereoPanner();
            inst.pannerNode.pan.setValueAtTime(CONSTANTS.PANNER.DEFAULT_PAN, time);
            inst._rebuildSignalChain();
        }
    },
    (inst) => inst.pannerNode ? inst.pannerNode.pan : null,
);

// 3. Volume / Gain parameters
defineParams(
    ["volume", "gain"],
    (inst, ctx, time) => {
        if (!inst.volumeNode) {
            inst.volumeNode = ctx.createGain();
            inst.volumeNode.gain.setValueAtTime(CONSTANTS.VOLUME.DEFAULT_GAIN, time);
            inst._rebuildSignalChain();
        }
    },
    (inst) => inst.volumeNode.gain,
);

// 4. EQ parameters
defineParams(
    ["eq.low", "eq.mid", "eq.high"],
    (inst, ctx, time) => {
        if (!inst.eqLowNode) {
            inst.eqLowNode = ctx.createBiquadFilter();
            inst.eqLowNode.type = "lowshelf";
            inst.eqLowNode.frequency.setValueAtTime(CONSTANTS.EQ.LOW_FREQ, time);
            inst.eqLowNode.gain.setValueAtTime(CONSTANTS.EQ.DEFAULT_GAIN, time);
            inst.eqMidNode = ctx.createBiquadFilter();
            inst.eqMidNode.type = "peaking";
            inst.eqMidNode.frequency.setValueAtTime(CONSTANTS.EQ.MID_FREQ, time);
            inst.eqMidNode.Q.setValueAtTime(CONSTANTS.EQ.MID_Q, time);
            inst.eqMidNode.gain.setValueAtTime(CONSTANTS.EQ.DEFAULT_GAIN, time);
            inst.eqHighNode = ctx.createBiquadFilter();
            inst.eqHighNode.type = "highshelf";
            inst.eqHighNode.frequency.setValueAtTime(CONSTANTS.EQ.HIGH_FREQ, time);
            inst.eqHighNode.gain.setValueAtTime(CONSTANTS.EQ.DEFAULT_GAIN, time);
            inst._rebuildSignalChain();
        }
    },
    (inst, key) => {
        if (key === "eq.mid") return inst.eqMidNode.gain;
        if (key === "eq.high") return inst.eqHighNode.gain;
        return inst.eqLowNode.gain;
    },
);

// 5. Compressor parameters
defineParams(
    ["compress.threshold", "compress.ratio", "compress.knee", "compress.attack", "compress.release"],
    (inst, ctx) => {
        if (!inst.compressorNode) {
            inst.compressorNode = ctx.createDynamicsCompressor();
            inst._rebuildSignalChain();
        }
    },
    (inst, key) => {
        if (key === "compress.ratio") return inst.compressorNode.ratio;
        if (key === "compress.knee") return inst.compressorNode.knee;
        if (key === "compress.attack") return inst.compressorNode.attack;
        if (key === "compress.release") return inst.compressorNode.release;
        return inst.compressorNode.threshold;
    },
);

/**
 * Mixin object containing audio chain construction, processing, parameters, and routing methods.
 */
export const TrackAudioChain = {
    /**
     * Initializes structural states, buffers, properties, and map registers for the audio chain.
     * @private
     */
    _initAudioChain() {
        this._isMuted = false;
        this.trackInputNode = null;
        this.highpassNode = null;
        this.muteGainNode = null;
        this.preFaderNode = null;
        this._sends = new Map(); // Bus id to its native gain node.
        // Keep the destination and user amount independent of the scheduled fade.
        this._sendRoutes = new Map();
        this._modulators = new Map();
        this.duckGainNode = null;
        this._sidechainListeners = [];
        this._sidechainConnections = [];
        this._outputNode = null;
        this._mergerIndex = null;
        this._useSplitStereo = false;
        this._rightTrack = null;
        this._mergerNode = null;
        this._monoChannel = null;
        this._gainLevel = 1.0;
        this._dspCallback = null;
        this._dspReady = null;
    },

    /**
     * Rebuilds and connects the sequence of active audio nodes in the track's signal chain.
     * @private
     */
    _rebuildSignalChain() {
        if (!this.trackInputNode) return;

        const nodes = [
            this.trackInputNode,
            this.filterNode,
            this.highpassNode,
            this.distortionNode,
            this.pannerNode,
            this.eqLowNode,
            this.eqMidNode,
            this.eqHighNode,
            this.compressorNode,
        ];

        const destination = this._outputNode || Motif.masterGain;
        const mergerIndex = (this._mergerIndex !== null && this._mergerIndex !== undefined) ? this._mergerIndex : 0;
        this._connectEffectChain(nodes,
            [this.preFaderNode, this.volumeNode, this.duckGainNode, this.muteGainNode], destination, 0, mergerIndex);
    },

    /**
     * Smoothly crossfades out the current track's signal while fading in a new track instance.
     * @param {Object} newTrack - The new TrackClass instance to crossfade in.
     * @param {number} [duration=1.0] - The duration of the crossfade in seconds.
     * @private
     */
    _crossfadeOut(newTrack, duration = 1.0) {
        if (!this.muteGainNode || !Motif.ctx) {
            // No audio graph to fade. The live compiler still reads this
            // declaration's scheduling origin immediately after replacement.
            this._disposed = true;
            return;
        }

        const ctx = Motif.ctx;
        const now = ctx.currentTime;
        const end = now + duration;
        newTrack._initAudio();
        handoverLevels(this, newTrack, now, end);

        const retiring = this._retiringTracks || new Set();
        this._retiringTracks = null;
        newTrack._retiringTracks = retiring;
        retiring.add(this);
        this._retireAt = end;
        if (this._rightTrack) this._rightTrack._retireAt = end;

        // A scheduled source reaches its deadline only when the audio clock
        // advances. Scheduling-only hosts without ended events use their timer.
        const clock = ctx.createConstantSource?.() || ctx.createBufferSource?.();
        let timer;
        this._cancelRetirement = () => {
            this._cancelRetirement = null;
            retiring.delete(this);
            if (clock) {
                clock.onended = null;
                safeStop(clock);
                safeDisconnect(clock);
            }
            clearTimeout(timer);
        };
        if (clock && typeof clock.stop === "function" && "onended" in clock) {
            clock.onended = () => this._dispose();
            clock.start(now);
            clock.stop(end);
        } else {
            timer = setTimeout(() => this._dispose(), duration * 1000);
        }
    },

    _setHandoverFade(points, now) {
        this._handoverFade = points;
        if (this.muteGainNode) applyHandoverLevel(this.muteGainNode, this._isMuted ? 0 : 1, points, now);
        for (const [id, node] of this._sends) {
            applyHandoverLevel(node, this._sendRoutes.get(id).amount, points, now);
        }
    },

    // A hard transport stop can release superseded instances immediately.
    // The retained declaration starts its next run at its configured levels.
    _finishHandover() {
        if (!this._retiringTracks?.size) return;
        for (const track of this._retiringTracks) track._dispose();
        this._retiringTracks = null;
        const now = Motif.ctx.currentTime;
        this._setHandoverFade(null, now);
        this._rightTrack?._setHandoverFade(null, now);
    },

    _dispose() {
        if (this._disposed) return;
        Motif._captureSpatialInput?.(this);
        this._disposed = true;
        this._retireAt = null;
        this._cancelRetirement?.();
        for (const track of this._retiringTracks || []) track._dispose();
        this._retiringTracks = null;
        if (this._rightTrack) {
            this._rightTrack._dispose();
            if (trackRegistry.get(this._rightTrack.id) === this._rightTrack) {
                trackRegistry.delete(this._rightTrack.id);
                notifySourceReadinessChange();
            }
        }
        this._stopAllVoices();
        this._clearGainSignal();
        this._disposeSpatialEffects();
        this._disposeSidechains();
        disposeModulationBindings(this);
        for (const id of this._sends.keys()) this._disconnectSend(id);
        this._delayBus?._releaseDelayOwner(this);
        this._handoverFade = null;
        for (const node of [this.trackInputNode, this.preFaderNode, this.muteGainNode,
            this.filterNode, this.highpassNode, this.pannerNode, this.volumeNode, this.eqLowNode,
            this.eqMidNode, this.eqHighNode, this.compressorNode, this.distortionNode,
            this.duckGainNode, this._mergerNode]) safeDisconnect(node);
    },

    /**
     * Instantiates base gain nodes, faders, and routing configurations for the Web Audio graph.
     * @private
     */
    _initAudio() {
        if (this.muteGainNode) return;
        Motif.init();
        const ctx = Motif.ctx;

        this.trackInputNode = ctx.createGain();
        this._applyGainLevel();

        this.preFaderNode = ctx.createGain();
        this.preFaderNode.gain.setValueAtTime(1.0, ctx.currentTime);

        this.muteGainNode = ctx.createGain();
        applyHandoverLevel(this.muteGainNode, this._isMuted ? 0 : 1, this._handoverFade, ctx.currentTime);

        this._rebuildSignalChain();
    },

    /** A second biquad in the track path, immediately after the configurable filter. */
    highpass(options = {}) {
        // A scheduled edit can outlive its declaration after a live recompile.
        if (this._disposed) return this;
        this._initAudio();
        if (!options || typeof options !== "object" || Array.isArray(options)) {
            throw new TypeError("highpass expects an options object.");
        }
        for (const key of Object.keys(options)) {
            if (key !== "cutoff" && key !== "resonance") throw new TypeError(`Unknown highpass option '${key}'.`);
        }
        const ctx = Motif.ctx;
        const { cutoff, resonance } = options;
        let signal;
        if (typeof cutoff === "number") {
            if (!Number.isFinite(cutoff) || cutoff < 0 || cutoff > ctx.sampleRate / 2) {
                throw new RangeError(`highpass.cutoff must be between 0 and ${ctx.sampleRate / 2} Hz.`);
            }
        } else if (cutoff !== undefined) {
            signal = highpassSignalSource(cutoff);
        }
        if (resonance !== undefined && (!Number.isFinite(resonance) || Math.abs(resonance) > HIGHPASS_Q_LIMIT_DB)) {
            throw new RangeError(`highpass.resonance must be between ${-HIGHPASS_Q_LIMIT_DB} and ${HIGHPASS_Q_LIMIT_DB} dB.`);
        }

        const node = this.highpassNode || ctx.createBiquadFilter();
        const now = ctx.currentTime;
        if (!this.highpassNode) node.type = "highpass";
        if (signal) {
            // A cutoff Signal supplies absolute Hz. Commit its physical edge
            // before zeroing the base, including when a live scalar is in use.
            connectParamModulation(this, "_highpassCutoffModulator", signal, node.frequency);
            node.frequency.setValueAtTime(0, now);
        } else if (cutoff !== undefined || !this.highpassNode) {
            applyParamModulation(this, node.frequency, cutoff ?? CONSTANTS.FILTER.DEFAULT_CUTOFF, "_highpassCutoffModulator");
        }
        if (resonance !== undefined || !this.highpassNode) {
            node.Q.setValueAtTime(resonance ?? CONSTANTS.FILTER.DEFAULT_Q, now);
        }
        if (!this.highpassNode) {
            this.highpassNode = node;
            this._rebuildSignalChain();
        }
        return this;
    },

    _applyGainLevel() {
        const ctx = Motif.ctx;
        const param = this.trackInputNode.gain;
        this._clearGainSignal();
        param.cancelScheduledValues?.(ctx.currentTime);
        const level = this._gainLevel;
        const signal = level && (typeof level.connect === "function" ? level : level.output);
        if (signal && typeof signal.connect === "function") {
            // A gate preserves modulation until a future arranged Ramp actually starts.
            this._gainSignalGate = ctx.createGain();
            param.setValueAtTime(0, ctx.currentTime);
            applyParamModulation(this, this._gainSignalGate, signal, "_gainSignal");
            this._gainSignalGate.connect(param);
            return;
        }
        param.setValueAtTime(typeof level === "number" && !isNaN(level) ? level : 1, ctx.currentTime);
    },

    _clearGainSignal() {
        if (!this._gainSignalGate) return;
        disconnectParamModulation(this, "_gainSignal");
        safeDisconnect(this._gainSignalGate);
        this._gainSignalGate = null;
        this._gainSignal = null;
        this._gainSignalStopTime = null;
        this._gainSignalRamp = null;
    },

    _suspendGainSignal(time, ramp) {
        if (!this._gainSignalGate) return;
        if (time <= Motif.ctx.currentTime) {
            this._clearGainSignal();
            return;
        }
        if (this._gainSignalRamp !== ramp && time >= (this._gainSignalStopTime ?? Infinity)) return;
        const gate = this._gainSignalGate.gain;
        gate.cancelScheduledValues(Motif.ctx.currentTime);
        gate.setValueAtTime(1, Motif.ctx.currentTime);
        gate.setValueAtTime(0, time);
        this._gainSignalStopTime = time;
        this._gainSignalRamp = ramp;
    },

    /**
     * Sets the track gain level using scalar values, decibel strings, signals, or Ramps.
     * @param {number|string|Object} level - Linear gain, decibel string, Signal, or Ramp.
     * @returns {TrackAudioChain} this
     */
    gain(level) {
        if (level && level.isRamp === true) {
            this._gainRampsQueue = this._gainRampsQueue || [];
            this._gainRampsQueue.push(level);
            return this;
        }

        let targetLevel = level;
        if (typeof level === "string") {
            const cleaned = level.trim().replace("−", "-");
            const match = cleaned.match(/^(-?(?:\d+(?:\.\d+)?|inf(?:inity)?))\s*dB$/i);
            if (match) {
                const valStr = match[1].toLowerCase();
                let db;
                if (valStr.includes("inf")) {
                    db = valStr.startsWith("-") ? -Infinity : Infinity;
                } else {
                    db = parseFloat(match[1]);
                }
                targetLevel = db === -Infinity ? 0 : Math.pow(10, db / 20);
            } else {
                // Strictly parse as scalar only if it's a pure number string
                if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
                    targetLevel = parseFloat(cleaned);
                } else if (/^-?inf(?:inity)?$/i.test(cleaned)) {
                    targetLevel = cleaned.startsWith("-") ? 0 : Infinity;
                } else {
                    // Fallback to 1.0 for invalid strings to avoid dangerous values
                    targetLevel = 1.0;
                }
            }
        }

        if (targetLevel === 0 && this._gainLevel !== 0 && this.trackInputNode) Motif._captureSpatialInput?.(this);
        this._gainLevel = targetLevel;

        // Track gain owns level changes for both active and future voices.
        if ((typeof targetLevel === "number" && !isNaN(targetLevel)) ||
            (targetLevel && (typeof targetLevel.connect === "function" || typeof targetLevel.output?.connect === "function"))) {
            if (this.trackInputNode) this._applyGainLevel();
            for (const ramp of this._scheduledRamps || []) {
                if (ramp.scheduled) ramp.overridden = true;
            }
            this._gainRampsQueue = [];
        }

        return this;
    },

    /**
     * Decouples stereophonic channels into separate signal paths (Left on main, Right on shadow track).
     * @param {(rightTrack: Object) => void} [modifier] - Optional custom modifier to configure the shadow track.
     * @returns {TrackAudioChain} this
     */
    splitStereo(modifier) {
        const rightId = this.id + "_right";
        const existingRight = trackRegistry.get(rightId);
        if (existingRight && existingRight !== this._rightTrack && existingRight._splitParent?.id !== this.id) {
            throw new Error(`splitStereo reserves Track ID "${rightId}"; choose another Track ID.`);
        }
        this._useSplitStereo = true;
        this._monoChannel = 0; // Main track becomes Left
        this._mergerIndex = 0;

        // Replacement crossfades can initialize audio before stereo routing.
        Motif.init();
        if (!this._mergerNode) {
            this._mergerNode = Motif.ctx.createChannelMerger(2);
            this._mergerNode.connect(Motif.masterGain);
        }
        this._initAudio();

        if (!this._rightTrack) {
            this._rightTrack = new this.constructor(rightId);
        }

        this._rightTrack._splitParent = this;
        this._rightTrack._handoverFade = this._handoverFade;
        this._rightTrack._monoChannel = 1; // Right
        this._rightTrack._mergerIndex = 1;
        this._rightTrack._outputNode = this._mergerNode;
        this._rightTrack._useSplitStereo = false;

        // Sync patterns and types
        if (this._hasPitchPattern && this._freqPattern === null) this._rightTrack.note(this._notePattern);
        if (this._freqPattern) this._rightTrack.freq(this._freqPattern);
        this._rightTrack.synth(this._synthType);
        if (this._dspCallback) this._rightTrack.dsp(this._dspCallback);

        this._rightTrack._copySplitSource(this);
        if (this._sliceIndices !== null) this._rightTrack.pattern(this._sliceIndices);

        this._rightTrack._initAudio();

        // Route both to merger
        this._outputNode = this._mergerNode;
        this._rebuildSignalChain();
        this._rightTrack._rebuildSignalChain();

        // Register shadow track for independent scheduling
        trackRegistry.set(this._rightTrack.id, this._rightTrack);
        notifySourceReadinessChange();

        if (typeof modifier === "function") {
            modifier(this._rightTrack);
        }

        return this;
    },

    /**
     * Connects a pre-fader auxiliary send signal to an effects bus with adjustable gain.
     * @param {string|Object} bus - Bus identifier or bus instance to send signal to.
     * @param {number} [amount=1.0] - Send gain amount.
     * @returns {TrackAudioChain} this
     */
    send(bus, amount) {
        const ctx = Motif.ctx;

        let busInstance;
        if (typeof bus === "string") {
            busInstance = Bus(bus);
        } else {
            busInstance = bus;
        }

        if (!busInstance?.input) {
            throw new Error("Invalid bus passed to send().");
        }
        const key = busInstance.id;
        const input = busInstance.input;
        const level = typeof amount === "number" ? amount : 1;
        if (!Number.isFinite(level)) throw new TypeError("send amount must be finite.");
        const route = this._sendRoutes.get(key);
        const sameInput = route?.bus === busInstance && route.input === input;
        const node = sameInput ? this._sends.get(key) : ctx.createGain();
        if (route && route.amount !== 0 && (level === 0 || !sameInput)) Motif._captureSpatialInput?.(this);
        applyHandoverLevel(node, level, this._handoverFade, ctx.currentTime);
        if (sameInput) {
            if (route.amount === 0 && level !== 0) route.activeSince = ctx.currentTime;
            route.amount = level;
            return this;
        }

        // Establish the new edge before relinquishing the old one. A destination
        // from a different AudioContext can reject a connection.
        node.connect(input);
        try {
            this.preFaderNode.connect(node);
        } catch (error) {
            safeDisconnect(node, input);
            throw error;
        }
        this._disconnectSend(key, busInstance);
        this._sends.set(key, node);
        this._sendRoutes.set(key, { bus: busInstance, input, amount: level, activeSince: ctx.currentTime });
        busInstance._senders?.add(this);
        return this;
    },

    _disconnectSend(key, nextBus) {
        const route = this._sendRoutes.get(key);
        if (!route) return;
        const node = this._sends.get(key);
        safeDisconnect(this.preFaderNode, node);
        safeDisconnect(node, route.input);
        this._sends.delete(key);
        this._sendRoutes.delete(key);
        route.bus._senders?.delete(this);
        if (this._delayBus === route.bus && route.bus !== nextBus) route.bus._releaseDelayOwner(this);
    },

    /**
     * Helper to resolve an AudioParam object by string key name.
     * @param {string|AudioParam} parameter - Name key (e.g. 'filter.cutoff') or native AudioParam.
     * @returns {AudioParam|null} The resolved AudioParam.
     * @private
     */
    _resolveParam(parameter) {
        if (parameter && typeof parameter.setValueAtTime === "function") {
            return parameter;
        }
        if (typeof parameter !== "string") return null;

        const resolver = PARAM_RESOLVERS.get(parameter);
        if (!resolver) return null;

        const ctx = Motif.ctx;
        const time = ctx.currentTime;

        resolver.init(this, ctx, time);
        return resolver.resolve(this);
    },

    /**
     * Connects a dynamic modulator (LFO, another Track, or custom node) to a specific AudioParam.
     * @param {string|AudioParam} parameter - Target parameter string key or native AudioParam.
     * @param {Object} source - The modulator track or node source to connect.
     * @param {Object} [options] - Modulation options.
     * @param {number} [options.depth=1] - Modulation depth multiplier.
     * @returns {TrackAudioChain} this
     */
    modulate(parameter, source, { depth = 1 } = {}) {
        const ctx = Motif.ctx;

        const param = this._resolveParam(parameter);
        if (!param) return this;

        let sourceNode = null;
        if (source && source._isTrack) {
            source._initAudio();
            sourceNode = source.preFaderNode;
        } else if (source && source.output && typeof source.output.connect === "function") {
            sourceNode = source.output;
        } else if (source && typeof source.connect === "function") {
            sourceNode = source;
        }
        if (!sourceNode) return this;

        const key = parameter;
        if (this._modulators.has(key)) {
            const prev = this._modulators.get(key);
            safeDisconnect(prev.sourceNode, prev.depthGain);
            safeDisconnect(prev.depthGain);
        }

        const depthGain = ctx.createGain();
        depthGain.gain.setValueAtTime(depth, ctx.currentTime);
        sourceNode.connect(depthGain);
        depthGain.connect(param);

        this._modulators.set(key, { depthGain, sourceNode, param });

        return this;
    },

    /**
     * Enqueues sidechain compression ducking on this track when triggered by target events.
     * @param {Object} target - The source track triggers triggering the sidechain ducking.
     * @param {Object} [options] - Ducking attack and release parameters.
     * @param {number} [options.attack=0.005] - Sidechain envelope attack in seconds.
     * @param {number} [options.release=0.2] - Sidechain envelope release in seconds.
     * @param {number} [options.depthDb=80] - Positive gain reduction in decibels (0..96).
     * @returns {TrackAudioChain} this
     */
    sidechain(target, { attack = 0.005, release = 0.2, depthDb = 80 } = {}) {
        const ctx = Motif.ctx;
        if (!Number.isFinite(attack) || attack < 0 || !Number.isFinite(release) || release < 0) {
            throw new RangeError("sidechain attack and release must be finite, nonnegative seconds.");
        }
        if (!Number.isFinite(depthDb) || depthDb < 0 || depthDb > 96) {
            throw new RangeError("sidechain.depthDb must be between 0 and 96.");
        }

        if (!this.duckGainNode) {
            this.duckGainNode = ctx.createGain();
            this.duckGainNode.gain.setValueAtTime(1.0, ctx.currentTime);
            this._rebuildSignalChain();
        }

        this._duckHits ??= [];
        const targetGain = 10 ** (-depthDb / 20);
        const listener = time => scheduleDuck(this, ctx, time, attack, release, targetGain);

        let targetTrack = target;
        if (typeof target === "string") {
            targetTrack = trackRegistry.get(target);
            if (!targetTrack) {
                if (!globalThis._pendingSidechains) {
                    globalThis._pendingSidechains = new Map();
                }
                if (!globalThis._pendingSidechains.has(target)) {
                    globalThis._pendingSidechains.set(target, []);
                }
                globalThis._pendingSidechains.get(target).push(listener);
            }
        }

        if (targetTrack && targetTrack._isTrack) {
            if (!Array.isArray(targetTrack._sidechainListeners)) {
                targetTrack._sidechainListeners = [];
            }
            targetTrack._sidechainListeners.push(listener);
        }

        const source = targetTrack && trackRegistry.get(targetTrack.id) === targetTrack ? targetTrack.id : target;
        this._sidechainConnections.push({ target: source, listener });

        return this;
    },

    _resetDucking() {
        if (!this._duckHits) return;
        this._duckHits.length = 0;
        const gain = this.duckGainNode.gain;
        const now = this.duckGainNode.context?.currentTime ?? Motif.ctx?.currentTime ?? 0;
        if (typeof gain.cancelAndHoldAtTime === "function") gain.cancelAndHoldAtTime(now);
        else gain.cancelScheduledValues?.(now);
        gain.setValueAtTime(1, now);
    },

    _disposeSidechains() {
        this._duckHits = null;
        for (const { target, listener } of this._sidechainConnections) {
            const id = typeof target === "string" ? target : target?.id;
            const source = typeof target === "string" ? trackRegistry.get(id) : target;
            const listeners = source?._sidechainListeners;
            const index = listeners?.indexOf(listener) ?? -1;
            if (index >= 0) listeners.splice(index, 1);
            const pending = globalThis._pendingSidechains?.get(id);
            const pendingIndex = pending?.indexOf(listener) ?? -1;
            if (pendingIndex >= 0) {
                pending.splice(pendingIndex, 1);
                if (!pending.length) globalThis._pendingSidechains.delete(id);
            }
        }
        this._sidechainConnections.length = 0;
        this._sidechainListeners.length = 0;
    },

    /**
     * Sentinel placeholder: feedback delay is only implemented on Bus, not Track.
     * Warns once (across all tracks) so callers notice the no-op instead of silently
     * losing the effect.
     * @param {Object} options - Feedback options (ignored).
     * @returns {TrackAudioChain} this
     */
    feedback(options) {
        if (!_feedbackWarned) {
            _feedbackWarned = true;
            console.warn("[Motif] feedback() is only supported on Bus; Track.feedback() is a no-op.");
        }
        return this;
    },

    /**
     * Sugar for a feedback-delay (echo) effect. Lazily creates an internal,
     * per-track Bus (`<id>__delay`) carrying a feedback loop, then routes this
     * track into it via a send. Repeated calls preserve omitted settings.
     * @param {Object} [options] - Delay options.
     * @param {number|string} [options.time] - Delay time (seconds, or a musical duration string like "3/16"); initially defaults to "3/16".
     * @param {number} [options.feedback] - Feedback amount (0..0.95), initially 0.3.
     * @param {number} [options.wet] - Pre-fader first echo level (0..1), initially 0.5.
     * @returns {TrackAudioChain} this
     */
    delay({ time, feedback, wet } = {}) {
        this._initAudio();
        if (wet !== undefined && (!Number.isFinite(wet) || wet < 0 || wet > 1)) {
            throw new RangeError("delay.wet must be between 0 and 1.");
        }
        let amount;
        if (feedback !== undefined) amount = Number.isFinite(feedback) ? Math.min(Math.max(feedback, 0), 0.95) : 0.3;
        const bus = Bus._forTrackDelay(this.id, time, amount);
        const level = wet ?? this._delayWet ?? DELAY_SEND_AMOUNT;
        this.send(bus, level);
        this._delayWet = level;
        this._delayBus = bus;
        bus._delayOwners.add(this);
        return this;
    },

    /**
     * Transforms each voice sample before its envelope and track effects.
     * @param {Function} callback - Receives {t, p, i, freq, state, sampleRate, channel}; returns a finite sample number.
     * @returns {TrackAudioChain} this
     */
    dsp(callback) {
        if (typeof callback !== "function") throw new TypeError("DSP callback must be a function");
        this._dspCallback = callback;
        if (Motif.ctx) {
            this._dspReady = ensureSynthWorklet(Motif.ctx);
            Motif._loadingSamples.push(this._dspReady);
        }
        return this;
    },

    /**
     * Mutes or unmutes the dry output at its current handover weight.
     * @param {boolean} [state] - Desired mute state. Toggles current state if omitted.
     * @returns {TrackAudioChain} this
     */
    mute(state) {
        const ctx = Motif.ctx;
        const shouldMute = typeof state === "boolean" ? state : !this._isMuted;

        if (this._isMuted !== shouldMute) {
            this._isMuted = shouldMute;
            applyHandoverLevel(this.muteGainNode, shouldMute ? 0 : 1, this._handoverFade, ctx.currentTime);
        }
        return this;
    },

    /**
     * Unmutes the track (alias to mute(false)).
     * @returns {TrackAudioChain} this
     */
    unmute() {
        return this.mute(false);
    },
};
