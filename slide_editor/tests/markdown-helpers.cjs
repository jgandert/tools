const { readFileSync } = require("node:fs");
const path = require("node:path");

// The shared renderer is a classic browser script inside the root ESM package.
// Evaluate its CommonJS branch without changing the browser's loading contract.
const filename = path.resolve(__dirname, "../../md-renderer.js");
const rendererModule = { exports: {} };
const load = new Function("module", readFileSync(filename, "utf8"));
load(rendererModule);
module.exports = rendererModule.exports;
