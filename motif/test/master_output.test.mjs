import assert from "node:assert/strict";
import { MotifEngine } from "../motif.js";
import { MockAudioContext, MockAudioNode, MockAudioParam } from "./mock_webaudio.js";

function trackConnections(node) {
    node.connections = new Set();
    node.connect = destination => { node.connections.add(destination); return destination; };
    node.disconnect = destination => {
        if (destination) node.connections.delete(destination);
        else node.connections.clear();
    };
    return node;
}
class Context extends MockAudioContext {
    createGain() { return trackConnections(super.createGain()); }
    createBiquadFilter() { return trackConnections(super.createBiquadFilter()); }
    createDynamicsCompressor() { return trackConnections(super.createDynamicsCompressor()); }
}
globalThis.AudioContext = Context;
globalThis.AudioWorkletNode = class extends MockAudioNode {
    constructor() {
        super();
        trackConnections(this);
        this.parameters = new Map([['ceiling', new MockAudioParam(-1)], ['release', new MockAudioParam(.1)]]);
        this.port = { postMessage() {} };
    }
};
const engine = new MotifEngine();
engine.init();
await engine._masterLimiterReady;
engine._assertMasterReady();
const tap = engine.masterOutput;
const recorder = engine.ctx.createGain();
tap.connect(recorder);
assert.equal(tap.gain.value, 1);
assert.ok(tap.connections.has(engine.ctx.destination));
assert.ok(engine.masterLimiter.connections.has(tap));
assert.ok(!engine.masterGain.connections.has(recorder), "recording is downstream of master processing");

for (const options of [{ compressor: true }, { limiter: false }, { compressor: false }, { limiter: { ceiling: -3 } }]) {
    engine.master(options);
    assert.equal(engine.masterOutput, tap, "master changes preserve output tap identity");
    assert.ok(tap.connections.has(recorder), "master changes preserve recorder connection");
    assert.ok(tap.connections.has(engine.ctx.destination), "master changes preserve speaker connection");
}
function reaches(node, target, seen = new Set()) {
    if (node === target) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    return [...(node.connections || [])].some(next => reaches(next, target, seen));
}
assert.ok(reaches(engine.masterGain, tap));
engine._masterLimiterError = new Error("fixture failed limiter");
engine._updateMasterRouting();
assert.ok(!reaches(engine.masterGain, tap), "failed limiting must not expose an unprotected recording path");
engine.master({ limiter: false });
assert.ok(reaches(engine.masterGain, tap), "explicit bypass restores the same output tap");
assert.ok(tap.connections.has(recorder));
console.log("Master output: post-processing capture, stable recorder routing and limiter failure behavior passed.");
