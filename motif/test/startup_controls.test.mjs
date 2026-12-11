import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as dsl from "../motif.js";
import { openPlayground, settle } from "./playground.mjs";

test("the vendor guard recognizes the shipped classic-script binding and reports missing methods", async () => {
    const { context } = openPlayground();
    await settle();
    const messages = [];
    delete context.one;
    Object.assign(context, {
        document: new EventTarget(), TextEncoder, TextDecoder,
        logToConsole(message) { messages.push(message); },
    });
    assert.equal(context.checkVendorDependencies(), false);
    assert.match(messages.pop(), /one\.js/);

    const script = await readFile(new URL("../../one.js", import.meta.url), "utf8");
    new vm.Script(script, { filename: "one.js" }).runInContext(context);
    assert.equal(vm.runInContext("typeof one.storage.get", context), "function");
    assert.equal(context.one, undefined);
    assert.equal(context.checkVendorDependencies(), true);
    assert.deepEqual(messages, []);

    vm.runInContext("delete one.confirm", context);
    assert.equal(context.checkVendorDependencies(), false);
    assert.match(messages.pop(), /Missing vendor file\(s\): one\.confirm\./);
});

test("finishing recorder setup respects a newer transport pause or stop", async () => {
    for (const sequence of ["playing-pause", "playing-stop", "idle-play-pause", "idle-stop"]) {
        const engine = new dsl.MotifEngine();
        engine.ctx = {
            currentTime: 0, state: "running",
            async suspend() { this.state = "suspended"; },
            async resume() { this.state = "running"; },
        };
        // Use the engine's real start, pause and stop on a stationary clock.
        engine._masterLimiterEnabled = false;
        engine._startScheduler = () => {};
        if (sequence.startsWith("playing")) await engine.start();

        let acknowledge, finish, captures = 0, compilations = 0;
        const ready = new Promise(resolve => { acknowledge = resolve; });
        const finished = new Promise(resolve => { finish = resolve; });
        const page = openPlayground();
        await settle();
        const button = page.control("download-btn");
        const context = page.context;
        Object.assign(context, {
            Motif: engine,
            prepareStereoRecorder: () => ({
                ready, finished,
                start() { captures++; return true; },
                stop() { finish({ reason: "cancelled" }); return finished; },
            }),
            runUserCode() { compilations++; return true; },
        });
        button.click();
        assert.ok(button.disabled, sequence);
        if (sequence === "idle-play-pause") await engine.start();
        if (sequence.endsWith("pause")) engine.pause();
        else engine.stop();
        const generation = engine._startGeneration;

        acknowledge(true);
        await settle();
        assert.equal(engine._startGeneration, generation, sequence);
        assert.equal(engine.isPlaying, false, sequence);
        assert.equal(engine.ctx.state, "suspended", sequence);
        assert.equal(compilations, 0, sequence);
        assert.equal(captures, 1, sequence);
        assert.equal(button.textContent, "stop", sequence);
        await context.stopRecording();
    }
});
