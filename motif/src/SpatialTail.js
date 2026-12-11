import { resetSpatialEffects } from "./SpatialEffects.js";

// Current scores keep the built-in five-millisecond sample gate release at
// their boundary even when a short slice has already run out of samples.
const sampleGateFade = .005;

// A DynamicsCompressorNode buffers six milliseconds. Quantize upward to a
// render block for implementations that deliver its lookahead in blocks.
export function compressorLookahead(rate) {
    return rate > 0 ? Math.ceil(.006 * rate / 128) * 128 / rate : .006;
}

function busLatency(bus, compressorDelay) {
    const firstEcho = bus._isInternalDelayBus ? bus.feedbackDelayNode.delayTime.value : 0;
    return firstEcho + (bus.compressorNode ? compressorDelay : 0);
}

function hasInserts(owner) {
    return owner._chorus || owner._reverb;
}

function voiceEnd(voice, retirement) {
    const end = Math.min(voice.endTime, voice.bufferEndTime ?? Infinity, retirement);
    return Number.isFinite(end) && end > voice.startTime ? end : -Infinity;
}

function insertEnd(owner, inputEnd, includeMuted = false) {
    const chorusEnd = owner._chorus?.tailEnd(inputEnd, includeMuted) ?? inputEnd;
    return owner._reverb?.tailEnd(chorusEnd, includeMuted) ?? chorusEnd;
}

function faderOpen(owner) {
    if (owner._isMuted) return false;
    const param = owner.volumeNode?.gain;
    if (!param || param.value !== 0 || owner._volumeModulator) return true;
    for (const binding of owner._modulators?.values() || []) {
        if (binding.param === param) return true;
    }
    return false;
}

function inputOpen(track) {
    return track._gainLevel !== 0 || track.trackInputNode?.gain.value !== 0 ||
        track._scheduledRamps?.some(ramp => !ramp.overridden) || track._gainRampsQueue?.length;
}

// Each registered track (including a split side) has one serial insert chain
// and zero or more direct auxiliary sends. A bus has no outgoing send.
export class SpatialTails {
    constructor() {
        this.submitted = new WeakSet();
        this.sources = new WeakMap();
        this.openOutputs = new WeakSet();
        this.buses = new Map();
        this.arrangementOrigins = new WeakMap();
        this.previousTime = -Infinity;
        this.lastMasterInput = -Infinity;
        this.projectedReturnEnd = -Infinity;
        this.sampleFadeEnd = -Infinity;
    }

    // Called just before normal pool cleanup, including on a late tick that
    // never observed the voice while it was sounding.
    beforeCleanup(track, now) {
        const retirement = track._retireAt ?? Infinity;
        let last = -Infinity;
        for (const pool of [track._activeVoices, track._retiredVoices]) {
            for (const voice of pool?.values() || []) {
                if (voice.endTime <= now) last = Math.max(last, voiceEnd(voice, retirement));
            }
        }
        if (last === -Infinity) return;
        this.submitted.add(track);
        if (inputOpen(track)) this.sources.set(track, Math.max(this.sources.get(track) ?? -Infinity, last));
    }

    rememberArrangement(sections, track, bus, heard) {
        if (!sections || this.arrangementOrigins.has(sections) || !faderOpen(bus) || insertEnd(bus, heard) <= heard) return;
        while (track._splitParent) track = track._splitParent;
        if (track._playbackStartTime == null || !track._activeSegments.some(s => s.stopBeat > s.startBeat) ||
            !track._activeSegments.every(s => Number.isFinite(s.stop)) ||
            !sections.some(s => Array.isArray(s.tracks) && s.tracks.includes(track))) return;
        this.arrangementOrigins.set(sections, track._playbackStartTime);
    }

    trackEnd(track, now, sections, compressorDelay, declaration = track) {
        if (track._disposed) return -Infinity;
        const retirement = track._retireAt ?? Infinity;
        const open = inputOpen(track);
        let sourceEnd = this.sources.get(track) ?? -Infinity;
        let submittedEnd = -Infinity;
        for (const pool of [track._activeVoices, track._retiredVoices]) {
            for (const voice of pool?.values() || []) {
                const end = voiceEnd(voice, retirement);
                submittedEnd = Math.max(submittedEnd, end);
                if (open && voice.startTime <= now) sourceEnd = Math.max(sourceEnd, end);
                if (retirement === Infinity && voice.bufferEndTime < voice.endTime && voice.tieReleaseTime <= now) {
                    this.sampleFadeEnd = Math.max(this.sampleFadeEnd, Math.min(voice.endTime, voice.tieReleaseTime + sampleGateFade));
                }
            }
        }
        if (submittedEnd !== -Infinity) this.submitted.add(track);
        // A finite replacement emptied with note([]) can finish after the
        // voices submitted by its outgoing declaration or split side drain.
        if (declaration !== track && this.submitted.has(track)) this.submitted.add(declaration);
        // A lookahead note can still play, but has not excited any return yet.
        if (sourceEnd === -Infinity) return submittedEnd;
        this.sources.set(track, Math.min(sourceEnd, now));
        const insertInput = sourceEnd + (track.compressorNode ? compressorDelay : 0);
        const throughInserts = insertEnd(track, insertInput);
        // The retiring graph, including its compressor and inserts, disconnects
        // here. Frames already in a surviving bus or the master continue.
        const preFaderEnd = Math.min(throughInserts, retirement);
        const addedTail = throughInserts > insertInput;
        let end = faderOpen(track) ? preFaderEnd : -Infinity;
        for (const { bus, amount, activeSince } of track._sendRoutes?.values() || []) {
            if (amount === 0 || bus._disposed || preFaderEnd <= activeSince) continue;
            // Public sends have a dry first pass. A private echo retains its
            // explicit-duration policy unless a spatial insert participates.
            const delay = busLatency(bus, compressorDelay);
            const firstPass = !bus._isInternalDelayBus || addedTail;
            if (firstPass && faderOpen(bus)) end = Math.max(end, preFaderEnd + delay);
            if ((!hasInserts(bus) && !(firstPass && delay > 0)) || preFaderEnd <= this.previousTime) continue;
            // Only persist excitation that could already have crossed the
            // send. Closing or removing it samples this same path at edit time.
            const heard = Math.min(now, preFaderEnd);
            if (heard <= activeSince) continue;
            let input = this.buses.get(bus);
            if (!input) {
                input = { last: -Infinity, direct: -Infinity };
                this.buses.set(bus, input);
            }
            input.last = Math.max(input.last, heard);
            if (firstPass) input.direct = Math.max(input.direct, heard);
            this.rememberArrangement(sections, track, bus, heard + delay);
        }
        if (end !== -Infinity) {
            this.openOutputs.add(track);
            this.lastMasterInput = Math.max(this.lastMasterInput, Math.min(now, end));
        } else if (this.openOutputs.delete(track)) {
            // A fader can close between ticks while its last frames travel
            // through the master. Use the actual, possibly shortened source.
            this.lastMasterInput = Math.max(this.lastMasterInput, Math.min(now, preFaderEnd));
        }
        return Math.max(submittedEnd, end);
    }

    deadline(tracks, now, sections, compressorDelay, masterLatency) {
        this.sampleFadeEnd = -Infinity;
        let end = -Infinity;
        for (const track of tracks.values()) {
            if (track.id === "__temp_probe__" || track._retireAt != null) continue;
            end = Math.max(end, this.trackEnd(track, now, sections, compressorDelay));
            for (const old of track._retiringTracks || []) {
                end = Math.max(end, this.trackEnd(old, now, sections, compressorDelay, track));
                if (old._rightTrack) {
                    end = Math.max(end, this.trackEnd(old._rightTrack, now, sections, compressorDelay, track));
                }
            }
        }
        this.previousTime = now;
        let returnEnd = -Infinity;
        for (const [bus, input] of this.buses) {
            // A private echo has a serial first delay ahead of its inserts.
            // The feedback loop itself has no finite impulse response.
            const delay = busLatency(bus, compressorDelay);
            const firstPass = input.last + delay;
            const busEnd = insertEnd(bus, firstPass);
            if (!bus._disposed && faderOpen(bus)) {
                returnEnd = Math.max(returnEnd, input.direct + delay, busEnd > firstPass ? busEnd : -Infinity);
            }
            // A bypassed room can be unmuted while a different part plays.
            // Forget its history as soon as even that hidden response expires.
            if (bus._disposed || (busEnd <= now && insertEnd(bus, firstPass, true) <= now)) {
                this.buses.delete(bus);
            }
        }
        // A disappearing return can leave frames in the master. Its forecast
        // comes only from input that crossed its send. A voice's future gate
        // may still be shortened, stolen or disconnected.
        this.lastMasterInput = Math.max(this.lastMasterInput, Math.min(now, this.projectedReturnEnd),
            Math.min(now, returnEnd));
        this.projectedReturnEnd = returnEnd;
        const masterEnd = Math.max(end, returnEnd, this.lastMasterInput) + masterLatency;
        return Math.max(masterEnd, this.sampleFadeEnd);
    }

    resetEffects(tracks, registeredBuses) {
        const buses = new Set([...registeredBuses.values(), ...this.buses.keys()]);
        for (const track of tracks.values()) {
            resetSpatialEffects(track);
            for (const { bus } of track._sendRoutes?.values() || []) buses.add(bus);
        }
        for (const bus of buses) {
            if (!bus._disposed) resetSpatialEffects(bus);
        }
    }
}
