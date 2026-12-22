import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { encodeText, renderPng, renderPngAsync, renderSvg, renderCanvas } from '../src/index.js';

// Read the actual PNG structure: bit-packing, chunk CRCs, samples and zlib,
// independently of the library's PNG helpers. Palette, RGB and RGBA are legal.
function png(bytes) {
  const b = Buffer.from(bytes), parts = new Map();
  assert.deepEqual([...b.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  for (let k = 8; k < b.length;) {
    const n = b.readUInt32BE(k), tag = b.toString('ascii', k + 4, k + 8);
    assert.ok(n <= b.length - k - 12 && !parts.has(tag));
    let crc = ~0;
    for (const byte of b.subarray(k + 4, k + 8 + n)) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    assert.equal(b.readUInt32BE(k + 8 + n), (~crc) >>> 0);
    parts.set(tag, b.subarray(k + 8, k + 8 + n)); k += n + 12;
  }
  const ihdr = parts.get('IHDR'), width = ihdr.readUInt32BE(0), height = ihdr.readUInt32BE(4);
  const depth = ihdr[8], type = ihdr[9], names = [...parts.keys()];
  assert.equal(ihdr.length, 13); assert.deepEqual([...ihdr.subarray(10)], [0, 0, 0]);
  if (type === 3) { assert.ok([1, 2, 4, 8].includes(depth)); assert.ok(parts.get('PLTE').length <= 3 * (1 << depth)); }
  else { assert.ok(type === 2 || type === 6); assert.equal(depth, 8); }
  assert.deepEqual(names, ['IHDR', ...(type === 3 ? ['PLTE'] : []), ...(parts.has('tRNS') ? ['tRNS'] : []), 'IDAT', 'IEND']);
  assert.equal(parts.get('IEND').length, 0);
  const raw = inflateSync(parts.get('IDAT'));
  const stride = 1 + (type === 3 ? Math.ceil(width * depth / 8) : width * (type === 2 ? 3 : 4));
  assert.equal(raw.length, stride * height);
  for (let y = 0; y < height; y++) assert.equal(raw[y * stride], 0);
  function get(x, y) {
    let i = y * stride + 1;
    if (type !== 3) { i += x * (type === 2 ? 3 : 4); return [...raw.subarray(i, i + 3), type === 2 ? 255 : raw[i + 3]]; }
    const bit = x * depth, v = (raw[i + (bit >>> 3)] >>> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
    const plte = parts.get('PLTE'); return [...plte.subarray(3 * v, 3 * v + 3), parts.get('tRNS')?.[v] ?? 255];
  }
  return { width, height, depth, type, raw, get };
}
const white = [255, 255, 255, 255], black = [0, 0, 0, 255];
const mark = { width: 1, height: 1, rgba: Uint8ClampedArray.of(7, 65, 201, 255) };
const hqr = v => encodeText('test', { version: v, ecc: 'H', mask: 3 });

function mockCanvas(alpha = true) {
  const c = { width: 5, height: 7, pixels: null };
  const ctx = {
    getContextAttributes: () => ({ alpha }),
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData(image, x, y, sx, sy, w, h) {
      assert.deepEqual([x, sx, sy, w], [0, 0, 0, c.width]); assert.equal(image.width, c.width);
      assert.ok(y + h <= c.height && h <= image.height);
      c.pixels ??= new Uint8Array(c.width * c.height * 4);
      c.pixels.set(image.data.subarray(0, w * h * 4), y * c.width * 4);
    },
  };
  c.getContext = name => { assert.equal(name, '2d'); return ctx; };
  return c;
}

test('a rectangular logo is centered, contained, padded and composited onto the backing; the QR stays unchanged', () => {
  const qr = hqr(2), base = qr.getMatrix(), q = 4, s = 8;
  const logo = { width: 2, height: 1, rgba: Uint8ClampedArray.from([255, 0, 0, 128, 0, 0, 255, 0]) };
  const view = png(renderPng(qr, { logo, scale: s }));
  // V2 outer square [10,15), centered art 24×12 in the backing's 40×40 pixels.
  const left = (q + 10) * s, ax = left + 8, ay = left + 14;
  assert.equal(view.type, 3); assert.equal(view.width, (25 + 2 * q) * s);
  assert.deepEqual(view.get(ax, ay), [255, 127, 127, 255]);
  assert.deepEqual(view.get(ax + 23, ay), white);
  assert.deepEqual(view.get(ax, ay - 1), white);
  assert.deepEqual(view.get(ax, ay + 12), white);
  for (let y = 0; y < view.height; y++) for (let x = 0; x < view.width; x++) {
    if (x >= left && x < left + 40 && y >= left && y < left + 40) continue;
    assert.deepEqual(view.get(x, y), qr.getModule(Math.floor(x / s) - q, Math.floor(y / s) - q) ? black : white);
  }
  assert.deepEqual(qr.getMatrix(), base);
  const svg = renderSvg(qr, { logo, scale: s });
  assert.ok(svg.includes('<image x="120" y="126" width="24" height="12" href="data:image/png;base64,'));
  const badge = png(Buffer.from(/href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/.exec(svg)[1], 'base64'));
  assert.deepEqual([badge.width, badge.height], [24, 12]);
  assert.deepEqual(badge.get(0, 0), view.get(ax, ay));
  assert.doesNotMatch(svg, /<script|foreignObject|data:image\/svg|https?:[^" ]*\.jpg/i);
});

test('central alignment on version 7 renders identically with or without the logo', () => {
  const qr = hqr(7), center = 22;
  for (const moduleShape of ['square', 'rounded', 'dots']) for (const moduleGap of [false, true]) {
    const s = 12, q = 4, p = png(renderPng(qr, { logo: mark, moduleShape, moduleGap, scale: s }));
    const clear = png(renderPng(qr, { moduleShape, moduleGap, scale: s }));
    for (let y = center - 2; y <= center + 2; y++) for (let x = center - 2; x <= center + 2; x++) {
      for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) {
        const px = (q + x) * s + i, py = (q + y) * s + j;
        assert.deepEqual(p.get(px, py), clear.get(px, py));
      }
    }
    assert.deepEqual(p.get((q + center - 4) * s + 6, (q + center) * s + 6), [...mark.rgba]);
    assert.deepEqual(p.get((q + center - 5) * s + 6, (q + center) * s + 6), white); // matte, not art
    assert.deepEqual(p.get(0, 0), white);
    const svg = renderSvg(qr, { logo: mark, moduleShape, moduleGap, scale: s });
    if (moduleShape === 'dots') assert.match(svg, /<circle cx="6" cy="6" r="(?:5|6)"/);
    if (moduleShape === 'rounded') assert.match(svg, /<rect [^>]+rx="(?:2.5|3)"/);
  }
});

test('SVG logo clip references distinguish different geometries in the same document', () => {
  const clips = new Map();
  for (const version of [7, 10]) for (const scale of [8, 12]) for (const quietZone of [4, 5]) {
    const options = { logo: mark, moduleShape: 'dots', scale, quietZone };
    const svg = renderSvg(hqr(version), options);
    const [, id, path] = /<clipPath id="([^"]+)"><path clip-rule="evenodd" d="([^"]+)"/.exec(svg);
    assert.ok(svg.includes(`clip-path="url(#${id})"`));
    if (clips.has(id)) assert.equal(clips.get(id), path);
    clips.set(id, path);
    assert.equal(renderSvg(hqr(version), options), svg);
  }
  assert.ok(new Set(clips.values()).size > 1);
});

test('photo, colored QR and real transparency: PNG chooses lossless types; canvas stripes match decoded output', async () => {
  const qr = hqr(8), rgba = new Uint8ClampedArray(32 * 23 * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([(i / 4) % 251, (i / 4) % 157, (i / 4) % 97, 255], i);
  for (const moduleGap of [false, true]) {
    const opt = { scale: 12, moduleGap, moduleShape: 'dots', foreground: '#18446a', background: '#fff3ec', logo: { width: 32, height: 23, rgba } };
    const p = png(renderPng(qr, opt)), compressed = png(await renderPngAsync(qr, opt));
    assert.equal(p.type, moduleGap ? 6 : 2); assert.equal(compressed.type, p.type); assert.deepEqual(compressed.raw, p.raw);
    const c = mockCanvas(); assert.equal(renderCanvas(qr, c, opt), c);
    for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
      const i = 4 * (y * c.width + x), expected = p.get(x, y);
      for (let k = 0; k < 4; k++) if (c.pixels[i + k] !== expected[k]) assert.fail(`Canvas mismatch at ${x},${y}, channel ${k}`);
    }
    const edge = p.get(14 * 12, 14 * 12); // V8 module (10,10) is data, away from logo
    if (moduleGap) assert.deepEqual(edge, [0, 0, 0, 0]); else assert.equal(edge[3], 255);
    assert.deepEqual(p.get(1, 1), [255, 243, 236, 255]);
    assert.deepEqual(p.get(4 * 12, 4 * 12), [255, 243, 236, 255]);
  }
});

test('reject invisible artwork, mismatched views, number overlays and unsafe render settings before changing canvas', () => {
  const qr = hqr(7), c = mockCanvas();
  const small = { width: 1, height: 1, rgba: new Uint8ClampedArray(4) };
  const hidden = { width: 9, height: 9, rgba: new Uint8ClampedArray(9 * 9 * 4) };
  hidden.rgba.set([0, 0, 0, 255], 4 * 40); // only center opaque; V7 alignment hides it
  for (const opt of [{ logo: small }, { logo: hidden }, { logo: { ...small, rgba: Uint8ClampedArray.from(white) } }]) {
    assert.throws(() => renderCanvas(qr, c, opt), { code: 'LOGO_NOT_VISIBLE' });
  }
  for (const opt of [
    { logo: mark, quietZone: 0 }, { moduleShape: 'dots', background: '#ffffff80' }, { logo: mark, foreground: '#999' },
    { logo: mark, numberModules: true }, { moduleShape: 'rounded', foreground: 'white', background: 'black' },
    { logo: { ...small, width: 257 } }, { logo: { ...small, height: 0 } }, { logo: { ...small, rgba: [0, 0, 0, 0] } },
    { logo: { ...small, rgba: new Uint8ClampedArray(5) } }, { moduleGap: 1 }, { moduleShape: 'circle' },
  ]) assert.throws(() => renderCanvas(qr, c, opt));
  assert.throws(() => renderPng(encodeText('test', { ecc: 'M' }), { logo: mark }), { code: 'LOGO_REQUIRES_H' });
  assert.throws(() => renderPng(hqr(1), { logo: mark }), { code: 'LOGO_GEOMETRY_UNAVAILABLE' });
  assert.throws(() => renderCanvas(qr, mockCanvas(false), { moduleGap: true }), /alpha/i);
  assert.deepEqual([c.width, c.height, c.pixels], [5, 7, null]);
  const foreign = runInNewContext('Uint8ClampedArray.of(7,65,201,255)');
  assert.deepEqual(renderPng(qr, { logo: { ...mark, rgba: foreign } }), renderPng(qr, { logo: mark }));
});

test('async snapshot and stored fallback also hold on the styled path', async () => {
  const qr = hqr(3), logo = { ...mark, rgba: mark.rgba.slice() }, opts = { logo, moduleShape: 'rounded', moduleGap: true };
  const baseline = renderPng(qr, opts), saved = globalThis.CompressionStream;
  const result = renderPngAsync(qr, opts); logo.rgba.fill(0); opts.logo = null;
  assert.deepEqual(png(await result).raw, png(baseline).raw);
  try {
    globalThis.CompressionStream = undefined;
    assert.deepEqual(await renderPngAsync(qr, { ...opts, logo: mark }), baseline);
  } finally { globalThis.CompressionStream = saved; }
});

test('non-square shapes can toggle continuous rounded finders at all three corners', () => {
  const qr = hqr(4);
  for (const options of [{moduleShape: 'rounded'}, {moduleShape: 'dots'}, {moduleShape: 'dots', moduleGap: true}, {moduleShape: 'connected'}]) {
    const image = png(renderPng(qr, { ...options, scale: 12, smoothMarkers: true }));
    const sharp = png(renderPng(qr, { ...options, scale: 12, smoothMarkers: false }));
    for (const [x, y] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]]) {
      const pixel = (dx, dy) => image.get((4 + x) * 12 + dx, (4 + y) * 12 + dy);
      assert.deepEqual(sharp.get((4 + x) * 12, (4 + y) * 12), black);
      assert.deepEqual(pixel(0, 0), white);
      assert.deepEqual(pixel(12, 12), black);
      assert.deepEqual(pixel(24, 24), white);
      for (let i = 0; i < 84; i++) {
        const expected = i < 12 || i >= 72 || (i >= 24 && i < 60) ? black : white;
        assert.deepEqual(pixel(i, 42), expected);
        assert.deepEqual(pixel(42, i), expected);
      }
    }
  }
});

test('transparent backgrounds preserve ink, logo alpha and clear margins in all styles', () => {
  const qr = hqr(2);
  const logo = {width: 1, height: 1, rgba: Uint8ClampedArray.of(12, 98, 45, 128)};
  for (const moduleShape of ['square', 'rounded', 'dots', 'connected']) {
    const options = {moduleShape, background: 'transparent', scale: 12, logo};
    const image = png(renderPng(qr, options));
    assert.deepEqual(image.get(0, 0), [0, 0, 0, 0]);
    assert.deepEqual(image.get(54, 54), black);
    assert.deepEqual(image.get(66, 66), [0, 0, 0, 0]);
    assert.deepEqual(image.get(198, 198), [...logo.rgba]);
    assert.throws(() => renderCanvas(qr, mockCanvas(false), options), /alpha/i);
  }
});
