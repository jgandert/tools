// Original QR Model 2 renderers. No DOM, fonts, or runtime packages are needed for SVG/PNG.
// Four-module margin: https://www.qrcode.com/en/howto/code.html
// PNG chunks, palette, samples and CRC: https://www.w3.org/TR/png-3/
// zlib/Adler-32 and DEFLATE stored blocks: https://www.rfc-editor.org/rfc/rfc1950
// and https://www.rfc-editor.org/rfc/rfc1951 (specifications, not imported code).

const RENDER_MAX_SIDE = 4096;
const RENDER_MAX_MODULES = 177;
const RENDER_NAMES = new Map([
  ['black', '#000'], ['white', '#fff'], ['transparent', '#0000'],
]);

function renderInteger(value, name, min, max) {
  if (typeof value !== 'number') throw new TypeError(name + ' must be a number');
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(name + ' must be an integer from ' + min + ' to ' + max);
  }
  return value;
}

function renderColor(value, name) {
  if (typeof value !== 'string' || value.length > 11) {
    throw new TypeError(name + ' must be a hex color, black, white, or transparent');
  }
  const hex = RENDER_NAMES.get(value.toLowerCase()) ?? value;
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(hex)) {
    throw new TypeError('Invalid ' + name + ' color');
  }
  const text = hex.length <= 5
    ? [...hex.slice(1)].map(ch => ch + ch).join('')
    : hex.slice(1);
  const bytes = text.length === 6 ? text + 'ff' : text;
  return [0, 2, 4, 6].map(i => Number.parseInt(bytes.slice(i, i + 2), 16));
}

// Digit shapes are original, 3 columns by 5 rows. A set bit is one painted square.
// Merge matching horizontal runs in successive rows to keep all backends compact.
const RENDER_GLYPHS = [
  [7, 5, 5, 5, 7], [2, 6, 2, 2, 7], [7, 1, 7, 4, 7], [7, 1, 7, 1, 7],
  [5, 5, 7, 1, 1], [7, 4, 7, 1, 7], [7, 4, 7, 5, 7], [7, 1, 2, 2, 2],
  [7, 5, 7, 5, 7], [7, 5, 7, 1, 7],
].map(rows => {
  const rects = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3;) {
      if (!(rows[y] & (4 >>> x))) { x++; continue; }
      const start = x++;
      while (x < 3 && (rows[y] & (4 >>> x))) x++;
      const previous = rects.find(r => r[0] === start && r[2] === x - start && r[1] + r[3] === y);
      if (previous) previous[3]++;
      else rects.push([start, y, x - start, 1]);
    }
  }
  return rects;
});

// Choose black or white by their WCAG contrast ratios; assume white paper behind alpha.
// https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
function renderAutoInk(color) {
  const opacity = color[3] / 255;
  const linear = i => {
    const s = opacity * color[i] / 255 + (1 - opacity);
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(0) + 0.7152 * linear(1) + 0.0722 * linear(2);
  const v = (luminance + 0.05) ** 2 >= 0.0525 ? 0 : 255;
  return [v, v, v, 255];
}

function makeRenderPlan(qr, options) {
  if (qr == null || typeof qr.getModule !== 'function') {
    throw new TypeError('qr must expose size and getModule(x, y)');
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Rendering options must be an object');
  }
  const size = renderInteger(qr.size, 'qr.size', 1, RENDER_MAX_MODULES);
  const {
    scale: requestedScale = 4, quietZone = 4, numberModules = false,
    foreground = '#000', background = '#fff', numberLight, numberDark,
  } = options;
  renderInteger(requestedScale, 'scale', 1, RENDER_MAX_SIDE);
  renderInteger(quietZone, 'quietZone', 0, RENDER_MAX_SIDE);
  if (typeof numberModules !== 'boolean') throw new TypeError('numberModules must be boolean');
  const maxDigits = String(size * size).length;
  const glyphBox = Math.max(5, 4 * maxDigits - 1);
  const scale = numberModules ? Math.max(requestedScale, glyphBox + 2) : requestedScale;
  const side = (size + 2 * quietZone) * scale;
  if (side > RENDER_MAX_SIDE) {
    throw new RangeError('Rendered side exceeds 4096 pixels; reduce scale or quietZone');
  }
  const light = renderColor(background, 'background');
  const dark = renderColor(foreground, 'foreground');
  const colors = [light, dark,
    numberLight === undefined ? renderAutoInk(light) : renderColor(numberLight, 'numberLight'),
    numberDark === undefined ? renderAutoInk(dark) : renderColor(numberDark, 'numberDark'),
  ];
  // Snapshot exactly once, before touching a caller's canvas. Never use payload text in markup.
  const grid = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const value = qr.getModule(x, y);
      if (typeof value !== 'boolean') throw new TypeError('getModule(x, y) must return a boolean');
      grid[y * size + x] = Number(value);
    }
  }
  const unit = numberModules ? Math.floor((scale - 2) / glyphBox) : 0;
  return { size, scale, side, inset: quietZone * scale, colors, unit, grid };
}

// Partition the base, rather than painting transparent dark modules on top of the
// light color. A semi-transparent module then has the same RGBA value in all outputs.
function walkRenderBase(p, rect) {
  const { size, scale, side, inset, grid } = p;
  if (inset) {
    const inner = size * scale;
    rect(0, 0, side, inset, 0);
    rect(0, inset + inner, side, inset, 0);
    rect(0, inset, inset, inner, 0);
    rect(inset + inner, inset, inset, inner, 0);
  }
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size;) {
      const start = x++;
      const color = grid[row + start];
      while (x < size && grid[row + x] === color) x++;
      rect(inset + start * scale, inset + y * scale, (x - start) * scale, scale, color);
    }
  }
}

function walkRenderLabels(p, row, label) {
  if (!p.unit) return;
  const y = p.inset + row * p.scale + Math.floor((p.scale - 5 * p.unit) / 2);
  for (let col = 0; col < p.size; col++) {
    const index = row * p.size + col;
    const digits = String(index + 1);
    const width = (4 * digits.length - 1) * p.unit;
    const x = p.inset + col * p.scale + Math.floor((p.scale - width) / 2);
    label(x, y, digits, 2 + p.grid[index]);
  }
}

function walkRenderInk(p, rect) {
  if (!p.unit) return;
  const u = p.unit;
  for (let row = 0; row < p.size; row++) {
    walkRenderLabels(p, row, (x, y, digits, color) => {
      for (let i = 0; i < digits.length; i++) {
        const left = x + 4 * i * u;
        for (const [dx, dy, w, h] of RENDER_GLYPHS[digits.charCodeAt(i) - 48]) {
          rect(left + dx * u, y + dy * u, w * u, h * u, color);
        }
      }
    });
  }
}

function renderHex(color, length) {
  return '#' + color.slice(0, length).map(n => n.toString(16).padStart(2, '0')).join('');
}

function renderSvgFill(color) {
  const alpha = color[3] === 255 ? '' : ' fill-opacity="' + color[3] / 255 + '"';
  return 'fill="' + renderHex(color, 3) + '"' + alpha;
}

// SVG glyph paths move relative to one digit's origin and finish at the next digit's
// origin. There are no IDs, CSS variables, external references, or font dependencies.
function renderDigitPaths(unit) {
  return RENDER_GLYPHS.map(rects => {
    let px = 0, py = 0, path = '';
    for (const [x, y, w, h] of rects) {
      path += 'm' + (x - px) * unit + ',' + (y - py) * unit
        + 'h' + w * unit + 'v' + h * unit + 'h-' + w * unit + 'z';
      px = x; py = y;
    }
    return path + 'm' + (4 - px) * unit + ',' + (-py * unit);
  });
}

/** Render an independent, crisp-edged SVG string with a default four-module quiet zone. */
export function renderSvg(qr, options = {}) {
  const p = makeRenderPlan(qr, options);
  const fills = p.colors.map(renderSvgFill);
  const parts = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + p.side + '" height="'
    + p.side + '" viewBox="0 0 ' + p.side + ' ' + p.side
    + '" shape-rendering="crispEdges" role="img"><title>'
    + (p.unit ? 'QR Code with numbered modules' : 'QR Code') + '</title>'];
  const groups = [[], []];
  walkRenderBase(p, (x, y, w, h, color) => {
    groups[color].push('M' + x + ',' + y + 'h' + w + 'v' + h + 'h-' + w + 'z');
  });
  const append = (paths, color) => {
    if (paths.length) parts.push('<path ' + fills[color] + ' d="' + paths.join('') + '"/>');
  };
  append(groups[0], 0);
  append(groups[1], 1);
  if (p.unit) {
    const glyphs = renderDigitPaths(p.unit);
    for (let row = 0; row < p.size; row++) {
      const lines = [[], []];
      walkRenderLabels(p, row, (x, y, digits, color) => {
        let label = 'M' + x + ',' + y;
        for (let i = 0; i < digits.length; i++) label += glyphs[digits.charCodeAt(i) - 48];
        lines[color - 2].push(label);
      });
      append(lines[0], 2);
      append(lines[1], 3);
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

/** Resize and paint an HTMLCanvasElement or OffscreenCanvas; returns the supplied canvas. */
export function renderCanvas(qr, canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') {
    throw new TypeError('canvas must provide a 2D context');
  }
  const p = makeRenderPlan(qr, options);
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx || typeof ctx.fillRect !== 'function') throw new TypeError('2D canvas context unavailable');
  // Translucent ink over an opaque module is still an opaque final pixel and can
  // be rendered on an alpha:false target. The two base colors are the deciding ones.
  if ((p.colors[0][3] < 255 || p.colors[1][3] < 255)
      && ctx.getContextAttributes?.()?.alpha === false) {
    throw new TypeError('Transparent colors require a canvas context with alpha enabled');
  }
  // Resizing also resets transform, clip, blend mode, and any previous bitmap. Zero
  // first so an old tall canvas cannot temporarily allocate oldHeight × newWidth.
  canvas.width = 0;
  canvas.height = p.side;
  canvas.width = p.side;
  ctx.imageSmoothingEnabled = false;
  const styles = p.colors.map(c => renderHex(c, c[3] === 255 ? 3 : 4));
  let active = -1;
  const paint = (x, y, w, h, color) => {
    if (active !== color) { ctx.fillStyle = styles[color]; active = color; }
    ctx.fillRect(x, y, w, h);
  };
  walkRenderBase(p, paint);
  walkRenderInk(p, paint);
  return canvas;
}

// Number pixels use ordinary source-over painting, consistent with SVG and Canvas.
function renderComposite(base, ink) {
  if (ink[3] === 255 || base[3] === 0) return ink;
  if (ink[3] === 0) return base;
  const iw = ink[3] * 255;
  const bw = base[3] * (255 - ink[3]);
  return [0, 1, 2].map(c => Math.round((ink[c] * iw + base[c] * bw) / (iw + bw)))
    .concat(Math.round((iw + bw) / 255));
}

// Filter 0; palette indices are packed most-significant bits first in each scanline.
function renderPngRows(p, bits) {
  const pixels = new Uint8Array(p.side * p.side);
  const paint = (x, y, w, h, color) => {
    if (!color) return; // initialized to the light/quiet-zone palette entry
    for (let i = y * p.side + x, end = i + h * p.side; i < end; i += p.side) {
      pixels.fill(color, i, i + w);
    }
  };
  walkRenderBase(p, paint);
  walkRenderInk(p, paint);
  const perByte = 8 / bits;
  const stride = 1 + Math.ceil(p.side / perByte);
  const rows = new Uint8Array(stride * p.side);
  for (let y = 0; y < p.side; y++) {
    const from = y * p.side;
    let to = y * stride + 1;
    for (let x = 0; x < p.side; x += perByte) {
      let value = 0;
      const count = Math.min(perByte, p.side - x);
      for (let i = 0; i < count; i++) value = (value << bits) | pixels[from + x + i];
      rows[to++] = value << ((perByte - count) * bits);
    }
  }
  return rows;
}

function renderUint32(bytes, i, value) {
  bytes[i] = value >>> 24;
  bytes[i + 1] = value >>> 16;
  bytes[i + 2] = value >>> 8;
  bytes[i + 3] = value;
}

function storedZlibSize(length) {
  return 6 + length + 5 * Math.ceil(length / 65535);
}

function renderStoredZlib(raw) {
  const data = new Uint8Array(storedZlibSize(raw.length));
  data.set([0x78, 0x01]); // DEFLATE, 32 KiB max window, no dictionary; header divisible by 31
  let p = 2, a = 1, b = 0;
  for (let from = 0; from < raw.length;) {
    const n = Math.min(65535, raw.length - from);
    data[p++] = Number(from + n === raw.length); // BFINAL, BTYPE=00, padding
    data[p++] = n; data[p++] = n >>> 8;
    data[p++] = ~n; data[p++] = (~n) >>> 8;
    data.set(raw.subarray(from, from + n), p);
    p += n;
    // At most 65,535 bytes per block: even the larger sum stays an exact JS integer.
    for (let i = from; i < from + n; i++) { a += raw[i]; b += a; }
    a %= 65521; b %= 65521;
    from += n;
  }
  renderUint32(data, p, b * 65536 + a);
  return data;
}

const RENDER_CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let r = n;
  for (let i = 0; i < 8; i++) r = (r >>> 1) ^ ((r & 1) ? 0xedb88320 : 0);
  return r >>> 0;
});

function renderPngChunks(chunks) {
  const size = chunks.reduce((n, [, bytes]) => n + 12 + bytes.length, 8);
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let p = 8;
  for (const [type, bytes] of chunks) {
    renderUint32(out, p, bytes.length); p += 4;
    const start = p;
    for (let i = 0; i < 4; i++) out[p++] = type.charCodeAt(i);
    out.set(bytes, p); p += bytes.length;
    let crc = 0xffffffff;
    for (let i = start; i < p; i++) crc = (crc >>> 8) ^ RENDER_CRC_TABLE[(crc ^ out[i]) & 255];
    renderUint32(out, p, ~crc); p += 4;
  }
  return out;
}

// Both writers use the same validated snapshot, palette and packed scanlines.
function prepareRenderPng(qr, options) {
  const p = makeRenderPlan(qr, options);
  const depth = p.unit ? 2 : 1;
  const palette = p.colors.slice(0, 2);
  if (p.unit) {
    palette.push(renderComposite(p.colors[0], p.colors[2]), renderComposite(p.colors[1], p.colors[3]));
  }
  const ihdr = new Uint8Array(13);
  renderUint32(ihdr, 0, p.side);
  renderUint32(ihdr, 4, p.side);
  ihdr[8] = depth; ihdr[9] = 3; // indexed color, compression/filter/interlace methods all zero
  const chunks = [
    ['IHDR', ihdr], ['PLTE', Uint8Array.from(palette.flatMap(color => color.slice(0, 3)))],
  ];
  if (palette.some(color => color[3] !== 255)) {
    chunks.push(['tRNS', Uint8Array.from(palette, color => color[3])]);
  }
  return { chunks, rows: renderPngRows(p, depth) };
}

function finishRenderPng(chunks, data) {
  chunks.push(['IDAT', data], ['IEND', new Uint8Array(0)]);
  return renderPngChunks(chunks);
}

/** Return deterministic PNG bytes synchronously, with stored DEFLATE blocks and no DOM. */
export function renderPng(qr, options = {}) {
  const { chunks, rows } = prepareRenderPng(qr, options);
  return finishRenderPng(chunks, renderStoredZlib(rows));
}

/** Return the same image, using native zlib-wrapped DEFLATE when it saves bytes. */
export async function renderPngAsync(qr, options = {}) {
  const { chunks, rows } = prepareRenderPng(qr, options);
  return compressRenderPng(chunks, rows);
}

async function compressRenderPng(chunks, rows) {
  let data;
  if (typeof CompressionStream === 'function' && typeof Response === 'function') {
    try {
      // Responses are in-memory stream adapters here, not network requests.
      // PNG requires a zlib wrapper: neither 'gzip' nor 'deflate-raw' is valid.
      const stream = new Response(rows).body.pipeThrough(new CompressionStream('deflate'));
      const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
      if (compressed.length > 0 && compressed.length < storedZlibSize(rows.length)) data = compressed;
    } catch {
      // Some runtimes expose streams but reject this format or fail while reading.
      // The validated rows are already available; never re-read the caller's QR.
    }
  }
  return finishRenderPng(chunks, data ?? renderStoredZlib(rows));
}

// Internal building blocks shared by the opt-in renderer, not part of the public API.
export { makeRenderPlan, renderUint32, renderStoredZlib, finishRenderPng, compressRenderPng };
