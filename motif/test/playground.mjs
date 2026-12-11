import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as dsl from '../motif.js';

const root = new URL('../', import.meta.url);
const html = await readFile(new URL('index.html', root), 'utf8');
// Supply the module imports in the VM so tests exercise the complete playground.
const moduleBody = html.match(/<script\s+type="module">([\s\S]*?)<\/script>/)[1];
const playground = new vm.Script('"use strict";\n' + moduleBody.replace(/import\s*\{[^}]*\}\s*from\s*"[^"]+";/g, ''), { filename: 'index.html' });
const examples = new Map();
for (const name of await readdir(new URL('examples/', root))) {
    if (!name.endsWith('.motif.js')) continue;
    const file = 'examples/' + name;
    examples.set(file, await readFile(new URL(file, root), 'utf8'));
}
export const settle = () => new Promise(resolve => setImmediate(resolve));

class Control extends EventTarget {
    disabled = false;
    hidden = false;
    value = '';
    textContent = '';
    classList = { add() {}, remove() {}, toggle() {} };
    options = [];
    set innerHTML(markup) {
        if (markup !== '') return;
        this.value = '';
        this.options.length = 0;
    }
    appendChild(option) { this.options.push(option.value); }
    setAttribute() {}
    removeAttribute() {}
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
}

export function openPlayground(requested = null, { responses = {}, storageFailure = false, state = {}, failedKey, engine } = {}) {
    const controls = new Map();
    function control(id) {
        if (!controls.has(id)) {
            const element = new Control();
            const tag = html.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`))?.[0];
            assert.ok(tag, `Missing playground element ${id}`);
            element.hidden = /\bhidden\b/.test(tag);
            element.disabled = /\bdisabled\b/.test(tag);
            controls.set(id, element);
        }
        return controls.get(id);
    }
    const editor = control('code-editor');
    editor.value = 'Motif.setTempo(165);';
    control('preset-select').value = 'Default';
    const location = new URL('http://localhost/motif/index.html?other=1#notes');
    if (requested !== null) location.searchParams.set('score', requested);
    const writes = [], requests = [], warnings = [];
    let captures = 0, frame;
    const transport = engine ?? {
        ctx: null, isPlaying: false, _debugPlaybackStart: null, sampleRegistry: new Map(), synthRegistry: new Map(),
        init() { this.ctx = { async resume() {} }; },
        setTempo(bpm) { this.tempo = bpm; },
        async start() { this.isPlaying = true; },
    };
    const window = new EventTarget();
    const context = vm.createContext({
        ...dsl, Motif: transport,
        Track: engine ? dsl.Track : Object.assign(() => ({}), { clearRegistry() {} }),
        window, URL, URLSearchParams, clearTimeout, setTimeout,
        location, history: { replaceState(_, title, url) { location.href = url.href; } },
        document: { getElementById: id => id === 'console-logs' ? null : control(id), createElement: () => ({}) },
        requestAnimationFrame(callback) { frame = callback; return 1; },
        cancelAnimationFrame() { frame = null; },
        console: { log() {}, info() {}, warn(...args) { warnings.push(args); }, error() {} }, renderMarkdownFileToElement() {},
        one: { prompt() {}, alert() {}, confirm() {}, storage: {
            async get(key) {
                if (storageFailure) throw new Error('Storage unavailable');
                return structuredClone(state[key]);
            },
            async set(key, value) {
                writes.push(key);
                if (key === failedKey) throw new Error('Storage write failed');
                state[key] = structuredClone(value);
            },
        } },
        async fetch(path) {
            requests.push(path);
            if (Object.hasOwn(responses, path)) return responses[path]();
            return examples.has(path) ? new Response(examples.get(path)) : new Response(null, { status: 404 });
        },
        prepareStereoRecorder() {
            captures++;
            return { ready: Promise.resolve(true), finished: new Promise(() => {}), start: () => true };
        },
    });
    playground.runInContext(context);
    return {
        control, editor, state, writes, requests, transport, location, context, warnings,
        buttons: ['play-pause-btn', 'restart-btn', 'download-btn'].map(control),
        paint() { assert.ok(frame, 'HUD requested an animation frame'); frame(); },
        async choose(name) {
            const select = control('preset-select');
            assert.equal(select.disabled, false);
            select.value = name;
            select.dispatchEvent(new Event('change'));
            await settle();
        },
        async assertLaunchBlocked() {
            assert.ok(this.buttons.every(button => button.disabled), 'transport and recorder must stay disabled');
            for (const button of this.buttons) button.click();
            window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'P', ctrlKey: true, altKey: true }));
            editor.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter', ctrlKey: true }));
            await context.startRecording();
            await settle();
            assert.equal(transport.ctx, null);
            assert.equal(transport.isPlaying, false);
            assert.equal(captures, 0);
        },
    };
}
