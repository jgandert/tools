/* Exercise the CLI publisher without starting a container or loading Sharp. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');
const { randomUUID } = require('node:crypto');
const vm = require('node:vm');

const runnerPath = process.argv[2] || join(__dirname, '..', 'cli', 'run.mjs');
const runner = readFileSync(runnerPath, 'utf8');
const helper = runner.match(/^async function saveSVG\([^\n]*\) \{[\s\S]*?^\}/m);
assert.ok(helper, 'Find the publication function used by the runner');
const script = new vm.Script(`(${helper[0]})`, { filename: runnerPath });

function publisher(overwrite, warnings, overrides = {}) {
    return script.runInNewContext({
        ...fs, dirname, join, randomUUID, config: { overwrite },
        console: { warn: message => warnings.push(message) },
        ...overrides,
    });
}

async function fileMode(filename) {
    return (await fs.stat(filename)).mode & 0o7777;
}

async function realFiles(root) {
    const warnings = [];
    const destination = join(root, 'existing.svg');
    await fs.writeFile(destination, 'previous');
    const stagingModes = [];
    let unlinks = 0;
    const overwrite = publisher(true, warnings, {
        async open(...args) {
            const file = await fs.open(...args);
            return {
                async writeFile(svg) {
                    stagingModes.push((await file.stat()).mode & 0o7777);
                    await file.writeFile(svg);
                },
                chmod: mode => file.chmod(mode),
                close: () => file.close(),
            };
        },
        async unlink(filename) {
            unlinks++;
            await fs.unlink(filename);
        },
    });
    for (const [mode, mask] of [[0o600, 0o022], [0, 0], [0o444, 0o077], [0o7754, 0o077]]) {
        await fs.chmod(destination, mode);
        process.umask(mask);
        await overwrite(destination, 'replacement');
        const expected = mode & 0o777;
        assert.equal(stagingModes.at(-1) & ~expected, 0, 'Stage restricts access before the write');
        assert.equal(await fileMode(destination), expected, 'Replacement keeps the ordinary mode bits');
        await fs.chmod(destination, 0o600);
        assert.equal(await fs.readFile(destination, 'utf8'), 'replacement');
    }
    assert.equal(unlinks, 0, 'Successful rename consumes each stage');

    process.umask(0o027);
    const control = join(root, 'ordinary-create');
    const ordinary = await fs.open(control, 'wx');
    await ordinary.close();
    const defaultMode = await fileMode(control);
    for (const flag of [false, true]) {
        const fresh = join(root, `new-${flag}.svg`);
        await publisher(flag, warnings)(fresh, 'new output');
        assert.equal(await fileMode(fresh), defaultMode);
        assert.equal(await fs.readFile(fresh, 'utf8'), 'new output');
    }
    const target = join(root, 'target');
    const symlink = join(root, 'link.svg');
    await fs.writeFile(target, 'original target');
    await fs.chmod(target, 0o600);
    await fs.symlink(target, symlink);
    await publisher(true, warnings)(symlink, 'replacement entry');
    assert.ok((await fs.lstat(symlink)).isFile());
    assert.equal(await fileMode(symlink), defaultMode);
    assert.equal(await fs.readFile(target, 'utf8'), 'original target');
    assert.equal(await fileMode(target), 0o600);
    await assert.rejects(publisher(false, warnings)(destination, 'clobber'), { code: 'EEXIST' });
    assert.equal(await fs.readFile(destination, 'utf8'), 'replacement');
    assert.deepEqual((await fs.readdir(root)).filter(name => name.endsWith('.tmp')), []);

    const foreign = join(root, '.svg-tracer-collision.tmp');
    await fs.writeFile(foreign, 'foreign stage');
    const colliding = publisher(true, warnings, { randomUUID: () => 'collision' });
    await assert.rejects(colliding(destination, 'clobber'), { code: 'EEXIST' });
    assert.equal(await fs.readFile(foreign, 'utf8'), 'foreign stage');
    assert.deepEqual(warnings, []);

    const saved = join(root, 'saved.svg');
    const cleanup = publisher(false, warnings, {
        randomUUID: () => 'retained',
        async unlink() { throw new Error('cannot remove stage'); },
    });
    await cleanup(saved, 'published bytes');
    const retained = join(root, '.svg-tracer-retained.tmp');
    assert.equal(await fs.readFile(saved, 'utf8'), 'published bytes');
    assert.equal((await fs.stat(saved)).ino, (await fs.stat(retained)).ino);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(retained) && warnings[0].includes('cannot remove stage'));
}

async function failedOperations() {
    for (const fault of ['lstat', 'writeFile', 'chmod', 'close', 'link', 'rename']) {
        const primary = new Error(`primary ${fault}`);
        const warnings = [], calls = [];
        const perform = name => async () => {
            calls.push(name);
            if (name === fault) throw primary;
            if (name === 'unlink' || name === 'close' && ['writeFile', 'chmod'].includes(fault)) {
                throw new Error(`cleanup ${name}`);
            }
        };
        const save = publisher(fault !== 'link', warnings, {
            mkdir: async () => {},
            async lstat() {
                await perform('lstat')();
                return { isFile: () => true, mode: 0o600 };
            },
            async open() {
                calls.push('open');
                return { writeFile: perform('writeFile'), chmod: perform('chmod'), close: perform('close') };
            },
            link: perform('link'), rename: perform('rename'), unlink: perform('unlink'),
        });
        await assert.rejects(save('/output/example.svg', 'new'), error => error === primary);
        if (fault === 'lstat') {
            assert.deepEqual(calls, ['lstat']);
            assert.deepEqual(warnings, []);
            continue;
        }
        assert.equal(calls.filter(name => name === 'close').length, 1, fault);
        assert.equal(calls.at(-1), 'unlink', fault);
        assert.ok(warnings.some(message => message.includes('cleanup unlink')), fault);
        if (fault === 'writeFile' || fault === 'chmod') {
            assert.ok(warnings.some(message => message.includes('cleanup close')), fault);
        }
        assert.deepEqual(calls.filter(name => name === 'link' || name === 'rename'),
            fault === 'link' || fault === 'rename' ? [fault] : [], fault);
    }
}

async function main() {
    const root = await fs.mkdtemp(join(tmpdir(), 'svg-publication-'));
    const oldMask = process.umask();
    try {
        await realFiles(root);
        await failedOperations();
    } finally {
        process.umask(oldMask);
        await fs.rm(root, { recursive: true, force: true });
    }
    console.log('PASS CLI publication modes, exclusive ownership, and cleanup failures');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
