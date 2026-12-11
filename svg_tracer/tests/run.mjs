#!/usr/bin/env node
/** Run the maintained regressions without benchmarks or diagnostic studies. */
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const directory = dirname(fileURLToPath(import.meta.url));
const root = dirname(directory);
const group = process.argv[2] ?? 'all';
if (process.argv.length > 3 || !['core', 'browser', 'all'].includes(group)) {
    console.error('Usage: node tests/run.mjs [core|browser|all]');
    process.exit(2);
}

const isBrowser = name => name === 'browser.test.js' || name.endsWith('.browser.test.js');
const files = readdirSync(directory, { withFileTypes: true })
    .filter(({ name }) => {
        if (name === 'test.cjs' || name.endsWith('.test.cjs')) return group !== 'browser';
        return name.endsWith('.test.js') && (group === 'all' || isBrowser(name) === (group === 'browser'));
    })
    .filter(entry => entry.isFile() || entry.isSymbolicLink() && statSync(join(directory, entry.name)).isFile())
    .map(entry => entry.name).sort();
const javascript = files.filter(name => name.endsWith('.test.js'));
if (group !== 'core' && !javascript.some(isBrowser)) {
    console.error(`No browser regression suites found in ${directory}.`);
    process.exit(1);
}
// Anchor explicit paths before changing cwd, without collapsing symlink/.. traversal.
// Bare names retain PATH lookup; a Windows drive-relative path uses that drive's cwd.
function executable(command) {
    if (isAbsolute(command) || basename(command) === command) return command;
    const drive = parse(command).root;
    return `${drive ? resolve(drive) : process.cwd()}${sep}${command.slice(drive.length)}`;
}
const bun = executable(process.env.BUN_BINARY || (process.versions.bun ? process.execPath : 'bun'));
const python = executable(process.env.PYTHON_BINARY || 'python3');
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
