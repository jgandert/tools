import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openPlayground, settle } from './playground.mjs';
import * as dsl from '../motif.js';
import { MockAudioContext, MockAudioNode, MockAudioParam } from './mock_webaudio.js';

const soundscape = await readFile(new URL('../examples/soundscape.motif.js', import.meta.url), 'utf8');
const title = 'chiptune_1.motif.js';
const scorePath = `examples/${title}`;
const selectedCode = 'Motif.setTempo(94);';
const savedScore = { name: 'My current score', code: 'Motif.setTempo(77);', datetime: '2026-01-01' };

test('a requested score unlocks playback only after its own source arrives, including when storage fails', async () => {
    for (const storageFailure of [false, true]) {
        let release;
        const score = new Promise(resolve => { release = resolve; });
        const page = openPlayground(title, { responses: { [scorePath]: () => score }, storageFailure });
        await page.assertLaunchBlocked();
        release(new Response(selectedCode));
        await settle();
        assert.equal(page.control('preset-select').value, title);
        assert.equal(page.editor.value, selectedCode);
        assert.equal(page.control('score-load-error').hidden, true);
        assert.equal(page.buttons.every(button => !button.disabled), true);
        assert.equal(page.requests.filter(path => path === scorePath).length, 1);
        assert.deepEqual(page.writes, []);
        page.buttons[0].click();
        await settle();
        assert.equal(page.transport.isPlaying, true);
        assert.equal(page.transport.tempo, 94);
    }
});

test('each tab reloads its own selection even after the other changes the stored selection', async () => {
    const custom = { ...savedScore, name: 'A & B #1 + 2' };
    const state = { motif_custom_compositions: [custom] };
    const first = openPlayground(title, { state });
    const second = openPlayground('soundscape.motif.js', { state });
    await settle();
    await first.choose(custom.name);
    await second.choose(title);
    assert.equal(state.motif_current_composition, title);
    for (const [page, name] of [[first, custom.name], [second, title]]) {
        const url = new URL(page.location.href);
        assert.equal(url.searchParams.get('score'), name);
        assert.equal(url.searchParams.get('other'), '1');
        assert.equal(url.hash, '#notes');
        const reload = openPlayground(url.searchParams.get('score'), { state });
        await settle();
        assert.equal(reload.control('preset-select').value, name);
        assert.equal(reload.editor.value, page.editor.value);
    }
});

test('missing scores leave audio idle and never fetch a user-provided path', async () => {
    for (const name of ['', 'unknown', '../secret.js', 'https://example.invalid/a.js', title]) {
        const page = openPlayground(name, { responses: { [scorePath]: () => new Response(null, { status: 404 }) } });
        await settle();
        await page.assertLaunchBlocked();
        assert.equal(page.control('score-load-error').hidden, false);
        assert.match(page.control('score-load-message').textContent, /unavailable/);
        assert.equal(page.editor.value, '');
        assert.ok(page.requests.every(path => path.startsWith('examples/')));
    }
});

test('preset switches replace the arrangement and clock while pause, resume and live edits keep the current form', async t => {
    const savedContext = globalThis.AudioContext, savedWorklet = globalThis.AudioWorkletNode;
    globalThis.AudioContext = class extends MockAudioContext {
        async resume() { this.state = 'running'; }
        async suspend() { this.state = 'suspended'; }
    };
    globalThis.AudioWorkletNode = class extends MockAudioNode {
        parameters = new Map([['ceiling', new MockAudioParam(-1)], ['release', new MockAudioParam(0.1)]]);
        port = { postMessage() {} };
    };
    const { Motif, Track, Bus, trackRegistry } = dsl;
    // Advance the mock clock and paint frames explicitly so no wall-clock scheduler can race assertions.
    t.mock.method(Motif, '_startScheduler', () => {});
    t.after(() => {
        Motif.stop();
        Track.clearRegistry();
        Bus.clearRegistry();
        globalThis.AudioContext = savedContext;
        globalThis.AudioWorkletNode = savedWorklet;
    });
    const loop = { ...savedScore, name: 'Loop study', code: `
        Motif.setTempo(120);
        const lead = Track('lead').synth('sine').note(['C4']);
        Arrange([{ bars: 4, name: 'Study', tracks: [lead] }], { loop: true, loopDelay: '2b' });
    ` };
    const opening = {
        ...savedScore,
        code: "Motif.setTempo(120); Arrange([{ bars: 1, tracks: [Track('opening').synth('sine').note(['C4'])] }]);",
    };
    const page = openPlayground(opening.name, {
        state: { motif_custom_compositions: [opening, loop] }, engine: Motif,
    });
    await settle();
    const play = page.buttons[0];
    play.click();
    await settle();
    assert.equal(Motif.isPlaying, true);
    page.paint();
    assert.equal(page.control('playback-section').textContent, 'Section: Phase 1');
    assert.equal(Motif._arrangementEndBeat, 4);

    async function selectSoundscape() {
        await page.choose('soundscape.motif.js');
        assert.equal(page.editor.value, soundscape);
        assert.deepEqual([...trackRegistry.keys()], ['noise_floor', 'pads', 'gen_pluck']);
        assert.equal(Motif.isPlaying, true);
        assert.equal(Motif._arrangementDuration(), null);
        assert.equal(Motif._arrangementSections, null);
        assert.equal(Motif._arrangementOptions, null);
        assert.equal(Motif._loopTimeout, null);
        page.paint();
        assert.equal(page.control('playback-section').textContent, '');
        assert.equal(page.control('playback-time').textContent, 'Bar 1 (Beat 1) | Time: 0:00');
        assert.equal(page.control('playback-progress').max, Motif.beatsPerBar);
    }
    // The general mock applies future writes immediately. Model discrete audio-clock
    // events here so crossing their deadlines actually tests transport ownership.
    const initial = Motif.masterGain.gain.value;
    let events = [];
    const levelAt = time => events.findLast(event => event.time <= time)?.value ?? initial;
    const masterGain = Motif.masterGain.gain = {
        get value() { return levelAt(Motif.ctx.currentTime); },
        setValueAtTime(value, time) {
            events.push({ time, value });
            events.sort((a, b) => a.time - b.time);
            return this;
        },
        cancelScheduledValues(time) {
            events = events.filter(event => event.time < time);
            return this;
        },
        cancelAndHoldAtTime(time) {
            const value = levelAt(time);
            return this.cancelScheduledValues(time).setValueAtTime(value, time);
        },
    };
    masterGain.setValueAtTime(0.19, 1.1);
    Motif.ctx.currentTime = 1;
    await selectSoundscape();
    // A fractional start must still display the exact eight-second form; its
    // computed duration can be 7.999999999999999 after clock subtraction.
    Motif.ctx.currentTime = 1.2;
    assert.equal(masterGain.value, 0.7, 'the outgoing score cannot overwrite the new mix');
    await page.choose(loop.name);
    assert.equal(Motif._arrangementEndBeat, 16);
    assert.equal(Motif._arrangementOptions.loop, true);
    assert.equal(Motif._debugPlaybackStart, 1.2);
    Motif.ctx.currentTime = 3.2;
    page.paint();
    assert.equal(page.control('playback-section').textContent, 'Section: Phase 1: Study');
    assert.equal(page.control('playback-time').textContent, 'Bar 2 / 4 (Beat 1) | Time: 0:02 / 0:08');
    const sections = Motif._arrangementSections;
    const previousLead = trackRegistry.get('lead');
    masterGain.setValueAtTime(0.63, 3.6);
    play.click();
    await settle();
    assert.equal(Motif.isPlaying, false);
    play.click();
    await settle();
    assert.equal(Motif.isPlaying, true);
    page.editor.value = "Track('lead').synth('sine').note(['D4']);";
    page.editor.dispatchEvent(new Event('input'));
    page.editor.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter', ctrlKey: true }));
    await settle();
    page.paint();
    assert.notEqual(trackRegistry.get('lead'), previousLead, 'the live edit compiled its replacement Track');
    assert.equal(Motif._arrangementSections, sections);
    assert.equal(Motif._arrangementEndBeat, 16);
    assert.equal(Motif._arrangementOptions.loop, true);
    assert.equal(Motif._debugPlaybackStart, 1.2);
    assert.equal(page.control('playback-time').textContent, 'Bar 2 / 4 (Beat 1) | Time: 0:02 / 0:08');
    Motif.ctx.currentTime = 3.7;
    assert.equal(masterGain.value, 0.63, 'pause, resume and live edits preserve the current score\'s automation');
    await selectSoundscape();
});
