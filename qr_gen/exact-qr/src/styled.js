// Opt-in output for styled Model 2 symbols. The underlying QR is never changed.
import { makeRenderPlan, renderUint32, renderStoredZlib, finishRenderPng, compressRenderPng } from './render.js';
import { prepareModuleStyle, connectedCorners } from './modulestyle.js';
import { markerMask } from './matrix.js';
import { vectorLogo } from './logo.js';
import { planLogoGeometry, protectedModuleMask } from './logogeometry.js';

// Packed pixel words are used only within this machine. File and DOM channels
// are written in explicit RGBA order, so this works with either byte ordering.
function pixelWord(bytes) { return new Uint32Array(Uint8Array.from(bytes).buffer)[0]; }
function wordBytes(word) { return new Uint8Array(Uint32Array.of(word).buffer); }
function hex(color) { return '#' + color.slice(0, 3).map(n => n.toString(16).padStart(2, '0')).join(''); }
function luminance(color) {
  const [r, g, b] = color.slice(0, 3).map(c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const VIEW = Object.getPrototypeOf(Uint8Array.prototype);
const viewType = Object.getOwnPropertyDescriptor(VIEW, Symbol.toStringTag).get;
const viewLength = Object.getOwnPropertyDescriptor(VIEW, 'length').get;

function logoRaster(logo) {
  if (!logo || typeof logo !== 'object') throw new TypeError('logo must be a decoded RGBA raster');
  const { width, height, rgba } = logo;
  if (![width, height].every(n => Number.isInteger(n) && n >= 1 && n <= 256)) {
    throw new RangeError('Decoded logo width and height must each be integers from 1 to 256');
  }
  if (viewType.call(rgba) !== 'Uint8ClampedArray') throw new TypeError('logo.rgba must be a Uint8ClampedArray');
  if (viewLength.call(rgba) !== width * height * 4) throw new RangeError('Decoded logo has the wrong RGBA length');
  return { width, height, rgba: new Uint8ClampedArray(rgba) };
}

// Area filtering on reduction retains fine marks. On enlargement, interpolate
// neighboring pixel centers. Clamp at the edges; never sample outside the logo.
function axisWeights(source, target) {
  return Array.from({ length: target }, (_, i) => {
    if (target >= source) {
      const p = Math.max(0, Math.min(source - 1, (i + 0.5) * source / target - 0.5));
      const j = Math.floor(p), t = p - j;
      return t === 0 ? [[j, 1]] : [[j, 1 - t], [j + 1, t]];
    }
    const a = i * source / target, b = (i + 1) * source / target;
    const weights = [];
    for (let j = Math.floor(a); j < Math.ceil(b); j++) {
      weights.push([j, (Math.min(b, j + 1) - Math.max(a, j)) / (b - a)]);
    }
    return weights;
  });
}

function makeBadge(p, geometry, logo) {
  const { x, y, side } = geometry;
  const { width, height, rgba } = logo;
  const inner = (side - 2) * p.scale, amount = inner / Math.max(width, height);
  const w = Math.max(1, Math.min(inner, Math.round(width * amount)));
  const h = Math.max(1, Math.min(inner, Math.round(height * amount)));
  const left = p.inset + x * p.scale, top = p.inset + y * p.scale, extent = side * p.scale;
  const ax = left + Math.floor((extent - w) / 2), ay = top + Math.floor((extent - h) / 2);
  // Filter premultiplied channels so invisible pixels cannot create halos.
  // With opaque backing, composite before filtering as usual.
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    for (let c = 0; c < 3; c++) {
      rgb[j++] = p.transparent ? rgba[i + c] : Math.round((rgba[i + c] * a + p.colors[0][c] * (255 - a)) / 255);
    }
  }
  const xs = axisWeights(width, w), ys = axisWeights(height, h);
  const bytes = new Uint8Array(w * h * 4), words = new Uint32Array(bytes.buffer);
  let visible = false;
  for (let py = 0; py < h; py++) {
    const cellRow = Math.floor((ay + py - p.inset) / p.scale) * p.size;
    for (let px = 0; px < w; px++) {
      let r = 0, g = 0, b = 0, alpha = 0;
      for (const [sy, wy] of ys[py]) for (const [sx, wx] of xs[px]) {
        const pixel = sy * width + sx;
        const k = 3 * pixel;
        const weight = wx * wy * (p.transparent ? rgba[4 * pixel + 3] / 255 : 1);
        alpha += weight;
        r += rgb[k] * weight; g += rgb[k + 1] * weight; b += rgb[k + 2] * weight;
      }
      const i = py * w + px, j = 4 * i;
      bytes[j + 3] = Math.round(255 * alpha);
      if (!bytes[j + 3]) continue;
      const divisor = p.transparent ? alpha : 1;
      bytes[j] = Math.round(r / divisor);
      bytes[j + 1] = Math.round(g / divisor);
      bytes[j + 2] = Math.round(b / divisor);
      if (!visible && words[i] !== p.solid[0] && !p.protected[cellRow + Math.floor((ax + px - p.inset) / p.scale)]) visible = true;
    }
  }
  if (!visible) {
    const e = new RangeError('Logo has no visible pixels outside protected modules on this background');
    e.code = 'LOGO_NOT_VISIBLE'; throw e;
  }
  return { x, y, side, left, top, extent, ax, ay, width: w, height: h, words, transparent: p.transparent };
}

// Match the canvas's premultiplied 8-bit storage at antialiased edges.
function inkPixel(bytes, offset, color, alpha) {
  if (!alpha) return;
  for (let c = 0; c < 3; c++) {
    bytes[offset + c] = Math.round(Math.round(color[c] * alpha / 255) * 255 / alpha);
  }
  bytes[offset + 3] = alpha;
}

function makeTiles(p, style) {
  return p.colors.slice(0, 2).map((color, index) => {
    const data = new Uint8Array(style.coverage.length * 4);
    for (let i = 0; i < style.coverage.length; i++) {
      const a = style.coverage[i], j = i * 4;
      if (style.gap || p.transparent) {
        if (color[3]) inkPixel(data, j, color, a);
      } else {
        for (let c = 0; c < 3; c++) {
          data[j + c] = index ? Math.round((color[c] * a + p.colors[0][c] * (255 - a)) / 255) : color[c];
        }
        data[j + 3] = 255;
      }
    }
    return new Uint32Array(data.buffer);
  });
}

// Reuse the rounded tile's coverage in selected quadrants. For a concave
// corner the ink occupies the complement of the same circular arc.
function connectedTiles(p) {
  const s = p.scale;
  const coverage = p.rounded.coverage;
  return Array.from({ length: 32 }, (_, index) => {
    const bytes = new Uint8Array(4 * s * s);
    for (let i = 0; i < coverage.length; i++) {
      const corner = Number(i % s >= s / 2) + 2 * Number(Math.floor(i / s) >= s / 2);
      const a = index & (1 << corner) ? coverage[i] : 255;
      const ink = index & 16 ? a : 255 - a;
      if (p.transparent) {
        inkPixel(bytes, 4 * i, p.colors[1], ink);
        continue;
      }
      for (let c = 0; c < 3; c++) {
        bytes[4 * i + c] = Math.round((ink * p.colors[1][c] + (255 - ink) * p.colors[0][c]) / 255);
      }
      bytes[4 * i + 3] = 255;
    }
    return new Uint32Array(bytes.buffer);
  });
}

function styledPlan(qr, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Rendering options must be an object');
  const { scale = 4, quietZone = 4, numberModules = false, foreground, background, logo } = options;
  const style = prepareModuleStyle(scale, options);
  if (numberModules !== false) throw new TypeError('Numbered diagnostic output cannot be combined with logos or styled modules');
  if (!Number.isInteger(quietZone) || quietZone < 4) throw new RangeError('Styled output requires a quiet zone of at least four modules');
  const p = makeRenderPlan(qr, { scale: style?.scale ?? scale, quietZone, foreground, background });
  if (qr.size !== 17 + 4 * qr.version) throw new RangeError('Styled output requires a matching Model 2 version and size');
  const [light, dark] = p.colors;
  p.transparent = light[3] === 0;
  const backing = p.transparent ? 1 : luminance(light);
  if ((!p.transparent && light[3] !== 255) || dark[3] !== 255 || (backing + 0.05) / (luminance(dark) + 0.05) < 4.5) {
    throw new RangeError('Use opaque dark ink on a light or transparent background with at least 4.5:1 contrast');
  }
  p.style = style; p.solid = [p.transparent ? 0 : pixelWord(light), pixelWord(dark)];
  if (logo != null) {
    const geometry = planLogoGeometry(qr);
    p.protected = geometry.protectedModules;
    p.badge = makeBadge(p, geometry, logoRaster(logo));
  } else {
    p.protected = protectedModuleMask(qr.version);
    p.badge = null;
  }
  // Shapes and gaps apply to timing, format and version cells. Logo placement
  // still reserves the complete function mask.
  p.solidCells = style ? markerMask(qr.version, style.shape === 'dots') : p.protected;
  const connected = style?.shape === 'connected';
  p.tiles = style && !connected ? makeTiles(p, style) : null;
  const { smoothMarkers = true } = options;
  if (typeof smoothMarkers !== 'boolean') throw new TypeError('smoothMarkers must be boolean');
  const roundFinders = smoothMarkers && style && style.shape !== 'square';
  if (connected || roundFinders) {
    // Keep each finder continuous, even when the surrounding dots have gaps.
    // Its outer ring, inner opening and center use the same corner radius.
    p.rounded = connected ? style : prepareModuleStyle(p.scale, { moduleShape: 'connected' });
    const visible = p.grid.slice();
    const b = p.badge;
    if (b) {
      for (let y = b.y; y < b.y + b.side; y++) {
        for (let x = b.x; x < b.x + b.side; x++) {
          const i = y * p.size + x;
          if (!p.protected[i]) visible[i] = 0;
        }
      }
    }
    // Isolate the finder geometry so nearby data cannot spill into a separator.
    p.corners = new Uint8Array(visible.length);
    if (roundFinders) {
      const finders = markerMask(qr.version, true);
      p.corners = connectedCorners(visible.map((bit, i) => bit & finders[i]), p.size);
    }
    if (connected) {
      const corners = connectedCorners(visible, p.size);
      for (let i = 0; i < corners.length; i++) {
        if (!p.solidCells[i]) p.corners[i] = corners[i];
      }
    }
    p.roundedTiles = connectedTiles(p);
  }
  return p;
}

// Generate one row at a time; even a 4096² canvas needs no full RGBA staging copy.
function visitStyledRows(p, accept) {
  const row = new Uint32Array(p.side), s = p.scale, b = p.badge;
  for (let y = 0; y < p.side; y++) {
    row.fill(p.solid[0]);
    const localY = y - p.inset;
    if (localY >= 0 && localY < p.size * s) {
      const cellY = Math.floor(localY / s), pos = cellY * p.size, tileOffset = localY % s * s;
      if (b && y >= b.top && y < b.top + b.extent) {
        row.fill(p.solid[0], b.left, b.left + b.extent);
        if (y >= b.ay && y < b.ay + b.height) {
          const i = (y - b.ay) * b.width;
          row.set(b.words.subarray(i, i + b.width), b.ax);
        }
      }
      for (let x = 0, left = p.inset; x < p.size; x++, left += s) {
        if (b && x >= b.x && x < b.x + b.side && cellY >= b.y && cellY < b.y + b.side && !p.protected[pos + x]) continue;
        const color = p.grid[pos + x];
        const corners = p.corners?.[pos + x];
        if (corners) {
          const tile = p.roundedTiles[color * 16 + corners];
          row.set(tile.subarray(tileOffset, tileOffset + s), left);
        } else if (p.tiles && !p.solidCells[pos + x]) {
          row.set(p.tiles[color].subarray(tileOffset, tileOffset + s), left);
        } else row.fill(p.solid[color], left, left + s);
      }
    }
    accept(y, row);
  }
}

// PNG forbids more than 256 palette entries. Flat artwork gets a compact
// 1/2/4/8-bit palette without quantizing it; photographs switch to RGB(A).
function makePalette(views) {
  const palette = new Map();
  for (const view of views) for (const word of view) {
    if (!palette.has(word)) {
      if (palette.size === 256) return null;
      palette.set(word, palette.size);
    }
  }
  return palette;
}
function preparePixelPng(width, height, views, hasAlpha, visit) {
  const palette = makePalette(views), colorType = palette ? 3 : hasAlpha ? 6 : 2;
  const depth = !palette ? 8 : palette.size <= 2 ? 1 : palette.size <= 4 ? 2 : palette.size <= 16 ? 4 : 8;
  const ihdr = new Uint8Array(13);
  renderUint32(ihdr, 0, width); renderUint32(ihdr, 4, height); ihdr[8] = depth; ihdr[9] = colorType;
  const chunks = [['IHDR', ihdr]];
  if (palette) {
    const plte = new Uint8Array(palette.size * 3), alpha = new Uint8Array(palette.size);
    for (const [word, i] of palette) {
      const c = wordBytes(word); plte.set(c.subarray(0, 3), i * 3); alpha[i] = c[3];
    }
    chunks.push(['PLTE', plte]);
    if (alpha.some(a => a !== 255)) chunks.push(['tRNS', alpha]);
  }
  const stride = 1 + (palette ? Math.ceil(width * depth / 8) : width * (hasAlpha ? 4 : 3));
  const rows = new Uint8Array(stride * height);
  visit((y, row) => {
    const offset = y * stride + 1; // Each scanline's filter byte is zero.
    if (palette) {
      const per = 8 / depth;
      for (let x = 0; x < width; x++) rows[offset + Math.floor(x / per)] |= palette.get(row[x]) << (8 - depth * (1 + x % per));
    } else {
      const raw = new Uint8Array(row.buffer, row.byteOffset, row.byteLength);
      if (hasAlpha) rows.set(raw, offset);
      else for (let i = 0, j = offset; i < raw.length; i += 4) {
        rows[j++] = raw[i]; rows[j++] = raw[i + 1]; rows[j++] = raw[i + 2];
      }
    }
  });
  return { chunks, rows };
}
function prepareStyledPng(p) {
  const views = [p.solid, ...(p.tiles ?? []), ...(p.roundedTiles ?? []), ...(p.badge ? [p.badge.words] : [])];
  return preparePixelPng(p.side, p.side, views, p.transparent || Boolean(p.style?.gap), visit => visitStyledRows(p, visit));
}
export function renderStyledPng(qr, options = {}) {
  const { chunks, rows } = prepareStyledPng(styledPlan(qr, options));
  return finishRenderPng(chunks, renderStoredZlib(rows));
}
export async function renderStyledPngAsync(qr, options = {}) {
  const { chunks, rows } = prepareStyledPng(styledPlan(qr, options));
  return compressRenderPng(chunks, rows);
}
export function renderStyledCanvas(qr, canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') throw new TypeError('canvas must provide a 2D context');
  const p = styledPlan(qr, options), ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx || typeof ctx.createImageData !== 'function' || typeof ctx.putImageData !== 'function') throw new TypeError('2D pixel canvas context unavailable');
  if ((p.transparent || p.style?.gap) && ctx.getContextAttributes?.()?.alpha === false) throw new TypeError('Transparent output requires a canvas context with alpha enabled');
  const height = Math.min(32, p.side), stripe = ctx.createImageData(p.side, height);
  canvas.width = 0; canvas.height = p.side; canvas.width = p.side;
  ctx.imageSmoothingEnabled = false;
  visitStyledRows(p, (y, words) => {
    const local = y % height;
    stripe.data.set(new Uint8Array(words.buffer), local * p.side * 4);
    if (local + 1 === height || y + 1 === p.side) ctx.putImageData(stripe, 0, y - local, 0, 0, p.side, local + 1);
  });
  return canvas;
}

function base64(bytes) {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const parts = []; let part = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    part += letters[a >>> 2] + letters[((a & 3) << 4) | (b >>> 4)]
      + (b === undefined ? '=' : letters[((b & 15) << 2) | (c >>> 6)]) + (c === undefined ? '=' : letters[c & 63]);
    if (part.length >= 8192) { parts.push(part); part = ''; }
  }
  parts.push(part); return parts.join('');
}
function badgePng(b) {
  const { chunks, rows } = preparePixelPng(b.width, b.height, [b.words], b.transparent, accept => {
    for (let y = 0; y < b.height; y++) accept(y, b.words.subarray(y * b.width, (y + 1) * b.width));
  });
  return base64(finishRenderPng(chunks, renderStoredZlib(rows)));
}

function rectPath(x, y, w, h) { return 'M' + x + ',' + y + 'h' + w + 'v' + h + 'h-' + w + 'z'; }
function pattern(p, color) {
  const { inset, radius, shape } = p.style, s = p.scale;
  const width = s - 2 * inset, fill = hex(p.colors[color]);
  const id = 'exactqr-' + shape + '-' + s + '-' + inset + '-' + fill.slice(1);
  const attributes = ' fill="' + fill + '" shape-rendering="geometricPrecision"/>';
  const tile = shape === 'dots'
    ? '<circle cx="' + s / 2 + '" cy="' + s / 2 + '" r="' + radius + '"' + attributes
    : '<rect x="' + inset + '" y="' + inset + '" width="' + width + '" height="' + width + '" rx="' + radius + '"' + attributes;
  return { fill: 'url(#' + id + ')', markup: '<pattern id="' + id + '" patternUnits="userSpaceOnUse" width="' + s + '" height="' + s + '">' + tile + '</pattern>' };
}

function connectedPath(x, y, s, r, dark, mask) {
  const right = x + s;
  const bottom = y + s;
  const arc = 'A' + r + ',' + r + ' 0 0 ';
  if (dark) {
    return 'M' + (mask & 1 ? x + r : x) + ',' + y
      + (mask & 2 ? 'H' + (right - r) + arc + '1 ' + right + ',' + (y + r) : 'H' + right)
      + (mask & 8 ? 'V' + (bottom - r) + arc + '1 ' + (right - r) + ',' + bottom : 'V' + bottom)
      + (mask & 4 ? 'H' + (x + r) + arc + '1 ' + x + ',' + (bottom - r) : 'H' + x)
      + (mask & 1 ? 'V' + (y + r) + arc + '1 ' + (x + r) + ',' + y : '') + 'z';
  }
  let path = '';
  for (let corner = 0; corner < 4; corner++) {
    if (!(mask & (1 << corner))) continue;
    const dx = corner & 1 ? -r : r;
    const dy = corner & 2 ? -r : r;
    const cx = dx < 0 ? right : x;
    const cy = dy < 0 ? bottom : y;
    path += 'M' + cx + ',' + cy + 'h' + dx + arc + (dx === dy ? '0 ' : '1 ') + cx + ',' + (cy + dy) + 'z';
  }
  return path;
}

export function renderStyledSvg(qr, options = {}) {
  const p = styledPlan(qr, options), s = p.scale, q = p.inset, z = p.side, b = p.badge;
  const fill = p.colors.slice(0, 2).map(hex);
  if (p.transparent) fill[0] = 'none';
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + z + '" height="' + z + '" viewBox="0 0 ' + z + ' ' + z
    + '" shape-rendering="crispEdges" role="img"><title>' + (b ? 'QR Code with centered logo' : 'QR Code with styled modules') + '</title>'];
  if (p.tiles) {
    const patterns = [0, 1].map(c => pattern(p, c));
    out.push('<defs>' + patterns.map(t => t.markup).join('') + '</defs>');
    fill.push(...patterns.map(t => t.fill));
  }
  // Never lay an opaque background under the gaps. The complete quiet-zone
  // frame, including all four corners, uses the selected background.
  const border = rectPath(0, 0, z, q) + rectPath(0, z - q, z, q)
    + rectPath(0, q, q, z - 2 * q) + rectPath(z - q, q, q, z - 2 * q);
  out.push('<path fill="' + fill[0] + '" d="' + (p.style?.gap ? border : rectPath(0, 0, z, z)) + '"/>');
  if (b) {
    // A dotted alignment pattern needs an unobstructed background even
    // between its dots. Cut its cells out of both the logo and its plate.
    let holes = '';
    for (let y = b.y; y < b.y + b.side; y++) {
      for (let x = b.x; x < b.x + b.side; x++) {
        const i = y * p.size + x;
        if (p.protected[i] && (p.transparent || !p.solidCells[i])) holes += rectPath(q + x * s, q + y * s, s, s);
      }
    }
    if (holes) {
      // Include the geometry and hole-selection policy so inline SVGs cannot
      // resolve a reference to a different plate's clip path.
      const id = 'exactqr-plate-' + [qr.version, s, q, b.side, Number(p.transparent), Number(p.style?.shape === 'dots')].join('-');
      out.push('<clipPath id="' + id + '"><path clip-rule="evenodd" d="'
        + rectPath(b.left, b.top, b.extent, b.extent) + holes + '"/></clipPath><g clip-path="url(#' + id + ')">');
    }
    out.push('<path fill="' + fill[0] + '" d="' + rectPath(b.left, b.top, b.extent, b.extent) + '"/>');
    // Keep uploaded vector content isolated in image mode, never inline its DOM.
    const vector = vectorLogo(options.logo);
    const source = vector ? 'image/svg+xml;base64,' + base64(vector) : 'image/png;base64,' + badgePng(b);
    out.push('<image x="' + b.ax + '" y="' + b.ay + '" width="' + b.width + '" height="' + b.height
      + '" href="data:' + source + '"/>');
    if (holes) out.push('</g>');
  }
  const paths = [[], [], [], []];
  for (let y = 0; y < p.size; y++) {
    const row = y * p.size;
    const group = x => {
      const i = row + x, bit = p.grid[i];
      if (p.solidCells[i]) return p.corners?.[i] ? 4 : bit;
      if (b && !p.protected[i] && x >= b.x && x < b.x + b.side && y >= b.y && y < b.y + b.side) return -1;
      if (!p.tiles) return p.corners?.[i] ? 4 : bit;
      return !bit && (p.transparent || !p.style.gap) ? -1 : 2 + bit;
    };
    for (let x = 0; x < p.size;) {
      const start = x++, index = group(start);
      if (index === 4) {
        if (p.style.gap) paths[0].push(rectPath(q + start * s, q + y * s, s, s));
        paths[1].push(connectedPath(q + start * s, q + y * s, s, p.rounded.radius, p.grid[row + start], p.corners[row + start]));
        continue;
      }
      while (x < p.size && group(x) === index) x++;
      if (index >= 0) paths[index].push(rectPath(q + start * s, q + y * s, (x - start) * s, s));
    }
  }
  for (let i = 0; i < paths.length; i++) {
    if (!paths[i].length) continue;
    const smooth = p.corners && i === 1 ? ' shape-rendering="geometricPrecision"' : '';
    out.push('<path fill="' + fill[i] + '"' + smooth + ' d="' + paths[i].join('') + '"/>');
  }
  out.push('</svg>'); return out.join('');
}
