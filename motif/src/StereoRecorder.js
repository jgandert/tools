import { createWavEncoder } from "./WavEncoder.js";

export const MAX_RECORDING_SECONDS = 600;
const moduleLoads = new WeakMap();

function loadRecorder(context) {
    if (!context.audioWorklet) throw new Error("AudioWorklet is unavailable for recording.");
    let entry = moduleLoads.get(context);
    if (!entry) {
        entry = { promise: null, failures: 0 };
        moduleLoads.set(context, entry);
    }
    if (!entry.promise) {
        const url = new URL("./worklets/StereoRecorderProcessor.js", import.meta.url);
        // Worklet response maps also cache failed fetches by URL. A later
        // attempt needs a fresh identity, while concurrent loads stay shared.
        if (entry.failures) url.searchParams.set("motif-recorder-retry", String(entry.failures));
        entry.promise = context.audioWorklet.addModule(url.href).catch(error => {
            entry.promise = null;
            entry.failures++;
            throw error;
        });
    }
    return entry.promise;
}

/**
 * Prepare a silent capture branch on a post-master AudioNode. Await ready before
 * start(). Stop is safe during setup or after transport suspension. The finished
 * promise settles once, with the WAV and the exact number of captured frames.
 */
export function prepareStereoRecorder(source, { maxSeconds = MAX_RECORDING_SECONDS, onProgress } = {}) {
    const context = source.context;
    if (context.state === "closed") throw new Error("Audio context is closed.");
    const maxFrames = Math.floor(context.sampleRate * maxSeconds);
    if (!Number.isFinite(maxSeconds) || maxSeconds > MAX_RECORDING_SECONDS || maxFrames < 1) {
        throw new RangeError("Recording duration must be at least one frame and at most 600 seconds.");
    }
    const encoder = createWavEncoder(2, context.sampleRate);
    const parts = [];
    let state = "preparing";
    let node = null;
    let connected = false;
    let stopTimer;
    let resolveReady, resolveFinished, rejectFinished;
    const ready = new Promise(resolve => { resolveReady = resolve; });
    const finished = new Promise((resolve, reject) => {
        resolveFinished = resolve;
        rejectFinished = reject;
    });

    function contextChanged() {
        if (context.state === "closed") finish(null, new Error("Audio context closed during recording."));
    }

    function finish(reason, error) {
        if (state === "closed") return;
        state = "closed";
        context.removeEventListener("statechange", contextChanged);
        clearTimeout(stopTimer);
        if (node) {
            try {
                node.port.onmessage = null;
                node.port.onmessageerror = null;
                node.onprocessorerror = null;
                if (reason === "cancelled" || error) node.port.postMessage("stop");
                if (connected) {
                    // A live edit may have already disconnected this branch.
                    try { source.disconnect(node); } catch {}
                }
                node.disconnect();
            } catch (cleanupError) {
                error ??= cleanupError;
            } finally {
                node.port.close();
                node = null;
            }
        }
        resolveReady(false);
        try {
            if (error) throw error;
            const blob = encoder.frames ? new Blob([encoder.header(), ...parts, encoder.padding()], { type: "audio/wav" }) : null;
            resolveFinished({ blob, frames: encoder.frames, reason });
        } catch (failure) {
            rejectFinished(failure);
        } finally {
            parts.length = 0;
        }
    }

    async function prepare() {
        await loadRecorder(context);
        if (state === "closed") return;
        node = new AudioWorkletNode(context, "motif-stereo-recorder", {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
            channelCount: 2, channelCountMode: "explicit", channelInterpretation: "speakers",
            processorOptions: { maxFrames },
        });
        node.onprocessorerror = event => finish(null, event.error || new Error("Recording processor failed."));
        node.port.onmessageerror = () => finish(null, new Error("Recording processor message could not be read."));
        node.port.onmessage = ({ data }) => {
            if (state === "closed") return;
            try {
                if (data.type === "ready") {
                    state = "ready";
                    resolveReady(true);
                } else if (data.type === "chunk") {
                    // Keep immutable PCM parts, releasing the incoming floats each turn.
                    parts.push(new Blob([encoder.encodeChunk(data.channels)]));
                    onProgress?.(encoder.frames);
                } else if (data.type === "finished") {
                    if (data.frames !== encoder.frames) throw new Error("Recording frame count mismatch.");
                    finish(data.reason);
                }
            } catch (error) {
                finish(null, error);
            }
        };
        source.connect(node);
        connected = true;
        node.connect(context.destination);
    }

    context.addEventListener("statechange", contextChanged);
    prepare().catch(error => finish(null, error));
    return {
        ready,
        finished,
        start() {
            if (state !== "ready") return false;
            try {
                node.parameters.get("capture").setValueAtTime(1, context.currentTime);
                state = "recording";
                return true;
            } catch (error) {
                finish(null, error);
                return false;
            }
        },
        stop() {
            if (state === "preparing" || state === "ready") {
                finish("cancelled");
            } else if (state === "recording") {
                state = "stopping";
                try {
                    node.parameters.get("capture").setValueAtTime(0, context.currentTime);
                    node.port.postMessage("stop");
                    stopTimer = setTimeout(() => finish(null, new Error("Recording processor did not acknowledge stop.")), 5000);
                } catch (error) {
                    finish(null, error);
                }
            }
            return finished;
        },
    };
}
