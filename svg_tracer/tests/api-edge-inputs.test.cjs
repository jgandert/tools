/* Invalid RGBA data must fail before tracing; valid byte containers and numeric
 * arrays retain their values and can cross JavaScript realm boundaries.
 * Run: node tests/api-edge-inputs.test.cjs [path/to/tracer.js]
 */
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { createTracer } = require(path.resolve(process.argv[2] || path.join(__dirname, '..', 'tracer.js')));
const tracer = createTracer();
const bytes = [18, 96, 120, 255, 18, 96, 120, 255];
const options = { colors: 1, noise: 0, minArea: 0 };
const trace = data => tracer.trace({ width: 2, height: 1, data }, options);

const offsetBytes = new Uint8Array([255, ...bytes, 0]);
const valid = [
    ['Uint8Array', new Uint8Array(bytes)],
    ['Uint8ClampedArray', new Uint8ClampedArray(bytes)],
    ['Buffer', Buffer.from(bytes)],
    ['numeric array', bytes.slice()],
    ['byte view with nonzero offset', offsetBytes.subarray(1, 9)],
    ['cross-realm Uint8Array', vm.runInNewContext(`new Uint8Array(${JSON.stringify(bytes)})`)],
    ['cross-realm Uint8ClampedArray', vm.runInNewContext(`new Uint8ClampedArray(${JSON.stringify(bytes)})`)],
    ['cross-realm numeric array', vm.runInNewContext(JSON.stringify(bytes))],
];
for (const Type of [Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array]) {
    valid.push([Type.name, new Type(bytes)]);
}
const customTaggedBytes = new Uint8Array(bytes);
Object.defineProperty(customTaggedBytes, Symbol.toStringTag, {
    get() { throw Error('An RGBA view must be identified without consulting its custom tag'); },
});
valid.push(['unsigned byte view with a custom tag getter', customTaggedBytes]);
const customLengthBytes = new Uint8ClampedArray(bytes);
Object.defineProperty(customLengthBytes, 'length', {
    get() { throw Error('An RGBA view must use its actual storage length'); },
});
valid.push(['unsigned byte view with a custom length getter', customLengthBytes]);
const expected = trace(new Uint8ClampedArray(bytes)).svg;
for (const [name, data] of valid) {
    const before = Array.from(data);
    const result = trace(data);
    assert.equal(result.svg, expected, `${name}: identical SVG`);
    assert.deepEqual(result.stats.palette, ['#126078'], `${name}: exact input paint`);
    assert.deepEqual(Array.from(data), before, `${name}: input unchanged`);
}

const invalid = [
    ['string', bytes.map(value => String.fromCharCode(value)).join('')],
    ['sparse array', Array(bytes.length)],
    ['length-only object', { length: bytes.length }],
    ['wrong byte length', new Uint8Array(bytes.length - 1)],
    ['signed byte view with negative alpha', new Int8Array(bytes)],
    ['integer view with out-of-range channel', new Uint16Array([256, ...bytes.slice(1)])],
    ['floating view with fractional channel', new Float32Array([18.5, ...bytes.slice(1)])],
    ['floating view with nonfinite channel', new Float64Array([NaN, ...bytes.slice(1)])],
    ['floating view with infinite channel', new Float64Array([Infinity, ...bytes.slice(1)])],
    ['BigInt view', new BigUint64Array(bytes.map(BigInt))],
];
const inheritedChannel = bytes.slice();
delete inheritedChannel[0];
Object.setPrototypeOf(inheritedChannel, Object.create(Array.prototype, { 0: { value: bytes[0] } }));
invalid.push(['sparse array with an inherited channel', inheritedChannel]);
const changingInvalidChannel = bytes.slice();
let invalidReads = 0;
Object.defineProperty(changingInvalidChannel, '0', {
    get() { return [256, 256, -1][invalidReads++ % 3]; },
});
invalid.push(['accessor changes between channel bounds checks', changingInvalidChannel]);
for (const Type of [Uint8Array, Uint8ClampedArray, Float64Array]) {
    for (const actualLength of [4, 12]) {
        const data = new Type(actualLength).fill(18);
        Object.defineProperty(data, 'length', { value: bytes.length });
        invalid.push([`${Type.name} with ${actualLength} channels disguised as ${bytes.length}`, data]);
    }
}
const shortReportedLength = new Float64Array([...bytes.slice(0, -1), NaN]);
Object.defineProperty(shortReportedLength, 'length', { value: 0 });
invalid.push(['floating view cannot hide invalid channels with its public length', shortReportedLength]);
// A public Symbol.toStringTag property is descriptive metadata, not evidence
// that a view enforces byte values. Wider and BigInt arrays can override it.
for (const [name, data] of [
    ['nonfinite channel', new Float64Array([NaN, ...bytes.slice(1)])],
    ['fractional channel', new Float64Array([18.5, ...bytes.slice(1)])],
    ['out-of-range channel', new Uint16Array([256, ...bytes.slice(1)])],
    ['negative channel', new Int16Array([-1, ...bytes.slice(1)])],
    ['BigInt channel', new BigUint64Array(bytes.map(BigInt))],
]) {
    for (const tag of ['Uint8Array', 'Uint8ClampedArray']) {
        const tagged = data.slice();
        Object.defineProperty(tagged, Symbol.toStringTag, { value: tag });
        invalid.push([`${name} disguised as ${tag}`, tagged]);
    }
}
for (const value of [undefined, null, NaN, Infinity, -Infinity, -1, 256, 1.5, '18', true, 18n]) {
    for (const index of [0, 3, 7]) {
        const data = bytes.slice();
        data[index] = value;
        invalid.push([`invalid channel ${index}: ${String(value)}`, data]);
    }
}
for (const [name, data] of invalid) {
    let progressCalls = 0;
    assert.throws(
        () => tracer.trace({ width: 2, height: 1, data }, options, () => progressCalls++),
        /RGBA/,
        `${name}: rejected as invalid RGBA data`,
    );
    assert.equal(progressCalls, 0, `${name}: rejected before image processing`);
}
const accessorChannels = bytes.slice();
const reads = new Uint8Array(bytes.length);
for (let index = 0; index < bytes.length; index++) {
    Object.defineProperty(accessorChannels, index, {
        get() { return ++reads[index] === 1 ? bytes[index] : 256; },
    });
}
assert.equal(trace(accessorChannels).svg, expected, 'Tracing uses the validated channel snapshot');
assert.deepEqual(Array.from(reads), bytes.map(() => 1), 'Each numeric-array accessor is read once');
for (const image of [undefined, null, false, 'image', {}]) {
    let progressCalls = 0;
    assert.throws(() => tracer.trace(image, options, () => progressCalls++), /RGBA/);
    assert.equal(progressCalls, 0, 'Invalid image rejected before image processing');
}
const invalidDimensions = [[0, 1], [1, 0], [-1, 1], [1.5, 1], [1, NaN], [Infinity, 1], [2001, 2001]];
for (const [width, height] of invalidDimensions) {
    let dataReads = 0, progressCalls = 0;
    const image = {
        width, height,
        get data() { dataReads++; throw Error('Pixel storage must not be read for rejected dimensions'); },
    };
    assert.throws(() => tracer.trace(image, options, () => progressCalls++), /valid width and height|4 million pixels/);
    assert.equal(dataReads, 0, 'Invalid or oversized dimensions reject before reading pixel storage');
    assert.equal(progressCalls, 0, 'Rejected dimensions never begin processing');
}
console.log(`PASS RGBA input edges: ${valid.length} valid containers, ${invalid.length} invalid buffers, 5 invalid images, ${invalidDimensions.length} dimensions rejected before reading data`);
