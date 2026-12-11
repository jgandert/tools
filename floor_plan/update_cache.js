#!/usr/bin/env bun
// Recompute the canonical example and replace only its embedded JSON body.
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { HTML_PATH, readDefaultExample } = require("./default_example_cli.js");
const { stripComments, optimizeParsed } = require("./orchestrator.js");

function publishCache(source, updated) {
    const temporary = HTML_PATH + "." + randomUUID() + ".tmp";
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
        try {
            fs.writeFileSync(fd, updated);
            fs.fchmodSync(fd, fs.statSync(HTML_PATH).mode & 0o7777);
        } finally {
            fs.closeSync(fd);
        }
        if (!fs.readFileSync(HTML_PATH).equals(source)) {
            throw new Error("index.html changed during optimization. Its current contents were preserved.");
        }
        fs.renameSync(temporary, HTML_PATH);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}

async function main() {
    const { source, html, parsed, dsl, cacheBody } = readDefaultExample(true);
    console.log(`Optimizing ${parsed.modules.length} rooms...`);
    const result = await optimizeParsed(parsed);
    const json = JSON.stringify({ dsl: stripComments(dsl), config: parsed.config, result })
        .replaceAll("<", "\\u003c");
    const updated = html.slice(0, cacheBody.start) + json + html.slice(cacheBody.end);
    publishCache(source, updated);
    console.log(`index.html cache updated. Cost: ${result.cost.toFixed(2)}`);
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
