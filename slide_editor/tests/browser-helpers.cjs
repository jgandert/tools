const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const { once } = require("node:events");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const { chromium } = require("playwright");
const { expect } = require("playwright/test");

const slideDirectory = path.resolve(__dirname, "..");
const expectedScripts = [
    "one.js", "md-renderer.js", "zip-reader.js", "asset-loader.js", "source.js",
    "text-protection.js", "layouts.js", "diagram.js", "diagram-dom.js", "slide-renderer.js", "app.js",
];

async function startServer() {
    const files = new Map([
        ["/one.js", path.resolve(slideDirectory, "../one.js")],
        ["/one.css", path.resolve(slideDirectory, "../one.css")],
        ["/md-renderer.js", path.resolve(slideDirectory, "../md-renderer.js")],
        ["/Inter-VariableFont_opsz,wght.ttf", path.resolve(slideDirectory, "../Inter-VariableFont_opsz,wght.ttf")],
        ["/material-symbols.woff2", path.resolve(slideDirectory, "../material-symbols.woff2")],
        ...["index.html", ...expectedScripts.slice(2)].map(name => ["/slide_editor/" + name, path.join(slideDirectory, name)]),
    ]);
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".ttf": "font/ttf", ".woff2": "font/woff2" };
    const server = createServer(async (request, response) => {
        const file = files.get(new URL(request.url, "http://127.0.0.1").pathname);
        if (!file) {
            response.writeHead(404).end();
            return;
        }
        try {
            const bytes = await readFile(file);
            response.writeHead(200, { "Content-Type": types[path.extname(file)], "Cache-Control": "no-store" });
            response.end(bytes);
        } catch {
            response.writeHead(500).end();
        }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
        url: new URL(`http://127.0.0.1:${server.address().port}/`),
        close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    };
}

async function createBrowserHarness() {
    const server = await startServer();
    try {
        const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
        const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
        return {
            browser, server,
            close: async () => {
                try { await browser.close(); }
                finally { await server.close(); }
            },
        };
    } catch (error) {
        await server.close();
        throw error;
    }
}

async function loadTool(page, harness, protocol = "http") {
    await page.route("**/*", route => {
        const url = new URL(route.request().url());
        return url.protocol === "file:" || url.origin === harness.server.url.origin ? route.continue() : route.abort();
    });
    const url = protocol === "file" ? pathToFileURL(path.join(slideDirectory, "index.html")) : new URL("slide_editor/index.html", harness.server.url);
    await page.goto(url.href);
    await page.waitForFunction(() => document.documentElement.dataset.ready === "true");
}

async function openPage(t, harness, options = {}) {
    const context = await harness.browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 1000 }, ...options });
    t.after(() => context.close());
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    return { page, context, pageErrors };
}

function runPython(program, input) {
    const result = spawnSync("python3", ["-c", program], { input, maxBuffer: 128 * 1024 * 1024 });
    assert.equal(result.status, 0, result.error?.message || result.stderr?.toString());
    return result.stdout;
}

/** Python's ZIP implementation supplies independent fixtures and validation. */
function createZip(entries) {
    return runPython(`
import base64, io, json, sys, zipfile
files = json.load(sys.stdin)
output = io.BytesIO()
with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
    for name, content in files:
        archive.writestr(name, base64.b64decode(content))
sys.stdout.buffer.write(output.getvalue())
`, Buffer.from(JSON.stringify(entries.map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")]))));
}

function readZip(bytes) {
    return JSON.parse(runPython(`
import base64, io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    assert archive.testzip() is None
    print(json.dumps({entry.filename: {
        "content": base64.b64encode(archive.read(entry)).decode(),
        "method": entry.compress_type,
    } for entry in archive.infolist()}))
`, Buffer.from(bytes)).toString());
}

module.exports = { createBrowserHarness, loadTool, openPage, expectedScripts, createZip, readZip, expect };
