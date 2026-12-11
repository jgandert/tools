import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { openPlayground, settle } from "./playground.mjs";

const currentKey = "motif_current_composition";
const customKey = "motif_custom_compositions";
const chiptune = "chiptune_1.motif.js";
const soundscape = "soundscape.motif.js";
const legacyPreset = "chiptune_2.motif.js";

async function load(state = {}, { missing = [], failedKey } = {}) {
    const responses = Object.fromEntries(missing.map(path => [path, () => new Response(null, { status: 404 })]));
    const page = openPlayground(null, { state, responses, failedKey });
    await settle();
    const select = page.control("preset-select");
    return {
        selected: select.value,
        source: page.editor.value,
        options: [...select.options],
        writes: [...page.writes],
        warnings: page.warnings,
        async select(name) {
            await page.choose(name);
            return page.editor.value;
        },
    };
}

test("fresh, saved and legacy preset selections retain their normal behavior", async () => {
    const fresh = await load();
    assert.equal(fresh.selected, "Showcase (builtin)");
    assert.ok(fresh.source);
    assert.deepEqual(fresh.writes, []);

    const custom = { name: "My score", code: "// Saved score", datetime: "2026-03-01T10:00:00Z" };
    const saved = await load({ [currentKey]: custom.name, [customKey]: [custom] });
    assert.equal(saved.selected, custom.name);
    assert.equal(saved.source, custom.code);
    assert.deepEqual(saved.writes, []);

    const legacy = await load({ motif_current_track: legacyPreset });
    assert.equal(legacy.selected, legacyPreset);
    assert.deepEqual(legacy.writes, []);

    const fallback = await load({}, { missing: [`examples/${chiptune}`] });
    assert.equal(fallback.selected, "Showcase (builtin)");
    assert.equal(fallback.source, fresh.source);
});

test("colliding custom scores and built-ins have distinct selectable names", async () => {
    const earlier = { name: chiptune, code: "// Earlier saved score", datetime: "1970-01-01T00:00:00.001Z" };
    const later = { name: soundscape, code: "// Later saved score", datetime: "2026-03-01T10:00:00Z" };
    const reserved = { name: `${chiptune} (custom)`, code: "// Existing score", datetime: later.datetime };
    const earlierName = `${chiptune} (custom 2)`;
    const laterName = `${soundscape} (custom)`;

    for (const [selected, expected] of [[earlier, earlierName], [later, laterName]]) {
        const storage = { motif_current_track: selected.name, motif_custom_tracks: [earlier, later, reserved] };
        const result = await load(storage);
        assert.equal(result.selected, expected);
        assert.equal(result.source, selected.code);
        assert.equal(new Set(result.options).size, result.options.length);
        assert.equal(storage[currentKey], expected);
        assert.deepEqual(storage[customKey], [{ ...earlier, name: earlierName }, { ...later, name: laterName }, reserved]);

        const reload = await load(storage);
        assert.equal(reload.selected, expected);
        assert.equal(reload.source, selected.code);
        assert.deepEqual(reload.writes, []);

        for (const name of [chiptune, soundscape]) {
            assert.equal(await result.select(name), await readFile(new URL(`../examples/${name}`, import.meta.url), "utf8"));
        }
        assert.equal(await result.select(earlierName), earlier.code);
        assert.equal(await result.select(laterName), later.code);
        assert.equal(await result.select(reserved.name), reserved.code);
        assert.deepEqual(result.writes, [currentKey, customKey]);
    }
});

test("a failed migration write retains the custom score and permits deterministic retry", async () => {
    const custom = { name: chiptune, code: "// Saved score", datetime: "2026-03-01T10:00:00Z" };
    const newName = `${chiptune} (custom)`;

    for (const failedKey of [currentKey, customKey]) {
        const storage = { [currentKey]: chiptune, [customKey]: [custom] };
        const result = await load(storage, { failedKey });
        assert.equal(result.selected, newName);
        assert.equal(result.source, custom.code);
        assert.equal(result.warnings.length, 1);
        assert.equal(storage[currentKey], failedKey === currentKey ? chiptune : newName);
        assert.deepEqual(storage[customKey], [custom]);
        assert.deepEqual(result.writes, failedKey === currentKey ? [currentKey] : [currentKey, customKey]);

        const retry = await load(storage, { missing: [`examples/${chiptune}`] });
        assert.equal(retry.selected, newName);
        assert.equal(retry.source, custom.code);
        assert.deepEqual(storage[customKey], [{ ...custom, name: newName }]);
        assert.deepEqual(retry.writes, failedKey === currentKey ? [currentKey, customKey] : [customKey]);
    }
});

test("creating a custom score cannot take over a built-in bookmark", async () => {
    const page = openPlayground(chiptune);
    await settle();
    const source = page.editor.value;
    page.context.one.prompt = async () => chiptune;
    page.context.one.confirm = async () => true;
    page.control("add-preset-btn").click();
    await settle();
    assert.equal(page.editor.value, source);
    assert.deepEqual(page.writes, []);
    assert.equal(page.location.searchParams.get("score"), chiptune);
});
