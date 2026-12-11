const CHUNK_FRAMES = 8192;

class StereoRecorderProcessor extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [{ name: "capture", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" }];
    }

    constructor(options) {
        super();
        this.maxFrames = options.processorOptions.maxFrames;
        this.frames = 0;
        this.used = 0;
        this.channels = null;
        this.finished = false;
        this.port.onmessage = ({ data }) => {
            // Flush here so stopping an already-suspended transport needs no new quantum.
            if (data === "stop") this.finish("stopped");
        };
        this.port.postMessage({ type: "ready" });
    }

    flush() {
        if (!this.used) return;
        const channels = this.used === CHUNK_FRAMES
            ? this.channels
            : this.channels.map(channel => channel.subarray(0, this.used));
        this.port.postMessage({ type: "chunk", channels }, [channels[0].buffer, channels[1].buffer]);
        this.channels = null;
        this.used = 0;
    }

    finish(reason) {
        if (this.finished) return;
        this.finished = true;
        this.flush();
        this.port.postMessage({ type: "finished", frames: this.frames, reason });
    }

    process(inputs, outputs, parameters) {
        const monitor = outputs[0][0];
        monitor.fill(0);
        if (this.finished) return false;
        if (!parameters.capture[0]) return true;

        const input = inputs[0];
        const count = Math.min(monitor.length, this.maxFrames - this.frames);
        let offset = 0;
        while (offset < count) {
            if (!this.channels) this.channels = [new Float32Array(CHUNK_FRAMES), new Float32Array(CHUNK_FRAMES)];
            const take = Math.min(count - offset, CHUNK_FRAMES - this.used);
            for (let channel = 0; channel < 2; channel++) {
                const samples = input[channel] || input[0];
                if (samples) {
                    const block = offset === 0 && take === samples.length ? samples : samples.subarray(offset, offset + take);
                    this.channels[channel].set(block, this.used);
                }
            }
            this.used += take;
            offset += take;
            if (this.used === CHUNK_FRAMES) this.flush();
        }
        this.frames += count;
        if (this.frames === this.maxFrames) this.finish("cap");
        return !this.finished;
    }
}

registerProcessor("motif-stereo-recorder", StereoRecorderProcessor);
