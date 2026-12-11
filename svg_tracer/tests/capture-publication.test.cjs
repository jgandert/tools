/* Publish and read real captures with synthetic PNGs supplied by a process-local launcher. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { syncBuiltinESMExports } = require('node:module');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { createInterface } = require('node:readline');
const { crc32, deflateSync } = require('node:zlib');
const { loadCapture } = require('./verify-sharp-raster.cjs');

const sizes = [1024, 2000];
const command = join(__dirname, 'capture-sharp-raster.mjs');
const manifestName = 'manifest.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const userAgent = author => 'Synthetic publication control ' + author + ' Chrome/1.0.0.0';

// Each child has a private event pipe. Waiting on stdin also pauses a synchronous reader.
function event(line) { fs.writeSync(3, line + '\n'); }
function pause() {
    event('pause');
    const token = Buffer.alloc(1);
    assert.equal(fs.readSync(0, token), 1, 'Parent released the paused child');
    assert.equal(token[0], 1);
}

function installWriterStub({ input, variant, author, faults }) {
    const has = fault => faults.includes(fault);
    require('./helpers/browser.cjs').launchChromium = async () => {
        if (has('launch')) throw Error('injected launcher failure');
        return {
            version: () => '1.0.0.0',
            async newPage() {
                return { async evaluate(_callback, request) {
                    if (!request) return userAgent(author);
                    if (request.size === 2000 && has('producer')) throw Error('injected second producer failure');
                    if (request.size === 2000 && has('pause-producer')) pause();
                    return fs.readFileSync(join(input, variant + '-' + request.size + '.png')).toString('base64');
                } };
            },
            async close() {
                event('close');
                if (has('close')) throw Error('injected browser close failure');
            },
        };
    };
    const { writeFile, rename, rm } = fsp;
    Object.assign(fsp, {
        async writeFile(filename, data, ...options) {
            const name = basename(filename);
            if (has('short-png') && name.startsWith('sharp-2000-') || has('short-manifest') && name === manifestName) {
                await writeFile(filename, Buffer.from(data).subarray(0, 19), ...options);
                throw Error('injected partial write to ' + name);
            }
            return writeFile(filename, data, ...options);
        },
        async rename(from, to) {
            const name = basename(to);
            event('rename ' + name);
            if (name === manifestName && has('pause-manifest')) pause();
            if (name === manifestName && has('fail-manifest')) throw Error('injected manifest rename failure');
            return rename(from, to);
        },
        async rm(directory, options) {
            event('cleanup');
            if (has('cleanup')) throw Error('injected stage removal failure');
            return rm(directory, options);
        },
    });
    syncBuiltinESMExports();
    const log = console.log;
    console.log = (...args) => {
        if (String(args[0]).startsWith('Captured ')) event('success');
        log(...args);
    };
}

function pinnedReader(directory) {
    const read = fs.readFileSync;
    Object.assign(fs, { readFileSync(filename, ...options) {
        const snapshot = read(filename, ...options);
        if (filename === join(directory, manifestName)) pause();
        return snapshot;
    } });
    const { manifest, images } = loadCapture(directory);
    assert.deepEqual([...images.keys()], sizes);
    console.log(JSON.stringify(manifest));
}

// The variants have identical transparent pixels and distinct, valid ancillary text.
function createInputs(input) {
    fs.mkdirSync(input);
    const variants = { old: [], one: [], two: [] };
    function chunk(type, data) {
        const output = Buffer.alloc(data.length + 12);
        output.writeUInt32BE(data.length);
        output.write(type, 4, 4, 'ascii');
        data.copy(output, 8);
        output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
        return output;
    }
    for (const size of sizes) {
        const header = Buffer.alloc(13);
        header.writeUInt32BE(size);
        header.writeUInt32BE(size, 4);
        header[8] = 8;
        header[9] = 6;
        const compressed = deflateSync(Buffer.alloc((size * 4 + 1) * size));
        const rgbaSHA256 = hash(Buffer.alloc(size * size * 4));
        for (const [variant, records] of Object.entries(variants)) {
            const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
                chunk('tEXt', Buffer.from('Variant\0' + variant)), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
            fs.writeFileSync(join(input, variant + '-' + size + '.png'), png);
            const pngSHA256 = hash(png);
            const filename = 'sharp-' + size + '-chromium-' + pngSHA256 + '.png';
            records.push({ filename, width: size, height: size, pngSHA256, rgbaSHA256 });
        }
    }
    return variants;
}

function canonicalCapture(directory, input, original) {
    fs.mkdirSync(directory);
    const source = fs.readFileSync(join(__dirname, 'fixtures', 'sharp_geometric_test.png'));
    const records = original.map(record => {
        const filename = 'sharp-' + record.width + '-chromium.png';
        fs.copyFileSync(join(input, 'old-' + record.width + '.png'), join(directory, filename));
        return { ...record, filename };
    });
    const manifest = {
        schemaVersion: 1, source: 'sharp_geometric_test.png', sourceSHA256: hash(source),
        sourceWidth: source.readUInt32BE(16), sourceHeight: source.readUInt32BE(20),
        browserName: 'chromium', chromium: '1.0.0.0', userAgent: userAgent('original'),
        platform: process.platform, architecture: process.arch, captureMethod: 'canvas.drawImage',
        imageSmoothingEnabled: true, imageSmoothingQuality: 'high', completeImage: true, records,
    };
    fs.writeFileSync(join(directory, manifestName), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
}

const children = new Map();
function start(args, env = {}) {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    const events = [];
    let stdout = '', stderr = '', failure;
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const eventPipe = child.stdio[3];
    assert(eventPipe && 'read' in eventPipe, 'Readable child event pipe');
    const ready = new Promise(resolve => {
        createInterface({ input: eventPipe }).on('line', line => {
            events.push(line);
            if (line === 'pause') resolve(true);
        });
        child.once('error', error => { failure = error; resolve(false); });
        child.once('exit', () => resolve(false));
    });
    const timer = setTimeout(() => {
        failure = Error('Timed out waiting for ' + args.join(' '));
        child.kill('SIGKILL');
    }, 30000);
    const done = new Promise(resolve => child.once('close', (code, signal) => {
        clearTimeout(timer);
        children.delete(child);
        resolve({ code, signal, stdout, stderr, events, failure });
    }));
    children.set(child, done);
    return {
        child, done,
        async waitForPause() {
            if (await ready) return;
            const result = await done;
            throw result.failure || Error('Child exited before its pause: ' + result.code + ' ' + result.signal + ' ' + result.stderr);
        },
        release() { child.stdin.end(Buffer.from([1])); },
    };
}

function checkExit(result, code) {
    assert.ifError(result.failure);
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.code, code, result.stderr);
}
function failed(result, diagnostic, closeCount = 1) {
    checkExit(result, 1);
    assert.equal(result.stdout, '', 'Failed capture printed a success report');
    assert.match(result.stderr, diagnostic);
    assert.equal(result.events.filter(line => line === 'close').length, closeCount);
    assert.equal(result.events.filter(line => line === 'cleanup').length, 1);
}
function verified(directory, records, author) {
    const { manifest, images } = loadCapture(directory);
    assert.deepEqual([...images.keys()], sizes);
    assert.deepEqual(manifest.records, records);
    assert.equal(manifest.userAgent, userAgent(author));
    return manifest;
}
function committed(result, directory, records, author) {
    checkExit(result, 0);
    const manifest = verified(directory, records, author);
    const [report, ...json] = result.stdout.trimEnd().split('\n');
    assert.equal(report, 'Captured full-image Chromium working pixels in ' + directory);
    assert.deepEqual(JSON.parse(json.join('\n')), manifest);
    assert.deepEqual(result.events.filter(line => line !== 'pause'), [
        'close', ...records.map(record => 'rename ' + record.filename), 'rename ' + manifestName, 'cleanup', 'success',
    ]);
    return manifest;
}
function checkPNGs(directory, records) {
    for (const record of records) assert.equal(hash(fs.readFileSync(join(directory, record.filename))), record.pngSHA256);
}
const names = directory => fs.readdirSync(directory).sort();
const stages = directory => names(directory).filter(name => name.startsWith('.capture-'));

async function run() {
    const root = fs.mkdtempSync(join(tmpdir(), 'sharp-publication-'));
    try {
        const input = join(root, 'input'), template = join(root, 'canonical');
        const variants = createInputs(input);
        const old = canonicalCapture(template, input, variants.old);
        const oldBytes = fs.readFileSync(join(template, manifestName));
        function seeded(name) {
            const directory = join(root, name);
            fs.cpSync(template, directory, { recursive: true });
            return directory;
        }
        function unchanged(directory) {
            assert.deepEqual(fs.readFileSync(join(directory, manifestName)), oldBytes);
            assert.deepEqual(verified(directory, old.records, 'original'), old);
        }
        function writer(directory, faults = [], author = 'A', variant = 'one') {
            return start(['--require', __filename, command, directory], {
                CAPTURE_PUBLICATION_STUB: JSON.stringify({ input, variant, author, faults }),
            });
        }
        const reader = directory => start([__filename, '--pinned-reader', directory]);
        unchanged(template);
        const staging = seeded('staged-errors');
        for (const [fault, diagnostic] of Object.entries({
            launch: /launcher failure/, producer: /second producer failure/, close: /browser close failure/,
            'short-png': /partial write to sharp-2000-/, 'short-manifest': /partial write to manifest\.json/,
        })) {
            const result = await writer(staging, [fault]).done;
            failed(result, diagnostic, fault === 'launch' ? 0 : 1);
            assert.deepEqual(result.events, fault === 'launch' ? ['cleanup'] : ['close', 'cleanup']);
            unchanged(staging);
            assert.deepEqual(names(staging), names(template));
        }

        const combined = seeded('combined-errors');
        const secondary = await writer(combined, ['producer', 'close', 'cleanup']).done;
        failed(secondary, /second producer failure/);
        assert.deepEqual(secondary.events, ['close', 'cleanup']);
        assert.equal(stages(combined).length, 1);
        const warnings = secondary.stderr.trim().split('\n');
        assert.equal(warnings.length, 3);
        assert.match(warnings[0], /Warning: .*browser close failure/);
        assert(warnings[1].includes(join(combined, stages(combined)[0])) && warnings[1].includes('stage removal failure'));
        assert.equal(warnings[2], 'injected second producer failure');
        unchanged(combined);

        const cleanup = seeded('cleanup-warning');
        const successful = await writer(cleanup, ['cleanup']).done;
        committed(successful, cleanup, variants.one, 'A');
        assert.equal(stages(cleanup).length, 1);
        assert(successful.stderr.includes(join(cleanup, stages(cleanup)[0])) && successful.stderr.includes('stage removal failure'));
        assert.deepEqual(names(join(cleanup, stages(cleanup)[0])), []);
        checkPNGs(cleanup, old.records);

        // A directory at the second PNG blocks a real rename after the first PNG has been promoted.
        const blocked = seeded('blocked-png');
        const blocker = join(blocked, variants.one[1].filename);
        fs.mkdirSync(blocker);
        const late = await writer(blocked).done;
        failed(late, /EISDIR|ENOTDIR|EPERM|is a directory/i);
        assert.deepEqual(late.events, ['close', ...variants.one.map(record => 'rename ' + record.filename), 'cleanup']);
        unchanged(blocked);
        checkPNGs(blocked, [variants.one[0]]);
        assert.deepEqual(stages(blocked), []);
        fs.rmdirSync(blocker);
        const noCommit = await writer(blocked, ['fail-manifest']).done;
        failed(noCommit, /manifest rename failure/);
        unchanged(blocked);
        checkPNGs(blocked, variants.one);
        assert.deepEqual(stages(blocked), []);

        const fresh = join(root, 'first-capture');
        failed(await writer(fresh, ['short-manifest']).done, /partial write to manifest\.json/);
        assert.deepEqual(names(fresh), []);
        failed(await writer(fresh, ['fail-manifest']).done, /manifest rename failure/);
        assert.deepEqual(names(fresh), variants.one.map(record => record.filename).sort());
        assert.throws(() => loadCapture(fresh), { code: 'ENOENT' });
        checkPNGs(fresh, variants.one);
        committed(await writer(fresh).done, fresh, variants.one, 'A');

        const [first, second] = variants.one.map(record => join(fresh, record.filename));
        const target = join(root, 'symlink-target');
        fs.writeFileSync(first, 'corrupt digest destination');
        fs.writeFileSync(target, 'untouched');
        fs.unlinkSync(second);
        fs.symlinkSync(target, second);
        committed(await writer(fresh, [], 'repair').done, fresh, variants.one, 'repair');
        assert(fs.lstatSync(second).isFile());
        assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');

        const interrupted = seeded('terminated');
        const stopped = writer(interrupted, ['pause-producer']);
        await stopped.waitForPause();
        assert(stopped.child.kill('SIGKILL'));
        const killed = await stopped.done;
        assert.ifError(killed.failure);
        assert.equal(killed.signal, 'SIGKILL');
        assert.equal(killed.stdout, '');
        unchanged(interrupted);
        const stranded = stages(interrupted);
        assert.equal(stranded.length, 1);
        checkPNGs(join(interrupted, stranded[0]), [variants.one[0]]);
        committed(await writer(interrupted).done, interrupted, variants.one, 'A');
        assert.deepEqual(stages(interrupted), stranded, 'Retry leaves the other writer’s stage alone');

        for (const { name, variantB, failA } of [
            { name: 'different-encodings', variantB: 'two', failA: false },
            { name: 'same-encoding', variantB: 'one', failA: false },
            { name: 'same-encoding-failed-rename', variantB: 'one', failA: true },
        ]) {
            const directory = seeded(name);
            const different = variantB !== 'one';
            const oldReader = different ? reader(directory) : null;
            if (oldReader) await oldReader.waitForPause();
            const faults = ['pause-manifest'];
            if (failA) faults.push('fail-manifest');
            const a = writer(directory, faults);
            await a.waitForPause();
            const b = committed(await writer(directory, [], 'B', variantB).done, directory, variants[variantB], 'B');
            const bBytes = fs.readFileSync(join(directory, manifestName));
            const bReader = different ? reader(directory) : null;
            if (bReader) await bReader.waitForPause();
            a.release();
            const finalA = await a.done;
            if (failA) {
                failed(finalA, /manifest rename failure/);
                assert.deepEqual(fs.readFileSync(join(directory, manifestName)), bBytes);
                assert.deepEqual(verified(directory, variants[variantB], 'B'), b);
            } else {
                committed(finalA, directory, variants.one, 'A');
            }
            if (oldReader && bReader) {
                for (const { held, manifest } of [{ held: oldReader, manifest: old }, { held: bReader, manifest: b }]) {
                    held.release();
                    const pinned = await held.done;
                    checkExit(pinned, 0);
                    assert.deepEqual(JSON.parse(pinned.stdout), manifest);
                }
            }
            assert.deepEqual(stages(directory), []);
            checkPNGs(directory, old.records);
        }
    } finally {
        const remaining = [...children];
        for (const [child] of remaining) child.kill('SIGKILL');
        await Promise.all(remaining.map(([, done]) => done));
        fs.rmSync(root, { recursive: true, force: true });
    }
    console.log('PASS capture publication under failed writes, close and cleanup errors, termination and concurrent readers and writers');
}

if (process.env.CAPTURE_PUBLICATION_STUB) installWriterStub(JSON.parse(process.env.CAPTURE_PUBLICATION_STUB));
else if (process.argv[2] === '--pinned-reader') pinnedReader(process.argv[3]);
else run().catch(error => { console.error(error); process.exitCode = 1; });
