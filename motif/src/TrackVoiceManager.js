import {
    Motif,
    noteToMidi,
    midiToHz,
    parseDurationToSeconds,
    musicalDurationBeats,
    Tie,
    degreeToMidi,
} from "../motif.js";
import {
    sampleBufferCache,
    getNoiseBuffer,
    applyParamModulation,
    safeStop,
    safeDisconnect,
    CONSTANTS,
    ensureGranularStretcher,
    notifySourceReadinessChange,
} from "./helpers.js";

const MOTIF_SYNTH_PROCESSOR_SRC = `
globalThis.TWO_PI = Math.PI * 2.0;

class MotifSynthProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [{ name: 'frequency', defaultValue: 440, minValue: 20, maxValue: 20000, automationRate: 'a-rate' }];
    }

    constructor() {
        super();
        this._synthFn = null;
        this._phase = 0;
        this._time = 0;
        this._channelStates = [];
        this._perChannel = false;
        this._firstChannel = 0;
        this._velocity = 1;
        this._startTime = null;
        this._endTime = null;
        this._done = false;

        this.port.onmessage = ({ data }) => {
            if (data.type === 'REGISTER_SYNTH') {
                try {
                    this._synthFn = (new Function('return ' + data.code))();
                    if (typeof this._synthFn !== 'function') throw new TypeError('Expected a callback function.');
                } catch (error) {
                    // Message-handler errors do not raise a processorerror on the node.
                    this._done = true;
                    this.port.postMessage({ type: 'SYNTH_ERROR', message: '[Motif Worklet] Cannot compile callback: ' + (error?.message || String(error)) });
                    this.port.postMessage({ type: 'VOICE_ENDED' });
                    return;
                }
                this._perChannel = !!data.transform || data.stereo === true;
                this._firstChannel = data.firstChannel ?? 0;
                this._velocity = data.velocity ?? 1;
            } else if (data.type === 'START') {
                this._startTime = data.startTime;
            } else if (data.type === 'STOP_AT') {
                if (data.endTime === undefined) {
                    this._done = true;
                } else {
                    this._endTime = data.endTime;
                }
            } else if (data.type === 'STOP') {
                this._done = true;
            } else if (data.type === 'SYNC') {
                // An offline renderer can wait for all preceding commands on this port.
                this.port.postMessage({ type: 'SYNCED' });
            }
        };
    }

    process(inputs, outputs, parameters) {
        if (this._done) return false;
        if (!this._synthFn || this._startTime === null) return true;

        const output = outputs[0];
        if (!output || !output[0]) return true;

        const ch = output[0];
        const freqArr = parameters.frequency;
        const isARate = freqArr.length > 1;
        const channels = this._perChannel ? output.length : 1;
        const channelInputs = inputs[0];
        while (this._channelStates.length < channels) this._channelStates.push({});

        // Adding two rounded seconds values can put an exact onset one sample late.
        const blockFrame = typeof currentFrame === 'number' ? currentFrame : Math.round(currentTime * sampleRate);
        for (let i = 0; i < ch.length; i++) {
            const t = (blockFrame + i) / sampleRate;

            if (t < this._startTime) {
                for (let c = 0; c < channels; c++) output[c][i] = 0;
                continue;
            }

            if (this._endTime !== null && t >= this._endTime) {
                for (let c = 0; c < channels; c++) output[c][i] = 0;
                if (!this._done) {
                    this._done = true;
                    this.port.postMessage({ type: 'VOICE_ENDED' });
                }
                continue;
            }

            const freq = isARate ? freqArr[i] : freqArr[0];
            for (let c = 0; c < channels; c++) {
                const input = channelInputs?.[c] || channelInputs?.[0];
                const val = this._synthFn({
                    t: this._time, p: this._phase, i: input?.[i] || 0, freq, sampleRate,
                    state: this._channelStates[c], channel: this._firstChannel + c, velocity: this._velocity,
                });
                if (typeof val !== 'number' || !Number.isFinite(val)) {
                    this._done = true;
                    this.port.postMessage({ type: 'SYNTH_ERROR', message: '[Motif Worklet] Callback must return a finite sample number; received ' + val });
                    this.port.postMessage({ type: 'VOICE_ENDED' });
                    throw new Error('Callback must return a finite sample number; received ' + val);
                }
                output[c][i] = val;
            }
            this._time += 1 / sampleRate;
            this._phase = (this._phase + freq / sampleRate) % 1.0;
        }

        if (!this._perChannel) {
            for (let c = 1; c < output.length; c++) output[c].set(ch);
        }

        return !this._done;
    }
}

registerProcessor('motif-synth-voice', MotifSynthProcessor);
`;

let _synthWorkletCtx = null;
let _synthWorkletPromise = null;
let _synthWorkletLoaded = false;
const BUILT_IN_SYNTH_TYPES = new Set([
    "sine",
    "square",
    "sawtooth",
    "triangle",
    "saw",
    "noise",
    "fm",
    "pluck",
]);

const ENVELOPE_FLOOR = 0.0001;
const DEFAULT_SYNTH_ATTACK = 0.0015;
const STEAL_FADE = 0.003;

function checkVelocity(value) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new RangeError("velocity must be a finite number between 0 and 1.");
    }
    // Both the peak and the exponential release floor must fit an AudioParam float.
    return Math.fround(value * ENVELOPE_FLOOR) === 0 ? 0 : value;
}

// Attack/decay are measured from the original onset. A short gate freezes
// the interpolated level at note-off, even when a Tie later extends the note.
function onsetLevelAt(shape, elapsed) {
    if (elapsed < shape.attack) {
        return shape.initial + (1 - shape.initial) * (elapsed / shape.attack);
    }
    if (elapsed < shape.attack + shape.decay) {
        const progress = (elapsed - shape.attack) / shape.decay;
        return shape.linear ? 1 + (shape.sustain - 1) * progress : Math.pow(shape.sustain, progress);
    }
    return shape.sustain;
}

function releaseGainAt(voice, time) {
    const progress = (time - voice.tieReleaseTime) / (voice.endTime - voice.tieReleaseTime);
    if (voice.gainShape.linear) return voice.tieGainValue * (1 - progress);
    return voice.tieGainValue * Math.pow(ENVELOPE_FLOOR * voice.gainValue / voice.tieGainValue, progress);
}

function rampGainTo(gain, value, time, linear) {
    if (linear) gain.linearRampToValueAtTime(value, time);
    else gain.exponentialRampToValueAtTime(value, time);
}

function scheduleRelease(gain, peak, start, duration, linear) {
    const end = start + duration;
    if (duration > 0) {
        rampGainTo(gain, linear ? 0 : ENVELOPE_FLOOR * peak, end, linear);
        if (linear) return;
    }
    gain.setValueAtTime(0, end);
}

function scheduledVoiceGain(voice, time) {
    if (time < voice.startTime || time >= Math.min(voice.endTime, voice.bufferEndTime ?? Infinity)) return 0;
    const shape = voice.gainShape;
    if (!shape) return voice.gainValue;
    if (time < shape.gateEnd) {
        return voice.gainValue * onsetLevelAt(shape, time - voice.startTime);
    }
    if (time <= voice.tieReleaseTime) return voice.tieGainValue;
    return releaseGainAt(voice, time);
}

// cancelScheduledValues also erases the endpoint of a ramp crossing the
// cutoff. Reinstall that shortened ramp on engines without cancelAndHold.
function holdGainAt(voice, time) {
    const gain = voice.gainNode.gain;
    if (typeof gain.cancelAndHoldAtTime === "function") {
        gain.cancelAndHoldAtTime(time);
        return;
    }
    gain.cancelScheduledValues(time);
    const shape = voice.gainShape;
    if (!shape || time <= voice.startTime || time > voice.endTime) return;
    const elapsed = time - voice.startTime;
    const attackEnd = voice.startTime + shape.attack;
    if (time <= shape.gateEnd && time <= attackEnd) {
        const level = shape.initial + (1 - shape.initial) * Math.min(1, elapsed / shape.attack);
        gain.linearRampToValueAtTime(voice.gainValue * level, time);
    } else if (time <= shape.gateEnd && shape.decay > 0 && time <= attackEnd + shape.decay) {
        rampGainTo(gain, voice.gainValue * onsetLevelAt(shape, elapsed), time, shape.linear);
    } else if (time > voice.tieReleaseTime) {
        rampGainTo(gain, releaseGainAt(voice, time), time, shape.linear);
    }
}

// getChannelData() returns the AudioBuffer's LIVE internal Float32Array; posting
// it with a transfer list would detach and corrupt the AudioBuffer for every
// other voice/track sharing it, so _postGranularChannels always transfers a
// throwaway Float32Array.from() copy instead, never the live channel data.
// A per-buffer cache of that copy is not possible: a real transfer list
// detaches the transferred ArrayBuffers, so nothing survives to reuse on the
// next note.

export function ensureSynthWorklet(ctx) {
    if (!ctx.audioWorklet) return Promise.reject(new Error("AudioWorklet not supported"));
    if (_synthWorkletCtx === ctx && _synthWorkletPromise) return _synthWorkletPromise;
    _synthWorkletCtx = ctx;
    _synthWorkletLoaded = false;
    const blob = new Blob([MOTIF_SYNTH_PROCESSOR_SRC], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    _synthWorkletPromise = ctx.audioWorklet.addModule(url).then(() => {
        URL.revokeObjectURL(url);
        _synthWorkletLoaded = true;
    });
    return _synthWorkletPromise;
}

/**
 * Mixin object managing synthesis type, envelope settings, sample playing,
 * voice stealing algorithms, and monophonic/polyphonic Web Audio routing.
 */
export const TrackVoiceManager = {
    /**
     * Initializes voice configuration properties, buffers, arrays, and map registers.
     * @private
     */
    _initVoiceManager() {
        this._synthType = "sine";
        this._voiceLimit = Infinity;
        this._voiceMode = "none";
        this._activeVoices = new Map();
        this._retiredVoices = new Set();
        this._envelope = null;
        this._velocity = 1;
        this._oneShot = false;
        this._sampleUrl = null;
        this._sampleBuffer = null;
        this._sampleLoading = null;
        this._useSample = false;
        this._samplerBuffers = new Map();
        this._samplerKeys = [];
        this._samplerRelease = 0.1;
        this._samplerLoading = null;
        this._useSampler = false;
        this._sourcePending = false;
        this._slices = null;
        this._sliceIndices = null;
        this._fitDuration = null;
        this._fitOptions = { mode: "stretch" };
        this._monoBufferCache = null;
    },

    /**
     * Drops cached mono-channel buffer conversions.
     * Call whenever the source buffer(s) backing this track change.
     * @private
     */
    _clearMonoBufferCache() {
        this._monoBufferCache = null;
    },

    _copySplitSource(parent) {
        this._velocity = Array.isArray(parent._velocity) ? [...parent._velocity] : parent._velocity;
        this._oneShot = parent._oneShot;
        this._useSample = parent._useSample;
        this._sampleUrl = parent._sampleUrl;
        this._sampleBuffer = parent._sampleBuffer;
        this._useSampler = parent._useSampler;
        this._samplerBuffers = parent._samplerBuffers;
        this._samplerKeys = [...parent._samplerKeys];
        this._samplerRelease = parent._samplerRelease;
        this._clearMonoBufferCache();

        if (!parent._sourcePending) return;

        this._sourcePending = true;

        // Capture the split-time load and Map: later parent edits must not
        // change this shadow, and right-side setters supersede its adoption.

        if (this._useSample) {
            // The parent load reports rejection; the shadow stays silent.

            const loading = parent._sampleLoading.then(buffer => {
                if (this._sampleLoading !== loading) return;
                this._sampleBuffer = buffer;
            }).catch(() => {
            }).finally(() => {
                if (this._sampleLoading !== loading) return;
                this._sourcePending = false;
                notifySourceReadinessChange();
            });
            this._sampleLoading = loading;
        } else if (this._useSampler) {
            const buffers = this._samplerBuffers;
            const loading = parent._samplerLoading.then(() => {
                if (this._samplerLoading !== loading) return;
                this._samplerKeys = [...buffers.keys()].sort((a, b) => a - b);
                this._sourcePending = false;
                notifySourceReadinessChange();
            });
            this._samplerLoading = loading;
        }
    },

    _resetSamplerState() {
        this._sourcePending = false;
        this._useSampler = false;
        this._samplerBuffers = new Map();
        this._samplerKeys = [];
        this._samplerLoading = null;
        this._sliceIndices = null;
        this._fitDuration = null;
        this._setPatternEvents(this._notePattern ?? this._freqPattern);
        this._clearMonoBufferCache();
    },

    /**
     * Configures the synthesis oscillator type (e.g., 'sine', 'sawtooth', 'fm', 'pluck', 'noise').
     * @param {string} type - Oscillator or custom synthesis name.
     * @returns {TrackVoiceManager} this
     */
    synth(type) {
        const synthType = type || "sine";
        const isRegisteredSynth = Motif.synthRegistry && Motif.synthRegistry.has(synthType);

        if (!BUILT_IN_SYNTH_TYPES.has(synthType) && !isRegisteredSynth) {
            if (Motif.sampleRegistry && Motif.sampleRegistry.has(synthType)) {
                throw new Error(`[Motif] Unknown synth type '${synthType}'. '${synthType}' is a registered sample; use .sample('${synthType}') or .sound('${synthType}').`);
            }
            throw new Error(`[Motif] Unknown synth type '${synthType}'. Use a built-in synth or a registered custom DSP name.`);
        }

        this._synthType = synthType;
        this._useSample = false;
        this._sampleBuffer = null;
        this._sampleUrl = null;
        this._sampleLoading = null;
        this._resetSamplerState();
        notifySourceReadinessChange();
        return this;
    },

    /**
     * Loads a single audio sample path into the track.
     * @param {string} path - Sample audio file URL.
     * @returns {TrackVoiceManager} this
     */
    sample(path) {
        this._resetSamplerState();

        if (!path) {
            this._sampleUrl = null;
            this._sampleBuffer = null;
            this._sampleLoading = null;
            this._useSample = false;
            this._slices = null;
            notifySourceReadinessChange();
            return this;
        }

        this._sampleUrl = path;
        this._sampleBuffer = null;
        this._useSample = true;
        this._synthType = null;

        let entry = Motif.sampleRegistry.get(path);
        let bufPromise;
        if (entry && typeof entry === "object" && typeof entry.getChannelData === "function") {
            bufPromise = Promise.resolve(entry);
        } else if (typeof entry === "function") {
            try {
                const buf = entry();
                Motif.sampleRegistry.set(path, buf);
                bufPromise = Promise.resolve(buf);
            } catch (err) {
                bufPromise = Promise.reject(err);
            }
        } else {
            const loadPath = typeof entry === "string" ? entry : path;
            bufPromise = Motif._loadAndCacheBuffer(loadPath);
            if (entry !== undefined) {
                bufPromise = bufPromise.then(buf => {
                    Motif.sampleRegistry.set(path, buf);
                    return buf;
                });
            }
        }

        this._sampleLoading = bufPromise;
        this._sourcePending = true;
        bufPromise.then(buf => {
            // Generation guard: only adopt this buffer if it is still the
            // in-flight load for the current path. A later sample()/synth()
            // supersedes it (resets _sampleLoading/_sampleUrl) so a slow
            // earlier fetch resolving last cannot clobber the current buffer.
            if (this._sampleLoading === bufPromise && this._sampleUrl === path) {
                this._sampleBuffer = buf;
            }
        }).catch((err) => {
            console.error(`[Motif] Failed to load sample "${path}":`, err?.message || err);
        }).finally(() => {
            if (this._sampleLoading !== bufPromise) return;
            this._sourcePending = false;
            notifySourceReadinessChange();
        });

        notifySourceReadinessChange();

        return this;
    },

    sound(name) {
        if (BUILT_IN_SYNTH_TYPES.has(name) || (Motif.synthRegistry && Motif.synthRegistry.has(name))) {
            return this.synth(name);
        }
        return this.sample(name);
    },

    /**
     * Loads a key-mapped multi-sampler set of samples.
     * @param {Object} options - Sampler options.
     * @param {Object<string, string>} [options.urls={}] - Note-to-URL mappings.
     * @param {string} [options.baseUrl=''] - URL prefix.
     * @param {number} [options.release=0.1] - Default voice release time.
     * @returns {TrackVoiceManager} this
     */
    sampler({ urls = {}, baseUrl = "", release = 0.1 } = {}) {
        this._sourcePending = false;
        this._useSample = false;
        this._sampleUrl = null;
        this._sampleBuffer = null;
        this._sampleLoading = null;
        this._sliceIndices = null;
        this._fitDuration = null;
        this._setPatternEvents(this._notePattern ?? this._freqPattern);
        this._clearMonoBufferCache();

        this._samplerBuffers = new Map();
        this._samplerKeys = [];
        this._samplerRelease = release;
        this._useSampler = true;
        this._synthType = null;

        // Generation guard: closures write into the Map captured here, not the
        // live this._samplerBuffers. A second sampler() swaps in a fresh Map, so
        // an earlier call's late-resolving loads land in its own (discarded) Map
        // and _samplerKeys is only rebuilt while its Map is still current.
        const buffers = this._samplerBuffers;

        const loads = [];
        for (const [rawKey, path] of Object.entries(urls)) {
            const midi = /^-?\d+$/.test(rawKey) ? parseInt(rawKey, 10) : noteToMidi(rawKey);
            if (typeof midi !== "number" || isNaN(midi)) continue;

            const fullUrl = baseUrl ? baseUrl + path : path;

            let entry = Motif.sampleRegistry.get(fullUrl);
            let bufPromise;
            if (entry && typeof entry === "object" && typeof entry.getChannelData === "function") {
                bufPromise = Promise.resolve(entry);
            } else if (typeof entry === "function") {
                try {
                    const buf = entry();
                    Motif.sampleRegistry.set(fullUrl, buf);
                    bufPromise = Promise.resolve(buf);
                } catch (err) {
                    bufPromise = Promise.reject(err);
                }
            } else {
                const loadPath = typeof entry === "string" ? entry : fullUrl;
                bufPromise = Motif._loadAndCacheBuffer(loadPath);
                if (entry !== undefined) {
                    bufPromise = bufPromise.then(buf => {
                        Motif.sampleRegistry.set(fullUrl, buf);
                        return buf;
                    });
                }
            }

            const localMidi = midi;
            loads.push(bufPromise.then(buf => {
                buffers.set(localMidi, buf);
            }).catch(err => {
                console.error(`[Motif] Failed to load sampler zone "${rawKey}" from "${fullUrl}":`, err?.message || err);
            }));
        }

        this._samplerLoading = Promise.all(loads).then(() => {
            if (this._samplerBuffers !== buffers) return;
            this._samplerKeys = [...buffers.keys()].sort((a, b) => a - b);
            this._sourcePending = false;
            notifySourceReadinessChange();
        });

        this._sourcePending = true;
        notifySourceReadinessChange();

        return this;
    },

    /**
     * Binary searches for the nearest sampler MIDI key zone available.
     * @param {number} targetMidi - Desired MIDI note value.
     * @returns {number|null} The closest available MIDI key value.
     * @private
     */
    _findNearestSamplerKey(targetMidi) {
        const keys = this._samplerKeys;
        if (!keys || keys.length === 0) return null;

        let low = 0;
        let high = keys.length - 1;

        if (targetMidi <= keys[low]) return keys[low];
        if (targetMidi >= keys[high]) return keys[high];

        // Binary search to find closest key in sorted keys array
        while (low <= high) {
            const mid = (low + high) >> 1;
            const midVal = keys[mid];

            if (midVal === targetMidi) return midVal;

            if (targetMidi < midVal) {
                if (mid > 0 && targetMidi > keys[mid - 1]) {
                    return Math.abs(keys[mid - 1] - targetMidi) < Math.abs(midVal - targetMidi)
                        ? keys[mid - 1]
                        : midVal;
                }
                high = mid - 1;
            } else {
                if (mid < keys.length - 1 && targetMidi < keys[mid + 1]) {
                    return Math.abs(midVal - targetMidi) < Math.abs(keys[mid + 1] - targetMidi)
                        ? midVal
                        : keys[mid + 1];
                }
                low = mid + 1;
            }
        }

        return keys[low];
    },

    /**
     * Configure the per-note ADSR and select linear or exponential decay/release.
     * @param {Object} options - Envelope ADSR configurations.
     * @returns {TrackVoiceManager} this
     */
    envelope(options) {
        if (options?.curve !== undefined && options.curve !== "linear" && options.curve !== "exponential") {
            throw new TypeError("envelope() curve must be 'linear' or 'exponential'.");
        }
        this._envelope = options || null;
        return this;
    },

    /** Set note intensity, or a repeating pattern on the top-level rhythmic grid. */
    velocity(value) {
        if (Array.isArray(value)) {
            if (!value.length) throw new RangeError("velocity pattern must contain at least one value.");
            // Array.from visits holes as undefined and only assigns after every value validates.
            this._velocity = Array.from(value, checkVelocity);
        } else {
            this._velocity = value === null ? 1 : checkVelocity(value);
        }
        return this;
    },

    _eventVelocity(event) {
        if (event?.velocity !== undefined) return checkVelocity(event.velocity);
        if (!Array.isArray(this._velocity)) return this._velocity;
        const step = event?.velocityStep ?? Math.floor((event?.startTime ?? 0) * this._patternTopLevelSteps + 1e-9);
        const length = this._velocity.length;
        return this._velocity[(step % length + length) % length];
    },

    /** Let an untied plain sample play to the end of its pitched buffer. */
    oneShot(enabled = true) {
        if (typeof enabled !== "boolean") throw new TypeError("oneShot() requires a boolean.");
        this._oneShot = enabled;
        return this;
    },

    /**
     * Configures max voice limits and voice stealing modes.
     * @param {number} count - Max simultaneous voice counts.
     * @param {string} [mode='none'] - Voice stealing mode ('none', 'oldest', 'quietest').
     * @returns {TrackVoiceManager} this
     */
    voices(count, mode) {
        this._voiceLimit = (count !== undefined && count !== null) ? count : Infinity;
        this._voiceMode = mode || "none";
        return this;
    },

    /**
     * Mathematically chops/slices loaded audio samples into equal segments.
     * @param {number} slices - Total number of slice regions.
     * @returns {TrackVoiceManager} this
     */
    chop(slices) {
        this._slices = Number.isInteger(slices) && slices > 0 ? slices : null;
        return this;
    },

    /**
     * Schedules a nested slice-index rhythm independently of its note pitches.
     * @param {Array| null} sliceIndices - Nested integer indices and null rests; null clears slice scheduling.
     * @returns {TrackVoiceManager} this
     */
    pattern(sliceIndices) {
        const validate = value => {
            if (Array.isArray(value)) {
                for (const item of value) validate(item);
                return;
            }
            if (value !== null && !Number.isInteger(value)) throw new Error("pattern() requires integer slice indices, rests, or nested arrays.");
        };
        if (sliceIndices !== null && !Array.isArray(sliceIndices)) throw new Error("pattern() requires an array or null.");
        validate(sliceIndices);
        this._sliceIndices = sliceIndices === null ? null : structuredClone(sliceIndices);
        this._setPatternEvents(this._notePattern ?? this._freqPattern);
        return this;
    },

    /**
     * Dynamically stretches/compresses playback rates to fit specific bar duration bounds.
     * @param {string|number} duration - Bar fraction or second duration to stretch to.
     * @returns {TrackVoiceManager} this
     */
    fit(duration, options = {}) {
        this._fitDuration = duration;
        this._fitOptions = { mode: "stretch", ...options };
        return this;
    },

    /**
     * Isolates a single channel slice from stereophonic buffers.
     * @param {AudioBuffer} buffer - Stereophonic source audio buffer.
     * @param {number} channel - Target channel index.
     * @returns {AudioBuffer} Monophonic audio buffer.
     * @private
     */
    _getMonoBuffer(buffer, channel) {
        if (!buffer || buffer.numberOfChannels <= channel) return buffer;
        if (!this._monoBufferCache) this._monoBufferCache = new WeakMap();

        let perChannel = this._monoBufferCache.get(buffer);
        if (perChannel && perChannel.has(channel)) return perChannel.get(channel);

        const ctx = Motif.ctx;
        const mono = ctx.createBuffer(1, buffer.length, buffer.sampleRate);
        mono.copyToChannel(buffer.getChannelData(channel), 0);

        if (!perChannel) {
            perChannel = new Map();
            this._monoBufferCache.set(buffer, perChannel);
        }
        perChannel.set(channel, mono);
        return mono;
    },

    /**
     * Posts an AudioBuffer's channel data to a granular-stretcher worklet node
     * using a transfer list (zero-copy handoff of the throwaway copy) instead
     * of an implicit structured-clone copy of the whole sample. A fresh copy
     * is still made per note: a real transfer list detaches the transferred
     * ArrayBuffers, so nothing can be cached and reused across notes without
     * a worklet-side retention scheme. The source AudioBuffer itself is never
     * mutated - only the throwaway copy is transferred.
     * @param {AudioWorkletNode} source - Granular worklet voice node.
     * @param {AudioBuffer} buffer - Decoded source audio buffer.
     * @private
     */
    _postGranularChannels(source, buffer) {
        const left = Float32Array.from(buffer.getChannelData(0));
        const right = buffer.numberOfChannels > 1
            ? Float32Array.from(buffer.getChannelData(1))
            : left;

        // Same ArrayBuffer must not appear twice in a transfer list (mono case).
        const transfer = right === left ? [left.buffer] : [left.buffer, right.buffer];
        source.port.postMessage({
            leftBuffer: left,
            rightBuffer: right,
            bufferSampleRate: buffer.sampleRate,
        }, transfer);
    },

    /**
     * Disconnects and deletes completed scheduling voices from the pool.
     * @private
     */
    _cleanupActiveVoices() {
        if (!this._activeVoices) return;
        const now = Motif.ctx.currentTime;
        for (const voice of this._retiredVoices || []) {
            if (voice.endTime > now) continue;
            safeDisconnect(voice.oscillator);
            safeDisconnect(voice.gainNode);
            this._retiredVoices.delete(voice);
        }
        for (const [key, voice] of this._activeVoices.entries()) {
            if (voice.endTime <= now) {
                safeDisconnect(voice.oscillator);
                safeDisconnect(voice.gainNode);
                this._activeVoices.delete(key);
            }
        }
    },

    _reserveVoice(startTime) {
        this._cleanupActiveVoices();
        if (!(this._activeVoices.size >= this._voiceLimit)) return true;

        // A lookahead window can contain several non-overlapping notes. Keep
        // their audio connected until rendered without counting expired gates
        // against a later onset. A pending tie still owns its boundary.
        for (const [key, voice] of this._activeVoices) {
            const gated = voice.endTime > startTime || (voice.endTime === startTime && voice.tieTargets?.length);
            if (gated && startTime < (voice.bufferEndTime ?? Infinity)) continue;
            this._retiredVoices.add(voice);
            this._activeVoices.delete(key);
        }
        if (this._activeVoices.size < this._voiceLimit) return true;
        if (this._voiceMode !== "none") this._stealVoice(this._voiceMode, startTime);
        return this._activeVoices.size < this._voiceLimit;
    },

    /**
     * Terminates and steals an active scheduling voice using the configured policy.
     * @param {string} mode - Stealing mode ('oldest', 'quietest').
     * @param {number} [targetStartTime] - Requested start time of the new voice.
     * @private
     */
    _stealVoice(mode, targetStartTime) {
        if (!this._activeVoices || (mode !== "oldest" && mode !== "quietest")) return;
        const ctx = Motif.ctx;
        const onset = targetStartTime ?? ctx.currentTime;
        let targetKey = null;
        let targetVoice = null;
        let bestScore = Infinity;
        for (const [key, voice] of this._activeVoices) {
            // Simultaneous chord notes keep their slots in order of submission.
            if (targetStartTime !== undefined && Math.abs(voice.startTime - onset) < 1e-6) continue;
            const score = mode === "oldest" ? voice.startTime : scheduledVoiceGain(voice, onset);
            if (score < bestScore || (score === bestScore && targetVoice && voice.startTime < targetVoice.startTime)) {
                bestScore = score;
                targetKey = key;
                targetVoice = voice;
            }
        }
        if (!targetVoice) return;

        let stopTime = Math.max(ctx.currentTime, Math.min(targetVoice.endTime, onset));
        const fadeFrom = Math.max(ctx.currentTime, targetVoice.startTime, stopTime - STEAL_FADE);
        const gain = targetVoice.gainNode.gain;
        if (targetVoice.gainShape && stopTime > targetVoice.startTime && stopTime < targetVoice.endTime &&
            typeof gain?.linearRampToValueAtTime === "function" &&
            (gain.cancelAndHoldAtTime || gain.cancelScheduledValues)) {
            // Lookahead normally lets the fade finish at the incoming onset.
            // An immediate steal gets the remaining milliseconds after it.
            if (fadeFrom > stopTime - STEAL_FADE) stopTime = Math.min(targetVoice.endTime, fadeFrom + STEAL_FADE);
            const level = scheduledVoiceGain(targetVoice, fadeFrom);
            holdGainAt(targetVoice, fadeFrom);
            gain.setValueAtTime(level, fadeFrom);
            gain.linearRampToValueAtTime(0, stopTime);
        }
        safeStop(targetVoice.oscillator, stopTime);
        targetVoice.endTime = stopTime;

        // Free capacity now and retain routing until the audio clock reaches the cutoff.
        this._retiredVoices.add(targetVoice);
        this._activeVoices.delete(targetKey);
        this._cleanupActiveVoices();
    },

    /**
     * Creates and connects standard or custom (pluck, fm, noise) audio nodes.
     * @param {string} type - Synthesis type name.
     * @param {number} hz - Base frequency in Hertz.
     * @param {number|null} hzTo - Glide target frequency in Hertz.
     * @param {boolean} isRamp - True to enable slide glides.
     * @param {number} startTime - Start time in seconds.
     * @param {number} duration - Pitch glide duration in seconds, independent of the note gate.
     * @returns {Object} Wrapper object containing node outputs, start, stop and disconnect.
     * @private
     */
    _createVoiceSource(type, hz, hzTo, isRamp, startTime, duration, velocity = 1) {
        const ctx = Motif.ctx;
        let nodes = [];
        let output;

        if (type === "noise") {
            const source = ctx.createBufferSource();
            source.buffer = getNoiseBuffer(ctx);
            source.loop = true;
            nodes = [source];
            output = source;
        } else if (type === "fm") {
            const carrier = ctx.createOscillator();
            const modulator = ctx.createOscillator();
            const modGain = ctx.createGain();

            carrier.type = "sine";
            modulator.type = "sine";

            const ratio = 2.0;
            const index = hz * 2.0;

            modulator.frequency.setValueAtTime(hz * ratio, startTime);
            modGain.gain.setValueAtTime(index, startTime);
            carrier.frequency.setValueAtTime(hz, startTime);

            if (isRamp && hzTo !== null && !isNaN(hzTo)) {
                carrier.frequency.linearRampToValueAtTime(hzTo, startTime + duration);
                modulator.frequency.linearRampToValueAtTime(hzTo * ratio, startTime + duration);
                modGain.gain.linearRampToValueAtTime(hzTo * 2.0, startTime + duration);
            }

            modulator.connect(modGain);
            modGain.connect(carrier.frequency);

            nodes = [carrier, modulator];
            output = carrier;
        } else if (type === "pluck") {
            const osc = ctx.createOscillator();
            osc.type = "sawtooth";
            osc.frequency.setValueAtTime(hz, startTime);
            if (isRamp && hzTo !== null && !isNaN(hzTo)) {
                osc.frequency.linearRampToValueAtTime(hzTo, startTime + duration);
            }

            const filter = ctx.createBiquadFilter();
            filter.type = "lowpass";
            const sweepTime = 0.05;
            filter.frequency.setValueAtTime(hz * 15, startTime);
            filter.frequency.exponentialRampToValueAtTime(hz * 1.5, startTime + sweepTime);
            filter.Q.setValueAtTime(1.5, startTime);

            osc.connect(filter);
            nodes = [osc];
            output = filter;
        } else if (!["sine", "square", "sawtooth", "triangle", "saw"].includes(type) && Motif.synthRegistry && Motif.synthRegistry.has(type)) {
            const synth = Motif.synthRegistry.get(type);
            return this._createWorkletVoice(synth, hz, hzTo, isRamp, duration, null, velocity);
        } else {
            let oscType = type || "sine";
            if (oscType === "saw") oscType = "sawtooth";
            const VALID_OSC_TYPES = ["sine", "square", "sawtooth", "triangle"];
            if (!VALID_OSC_TYPES.includes(oscType)) {
                console.error(`[Motif] Unknown synth type '${type}' — not in synthRegistry and not a valid oscillator type. Did you mean .sample('${type}')?`);
                return null;
            }
            const osc = ctx.createOscillator();
            osc.type = oscType;

            osc.frequency.setValueAtTime(hz, startTime);
            if (isRamp && hzTo !== null && !isNaN(hzTo)) {
                osc.frequency.linearRampToValueAtTime(hzTo, startTime + duration);
            }
            nodes = [osc];
            output = osc;
        }

        const wrapper = {
            output: output,
            start: (t) => nodes.forEach(n => {
                try {
                    n.start(t);
                } catch (e) {
                }
            }),
            stop: (t) => nodes.forEach(n => safeStop(n, t)),
            disconnect: () => {
                safeDisconnect(output);
                nodes.forEach(n => safeDisconnect(n));
            },
        };

        const primary = nodes[0];
        if (primary && primary.frequency) {
            Object.defineProperty(wrapper, "frequency", { get: () => primary.frequency });
        }
        if (primary && primary.detune) {
            Object.defineProperty(wrapper, "detune", { get: () => primary.detune });
        }

        return wrapper;
    },

    _createWorkletVoice(callback, hz, hzTo, isRamp, duration, inputSource = null, velocity = 1) {
        const ctx = Motif.ctx;
        ensureSynthWorklet(ctx);

        const code = callback.toString();
        const stereo = !inputSource && callback.stereo === true;
        // A split transform receives the isolated source for its physical speaker.
        // Ordinary mono generators always receive channel zero.
        const splitChannel = stereo || inputSource ? this._monoChannel : null;
        const outputGain = ctx.createGain();
        let voiceNode = null;
        let _startTime = null;
        let _endTime = null;
        let disconnected = false;

        const _createWorkletNode = () => {
            // If the note window has already elapsed by the time the worklet loaded, skip.
            if (disconnected || (_endTime !== null && _endTime <= ctx.currentTime)) {
                safeDisconnect(outputGain);
                return;
            }

            voiceNode = new AudioWorkletNode(ctx, "motif-synth-voice", {
                numberOfInputs: inputSource ? 1 : 0,
                numberOfOutputs: 1,
                outputChannelCount: [splitChannel == null ? 2 : 1],
            });

            voiceNode.port.postMessage({
                type: "REGISTER_SYNTH",
                code,
                transform: !!inputSource,
                stereo,
                firstChannel: splitChannel ?? 0,
                velocity,
            });

            if (_startTime !== null) {
                const freqParam = voiceNode.parameters.get("frequency");
                const schedAt = Math.max(_startTime, ctx.currentTime);
                const canGlide = isRamp && hzTo !== null && !isNaN(hzTo);
                const rampEnd = _startTime + duration;
                const progress = Math.min(1, Math.max(0, (schedAt - _startTime) / duration));
                freqParam.setValueAtTime(canGlide ? hz + (hzTo - hz) * progress : hz, schedAt);
                if (canGlide && schedAt < rampEnd) {
                    freqParam.linearRampToValueAtTime(hzTo, rampEnd);
                }
                voiceNode.port.postMessage({ type: "START", startTime: _startTime });
                if (_endTime !== null) {
                    voiceNode.port.postMessage({ type: "STOP_AT", endTime: _endTime });
                }
            }

            if (inputSource) (inputSource.output || inputSource).connect(voiceNode);
            voiceNode.connect(outputGain);
            voiceNode.port.onmessage = ({ data }) => {
                if (data.type === "VOICE_ENDED") {
                    safeDisconnect(voiceNode);
                    voiceNode = null;
                } else if (data.type === "SYNTH_ERROR") {
                    console.error(data.message);
                }
            };
        };

        if (_synthWorkletLoaded) {
            _createWorkletNode();
        } else {
            _synthWorkletPromise.then(_createWorkletNode).catch(() => {
            });
        }

        const wrapper = {
            output: outputGain,
            connect: (...args) => outputGain.connect(...args),
            start: (t, ...args) => {
                if (inputSource) inputSource.start(t, ...args);
                _startTime = t;
                if (voiceNode) {
                    const freqParam = voiceNode.parameters.get("frequency");
                    freqParam.setValueAtTime(hz, t);
                    if (isRamp && hzTo !== null && !isNaN(hzTo)) {
                        freqParam.linearRampToValueAtTime(hzTo, t + duration);
                    }
                    voiceNode.port.postMessage({ type: "START", startTime: t });
                }
            },
            stop: (t) => {
                if (inputSource) safeStop(inputSource, t);
                _endTime = t === undefined ? ctx.currentTime : t;
                if (voiceNode) {
                    if (t === undefined) {
                        voiceNode.port.postMessage({ type: "STOP" });
                    } else {
                        voiceNode.port.postMessage({ type: "STOP_AT", endTime: t });
                    }
                }
            },
            disconnect: () => {
                disconnected = true;
                if (inputSource) safeDisconnect(inputSource);
                if (voiceNode) {
                    safeDisconnect(voiceNode);
                    voiceNode = null;
                }
                safeDisconnect(outputGain);
            },
        };
        return wrapper;
    },

    _scheduleAdsrGain(voiceGain, startTime, duration, safeGainVal, isTied = false, releaseTime = startTime + duration) {
        const env = this._envelope;
        const attack = parseDurationToSeconds(env.attack !== undefined ? env.attack : CONSTANTS.ENVELOPE.DEFAULT_ATTACK, Motif.tempo, Motif.beatsPerBar);
        const decay = parseDurationToSeconds(env.decay !== undefined ? env.decay : CONSTANTS.ENVELOPE.DEFAULT_DECAY, Motif.tempo, Motif.beatsPerBar);
        const sustain = env.sustain !== undefined ? env.sustain : CONSTANTS.ENVELOPE.DEFAULT_SUSTAIN;
        const releaseSetting = env.release !== undefined ? env.release : CONSTANTS.ENVELOPE.DEFAULT_RELEASE;
        const release = parseDurationToSeconds(releaseSetting, Motif.tempo, Motif.beatsPerBar);

        const linear = env.curve === "linear";
        const peakVal = safeGainVal;
        const initial = linear ? 0 : ENVELOPE_FLOOR;
        const sustainLevel = Math.max(initial, sustain);
        const sustainVal = sustainLevel * safeGainVal;
        const off = startTime + duration;

        const attackEnd = startTime + attack;
        const decayEnd = attackEnd + decay;
        const shape = { attack, decay, initial, sustain: sustainLevel, releaseSetting, gateEnd: off, linear };
        const valAtOff = safeGainVal * onsetLevelAt(shape, duration);

        // Truncate each phase with its original ramp type. A set at note-off
        // before an untruncated endpoint would erase the preceding interpolation.
        voiceGain.gain.setValueAtTime(initial * safeGainVal, startTime);
        if (attack > 0) {
            voiceGain.gain.linearRampToValueAtTime(off < attackEnd ? valAtOff : peakVal, Math.min(off, attackEnd));
        } else {
            voiceGain.gain.setValueAtTime(peakVal, startTime);
        }
        if (off >= attackEnd) {
            if (decay > 0) {
                rampGainTo(voiceGain.gain, off < decayEnd ? valAtOff : sustainVal, Math.min(off, decayEnd), linear);
            } else {
                voiceGain.gain.setValueAtTime(sustainVal, attackEnd);
            }
        }
        if (releaseTime > off || off >= decayEnd) {
            voiceGain.gain.setValueAtTime(valAtOff, releaseTime);
        }
        scheduleRelease(voiceGain.gain, safeGainVal, releaseTime, release, linear);
        return { duration: releaseTime - startTime + release, holdValue: valAtOff, shape };
    },

    _scheduleVoiceGain(voiceGain, start, duration, level, releaseTime, buffer, oneShot = false) {
        if (this._envelope) {
            return this._scheduleAdsrGain(voiceGain, start, duration, level, false, releaseTime);
        }
        const gain = voiceGain.gain;
        const attack = !buffer && typeof gain.linearRampToValueAtTime === "function"
            ? Math.min(duration, DEFAULT_SYNTH_ATTACK) : 0;
        const shape = { attack, decay: 0, initial: 0, sustain: 1, gateEnd: start + duration };
        gain.setValueAtTime(attack ? 0 : level, start);
        if (attack) gain.linearRampToValueAtTime(level, start + attack);

        if (oneShot) return { duration, holdValue: level, shape };
        const release = buffer
            ? (this._useSampler ? parseDurationToSeconds(this._samplerRelease, Motif.tempo, Motif.beatsPerBar) : .005)
            : .015;
        gain.setValueAtTime(level, releaseTime);
        if (release > 0) gain.exponentialRampToValueAtTime?.(ENVELOPE_FLOOR * level, releaseTime + release);
        gain.setValueAtTime(0, releaseTime + release);
        return { duration: releaseTime - start + release, holdValue: level, shape };
    },

    /**
     * Allocates a buffer source node to play decoded audio samples with custom envelopes.
     * @param {AudioBuffer} buffer - Decoded AudioBuffer.
     * @param {number} startTime - Absolute startTime in seconds.
     * @param {number} duration - Playback duration in seconds.
     * @param {number} [playbackRate=1.0] - Playback rate stretching multiplier.
     * @param {Object} [event=null] - The source scheduling event structure.
     * @private
     */
    _playAudioBuffer(buffer, startTime, duration, playbackRate = 1.0, event = null) {
        const ctx = Motif.ctx;
        const velocity = this._eventVelocity(event);
        if (velocity === 0 || !this._reserveVoice(startTime)) return;

        let source;
        const useGranular = !!(this._fitDuration && this._fitOptions && this._fitOptions.mode === "stretch" && typeof AudioWorkletNode !== "undefined");

        if (useGranular) {
            source = new AudioWorkletNode(ctx, "granular-stretcher", {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [2],
            });
            let stretchFactor = 1.0;
            let pitchRatio = 1.0;
            const targetSecs = parseDurationToSeconds(this._fitDuration, Motif.tempo, Motif.beatsPerBar);
            if (targetSecs > 0 && buffer.duration > 0) {
                const baseRate = buffer.duration / targetSecs;
                stretchFactor = 1.0 / baseRate;
                pitchRatio = playbackRate / baseRate;
            }

            source.parameters.get("stretchFactor").setValueAtTime(stretchFactor, startTime);
            source.parameters.get("pitchRatio").setValueAtTime(pitchRatio, startTime);

            if (this._fitOptions.grainSize !== undefined) {
                source.parameters.get("grainSize").setValueAtTime(this._fitOptions.grainSize, startTime);
            }
            if (this._fitOptions.overlap !== undefined) {
                source.parameters.get("overlap").setValueAtTime(this._fitOptions.overlap, startTime);
            }

            const granularBuffer = this._monoChannel === null || this._monoChannel === undefined
                ? buffer
                : this._getMonoBuffer(buffer, this._monoChannel);
            this._postGranularChannels(source, granularBuffer);

            source.playbackRate = {
                setValueAtTime: (val, time) => {
                },
                value: 1.0,
            };
            source.start = (t, offset = 0, dur) => {
                const msg = { type: "START", startTime: t, offset };
                if (dur !== undefined) msg.duration = dur;
                source.port.postMessage(msg);
            };
            source.stop = (t) => {
                if (t === undefined) {
                    source.port.postMessage({ type: "STOP" });
                } else {
                    source.port.postMessage({ type: "STOP_AT", endTime: t });
                }
            };
        } else {
            source = ctx.createBufferSource();
            source.buffer = this._monoChannel === null || this._monoChannel === undefined
                ? buffer
                : this._getMonoBuffer(buffer, this._monoChannel);

            if (source.playbackRate && typeof source.playbackRate.setValueAtTime === "function") {
                source.playbackRate.setValueAtTime(playbackRate, startTime);
            } else if (source.playbackRate) {
                source.playbackRate.value = playbackRate;
            }
        }

        const voiceGain = ctx.createGain();
        const naturalDuration = buffer.duration / playbackRate;
        const oneShot = this._oneShot && this._useSample && !this._envelope && !event?.tied &&
            !this._slices && this._sliceIndices === null && !this._fitDuration &&
            Number.isFinite(naturalDuration) && naturalDuration > 0;
        if (oneShot) duration = naturalDuration;
        const releaseTime = oneShot ? startTime + duration : Math.max(startTime + duration, event?.tieReleaseTime || 0);
        const envelope = this._scheduleVoiceGain(voiceGain, startTime, duration, velocity, releaseTime, true, oneShot);
        const actualDuration = envelope.duration;

        if (this._dspCallback) {
            const note = event?.value;
            const hz = this._freqPattern ? Number(note) : midiToHz(note === true ? 60 : note);
            source = this._createWorkletVoice(this._dspCallback, Number.isFinite(hz) ? hz : 440, null, false, duration, source, velocity);
        }
        source.connect(voiceGain);
        voiceGain.connect(this.trackInputNode);

        const sliced = this._slices && buffer === this._sampleBuffer && event;
        const nativeBuffer = !useGranular && !this._dspCallback && playbackRate > 0;
        let bufferEndTime = nativeBuffer ? startTime + naturalDuration : Infinity;
        if (sliced) {
            const sliceDuration = buffer.duration / this._slices;
            let sliceIndex = 0;

            if (event.sliceIndex !== undefined && event.sliceIndex !== null) {
                sliceIndex = event.sliceIndex;
            } else if (typeof event.value === "number") {
                sliceIndex = event.value % this._slices;
            } else {
                sliceIndex = event.index ?? 0;
            }

            sliceIndex = ((sliceIndex % this._slices) + this._slices) % this._slices;

            const offset = sliceIndex * sliceDuration;
            source.start(startTime, offset, sliceDuration);
            const baseRate = buffer.duration / parseDurationToSeconds(this._fitDuration, Motif.tempo, Motif.beatsPerBar);
            const realSliceDuration = sliceDuration / (useGranular ? baseRate : playbackRate);
            safeStop(source, startTime + Math.min(actualDuration, realSliceDuration));
            // This stop cuts the whole slice, including any generating transform.
            // A Tie can replace the stop, but cannot extend a native buffer's data.
            if (realSliceDuration > 0 && (nativeBuffer || !event.tied)) bufferEndTime = startTime + realSliceDuration;
        } else {
            source.start(startTime);
            safeStop(source, startTime + actualDuration);
        }

        const voiceKey = Symbol("voice");
        this._activeVoices.set(voiceKey, {
            oscillator: source,
            gainNode: voiceGain,
            startTime,
            endTime: startTime + actualDuration,
            bufferEndTime,
            gainValue: velocity,
            gainShape: envelope.shape,
            tieTargets: event?.tieTargets,
            tieCycle: event?.tieCycle,
            tieEndTime: startTime + duration,
            tieReleaseTime: releaseTime,
            tieGainValue: envelope.holdValue,
        });

        for (const cb of this._sidechainListeners) cb(startTime);
    },

    _scheduleTieRelease(voice, holdTime, releaseTime) {
        const gain = voice.gainNode.gain;
        holdGainAt(voice, holdTime);
        gain.setValueAtTime(voice.tieGainValue, holdTime);
        gain.setValueAtTime(voice.tieGainValue, releaseTime);
        // A Tie uses the note's own setting. Musical durations follow the tempo at resubmission.
        const release = parseDurationToSeconds(voice.gainShape?.releaseSetting, Motif.tempo, Motif.beatsPerBar);
        scheduleRelease(gain, voice.gainValue, releaseTime, release, voice.gainShape?.linear);
        if (voice.gainShape) voice.gainShape.gateEnd = Math.min(holdTime, voice.gainShape.gateEnd);
        voice.tieReleaseTime = releaseTime;
        voice.endTime = releaseTime + release;
        safeStop(voice.oscillator, voice.endTime);
    },

    /**
     * Entry dispatcher allocating audio synthesis oscillators, buffers, or sample zones.
     * @param {Object} event - The flat parsed event to play.
     * @param {number} startTime - Absolute startTime in seconds.
     * @param {number} duration - Playback duration in seconds.
     * @private
     */
    _playEvent(event, startTime, duration) {
        if (event.value === null || event.value === undefined) return;
        if (duration <= 0) return;

        const ctx = Motif.ctx;

        if (typeof event.value === "object" && !event.value.isRamp && event.value.type && event.value.type !== "Parallel" && event.value.value !== undefined) {
            const param = this._resolveParam(event.value.type);
            if (param) {
                const isGainType = event.value.type === "volume" || event.value.type === "gain";
                const mapValueFn = isGainType ? (val) => (val === -Infinity ? 0 : Math.pow(10, val / 20)) : null;
                applyParamModulation(this, param, event.value.value, `_${event.value.type}Modulator`, mapValueFn, duration, startTime);
                return;
            }
        }

        if (event.value === Tie) {
            for (const activeVoice of this._activeVoices.values()) {
                if (activeVoice.tieCycle !== event.tieCycle || !activeVoice.tieTargets?.includes(event.tieId)) continue;
                activeVoice.tieTargets = [
                    ...activeVoice.tieTargets.filter(id => id !== event.tieId),
                    ...(event.tieTargets || []),
                ];
                const off = Math.max(activeVoice.tieEndTime || 0, startTime + duration);
                activeVoice.tieEndTime = off;

                // Keep a finite fallback stop. A continuation must replace it before
                // the gate ends, so a removed or missed Tie cannot hold forever.
                this._scheduleTieRelease(activeVoice, startTime, Math.max(off, event.tieReleaseTime || 0));
            }
            return;
        }

        if (this._scaleRoot !== undefined && !this._freqPattern && !event.nativeSlicePitch) {
            const mapDegree = value => typeof value === "number" && !isNaN(value)
                ? degreeToMidi(value, this._scaleRoot, this._scaleName || "major")
                : value;
            event = {
                ...event,
                value: event.value?.isRamp
                    ? {
                        ...event.value,
                        from: mapDegree(event.value.from),
                        to: mapDegree(event.value.to),
                    }
                    : mapDegree(event.value),
            };
        }

        if (event.value?.isRamp && (this._useSample || this._useSampler || this._synthType === "noise")) {
            throw new Error(`[Motif] Pitch Ramp requires a pitched synth; samples, samplers, and noise are unsupported on track "${this.id}".`);
        }

        if (this._useSampler) {
            return this._playSamplerEvent(event, startTime, duration);
        }

        if (this._useSample) {
            return this._playSampleEvent(event, startTime, duration);
        }

        let hz;
        let hzTo = null;
        let glideDuration = duration;
        let isRamp = Boolean(event.value && event.value.isRamp);

        if (isRamp) {
            const ramp = event.value;
            if (ramp.duration !== undefined) {
                const beats = musicalDurationBeats(ramp.duration, Motif.beatsPerBar);
                const requestedDuration = beats === null
                    ? parseDurationToSeconds(ramp.duration, Motif.tempo, Motif.beatsPerBar)
                    : Motif._timeAtBeat(Motif._beatAtTime(startTime) + beats) - startTime;
                if (!Number.isFinite(requestedDuration) || requestedDuration <= 0) {
                    throw new Error(`[Motif] Pitch Ramp duration must be finite and positive on track "${this.id}".`);
                }
                glideDuration = Math.min(duration, requestedDuration);
            }
            if (this._freqPattern) {
                hz = typeof ramp.from === "number" ? ramp.from : parseFloat(ramp.from);
                hzTo = typeof ramp.to === "number" ? ramp.to : parseFloat(ramp.to);
            } else if (this._tuningSystem) {
                hz = this._convertToTuningHz(ramp.from);
                hzTo = this._convertToTuningHz(ramp.to);
            } else {
                hz = midiToHz(ramp.from === true ? "C3" : ramp.from);
                hzTo = midiToHz(ramp.to === true ? "C3" : ramp.to);
            }
        } else {
            if (this._freqPattern) {
                hz = typeof event.value === "number" ? event.value : parseFloat(event.value);
            } else if (this._tuningSystem) {
                hz = this._convertToTuningHz(event.value);
            } else {
                let noteVal = event.value;
                if (noteVal === true) noteVal = "C3";
                hz = midiToHz(noteVal);
            }
        }

        if (typeof hz !== "number" || isNaN(hz)) return;

        const velocity = this._eventVelocity(event);
        if (velocity === 0 || !this._reserveVoice(startTime)) return;

        let voice = this._createVoiceSource(this._synthType, hz, hzTo, isRamp, startTime, glideDuration, velocity);
        if (voice && this._dspCallback) {
            voice = this._createWorkletVoice(this._dspCallback, hz, hzTo, isRamp, glideDuration, voice, velocity);
        }
        if (!voice) return;
        const voiceGain = ctx.createGain();
        const releaseTime = Math.max(startTime + duration, event?.tieReleaseTime || 0);
        const envelope = this._scheduleVoiceGain(voiceGain, startTime, duration, velocity, releaseTime, false);
        const actualDuration = envelope.duration;

        voice.output.connect(voiceGain);
        voiceGain.connect(this.trackInputNode);
        voice.start(startTime);
        voice.stop(startTime + actualDuration);

        const voiceKey = Symbol("voice");
        this._activeVoices.set(voiceKey, {
            oscillator: voice,
            gainNode: voiceGain,
            startTime,
            endTime: startTime + actualDuration,
            gainValue: velocity,
            gainShape: envelope.shape,
            tieTargets: event?.tieTargets,
            tieCycle: event?.tieCycle,
            tieEndTime: startTime + duration,
            tieReleaseTime: releaseTime,
            tieGainValue: envelope.holdValue,
        });

        for (const cb of this._sidechainListeners) cb(startTime);
    },

    /**
     * Resolves key maps and routes multi-sampled sampler audio buffers.
     * @param {Object} event - The flat parsed event.
     * @param {number} startTime - Absolute startTime in seconds.
     * @param {number} duration - Step duration in seconds.
     * @private
     */
    _playSamplerEvent(event, startTime, duration) {
        let targetMidi;
        if (this._freqPattern) {
            const hz = typeof event.value === "number" ? event.value : parseFloat(event.value);
            if (!Number.isFinite(hz) || hz <= 0) return;

            targetMidi = 69 + 12 * Math.log2(hz / 440);
        } else {
            targetMidi = typeof event.value === "number" ? event.value : noteToMidi(event.value);
        }
        if (!Number.isFinite(targetMidi)) return;

        const sourceKey = this._findNearestSamplerKey(targetMidi);
        if (sourceKey === null) return;

        const buffer = this._samplerBuffers.get(sourceKey);
        if (!buffer) return;

        let fitMultiplier = 1.0;
        if (this._fitDuration && buffer) {
            const targetSecs = parseDurationToSeconds(this._fitDuration, Motif.tempo, Motif.beatsPerBar);
            if (targetSecs > 0) {
                fitMultiplier = buffer.duration / targetSecs;
            }
        }

        const playbackRate = fitMultiplier * Math.pow(2, (targetMidi - sourceKey) / 12);
        if (!Number.isFinite(playbackRate) || playbackRate <= 0) return;

        this._playAudioBuffer(buffer, startTime, duration, playbackRate, event);
    },

    /**
     * Customizes and routes single sample file audio buffers.
     * @param {Object} event - The flat parsed event.
     * @param {number} startTime - Absolute startTime in seconds.
     * @param {number} duration - Step duration in seconds.
     * @private
     */
    _playSampleEvent(event, startTime, duration) {
        if (!this._sampleBuffer) return;

        let baseRate = 1.0;
        if (this._fitDuration && this._sampleBuffer) {
            const targetSecs = parseDurationToSeconds(this._fitDuration, Motif.tempo, Motif.beatsPerBar);
            if (targetSecs > 0) {
                baseRate = this._sampleBuffer.duration / targetSecs;
            }
        }

        let playbackRate = baseRate;
        if (this._notePattern !== null || this._sliceIndices !== null && this._freqPattern === null) {
            const midi = noteToMidi(event.value);
            if (typeof midi === "number" && !isNaN(midi)) {
                playbackRate = baseRate * Math.pow(2, (midi - 60) / 12);
            }
        } else if (this._freqPattern) {
            const hz = typeof event.value === "number" ? event.value : parseFloat(event.value);
            if (typeof hz === "number" && !isNaN(hz)) {
                playbackRate = baseRate * (hz / midiToHz(60));
            }
        }

        this._playAudioBuffer(this._sampleBuffer, startTime, duration, playbackRate, event);
    },

    /**
     * Terminate all active voices playing on this track.
     */
    _stopAllVoices() {
        if (typeof this._resetScheduling === "function") {
            this._resetScheduling();
        }
    },
};
