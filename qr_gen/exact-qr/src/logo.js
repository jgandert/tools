// Browser-only adapter. No DOM access at module load; the encoder and pixel renderers
// remain usable in Node. Do not mount an uploaded document or expose its source URL.
const MAX_FILE = 4 * 1024 * 1024;
const MAX_SVG = 128 * 1024;
const MAX_SIDE = 4096;
const MAX_AREA = 8_000_000;
const OUTPUT_SIDE = 256;
const NS = 'http://www.w3.org/2000/svg';

function inputError() { return new TypeError('Choose a local PNG, JPG or UTF-8 SVG logo.'); }
function svgError() {
  return new TypeError('Choose a simple static SVG with local references only, or export the logo as PNG.');
}
function checkSize(w, h) {
  if (!(w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_AREA)) {
    throw new RangeError('Logo dimensions must be positive, at most 4096 per side and at most 8 million pixels in total.');
  }
}
function fitted(w, h, vector) {
  const longest = Math.max(w, h);
  if (!vector && longest <= OUTPUT_SIDE) return [w, h];
  return [w, h].map(side => Math.max(1, Math.round(side / longest * OUTPUT_SIDE)));
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
// Check dimensions before giving bytes to a decoder. Reject animation rather than
// choosing an unpredictable frame. The native PNG codec validates the pixel stream.
function pngDimensions(bytes) {
  const bad = () => new TypeError('The PNG logo is incomplete or invalid.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw bad();
  const w = view.getUint32(16), h = view.getUint32(20);
  checkSize(w, h);
  let data = false, chunks = 0;
  for (let i = 33; i + 12 <= bytes.length; ) {
    const n = view.getUint32(i), tag = view.getUint32(i + 4);
    if (++chunks > 16384 || n > bytes.length - i - 12 || tag === 0x49484452) throw bad();
    if (tag === 0x6163544C || tag === 0x6663544C || tag === 0x66644154) {
      throw new TypeError('Use a still PNG logo, not an animated PNG.');
    }
    i += n + 12;
    if (tag === 0x49444154) data = true;
    if (tag === 0x49454E44) {
      if (n !== 0 || !data || i !== bytes.length) throw bad();
      return [w, h];
    }
  }
  throw bad();
}

// Traverse marker/segment boundaries, not just the first apparent size bytes.
// This is a header reader, not a JPEG codec. SOF0/1/2 cover ordinary and
// progressive 8-bit JPEG. Entropy-coded bytes are never decompressed here.
function jpegDimensions(bytes) {
  const bad = () => new TypeError('Use a complete, single-image, 8-bit JPG logo.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 2, frame, entropy = false, markers = 0, scans = 0;
  while (pos < bytes.length) {
    if (entropy) {
      pos = bytes.indexOf(0xFF, pos);
      if (pos < 0) break;
    }
    if (bytes[pos++] !== 0xFF) throw bad();
    while (bytes[pos] === 0xFF) pos++; // marker fill bytes
    const m = bytes[pos++];
    if (entropy && (m === 0 || (m >= 0xD0 && m <= 0xD7))) continue;
    entropy = false;
    if (m === 0xD9 && frame && scans && pos === bytes.length) return frame;
    if (++markers > 4096 || !(m >= 0xC0 && m <= 0xFE) || (m >= 0xD0 && m <= 0xD9) ||
        m === 0xDC || m === 0xDE || m === 0xDF || pos + 2 > bytes.length) throw bad();
    const length = view.getUint16(pos);
    if (length < 2 || length > bytes.length - pos) throw bad();
    if (m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      if (frame || m > 0xC2 || length < 11 || bytes[pos + 2] !== 8) throw bad();
      const channels = bytes[pos + 7];
      if (![1, 3, 4].includes(channels) || length !== 8 + 3 * channels) throw bad();
      const h = view.getUint16(pos + 3), w = view.getUint16(pos + 5);
      checkSize(w, h);
      frame = [w, h];
    }
    if (m === 0xDA) {
      if (!frame || ++scans > 256) throw bad();
      entropy = true;
    }
    pos += length;
  }
  throw bad();
}

// A static geometry profile, not a sanitizer for embedding SVG as live content.
// The final rasterization boundary is a detached HTML Image in SVG image mode,
// where scripting and external files are disabled. The XML tree is never mounted.
// https://www.w3.org/TR/SVG2/conform.html#secure-animated-mode
const SVG_ELEMENTS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'title', 'desc',
  'defs', 'symbol', 'use', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask',
  'text', 'tspan', 'textPath', 'style',
]);
const vectorSources = new WeakMap();

// Only a descriptor returned by this loader carries a validated SVG source.
export function vectorLogo(logo) {
  return vectorSources.get(logo);
}

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
function number(s) {
  if (s.length > 32 || !NUMBER.test(s) || Math.abs(Number(s)) > 1e6) throw svgError();
  return Number(s);
}
function numbers(s) { return s.trim().split(/[\s,]+/).map(number); }

function checkPaint(value) {
  // Allow local paint, clip and mask references in presentation attributes and CSS.
  const css = value.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/[\\@]|(?:animation|transition)\s*[-:]|(?:image-set|image|src)\s*\(/i.test(css)) throw svgError();
  const remaining = css.replace(/url\(\s*(['"]?)#[\w.:-]+\1\s*\)/gi, '');
  if (/url\s*\(/i.test(remaining)) throw svgError();
}

function inspectSvg(root) {
  const targets = new Map();
  const references = new Map();
  let count = 0;
  function inspect(el, depth) {
    const tag = el.localName;
    if (!SVG_ELEMENTS.has(tag) || el.namespaceURI !== NS || el.prefix ||
        ++count > 1024 || depth > 16 || el.attributes.length > 40) throw svgError();
    if (el.id) {
      if (targets.has(el.id)) throw svgError();
      targets.set(el.id, el);
    }
    for (const attr of el.attributes) {
      const name = attr.localName;
      if (/^on/i.test(name) || name === 'base') throw svgError();
      if (name === 'href') {
        if (!/^#[\w.:-]+$/.test(attr.value) || references.has(el)) throw svgError();
        references.set(el, attr.value.slice(1));
      } else if (name === 'style' || /^(fill|stroke|clip-path|mask|filter|cursor|marker.*)$/.test(name)) {
        checkPaint(attr.value);
      }
    }
    if (tag === 'style') checkPaint(el.textContent);
    for (const child of el.children) inspect(child, depth + 1);
  }
  inspect(root, 1);

  // Count instances, not just definitions. A short chain of repeated groups
  // can otherwise expand to millions of shapes even without a cycle.
  let instances = 0;
  function visit(el, depth) {
    if (!el || ++instances > 8192 || depth > 32) throw svgError();
    if (references.has(el)) visit(targets.get(references.get(el)), depth + 1);
    for (const child of el.children) visit(child, depth + 1);
  }
  visit(root, 1);
}

function svgImage(bytes) {
  if (bytes.length > MAX_SVG) throw new RangeError('An SVG logo must be at most 128 KiB; try exporting a PNG.');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw inputError(); }
  // Reject DTDs/entities and processing instructions before XML parse.
  // A normal XML declaration and comments are allowed.
  const body = text.replace(/^<\?xml\s+[^?<>]*\?>/, '');
  if (!body.trimStart().startsWith('<')) throw inputError();
  if (/<!(?!--|\[CDATA\[)|<\?/.test(body)) throw svgError();
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || root.namespaceURI !== NS ||
      doc.getElementsByTagNameNS('*', 'parsererror').length) throw svgError();
  for (const meta of root.querySelectorAll('metadata')) meta.remove();
  inspectSvg(root);
  const vb = root.hasAttribute('viewBox') ? numbers(root.getAttribute('viewBox')) : null;
  if (vb && (vb.length !== 4 || !(vb[2] > 0 && vb[3] > 0))) throw svgError();
  const size = key => root.hasAttribute(key) && !(vb && root.getAttribute(key).endsWith('%')) ? number(root.getAttribute(key).trim().replace(/px$/, '')) : null;
  let w = size('width'), h = size('height');
  if (vb) {
    if (w === null && h === null) [w, h] = vb.slice(2);
    else if (w === null) w = h * vb[2] / vb[3];
    else if (h === null) h = w * vb[3] / vb[2];
  }
  if (w === null || h === null) throw new TypeError('Give the SVG a positive viewBox or explicit pixel width and height, or export as PNG.');
  checkSize(w, h);
  // Supply an explicit raster viewport. With dimensions only, synthesize the
  // original viewBox first so resizing the viewport also scales the artwork.
  const [width, height] = fitted(w, h, true);
  if (!vb) root.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  root.setAttribute('width', String(width)); root.setAttribute('height', String(height));
  const xml = new XMLSerializer().serializeToString(root);
  const vector = new TextEncoder().encode(xml);
  return { vector, blob: new Blob([vector], { type: 'image/svg+xml' }), dims: [width, height] };
}

export async function loadLogo(file) {
  if (typeof document === 'undefined' || typeof Image !== 'function' || typeof Blob !== 'function') {
    throw new TypeError('Reading a logo file requires a browser. Outside the browser, pass decoded RGBA logo pixels to the renderer.');
  }
  let n;
  try { n = Object.getOwnPropertyDescriptor(Blob.prototype, 'size').get.call(file); }
  catch { throw inputError(); } // no filenames, URL strings, or arbitrary loader callbacks
  if (n === 0) throw inputError();
  if (n > MAX_FILE) throw new RangeError('Choose a logo file no larger than 4 MiB.');
  const bytes = new Uint8Array(await Blob.prototype.arrayBuffer.call(file));
  let dims, type, blob, vector;
  if (PNG_SIG.every((b, i) => bytes[i] === b)) { dims = pngDimensions(bytes); type = 'image/png'; }
  else if (bytes[0] === 0xFF && bytes[1] === 0xD8) { dims = jpegDimensions(bytes); type = 'image/jpeg'; }
  else {
    let i = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0;
    while ([9, 10, 13, 32].includes(bytes[i])) i++;
    if (bytes[i] !== 60) throw inputError();
    ({ blob, dims, vector } = svgImage(bytes));
  }
  if (!blob) blob = new Blob([bytes], { type });
  const image = new Image(), url = URL.createObjectURL(blob);
  try {
    image.decoding = 'async'; image.src = url;
    try { await image.decode(); } catch { throw new TypeError('The browser could not decode this logo. Try re-exporting it as a PNG.'); }
    const w = image.naturalWidth, h = image.naturalHeight;
    checkSize(w, h);
    // Browsers may apply JPEG/PNG orientation metadata during decode.
    if (!(w === dims[0] && h === dims[1] || type && w === dims[1] && h === dims[0])) {
      throw new TypeError('The decoded logo dimensions do not match its header.');
    }
    const [width, height] = fitted(w, h, false);
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Logo loading requires a browser with a 2D canvas.');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i]) {
        const logo = { width, height, rgba };
        if (vector) vectorSources.set(logo, vector);
        return logo;
      }
    }
    throw new TypeError('This logo has no visible pixels. Choose a different logo.');
  } finally { URL.revokeObjectURL(url); }
}
