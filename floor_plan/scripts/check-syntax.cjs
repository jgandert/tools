const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const files = [".", "bench", "scripts", "test_fixtures"].flatMap(directory => fs.readdirSync(path.join(root, directory))
    .filter(name => /\.(?:js|cjs)$/.test(name)).map(name => path.join(directory, name))).sort();
let failed = 0;
for (const file of files) {
    const result = spawnSync(process.execPath, ["--check", file], { cwd: root, encoding: "utf8" });
    if (result.status !== 0 || result.error) {
        failed++;
        console.error(file, result.error || result.stderr || result.stdout || result.signal);
    }
}
console.log(`${files.length - failed}/${files.length} JavaScript files passed syntax checking.`);
if (failed) process.exitCode = 1;
