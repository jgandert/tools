'use strict';
const assert = require('node:assert/strict');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const source = process.argv[2] || join(__dirname, 'run.mjs');
const caller = mkdtempSync(join(tmpdir(), 'svg-tracer-runner-'));
const project = join(caller, 'project');
const directory = join(project, 'tests');
const runner = join(directory, 'run.mjs');
const runtime = join(caller, 'test runtime');
const record = join(caller, 'commands.jsonl');
const script = join(caller, 'runtime.cjs');
const stub = "const { appendFileSync } = require('node:fs');\n" +
    "appendFileSync(process.env.RUNNER_PROBE_LOG, JSON.stringify({kind:'runtime', cwd:process.cwd(), args:process.argv.slice(2)})+'\\n');\n" +
    "process.exit(Number(process.env.RUNNER_PROBE_EXIT || 0));\n";
const cjs = "require('node:fs').appendFileSync(process.env.RUNNER_PROBE_LOG, JSON.stringify({kind:'cjs', cwd:process.cwd()})+'\\n');\n";
let cases = 0;

function run(args, expected, overrides = {}) {
    rmSync(record, { force: true });
    const result = spawnSync(process.execPath, [runner, ...args], {
        cwd: caller, encoding: 'utf8', timeout: 20000,
        env: { ...process.env, BUN_BINARY: runtime, PYTHON_BINARY: runtime,
            RUNNER_PROBE_LOG: record, RUNNER_PROBE_EXIT: '0',
            RUNNER_PROBE_EXEC: process.execPath, RUNNER_PROBE_SCRIPT: script, ...overrides },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    const commands = existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    for (const command of commands) assert.equal(command.cwd, project, 'Children retain the project working directory');
    cases++;
    return { ...result, commands };
}

try {
    mkdirSync(directory, { recursive: true });
    copyFileSync(resolve(source), runner);
    const trampoline = '#!/bin/sh\nexec "$RUNNER_PROBE_EXEC" "$RUNNER_PROBE_SCRIPT" "$@"\n';
    writeFileSync(script, stub);
    writeFileSync(runtime, trampoline, { mode: 0o755 });
    writeFileSync(join(caller, 'test-runtime'), trampoline, { mode: 0o755 });
    mkdirSync(join(directory, 'decoy.browser.test.js'));
    symlinkSync('missing', join(directory, 'unrelated'));
    mkdirSync(join(caller, 'elsewhere', 'child'), { recursive: true });
    symlinkSync(join(caller, 'elsewhere', 'child'), join(caller, 'alias'));
    writeFileSync(join(caller, 'elsewhere', 'runtime'), trampoline, { mode: 0o755 });
    writeFileSync(join(directory, 'test.cjs'), cjs);

    for (const group of ['browser', 'all']) {
        const result = run([group], 1);
        assert.match(result.stderr, /No browser regression suites found/);
        assert.deepEqual(result.commands, [], 'Missing requested suites fail before any child starts');
    }
    for (const args of [[''], ['unknown'], ['core', 'extra']]) {
        const result = run(args, 2);
        assert.match(result.stderr, /Usage:/);
        assert.deepEqual(result.commands, []);
    }
    const coreOnly = run(['core'], 0, { PYTHON_BINARY: './test runtime' });
    assert.deepEqual(coreOnly.commands.map(command => command.kind), ['cjs', 'runtime']);
    assert.deepEqual(coreOnly.commands[1].args, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'trace_cli_test.py']);

    for (const name of ['z.browser.test.js', 'browser.test.js', 'alpha.test.js']) writeFileSync(join(directory, name), '');
    writeFileSync(join(directory, 'extra.test.cjs'), cjs);
    symlinkSync(join(directory, 'browser.test.js'), join(directory, 'linked.browser.test.js'));
    const browserArgs = ['test', join(directory, 'browser.test.js'), join(directory, 'linked.browser.test.js'), join(directory, 'z.browser.test.js')];
    for (const binary of [runtime, './test runtime', './alias/../runtime', `${caller}/alias/../runtime`]) {
        const result = run(['browser'], 0, { BUN_BINARY: binary });
        assert.equal(result.commands.length, 1);
        assert.deepEqual(result.commands[0].args, browserArgs);
    }
    symlinkSync('missing', join(directory, 'missing.test.cjs'));
    run(['browser'], 0);
    rmSync(join(directory, 'missing.test.cjs'));
    symlinkSync('missing', join(directory, 'missing.browser.test.js'));
    run(['core'], 0);
    rmSync(join(directory, 'missing.browser.test.js'));
    run(['core'], 0, { PYTHON_BINARY: './alias/../runtime' });
    run(['core'], 0, { PYTHON_BINARY: `${caller}/alias/../runtime` });
    const core = run(['core'], 0, { PYTHON_BINARY: './test runtime' });
    assert.deepEqual(core.commands.map(command => command.kind), ['cjs', 'cjs', 'runtime', 'runtime']);
    assert.deepEqual(core.commands[2].args, ['test', join(directory, 'alpha.test.js')]);

    const path = { BUN_BINARY: 'test-runtime', PYTHON_BINARY: 'test-runtime', PATH: `${caller}${delimiter}${process.env.PATH || ''}` };
    const explicit = run(['all'], 0, path);
    const implicit = run([], 0, path);
    assert.deepEqual(implicit.commands, explicit.commands);
    assert.deepEqual(explicit.commands[2].args, ['test', ...['alpha.test.js', 'browser.test.js', 'linked.browser.test.js', 'z.browser.test.js'].map(name => join(directory, name))]);
    assert.match(run(['browser'], 1, { BUN_BINARY: './missing-runtime' }).stderr, /Install the required runtime/);
    const failure = run(['browser'], 1, { RUNNER_PROBE_EXIT: '7' });
    assert.match(failure.stdout, /0\/1 regression commands passed/);
    console.log(`PASS regression runner: ${cases} subprocess controls`);
} finally {
    rmSync(caller, { recursive: true, force: true });
}
