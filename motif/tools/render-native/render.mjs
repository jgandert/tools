import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { copyFile, link, lstat, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format } from "node:util";
import { createWavEncoder } from "../../src/WavEncoder.js";

const usage = "Usage: node tools/render-native/render.mjs SONG.js OUTPUT.wav SECONDS [44100|48000|96000]";

function localFetch(song) {
    const base = pathToFileURL(song);
    const fetchResource = globalThis.fetch;
    return async (input, options) => {
        const url = new URL(input instanceof Request ? input.url : String(input), base);
        if (url.protocol === "data:" || url.protocol === "blob:") return fetchResource(url, options);
        if (url.protocol !== "file:") throw new Error(`The offline renderer needs a local sample: ${url.href}`);
        return new Response(await readFile(fileURLToPath(url)));
    };
}

async function renderSong(song, source, frames, rate) {
    const audio = await import("node-web-audio-api");
    const ctx = new audio.OfflineAudioContext(2, frames, rate);
    const addModule = ctx.audioWorklet.addModule.bind(ctx.audioWorklet);
    ctx.audioWorklet.addModule = url => addModule(String(url).startsWith("file:") ? fileURLToPath(url) : url);

    // Scheduling and sample-loading paths can log an error and keep playing. An
    // export must surface the first such error, even if the remaining PCM is finite.
    let failure;
    const originalError = console.error;
    console.error = (...args) => {
        failure ??= new Error(format(...args));
        originalError(...args);
    };
    process.on("unhandledRejection", reason => { failure ??= new Error(String(reason)); });
    Object.assign(globalThis, audio);
    globalThis.AudioWorkletNode = class extends audio.AudioWorkletNode {
        constructor(context, name, options) {
            super(context, name, options);
            this.addEventListener("processorerror", event => {
                failure ??= event.error || new Error(`Processor ${name} failed during rendering.`);
            });
        }
    };
    globalThis.window = globalThis;
    globalThis.AudioContext = function() { return ctx; };
    globalThis.fetch = localFetch(song);
    const engine = await import("../../motif.js");
    Object.assign(globalThis, engine);
    const { Motif, trackRegistry, busRegistry } = engine;
    Motif.init();

    // The explicit window includes the caller's chosen release/effect tail.
    // _tick() honors track/arrangement boundaries without starting a real-time
    // transport that would suspend this offline context upon natural completion.
    Motif.start = async () => {};
    for (const name of ["stop", "pause"]) {
        Motif[name] = () => { throw new Error(`Motif.${name}() is unsupported in an offline score.`); };
    }
    const unsupportedTimer = () => { throw new Error("Use Motif.schedule() or Arrange() for offline timing."); };
    // Keep score globals shared with the engine while leaving the native backend's
    // own Node timers available for constructing processors.
    const scope = new Proxy(globalThis, {
        get(target, name, receiver) {
            if (name === "window" || name === "globalThis") return receiver;
            if (name === "setTimeout" || name === "setInterval") return unsupportedTimer;
            return Reflect.get(target, name, target);
        },
    });
    const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
    const score = new AsyncFunction("window", "globalThis", "setTimeout", "setInterval",
        `"use strict";\n${source}\n//# sourceURL=${pathToFileURL(song).href}`);
    await score(scope, scope, unsupportedTimer, unsupportedTimer);

    async function ready() {
        await Promise.all(Motif._loadingSamples);
        await Promise.all([...trackRegistry.values(), ...busRegistry.values()].flatMap(track =>
            [track._sampleLoading, track._samplerLoading, track._dspReady]));
        await Motif._masterLimiterReady;
        Motif._assertMasterReady();
        if (failure) throw failure;
    }
    await ready();
    const { ensureSynthWorklet } = await import("../../src/TrackVoiceManager.js");
    const { ensureGranularStretcher } = await import("../../src/helpers.js");
    await Promise.all([ensureSynthWorklet(ctx), ensureGranularStretcher(ctx)]);
    if (!trackRegistry.size) throw new Error("The score created no tracks.");

    async function tick() {
        Motif._tick();
        await ready();
    }
    await tick();
    const step = Math.max(128, Math.floor(Motif.lookaheadIntervalMs * rate / 128000) * 128);
    const pauses = [];
    // The native renderer can pass a future suspend point while resume() is in
    // flight. Arm every suspension on a render-quantum boundary before rendering.
    for (let frame = step; frame < frames; frame += step) {
        // The backend rounds suspension times upward to a render quantum.
        // Half a frame inside that quantum avoids a division/multiplication
        // rounding error pushing an integer boundary one whole block later.
        const pause = ctx.suspend((frame - 0.5) / rate).catch(error => {
            throw new Error(`Suspension at frame ${frame} failed: ${error.message || error}`, { cause: error });
        });
        pause.catch(() => {}); // The loop below observes rejections in frame order.
        pauses.push(pause);
    }
    // suspend() is itself queued by the native backend. Let the requests and
    // initial worklet messages reach the audio thread before starting its clock.
    await delay(20);
    const rendered = ctx.startRendering().catch(error => {
        throw new Error(`Native graph rendering failed: ${error.message || error}`, { cause: error });
    });
    const earlyEnd = rendered.then(() => { throw new Error("Rendering ended before a scheduled suspension."); });
    earlyEnd.catch(() => {});
    const reportProgress = process.env.MOTIF_RENDER_PROGRESS === "1";
    if (reportProgress) process.stderr.write(`[render] Ready; ${frames / rate} seconds at ${rate} Hz.\n`);
    let completedPauses = 0;
    for (const pause of pauses) {
        await Promise.race([pause, earlyEnd]);
        await tick();
        // New voices receive their constructor and start/stop messages asynchronously.
        await delay(20);
        if (failure) throw failure;
        await ctx.resume().catch(error => {
            throw new Error(`Resume at ${ctx.currentTime}s failed: ${error.message || error}`, { cause: error });
        });
        if (reportProgress && ++completedPauses % 1024 === 0) {
            process.stderr.write(`[render] ${ctx.currentTime.toFixed(2)} / ${(frames / rate).toFixed(2)} audio seconds.\n`);
        }
    }
    const buffer = await rendered;
    await delay(20);
    if (failure) throw failure;
    return buffer;
}

async function saveWav(output, buffer) {
    const directory = await mkdtemp(join(dirname(output), ".motif-render-"));
    const pending = join(directory, "mix.wav");
    const encoder = createWavEncoder(2, buffer.sampleRate);
    const channels = [buffer.getChannelData(0), buffer.getChannelData(1)];
    let peak = 0;
    let energy = 0;
    let clippedSamples = 0;
    function* parts() {
        yield new Uint8Array(encoder.header(buffer.length));
        for (let frame = 0; frame < buffer.length; frame += 16384) {
            const block = channels.map(channel => channel.subarray(frame, frame + 16384));
            // The shared encoder rejects non-finite samples before publication.
            const pcm = encoder.encodeChunk(block);
            for (const channel of block) {
                for (const value of channel) {
                    peak = Math.max(peak, Math.abs(value));
                    if (Math.abs(value) > 1) clippedSamples++;
                    energy += value * value;
                }
            }
            yield new Uint8Array(pcm);
        }
        yield new Uint8Array(encoder.padding());
    }
    try {
        await writeFile(pending, parts(), { flag: "wx" });
        // Link the complete WAV atomically where supported. Removable media
        // can lack hard links, so preserve exclusive creation when copying there.
        try {
            await link(pending, output);
        } catch (error) {
            if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(error.code)) throw error;
            await copyFile(pending, output, constants.COPYFILE_EXCL);
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    return { peak, rms: Math.sqrt(energy / (2 * buffer.length)), clippedSamples };
}

async function main(args) {
    if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
        console.log(usage);
        return;
    }
    if (args.length < 3 || args.length > 4) throw new Error(usage);
    const [songName, outputName, duration, rateName = "48000"] = args;
    const seconds = Number(duration);
    const rate = Number(rateName);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 300) throw new Error("Duration must be greater than zero and at most 300 seconds.");
    if (![44100, 48000, 96000].includes(rate)) throw new Error("Sample rate must be 44100, 48000 or 96000.");
    const song = resolve(songName);
    const output = resolve(outputName);
    try {
        await lstat(output);
        throw new Error(`Output already exists: ${output}`);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    if (!(await stat(dirname(output))).isDirectory()) throw new Error("Output directory does not exist.");
    const source = await readFile(song, "utf8");
    const frameCount = seconds * rate;
    const nearestFrame = Math.round(frameCount);
    // Decimal durations such as .035 can multiply to an integer plus one
    // floating-point rounding unit. Preserve that integer while still rounding
    // genuinely fractional frames upward, including a positive sub-frame take.
    const frameTolerance = 4 * Number.EPSILON * Math.max(1, frameCount);
    const frames = Math.max(1, Math.abs(frameCount - nearestFrame) <= frameTolerance
        ? nearestFrame : Math.ceil(frameCount));
    const buffer = await renderSong(song, source, frames, rate);
    const stats = await saveWav(output, buffer);
    console.log(JSON.stringify({ output, score: song, scoreSha256: createHash("sha256").update(source).digest("hex"), frames: buffer.length, sampleRate: rate, bitDepth: 24, ...stats }));
}

try {
    await main(process.argv.slice(2));
} catch (error) {
    // An OfflineAudioContext has no close() for a failed or suspended render;
    // terminate its native worker after reporting the error.
    await new Promise(resolve => process.stderr.write(`Render failed: ${error.message || error}\n`, resolve));
    process.exit(1);
}
