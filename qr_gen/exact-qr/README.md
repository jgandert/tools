# ExactQR Model 2

Dependency-free JavaScript QR Code Model 2 encoder, versions 1-40 and error-correction levels L/M/Q/H. No network, DOM, or external service is needed to encode, render SVG, or generate PNG. Canvas rendering needs a canvas supplied by the caller.

**Try it offline:** open [QR Code Generator](../index.html) in a browser. Use `dist/exact-qr.js` for the standalone browser build, or import `src/index.js` as an ES module.

```js
import { encodeText, renderSvg, renderPngAsync } from './src/index.js';

const text = 'MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide';
const qr = encodeText(text, { minEcc: 'Q' });
console.log(qr.version, qr.size, qr.ecc, qr.usedBits); // 4, 33, Q, 380
const svg = renderSvg(qr);
const png = await renderPngAsync(qr); // smaller file where native compression is available
```

The QR generator's **PNG** button uses lossless compression when supported. It keeps the same pixels, quiet zone, and colors. Use `renderPng(qr)` when you need deterministic bytes synchronously. Both PNG APIs work offline.

The optional appearance controls add a local SVG, JPG or PNG logo, rounded squares, connected shapes or dots. Transparent gaps are available for the separate shapes. All shapes support a transparent background. SVG logos stay vector in SVG exports. Plain touching squares remain the default. Branded QR symbols use error correction H and keep the logo clear of the scanner's fixed patterns. See the [API reference](docs/api.md#optional-logos-and-module-styles) for the supported SVG subset and rendering limits.

By default the encoder minimizes the version at the requested minimum ECC, then increases ECC if the input fits at the same version. Use `ecc` for an exact ECC level, `version` for an exact version, and `mask` for an exact mask (0-7). Automatic masking evaluates all eight masks.

See [API reference](docs/api.md) for manual segments, binary input, bit-cost inspection, fit and prefix queries, and rendering options. [Specification notes](docs/specification.md) distinguish the QR standard from implementation choices and reader compatibility. [Verification](docs/verification.md) describes the independent fixed-matrix comparisons, decoder round trips, and how to rerun them.

## Build and test

Node.js 20+ is used for project tools and tests, not the browser build. No npm dependencies are installed.

```sh
npm run build
npm test
node examples/node.mjs
```

The example writes `exact-qr.svg` and `exact-qr.png` in the current directory. For independent live decoder tests, follow [the verification instructions](docs/verification.md); those Python packages are development-only.

The QR modes compact text or bytes as supplied. The library does not normalize Unicode, rewrite URLs, change case, trim, or truncate; prefix queries are explicit and leave the input unchanged. The optimization domain is the supported lossless character encodings and modes, not every registered ECI character set. Raw binary data is not reinterpreted as text by the encoder. Readers differ in how they present raw data and whether they honor encodings declared through ECI.
