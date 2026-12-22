# ExactQR API

Use the named exports in `src/index.js`, or load `dist/exact-qr.js` as a classic browser script and read the same names on `globalThis.ExactQR`. All calls except `renderPngAsync` are synchronous. Text analysis, encoding, SVG and PNG need no DOM or network.

```js
import { analyzeText, encodeText, fitsText, renderSvg } from './src/index.js';

const text = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
const options = { minEcc: 'Q' };
const info = analyzeText(text, options);
console.log(info.version, info.ecc, info.usedBits, info.capacityBits); // 4, Q, 380, 384
console.log(info.segmentBits); // [288, 92]: 50 alphanumeric characters, then 10 bytes
console.log(fitsText(text, { version: 3, ecc: 'Q' })); // false
const svg = renderSvg(encodeText(text, options));
```

## Send text, bytes, or your own segments

| Input | Build the symbol | Inspect without a matrix | Check fit without a matrix |
|---|---|---|---|
| JavaScript string | `encodeText(text, options?)` | `analyzeText(text, options?)` | `fitsText(text, options?)` |
| `Uint8Array` | `encodeBinary(bytes, options?)` | `analyzeBinary(bytes, options?)` | `fitsBinary(bytes, options?)` |
| Array of segments | `encodeSegments(segments, options?)` | `analyzeSegments(segments, options?)` | `fitsSegments(segments, options?)` |

Use text for characters; use binary for arbitrary octets. Text functions preserve case, punctuation, NUL, line endings, combining marks and every other input scalar. They reject lone UTF-16 surrogates instead of replacing them. Binary input is not transcoded, parsed, or labeled with a character-set ECI. An empty string, empty binary input, and an empty segment list yield a valid symbol containing no data segments.

An `analyze*` call selects the version and ECC and returns the costs described below. An `encode*` call also constructs the complete symbol. Neither call truncates. A `fits*` call returns `false` on capacity overflow (and, for text, if its chosen encoding profile cannot represent the text); malformed input and invalid options still throw. No fit or analysis operation generates a module matrix, scores masks or generates error-correction codewords.

### Options

| Option | Meaning |
|---|---|
| `version` | Exact integer version, 1-40. |
| `minVersion`, `maxVersion` | Inclusive bounds; default 1 and 40. An exact version must lie inside any supplied bounds. |
| `minEcc` | Weakest allowed level: `'L'` (default), `'M'`, `'Q'`, or `'H'`. Case-sensitive, weakest to strongest. |
| `ecc` | Exact level. No automatic increase. If a minimum is also supplied, it cannot be stronger than this level. |
| `boostEcc` | With a minimum level, default `true`: pick the **smallest version** that fits at that minimum, then the **strongest level in that version** that still fits. Set `false` to stay at the minimum. Explicit `true` conflicts with exact `ecc`. |
| `mask` | An integer 0-7 forces that mask. Omit, use `null`, or use `'auto'` to score all eight after encoding and select the best. |
| `encodings` (text only) | A nonempty array of unique names from `'latin1'`, `'utf8'`, `'shift-jis'`; by default all three are considered. Order is not a priority list. Restricting the list can change the optimal bit count or make the text unrepresentable. |
| `utf8WithoutEci` (text only) | Default `false`. Set `true` only for receivers known to treat uncoded byte segments as UTF-8. Uses UTF-8 bytes and eligible numeric/alphanumeric runs; no ECI or Kanji. If an encoding list is supplied as well, it must be exactly `['utf8']`. |

To find the **maximum ECC in a fixed version**, use e.g. `analyzeText(text, { version: 4, minEcc: 'L' }).ecc`. To require *exactly* 4-Q, use `{ version: 4, ecc: 'Q' }`. Unknown options are rejected, including text-encoding options passed to a binary/manual function. Encoding and rendering take separate option objects.

The default text profile declares changes of character encoding with ECI. It considers whole-scalar numeric/alphanumeric compaction, Latin-1, UTF-8 and a reversible subset of Shift JIS, including Kanji under its Shift JIS declaration. The optimum is within that profile, not over every registered ECI or arbitrary reinterpretation of byte pairs. The standard QR default is Latin-1; the UTF-8-without-ECI option is a reader-compatibility tradeoff and can produce incorrect display on other receivers. The environment needs the Web Encoding APIs; Shift JIS lookup uses a host `TextDecoder('shift_jis')`. On a host lacking that decoder, explicitly select `['latin1', 'utf8']` instead. See the [specification notes](specification.md) for precise repertoire and interoperability limits.

### Read the result

Both analysis and symbol results contain:

| Field | Meaning |
|---|---|
| `version`, `size`, `ecc` | Actual version, square side in modules (17 + 4 × version), and actual ECC. The quiet zone is not part of the matrix. |
| `mask` | In a symbol: actual integer mask 0-7. In an analysis: the requested fixed mask, or `null` when automatic because no matrix was generated. |
| `segments`, `segmentBits` | The exact chosen segment list and a parallel list of costs, including all mode/count/ECI overhead. Text byte segments contain actual bytes and an encoding label. |
| `usedBits`, `capacityBits` | The sum of `segmentBits`, and the entire data capacity after reserving ECC. Used bits do **not** include termination, alignment or pad codewords. |
| `terminatorBits`, `alignmentBits`, `padCodewords` | The remaining capacity is accounted for exactly: `usedBits + terminatorBits + alignmentBits + 8 * padCodewords === capacityBits`. |

Do not reserve four bits unconditionally when testing fit. The terminator can be shortened or absent when the payload fills the symbol. After it, zero bits reach the next codeword boundary; alternating `EC`/`11` hexadecimal pad codewords fill any remaining data slots. All bits in the symbol are written most significant first within a codeword.

Only an encoded symbol has `getModule(x, y)`, `getMatrix()`, and `modules`. Origin is the top left; x increases right, y increases down. `getModule` returns a boolean; out-of-bounds or non-integer coordinates are light (`false`). `getMatrix()` and each access to `modules` return a fresh flat row-major `Uint8Array` of length `size * size`, with 1 dark and 0 light. Store one snapshot when looping. The named helpers `getModule(qr, x, y)` and `getMatrix(qr)` are equivalent. Returned segment bytes are independent of input buffers; editing them or a matrix snapshot does not edit the encoded symbol's modules.

```js
const qr = encodeText('test');
const matrix = qr.getMatrix();
const x = 2, y = 4;
console.log(Boolean(matrix[y * qr.size + x]) === qr.getModule(x, y)); // true
console.log(qr.getModule(-1, 0)); // false
```

### Longest prefix and physical capacities

`longestPrefix(text, options?)` returns `{ prefix, codePoints, utf16Length, complete }`. It is an explicit query, never an implicit truncation by the encoder. It chooses the longest prefix encodable under the supplied constraints. Counts are Unicode scalars, not grapheme clusters: a combining mark or a multi-code-point emoji sequence may lie beyond the prefix; a surrogate pair is never split. `complete` means the whole input was returned. If no first scalar is encodable, the prefix is empty. The entire input must still be well-formed UTF-16.

```js
import { longestPrefix, capacity } from './src/index.js';

longestPrefix('🦀🚀', { version: 1, ecc: 'H' });
// {prefix: '🦀', codePoints: 1, utf16Length: 2, complete: false}
capacity(1, 'L', 'byte');     // 17 bytes
capacity(40, 'L', 'numeric'); // 7089 ASCII digits
```

`capacity(version, ecc, mode)` returns a **single data segment's maximum count**, not a universal string length. Modes are `'numeric'`, `'alphanumeric'`, `'byte'`, and `'kanji'`. The count is bytes in byte mode, characters in the other three. This assumes one mode header, one count, and **no ECI**. For example, 1,817 bare Kanji-mode characters fit version 40-L, but a preceding 12-bit ECI declaration can reduce that. ECI is a control instruction without a character capacity. Use `fitsText` or `fitsSegments` to answer a question about real content.

### Manual segments and ECI

Manual calls keep the exact order, payloads and segment boundaries supplied. They do not optimize or merge, split an oversized count, guess encodings, or insert required declarations for you. Accepted shapes:

* `{mode:'numeric', text:'007'}` uses only ASCII digits 0-9.
* `{mode:'alphanumeric', text:'A+B:42'}` uses digits, uppercase A-Z, space and `$%*+-./:`.
* `{mode:'byte', bytes: Uint8Array.of(0, 255)}` stores exactly the given octets. Optional `encoding` is a nonempty descriptive string only. It has **no wire effect**.
* `{mode:'kanji', text:'点茗'}` requires each scalar to have an eligible reversible Shift JIS double-byte mapping.
* `{mode:'eci', assignment:26}` writes the ECI indicator and the shortest designator for an integer 0-999999. It must precede data. The caller is responsible for matching the registered assignment to the payload. Common character-set assignments are 3 (Latin-1), 20 (Shift JIS) and 26 (UTF-8).

A manual data segment may be empty; unlike an empty input list, it still costs its mode and count fields. A manual stream cannot end in an ECI instruction without data. `encodeSegments(analyzeText(text).segments, sameOptions)` reproduces the same data stream when you pass equivalent **symbol** options; remove text-only options for the manual call.

```js
import { encodeSegments } from './src/index.js';

const japanese = encodeSegments([
  { mode: 'eci', assignment: 20 },
  { mode: 'kanji', text: '点茗' },
], { version: 1, ecc: 'M' });
const utf8 = encodeSegments([
  { mode: 'eci', assignment: 26 },
  { mode: 'byte', bytes: new TextEncoder().encode('Hello, 🌍') },
]);
```

### Errors

The encoding API exports these classes; all extend `QRError`. Tests can use `instanceof` or the stable `code` string.

| Class | Code | When |
|---|---|---|
| `QROptionError` | `INVALID_OPTION` | Unknown, mistyped, out-of-range or contradictory option, or invalid capacity query. |
| `QRInputError` | `INVALID_INPUT`, `MALFORMED_UTF16` | Wrong input type, unusable byte view, or unpaired surrogate. A malformed string error reports its zero-based `utf16Offset`. |
| `QRSegmentError` (also `QRInputError`) | `INVALID_SEGMENT` | Invalid explicit segment. Includes zero-based `segmentIndex`. |
| `QREncodingError` (also `QRInputError`) | `UNREPRESENTABLE_TEXT` | Well-formed text cannot be represented by the selected encoding profile. |
| `QRCapacityError` | `CAPACITY_EXCEEDED` | Valid data cannot fit. Includes `minVersion`, `maxVersion`, `ecc`, `capacityBits`, and `requiredBits` at the last allowed version if known, else `null`. If an explicit count is too long, the error also identifies that segment. |

Very long text is checked for malformed UTF-16 first. If even an all-digit string of that scalar length could not fit, the library can report capacity without constructing a plan; the error includes `codePoints`. A missing platform encoding capability is not presented as ordinary capacity overflow.

## Render a symbol

| Function | Result |
|---|---|
| `renderSvg(qr, options?)` | Self-contained SVG string with crisp module boundaries. |
| `renderCanvas(qr, canvas, options?)` | Resizes and draws into the supplied HTML canvas or OffscreenCanvas; returns the same canvas. Existing pixels and context state are reset. |
| `renderPng(qr, options?)` | PNG file bytes as a `Uint8Array`, synchronously. Uses deterministic, uncompressed DEFLATE blocks. |
| `renderPngAsync(qr, options?)` | `Promise<Uint8Array>`. Creates the same image, with smaller files when native compression helps. |

Neither PNG writer needs a canvas or a network connection. The async writer snapshots the QR and options before its first await. It uses the platform's `CompressionStream('deflate')` with in-memory streams when available. If compression is unavailable, fails or would not save space, it returns the same bytes as `renderPng`. The two writers preserve the same dimensions, palette, transparency and pixels, including module labels. Compressed file bytes can vary between runtimes; the encoding, version, ECC level and mask do not change.

Rendering options:

* `scale`: positive integer pixels per module; default 4. `quietZone`: nonnegative integer modules outside **each** edge; default 4. Ordinary output side is `(qr.size + 2 * quietZone) * scale`. Every backend caps the final side at 4,096 pixels.
* `foreground` and `background`: default black on white. Accept `black`, `white`, `transparent` (case-insensitive) or CSS-style hex `#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`.
* `numberModules: true` labels **every** module (functional and data, light and dark) starting at 1 at the top left, row-major. The quiet zone is never numbered. Font-independent 3 × 5 glyphs are drawn with contrasting light/dark ink; override with `numberLight` (on light) and `numberDark` (on dark). To fit the largest label, effective scale is at least `max(5, 4 * digits(qr.size ** 2) - 1) + 2`. The output-side guard still applies.

All renderers operate on integer pixel boundaries. For a scan target, use unnumbered high-contrast modules, a four-module quiet zone and integer display scaling. Numbering is an inspection view, not a scanning guarantee. Reduced margins, transparency over an unknown background, low contrast or noninteger CSS scaling can make a symbol harder to read. Renderer type and range checks throw native `TypeError` or `RangeError` (the async PNG call rejects its promise). They are separate from the encoding errors above.

```js
const clean = renderSvg(qr, { foreground: '#102234', background: '#fff', scale: 8 });
const diagnostic = await renderPngAsync(qr, { numberModules: true });
// In a browser:
renderCanvas(qr, document.querySelector('canvas'), { scale: 5 });
```

## Optional logos and module styles

The render functions also accept `moduleShape: 'square' | 'rounded' | 'connected' | 'dots'` and `moduleGap: boolean`. Both default to the original touching square modules (`'square'`, `false`). They can be used without a logo. Gaps are transparent: place the export on a solid light background for scanning. The three large finder patterns stay continuous. Non-square shapes round the outlines and centers of those markers by default. Set `smoothMarkers: false` for square corners. Dots also style the smaller alignment patterns; other shapes keep those patterns solid. Shapes and gaps apply uniformly to individual cells, including timing, format and version information. The `connected` shape joins edge neighbors and rounds both inside and outside corners. It requires `moduleGap: false`. Styled output may increase the raster scale to keep thin gaps and rounded edges measurable. The four-module quiet zone is retained. The module shapes in SVG are vector geometry, not a bitmap. Canvas and PNG render at pixel resolution, so SVG edge antialiasing can differ.

In a browser, `loadLogo(file)` accepts a local `File` or `Blob` containing a static SVG, JPEG or PNG and returns `{width, height, rgba}`, with `rgba` a packed `Uint8ClampedArray`. It does not fetch URLs. Static SVGs can use geometry, groups, local references via `href` or `xlink:href`, gradients, styles, clipping, masks and text. Text rendering depends on installed fonts. The loader rejects scripts, external references, animation, filters and excessive nesting or repeated instances. Inputs are bounded to 4 MiB (SVG 128 KiB), 4,096 pixels per side, and eight million pixels before normalization to at most 256 pixels per side. Canvas and PNG use the decoded pixels. Pass the original descriptor from `loadLogo` to `renderSvg` to retain SVG artwork as a self-contained SVG image inside the QR code. Copying the descriptor loses the association with the vector source and embeds a PNG instead. Callers with an existing raster can pass the same descriptor directly without a browser image loader.

```js
import { encodeText, loadLogo, renderSvg, renderPngAsync } from './src/index.js';

const qr = encodeText('https://example.org/a', { ecc: 'H', minVersion: 2 });
const logo = await loadLogo(file); // A local browser File or Blob.
const visuals = { logo, moduleShape: 'rounded', moduleGap: true, scale: 12 };
const svg = renderSvg(qr, visuals);
const png = await renderPngAsync(qr, visuals);
```

Branded rendering requires a QR symbol from the same ExactQR instance and error correction H. This does not change the stored payload; placing the logo is a render operation. The library chooses a centered area, preserves reserved function modules within it, and refuses artwork if there is not enough usable space. A center alignment pattern may interrupt the artwork. Numbered modules are a separate diagnostic view and cannot be combined with styling or a logo. Styled rendering requires a quiet zone of at least four modules and opaque dark ink with a 4.5:1 minimum contrast ratio, a library safeguard. Use an opaque light background or set `background: 'transparent'` to leave the quiet zone, light modules and clear areas around the logo transparent in PNG, Canvas and SVG. The contrast check assumes white for transparent backgrounds. Keep a plain light surface under the entire code, including its margin. Test the final SVG or PNG at your intended display or print size with the reader it must support.
