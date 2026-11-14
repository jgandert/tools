const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createRenderer } = require("./dom-helpers.cjs");

function zipEnvironment(t, codecs = true) {
    const renderer = createRenderer();
    t.after(() => renderer.close());
    // Supply standard browser APIs absent from jsdom. Both ZIP implementations
    // are evaluated unchanged; no archive or rendering function is replaced.
    Object.assign(renderer.window, {
        Blob, TextEncoder, TextDecoder, ReadableStream,
        CompressionStream: codecs ? CompressionStream : undefined,
        DecompressionStream: codecs ? DecompressionStream : undefined,
    });
    renderer.window.eval(readFileSync(path.join(__dirname, "../../one.js"), "utf8") + "\nwindow.zipUnderTest = one.zip;");
    return {
        ...renderer,
        create: renderer.window.zipUnderTest.create,
        read: renderer.window.presentationZip.read,
    };
}

function python(program, input) {
    const result = spawnSync("python3", ["-c", program], { input, maxBuffer: 128 * 1024 * 1024 });
    assert.equal(result.status, 0, result.error?.message || result.stderr.toString());
    return result.stdout;
}

function independentZip(entries, compressed = false) {
    return new Blob([python(`
import base64, io, json, sys, zipfile
entries = json.load(sys.stdin)
output = io.BytesIO()
with zipfile.ZipFile(output, "w", compression=zipfile.${compressed ? "ZIP_DEFLATED" : "ZIP_STORED"}) as archive:
    for name, content in entries:
        archive.writestr(name, base64.b64decode(content))
sys.stdout.buffer.write(output.getvalue())
`, Buffer.from(JSON.stringify(entries.map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")]))))], { type: "application/zip" });
}

async function inspectZip(blob) {
    return JSON.parse(python(`
import base64, io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    assert archive.testzip() is None
    print(json.dumps({entry.filename: {
        "content": base64.b64encode(archive.read(entry)).decode(),
        "method": entry.compress_type,
    } for entry in archive.infolist()}))
`, Buffer.from(await blob.arrayBuffer())).toString());
}

const assetName = "assets/read me (1),日本語.bin";
const binary = Buffer.from([0, 1, 127, 128, 254, 255]);
const source = `<!-- text-protection: {"words":["Product Family"],"patterns":["SKU-#"]} -->
<!-- layout: cards | numbered: true | columns: 2 | section: Café -->
# Product Family

### Source DG-134

[3](#badge) [Check](#icon-check), **rich** content and SKU-7.

### Next

> [!CALLOUT] Authored component
> Keep every character.

<!-- notes -->
Speaker-only notes.

---

# Connected source

\`\`\`diagram
node a "Start" at 0,20
  | **A** description with DG-134.
node b "Finish" at 600,20
edge a.right -> b.left arrows both dashed label "Review"
\`\`\`
`;
const css = '/* Authored CSS. */\n:root { --display: Georgia, serif; --accent: #123456; }\n@font-face { font-family: "Example"; src: url("fonts/body.woff2"); }\n';

for (const codecs of [true, false]) test(`production STORE export and presentation import preserve source and binary assets with native codecs=${codecs}`, async t => {
    const environment = zipEnvironment(t, codecs);
    const entries = [
        { name: "slides.md", content: source }, { name: "slides.css", content: css },
        { name: assetName, content: binary }, { name: "fonts/body.woff2", content: binary },
    ];
    const blob = await environment.create(entries, { compression: "store" });
    assert.equal(blob.type, "application/zip");
    const independent = await inspectZip(blob);
    assert.deepEqual(Object.keys(independent).sort(), entries.map(entry => entry.name).sort());
    for (const entry of entries) {
        assert.equal(independent[entry.name].method, 0);
        assert.deepEqual(Buffer.from(independent[entry.name].content, "base64"), Buffer.from(entry.content));
    }
    const imported = await environment.read(blob);
    assert.equal(imported.markdown, source);
    assert.equal(imported.css, css);
    assert.deepEqual([...imported.assets.keys()].sort(), [assetName, "fonts/body.woff2"]);
    for (const bytes of imported.assets.values()) assert.deepEqual(Buffer.from(bytes), binary);
    const records = environment.build(imported.markdown);
    assert.equal(records.length, 2);
    assert.equal(records[0].node.querySelectorAll(".content-card").length, 2);
    assert.equal(records[1].node.querySelectorAll(".diagram-edge").length, 1);
    assert.equal(records[0].notes.textContent, "Speaker-only notes.");
    assert.match(imported.markdown, /text-protection/);
    assert.doesNotMatch(imported.markdown, /protected-token|data-diagram-model|blob:/);

    const edited = imported.markdown.replace('label "Review"', 'label "Edited review"') + "\n";
    const exported = await environment.create([
        { name: "slides.md", content: edited }, { name: "slides.css", content: imported.css },
        ...[...imported.assets].map(([name, content]) => ({ name, content })),
    ], { compression: "store" });
    const reopened = await environment.read(exported);
    assert.equal(reopened.markdown, edited);
    assert.equal(reopened.css, css);
    assert.deepEqual(Buffer.from(reopened.assets.get(assetName)), binary);
    assert.equal(environment.build(reopened.markdown)[1].node.querySelector(".diagram-edge-label").textContent, "Edited review");
});

test("an independent compressed ZIP can be imported, unwrapped and exported as an independently readable stored ZIP", async t => {
    const environment = zipEnvironment(t);
    const imported = await environment.read(independentZip([
        ["Original/slides.md", source], ["Original/slides.css", css], ["Original/" + assetName, binary],
    ], true));
    assert.equal(imported.markdown, source);
    assert.equal(imported.css, css);
    assert.deepEqual([...imported.assets.keys()], [assetName]);
    const output = await environment.create([
        { name: "slides.md", content: imported.markdown }, { name: "slides.css", content: imported.css },
        ...[...imported.assets].map(([name, content]) => ({ name, content })),
    ], { compression: "store" });
    const independent = await inspectZip(output);
    assert.deepEqual(Object.keys(independent).sort(), [assetName, "slides.css", "slides.md"]);
    assert.ok(Object.values(independent).every(entry => entry.method === 0));
    assert.deepEqual(Buffer.from(independent[assetName].content, "base64"), binary);
});

test("missing native decompression fails clearly for compressed input while stored recovery remains available", async t => {
    const environment = zipEnvironment(t, false);
    const entries = [["slides.md", source], ["slides.css", css]];
    await assert.rejects(environment.read(independentZip(entries, true)), /cannot open compressed ZIPs/);
    const recovered = await environment.read(independentZip(entries));
    assert.equal(recovered.markdown, source);
    assert.equal(recovered.css, css);
});

test("unfinished author source is exportable and recoverable without the renderer replacing it", async t => {
    const environment = zipEnvironment(t);
    const unfinished = source.replace('node b "Finish" at 600,20', 'node b "Finish" at');
    assert.throws(() => environment.build(unfinished), /node|point|at/i);
    const blob = await environment.create([
        { name: "slides.md", content: unfinished }, { name: "slides.css", content: css },
        { name: assetName, content: binary },
    ], { compression: "store" });
    const imported = await environment.read(blob);
    assert.equal(imported.markdown, unfinished);
    assert.equal(imported.css, css);
    assert.deepEqual(Buffer.from(imported.assets.get(assetName)), binary);
    assert.throws(() => environment.build(imported.markdown), /node|point|at/i);
});

test("the complete example deck survives the real ZIP write/read path and still builds all 18 slides", async t => {
    const environment = zipEnvironment(t);
    const markdown = readFileSync(path.join(__dirname, "../examples/slides.md"), "utf8");
    const style = readFileSync(path.join(__dirname, "../examples/slides.css"), "utf8");
    const blob = await environment.create([
        { name: "slides.md", content: markdown }, { name: "slides.css", content: style },
    ], { compression: "store" });
    const imported = await environment.read(blob);
    assert.equal(imported.markdown, markdown);
    assert.equal(imported.css, style);
    assert.equal(environment.build(imported.markdown).length, 18);
    assert.equal(imported.assets.size, 0);
});
