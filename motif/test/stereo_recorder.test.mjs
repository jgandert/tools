import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { openPlayground, settle } from "./playground.mjs";
import { MAX_RECORDING_SECONDS, prepareStereoRecorder } from "../src/StereoRecorder.js";

function deferred() {
    let resolve, reject;
    const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    return { promise, resolve, reject };
}

const processorSource = await readFile(new URL("../src/worklets/StereoRecorderProcessor.js", import.meta.url), "utf8");

function processor(maxFrames, receive) {
    let Processor;
    vm.runInNewContext(processorSource, {
        AudioWorkletProcessor: class {
            port = {
                postMessage(message, transfer = []) {
                    receive(structuredClone(message, { transfer }));
                },
            };
        },
        registerProcessor(name, value) {
            assert.equal(name, "motif-stereo-recorder");
            Processor = value;
        },
    });
    return new Processor({ processorOptions: { maxFrames } });
}

function block(recorder, input, length, capture = true) {
    const monitor = new Float32Array(length).fill(0.75);
    const active = recorder.process([input], [[monitor]], { capture: [Number(capture)] });
    assert.ok(monitor.every(sample => sample === 0), "capture branch adds no playback signal");
    return active;
}

test("actual worklet preserves stereo order through a chunk boundary, mono and silent input, then flushes once", () => {
    const messages = [];
    const recorder = processor(20000, message => messages.push(message));
    block(recorder, [new Float32Array(400).fill(1)], 400, false);
    const expected = [[], []];
    for (const [length, inputChannels] of [[333, 2], [7619, 2], [521, 0], [999, 1], [41, 2]]) {
        const input = Array.from({ length: inputChannels }, (_, channel) =>
            Float32Array.from({ length }, (_, i) => (channel ? -1 : 1) * (i % 251) / 256));
        for (let channel = 0; channel < 2; channel++) {
            expected[channel].push(...(input[channel] || input[0] || new Float32Array(length)));
        }
        assert.equal(block(recorder, input, length), true);
        for (const channel of input) channel.fill(0.875);
    }
    recorder.port.onmessage({ data: "stop" });
    recorder.port.onmessage({ data: "stop" });
    assert.equal(block(recorder, [], 128), false);
    assert.deepEqual(messages.map(x => x.type), ["ready", "chunk", "chunk", "finished"]);
    const chunks = messages.filter(x => x.type === "chunk");
    assert.deepEqual(chunks.map(x => x.channels[0].length), [8192, 1321]);
    for (let channel = 0; channel < 2; channel++) {
        assert.deepEqual(chunks.flatMap(x => Array.from(x.channels[channel])), expected[channel]);
    }
    assert.deepEqual(messages.at(-1), { type: "finished", frames: 9513, reason: "stopped" });
});

test("ten minutes at 44.1 kHz stops within the final block and emits one completion", () => {
    assert.equal(MAX_RECORDING_SECONDS, 600);
    const cap = 44100 * 600;
    let frames = 0;
    let final;
    let finishes = 0;
    const recorder = processor(cap, message => {
        if (message.type === "chunk") {
            frames += message.channels[0].length;
            assert.equal(message.channels[1].length, message.channels[0].length);
        } else if (message.type === "finished") {
            final = message;
            finishes++;
        }
    });
    const output = [[new Float32Array(8192)]];
    let active = true;
    for (let processed = 0; processed <= cap && active; processed += 8192) {
        active = recorder.process([[]], output, { capture: [1] });
    }
    assert.equal(active, false);
    recorder.port.onmessage({ data: "stop" });
    assert.equal(frames, cap);
    assert.equal(finishes, 1);
    assert.deepEqual(final, { type: "finished", frames: cap, reason: "cap" });
});

function fakeGraph(addModule) {
    const connections = new Set();
    const context = Object.assign(new EventTarget(), { sampleRate: 48000, currentTime: 0, destination: {}, audioWorklet: { addModule } });
    connections.add(context.destination);
    const source = {
        context,
        connect(node) { connections.add(node); },
        disconnect(node) { connections.delete(node); },
    };
    return { source, connections, context };
}

function mockWorklets(t) {
    const nodes = [];
    const old = globalThis.AudioWorkletNode;
    t.after(() => { globalThis.AudioWorkletNode = old; });
    globalThis.AudioWorkletNode = class {
        constructor(context, name, options) {
            this.options = options;
            this.messages = [];
            this.parameters = new Map([["capture", { setValueAtTime() {} }]]);
            this.port = {
                postMessage: value => this.messages.push(value),
                close: () => { this.closed = true; },
            };
            this.emit = data => this.port.onmessage?.({ data });
            nodes.push(this);
            queueMicrotask(() => this.emit({ type: "ready" }));
        }
        connect() {}
        disconnect() {}
    };
    return nodes;
}

test("stopping during a module load cancels setup, and a failed module can be retried", async t => {
    const nodes = mockWorklets(t);
    const loads = [];
    // A browser worklet response map retains rejected fetches as well as
    // successful ones; repeating the failed URL cannot recover the request.
    const moduleResponses = new Map();
    const graph = fakeGraph(url => {
        if (moduleResponses.has(url)) return moduleResponses.get(url).promise;
        const load = deferred();
        load.url = url;
        moduleResponses.set(url, load);
        loads.push(load);
        return load.promise;
    });
    const first = prepareStereoRecorder(graph.source);
    const stop = first.stop();
    assert.equal(stop, first.stop());
    assert.equal(await first.ready, false);
    assert.deepEqual(await stop, { frames: 0, blob: null, reason: "cancelled" });
    const second = prepareStereoRecorder(graph.source);
    assert.equal(loads.length, 1);
    loads[0].reject(new Error("fixture module load failed"));
    assert.equal(await second.ready, false);
    await assert.rejects(second.finished, /fixture module load failed/);
    const third = prepareStereoRecorder(graph.source);
    assert.equal(loads.length, 2);
    assert.equal(new URL(loads[0].url).search, "");
    assert.equal(new URL(loads[0].url).pathname, new URL(loads[1].url).pathname);
    assert.notEqual(loads[0].url, loads[1].url);
    loads[1].resolve();
    assert.equal(await third.ready, true);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].options.processorOptions.maxFrames, 48000 * 600);
    assert.equal(third.start(), true);
    assert.equal(third.start(), false);
    nodes[0].onprocessorerror({ error: new Error("fixture processor failed") });
    await assert.rejects(third.finished, /fixture processor failed/);
    assert.equal(nodes[0].closed, true);
    assert.deepEqual([...graph.connections], [graph.context.destination]);

    const closing = prepareStereoRecorder(graph.source);
    assert.equal(await closing.ready, true);
    assert.equal(loads.length, 2, "successful module loads stay shared in the context");
    closing.start();
    graph.context.state = "closed";
    graph.context.dispatchEvent(new Event("statechange"));
    await assert.rejects(closing.finished, /context closed/);
    assert.throws(() => prepareStereoRecorder(graph.source), /context is closed/);
    assert.deepEqual([...graph.connections], [graph.context.destination]);
});

test("refuses a truncated or non-finite recording and releases only its capture branch", async t => {
    const nodes = mockWorklets(t);
    const graph = fakeGraph(async () => {});
    for (const badSample of [false, true]) {
        const recorder = prepareStereoRecorder(graph.source);
        await recorder.ready;
        recorder.start();
        const node = nodes.at(-1);
        node.emit({ type: "chunk", channels: [Float32Array.of(0), Float32Array.of(badSample ? NaN : 0)] });
        node.emit({ type: "finished", frames: 2, reason: "stopped" });
        await assert.rejects(recorder.finished, badSample ? /non-finite/ : /frame count mismatch/);
        assert.equal(node.closed, true);
        assert.deepEqual([...graph.connections], [graph.context.destination]);
    }
});

test("download clicks and natural completion share a single pending session and download", async t => {
    const nodes = mockWorklets(t);
    const load = deferred();
    const graph = fakeGraph(() => load.promise);
    let resumes = 0;
    graph.context.resume = async () => { resumes++; };
    const page = openPlayground();
    await settle();
    const button = page.control("download-btn");
    let starts = 0;
    const Motif = Object.assign(page.transport, {
        ctx: graph.context, masterOutput: graph.source, init() {},
        async start() { this.isPlaying = true; starts++; },
    });
    let downloads = 0;
    const logs = [];
    const ui = page.context;
    Object.assign(ui, {
        MAX_RECORDING_SECONDS, prepareStereoRecorder, runUserCode: () => true,
        logToConsole: message => logs.push(message),
        URL: { createObjectURL: () => "blob:captured", revokeObjectURL() {} },
        document: { createElement: () => ({ click: () => { downloads++; } }) },
        setTimeout() {},
    });
    button.click();
    button.click();
    assert.equal(button.disabled, true);
    Motif.onPlaybackFinished({ looped: false });
    load.resolve();
    await settle();
    assert.equal(starts, 0);
    assert.equal(downloads, 0);
    assert.equal(button.disabled, false);

    button.click();
    button.click();
    await settle();
    assert.equal(starts, 1);
    assert.equal(nodes.length, 1);
    assert.equal(button.textContent, "stop");
    nodes[0].emit({ type: "chunk", channels: [Float32Array.of(-0.2), Float32Array.of(0.1)] });
    Motif.onPlaybackFinished({ looped: false });
    button.click();
    ui.stopRecording();
    assert.deepEqual(nodes[0].messages, ["stop"]);
    nodes[0].emit({ type: "finished", frames: 1, reason: "stopped" });
    await settle();
    assert.equal(downloads, 1);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "download");
    assert.deepEqual([...graph.connections], [graph.context.destination]);
    assert.ok(logs.some(message => /1 stereo frames/.test(message)));

    const previousResumes = resumes;
    Motif.isPlaying = false;
    await ui.startRecording();
    assert.equal(resumes, previousResumes, "the programmatic capture helper preserves a paused transport");
    assert.equal(starts, 1);
    ui.stopRecording();
    nodes[1].emit({ type: "finished", frames: 0, reason: "stopped" });
    await settle();
    assert.equal(downloads, 1);
});
