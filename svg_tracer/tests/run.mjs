#!/usr/bin/env node
/** Run the maintained regressions without benchmarks or diagnostic studies. */
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const directory = dirname(fileURLToPath(import.meta.url));
const root = dirname(directory);
const group = process.argv[2] || 'all';
if (process.argv.length > 3 || !['core', 'browser', 'all'].includes(group)) {
    console.error('Usage: node tests/run.mjs [core|browser|all]');
    process.exit(2);
}

const files = readdirSync(directory).sort();
const isBrowser = name => name === 'browser.test.js' || name.endsWith('.browser.test.js');
const javascript = files.filter(name => name.endsWith('.test.js') &&
    (group === 'all' || isBrowser(name) === (group === 'browser')));
const bun = process.env.BUN_BINARY || (process.versions.bun ? process.execPath : 'bun');
const python = process.env.PYTHON_BINARY || 'python3';
const commands = [];
if (group !== 'browser') {
    for (const name of ['test.cjs', ...files.filter(name => name.endsWith('.test.cjs'))]) {
        commands.push([process.execPath, [join(directory, name)]]);
    }
}
if (javascript.length) commands.push([bun, ['test', ...javascript.map(name => join(directory, name))]]);
if (group !== 'browser') commands.push([python, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'trace_cli_test.py']]);

let failed = 0;
for (const [program, args] of commands) {
    console.log(`\nRunning ${[program, ...args].join(' ')}`);
    const result = spawnSync(program, args, { cwd: root, stdio: 'inherit' });
    if (result.error) {
        console.error(result.error.message);
        if (result.error.code === 'ENOENT') {
            console.error('Install the required runtime or set BUN_BINARY / PYTHON_BINARY to its executable.');
        }
        failed++;
    } else if (result.signal) {
        console.error(`Interrupted by ${result.signal}.`);
        process.exit(1);
    } else if (result.status !== 0) failed++;
}
console.log(`\n${commands.length - failed}/${commands.length} regression commands passed (${group}).`);
process.exitCode = failed ? 1 : 0;
