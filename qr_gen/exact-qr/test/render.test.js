import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { encodeText, renderPngAsync } from '../src/index.js';
import { renderCanvas, renderPng, renderSvg } from '../src/render.js';

const symbol = (size, f = (x, y) => (x + y) % 2 === 0) => ({ size, getModule: f });

// Separate PNG reader for verification: CRC is calculated bitwise (no production tables)
// and Node's independent inflater checks the stored blocks and zlib stream checksum.
function decodePng(bytes) {
  assert.ok(bytes instanceof Uint8Array);
  const b = Buffer.from(bytes);
  assert.deepEqual([...b.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = new Map();
  for (let p = 8; p < b.length;) {
    const n = b.readUInt32BE(p);
    const type = b.toString('ascii', p + 4, p + 8);
    assert.ok(p + n + 12 <= b.length);
    const data = b.subarray(p + 8, p + 8 + n);
    let crc = 0xffffffff;
    for (const byte of b.subarray(p + 4, p + 8 + n)) {
      crc ^= byte;
      for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
    }
    assert.equal(b.readUInt32BE(p + n + 8), (~crc) >>> 0, type + ' CRC');
    assert.ok(!chunks.has(type));
    chunks.set(type, data);
    p += n + 12;
  }
  const names = [...chunks.keys()];
  assert.deepEqual(names, chunks.has('tRNS')
    ? ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'] : ['IHDR', 'PLTE', 'IDAT', 'IEND']);
  const header = chunks.get('IHDR');
  assert.equal(header.length, 13);
  const side = header.readUInt32BE(0);
  assert.equal(header.readUInt32BE(4), side);
  const depth = header[8];
  assert.ok(depth === 1 || depth === 2);
  assert.deepEqual([...header.subarray(9)], [3, 0, 0, 0]);
  assert.equal(chunks.get('IEND').length, 0);
  const plte = chunks.get('PLTE'), alpha = chunks.get('tRNS') ?? [];
  assert.equal(plte.length, 3 * (1 << depth));
  const palette = Array.from({ length: 1 << depth }, (_, i) =>
    [...plte.subarray(i * 3, i * 3 + 3), alpha[i] ?? 255]);
  const zlib = chunks.get('IDAT');
  const raw = inflateSync(zlib);
  const stride = 1 + Math.ceil(side * depth / 8);
  assert.equal(raw.length, side * stride);
  for (let y = 0; y < side; y++) assert.equal(raw[y * stride], 0);
  const get = (x, y) => {
    const byte = raw[y * stride + 1 + Math.floor(x * depth / 8)];
    const shift = 8 - depth - (x * depth) % 8;
    return palette[(byte >>> shift) & ((1 << depth) - 1)];
  };
  return { side, depth, palette, names, raw, zlib, get };
}

function expandColor(hex) {
  const s = hex.slice(1);
  const rgb = s.length <= 4 ? [...s].map(x => x + x).join('') : s;
  return [0, 2, 4, 6].map(i => i >= rgb.length ? 255 : Number.parseInt(rgb.slice(i, i + 2), 16));
}

// Actual Canvas calls are recorded; a verifier rasterizes the rectangular shapes on
// a clear sheet. This does not depend on optional native Canvas bindings.
function mockCanvas(alpha = true) {
  const ops = [];
  const ctx = {
    fillStyle: '', getContextAttributes: () => ({ alpha }),
    fillRect(x, y, w, h) { ops.push([x, y, w, h, expandColor(this.fillStyle)]); },
  };
  const canvas = {
    width: 7, height: 11,
    getContext(type) { assert.equal(type, '2d'); return ctx; },
  };
  return { ops, ctx, canvas };
}

// Independent small parser for the integer rectangular SVG path subset produced by
// this renderer. Exercises actual path geometry, including the relative digit paths.
function svgRects(svg) {
  const ops = [];
  for (const m of svg.matchAll(/<path ([^>]+)\/>/g)) {
    const hex = /fill="(#[\da-f]{6})"/i.exec(m[1])[1];
    const opacity = /fill-opacity="([\d.]+)"/.exec(m[1]);
    const color = expandColor(hex);
    if (opacity) color[3] = Math.round(Number(opacity[1]) * 255);
    const path = / d="([^"]+)"/.exec(m[1])[1];
    const tokens = path.match(/[Mmhvz]|-?\d+/g);
    let x = 0, y = 0, sx = 0, sy = 0, right = 0, bottom = 0;
    for (let i = 0; i < tokens.length;) {
      const op = tokens[i++];
      if (op === 'M' || op === 'm') {
        x = (op === 'M' ? 0 : x) + Number(tokens[i++]);
        y = (op === 'M' ? 0 : y) + Number(tokens[i++]);
        sx = right = x; sy = bottom = y;
      } else if (op === 'h') {
        x += Number(tokens[i++]); right = Math.max(right, x);
      } else if (op === 'v') {
        y += Number(tokens[i++]); bottom = Math.max(bottom, y);
      } else {
        assert.equal(op, 'z');
        assert.equal(x, sx);
        assert.ok(right > sx && bottom > sy);
        ops.push([sx, sy, right - sx, bottom - sy, color]);
        x = sx; y = sy;
      }
    }
  }
  return ops;
}

function raster(side, ops) {
  const pixels = new Array(side * side);
  for (const [x, y, w, h, color] of ops) {
    assert.ok([x, y, w, h].every(Number.isInteger));
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= side && y + h <= side);
    for (let row = y; row < y + h; row++) {
      for (let i = row * side + x; i < row * side + x + w; i++) {
        if (!pixels[i] || color[3] === 255) { pixels[i] = color; continue; }
        const old = pixels[i], fa = color[3] / 255, ba = old[3] / 255;
        const a = fa + ba * (1 - fa);
        pixels[i] = a === 0 ? [0, 0, 0, 0] :
          [0, 1, 2].map(c => Math.round((fa * color[c] + ba * (1 - fa) * old[c]) / a))
            .concat(Math.round(a * 255));
      }
    }
  }
  return (x, y) => pixels[y * side + x];
}

function allBackends(qr, opt = {}) {
  const png = decodePng(renderPng(qr, opt));
  const { ctx, ops, canvas } = mockCanvas();
  assert.equal(renderCanvas(qr, canvas, opt), canvas);
  assert.equal(ctx.imageSmoothingEnabled, false);
  assert.equal(canvas.width, png.side);
  assert.equal(canvas.height, png.side);
  const svg = renderSvg(qr, opt);
  assert.ok(svg.includes('shape-rendering="crispEdges"'));
  assert.ok(svg.includes('viewBox="0 0 ' + png.side + ' ' + png.side + '"'));
  assert.doesNotMatch(svg, /<(text|use|image|script|foreignObject)\b|\bhref=/i);
  return { png, svg, vector: raster(png.side, svgRects(svg)), canvas: raster(png.side, ops) };
}

test('default quiet zone is four entire modules on all four sides; edges and runs are sharp', () => {
  const qr = symbol(3, (x, y) => y === 0 || (y === 2 && x !== 1));
  const out = allBackends(qr);
  assert.equal(out.png.side, (3 + 8) * 4);
  assert.equal(out.png.depth, 1);
  assert.ok(!out.png.names.includes('tRNS'));
  for (let y = 0; y < out.png.side; y++) for (let x = 0; x < out.png.side; x++) {
    const u = Math.floor(x / 4) - 4, v = Math.floor(y / 4) - 4;
    const black = u >= 0 && u < 3 && v >= 0 && v < 3 && qr.getModule(u, v);
    const color = black ? [0, 0, 0, 255] : [255, 255, 255, 255];
    for (const get of [out.png.get, out.vector, out.canvas]) assert.deepEqual(get(x, y), color);
  }
});

test('odd-width, zero-margin packed pixels and RGBA remain literal even when both base colors have alpha', () => {
  const qr = symbol(3);
  for (const pair of [
    { background: '#aabbcc80', foreground: '#1234', light: [170, 187, 204, 128], dark: [17, 34, 51, 68] },
    { background: 'TRANSPARENT', foreground: '#B3C', light: [0, 0, 0, 0], dark: [187, 51, 204, 255] },
    { background: '#2468aC', foreground: 'black', light: [36, 104, 172, 255], dark: [0, 0, 0, 255] },
  ]) {
    const out = allBackends(qr, { ...pair, scale: 1, quietZone: 0 });
    assert.equal(out.png.side, 3);
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
      const expected = qr.getModule(x, y) ? pair.dark : pair.light;
      for (const get of [out.png.get, out.vector, out.canvas]) assert.deepEqual(get(x, y), expected);
    }
    for (let y = 0; y < 3; y++) assert.equal(out.png.raw[y * 2 + 1] & 31, 0, 'pad bits');
  }
});

const glyphRows = {
  0: ['###', '#.#', '#.#', '#.#', '###'], 1: ['.#.', '##.', '.#.', '.#.', '###'],
  2: ['###', '..#', '###', '#..', '###'], 3: ['###', '..#', '###', '..#', '###'],
  4: ['#.#', '#.#', '###', '..#', '..#'], 5: ['###', '#..', '###', '..#', '###'],
  6: ['###', '#..', '###', '#.#', '###'], 7: ['###', '..#', '.#.', '.#.', '.#.'],
  8: ['###', '#.#', '###', '#.#', '###'], 9: ['###', '#.#', '###', '..#', '###'],
};

function expectedLabelPixel(value, scale, unit, px, py) {
  const text = String(value);
  const gx = Math.floor((px - Math.floor((scale - (4 * text.length - 1) * unit) / 2)) / unit);
  const gy = Math.floor((py - Math.floor((scale - 5 * unit) / 2)) / unit);
  const column = gx % 4;
  return gx >= 0 && gx < 4 * text.length - 1 && gy >= 0 && gy < 5
    && column !== 3 && glyphRows[text[Math.floor(gx / 4)]][gy][column] === '#';
}

test('every light and dark module is numbered row-major starting at 1; all three outputs match digit by digit', () => {
  const qr = symbol(4);
  for (const [requested, scale, unit] of [[1, 9, 1], [24, 24, 3]]) {
    const out = allBackends(qr, { scale: requested, quietZone: 1, numberModules: true,
      background: '#abc', foreground: '#123', numberLight: '#10f', numberDark: '#fe0' });
    assert.equal(out.png.side, 6 * scale);
    assert.equal(out.png.depth, 2);
    const colors = ['#abc', '#123', '#10f', '#fe0'].map(expandColor);
    for (let y = 0; y < out.png.side; y++) for (let x = 0; x < out.png.side; x++) {
      const col = Math.floor(x / scale) - 1, row = Math.floor(y / scale) - 1;
      let which = 0;
      if (col >= 0 && col < 4 && row >= 0 && row < 4) {
        which = Number(qr.getModule(col, row));
        if (expectedLabelPixel(row * 4 + col + 1, scale, unit, x % scale, y % scale)) which += 2;
      }
      for (const get of [out.png.get, out.vector, out.canvas]) assert.deepEqual(get(x, y), colors[which]);
    }
  }
});

test('automatic ink adapts to reversed foreground/background; semitransparent custom ink blends once', () => {
  const qr = symbol(2, x => x === 0);
  const reversed = allBackends(qr, { scale: 2, quietZone: 0, numberModules: true, background: '#000', foreground: '#fff' });
  assert.equal(reversed.png.side, 14); // 7px is the minimum for a single digit
  for (const get of [reversed.png.get, reversed.vector, reversed.canvas]) {
    assert.deepEqual(get(3, 1), [0, 0, 0, 255]); // digit one, white dark-designated module
    assert.deepEqual(get(10, 1), [255, 255, 255, 255]); // digit two, black light-designated module
  }
  const alpha = allBackends(qr, { numberModules: true, quietZone: 0, background: '#0f0',
    foreground: '#00f', numberDark: '#ff000080', numberLight: '#0000' });
  for (const get of [alpha.png.get, alpha.vector, alpha.canvas]) {
    assert.deepEqual(get(3, 1), [128, 0, 127, 255]);
    assert.deepEqual(get(10, 1), [0, 255, 0, 255]);
  }
});

test('synchronous multi-block PNG has exact block boundaries, no padding records, and decodes', () => {
  const qr = symbol(21, (x, y) => x === 0 || y === 20);
  const bytes = renderPng(qr, { scale: 31, quietZone: 4 });
  assert.deepEqual(bytes, renderPng(qr, { scale: 31, quietZone: 4 }), 'deterministic bytes');
  const { get, raw, zlib, side } = decodePng(bytes);
  assert.equal(side, 899);
  assert.ok(raw.length > 65535);
  assert.equal(zlib.readUInt16BE(0) % 31, 0);
  let total = 0, blocks = 0, p = 2, last;
  do {
    last = zlib[p++];
    assert.ok(last === 0 || last === 1);
    const len = zlib.readUInt16LE(p), complement = zlib.readUInt16LE(p + 2);
    assert.equal(len ^ complement, 65535);
    assert.equal(len, Math.min(65535, raw.length - total));
    total += len; p += 4 + len; blocks++;
  } while (!last);
  assert.equal(total, raw.length);
  assert.equal(p + 4, zlib.length);
  assert.equal(blocks, Math.ceil(raw.length / 65535));
  assert.deepEqual(get(124, 124), [0, 0, 0, 255]);
  assert.deepEqual(get(125 + 31, 124), [255, 255, 255, 255]);
});

test('version 40 at the standard margin can label the final module 31329 without clipping', () => {
  const out = decodePng(renderPng(symbol(177, () => true), { numberModules: true }));
  const scale = 21;
  assert.equal(out.side, (177 + 8) * scale);
  const last = (4 + 176) * scale;
  for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) {
    const v = expectedLabelPixel(31329, scale, 1, x, y) ? 255 : 0;
    assert.deepEqual(out.get(last + x, last + y), [v, v, v, 255]);
  }
  assert.deepEqual(out.get(last + scale, last), [255, 255, 255, 255]);
});

test('invalid inputs and unsafe sizes fail before source iteration or canvas resizing', () => {
  const { canvas, ops } = mockCanvas();
  let calls = 0;
  const qr = symbol(21, () => { calls++; return true; });
  for (const opts of [
    { scale: 0 }, { scale: -1 }, { scale: 1.5 }, { scale: Infinity }, { scale: Number.MAX_SAFE_INTEGER },
    { quietZone: -1 }, { quietZone: NaN }, { scale: 4096 }, { quietZone: 3000 }, { numberModules: true, quietZone: 4096 },
  ]) assert.throws(() => renderCanvas(qr, canvas, opts), RangeError);
  for (const opts of [
    null, [], { scale: '2' }, { numberModules: 0 }, { background: 34 }, { foreground: '#12' },
    { foreground: 'url(#x)' }, { numberLight: '#000" onload="a' }, { foreground: '__proto__' },
    { background: 'red' }, { numberDark: '#1234567' }, { foreground: '#000000000' },
  ]) assert.throws(() => renderCanvas(qr, canvas, opts), TypeError);
  assert.equal(calls, 0);
  assert.deepEqual([canvas.width, canvas.height, ops.length], [7, 11, 0]);
  assert.throws(() => renderPng(null), TypeError);
  assert.throws(() => renderSvg({ size: 2 }), TypeError);
  assert.throws(() => renderPng(symbol(178)), RangeError);
  assert.throws(() => renderPng(symbol(0)), RangeError);
  assert.throws(() => renderCanvas(symbol(2, () => 1), canvas), TypeError);
  assert.throws(() => renderCanvas(qr, { getContext: () => null }), TypeError);
  assert.throws(() => renderCanvas(qr, mockCanvas(false).canvas, { foreground: '#1234' }), TypeError);
  assert.doesNotThrow(() => renderCanvas(qr, mockCanvas(false).canvas,
    { numberModules: true, numberDark: '#1234' }));
  assert.deepEqual([canvas.width, canvas.height], [7, 11]);
});

test('each module is read once per output, without relying on or mutating a matrix getter', () => {
  for (const paint of [renderPng, renderSvg, q => renderCanvas(q, mockCanvas().canvas)]) {
    const seen = new Set();
    const qr = Object.freeze({
      size: 5, get modules() { throw new Error('must not fetch or mutate public matrix'); },
      getModule(x, y) {
        const key = x + ',' + y;
        assert.ok(x >= 0 && y >= 0 && x < 5 && y < 5 && !seen.has(key));
        seen.add(key);
        return x === y;
      },
    });
    paint(qr);
    assert.equal(seen.size, 25);
  }
});

const sampleText = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';

function samePngImage(left, right) {
  const a = decodePng(left), b = decodePng(right);
  assert.deepEqual([a.names, a.side, a.depth, a.palette], [b.names, b.side, b.depth, b.palette]);
  // Equal scanlines plus equal palette/index metadata prove every sample, pad bit and alpha.
  assert.deepEqual(a.raw, b.raw);
}

test('async PNG compresses real QR, alpha and numbered images without changing any samples', async () => {
  const qr = encodeText(sampleText, { minEcc: 'Q' });
  assert.deepEqual([qr.version, qr.ecc, qr.mask, qr.usedBits], [4, 'Q', 1, 380]);
  // Pin the stored PNGs for the mixed-case sample.
  const cases = [
    [{ scale: 8 }, '9d7e646c3ec81c49ff23cbf686dff4118e8ea3f7e18abbdf61053b6653e82a96'],
    [{ scale: 8, numberModules: true }, '70b10dde44d39ac94457e19d330cc5d8dffb57eb442898217c41ba6d9d8baee7'],
    [{ scale: 3, foreground: '#164d2980', background: 'transparent' },
      '9fbf949708a389f4c6165018ff8d416f2693d3262b16d142c647dac1ba415f02'],
    [{ numberModules: true, foreground: '#22334480', background: 'transparent',
      numberLight: '#fc00', numberDark: '#ff008080' },
      '282fb1a0800e2e2a8057bf4dca532c38581cf505a9d44b8724749235f60f5cff'],
  ];
  for (const [options, expectedHash] of cases) {
    const plain = renderPng(qr, options);
    assert.equal(createHash('sha256').update(plain).digest('hex'), expectedHash);
    const compressed = await renderPngAsync(qr, options);
    assert.ok(compressed.length < plain.length / 2, 'native compression should make this QR under half the size');
    samePngImage(compressed, plain);
  }
  const tiny = symbol(1);
  const tinyOptions = { scale: 1, quietZone: 0 };
  const compressed = await renderPngAsync(tiny, tinyOptions), plain = renderPng(tiny, tinyOptions);
  assert.ok(compressed.length <= plain.length);
  samePngImage(compressed, plain);
});

test('async PNG snapshots before yielding and rejects invalid size and module data', async () => {
  const options = { scale: 3, background: '#abcd' };
  const reference = renderPng(symbol(19, (x, y) => x === y), options);
  let snapshotOpen = true, calls = 0;
  const qr = symbol(19, (x, y) => { assert.ok(snapshotOpen); calls++; return x === y; });
  const result = renderPngAsync(qr, options);
  snapshotOpen = false;
  options.scale = 30;
  options.numberModules = true;
  assert.equal(calls, 19 * 19);
  samePngImage(await result, reference);
  await assert.rejects(renderPngAsync(qr, { scale: 4096 }), RangeError);
  await assert.rejects(renderPngAsync(symbol(1, () => 1)), TypeError);
  assert.equal(calls, 19 * 19);
});

test('standalone async PNG returns exact stored bytes for missing, failing or larger compression', async () => {
  const source = readFileSync(new URL('../dist/exact-qr.js', import.meta.url), 'utf8');
  const qr = symbol(5, (x, y) => x === y);
  const options = { scale: 7, foreground: '#1234', numberModules: true };
  const stored = Buffer.from(renderPng(qr, options));
  for (const mode of ['unavailable', 'no Response', 'constructor fails', 'stream fails', 'larger stream']) {
    let calls = 0, formatSeen;
    class FixtureStream {
      constructor(format) {
        ++calls; formatSeen = format;
        if (mode === 'constructor fails') throw new TypeError('unsupported format');
        // A valid but deliberately oversized zlib stream: add an empty nonfinal stored block.
        const chunks = [];
        return new TransformStream({
          transform(chunk) {
            if (mode === 'stream fails') throw new Error('injected read failure');
            chunks.push(chunk);
          },
          flush(ctrl) {
            const zlib = deflateSync(Buffer.concat(chunks), { level: 0 });
            ctrl.enqueue(Buffer.concat([zlib.subarray(0, 2), Buffer.from([0, 0, 0, 255, 255]), zlib.subarray(2)]));
          },
        });
      }
    }
    const context = {
      Response: mode === 'no Response' ? undefined : Response,
      CompressionStream: mode === 'unavailable' ? undefined : FixtureStream,
    };
    runInNewContext(source, context);
    let read = 0;
    const wrapped = symbol(qr.size, (x, y) => { read++; return qr.getModule(x, y); });
    const data = await context.ExactQR.renderPngAsync(wrapped, options);
    assert.deepEqual(Buffer.from(data), stored, mode);
    assert.equal(read, qr.size ** 2, mode + ' must not render twice');
    assert.equal(calls, mode === 'unavailable' || mode === 'no Response' ? 0 : 1, mode);
    if (calls) assert.equal(formatSeen, 'deflate', 'PNG requires the zlib wrapper');
    const before = calls;
    await assert.rejects(context.ExactQR.renderPngAsync(wrapped, { scale: 4096 }), /exceeds 4096/);
    assert.equal(calls, before, 'invalid size must fail before compression');
    assert.equal(read, qr.size ** 2, 'invalid size must fail before reading modules');
  }
});
