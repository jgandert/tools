# Independent verification

The tests exercise the public JavaScript API, not an internal encoder entry point. The runtime has **no dependencies**. Reference encoders and the scanner are optional, development-only tools.

## What was checked

| Check | Coverage | What it establishes |
| --- | ---: | --- |
| End-to-end fixed-mask matrices | 40 versions × 4 ECC levels × 8 masks = **1,280** | Binary payloads encoded through `encodeBinary` produce exactly the same modules as a separately implemented encoder. |
| Byte-mode capacity boundaries | **160** exact fits and **160** overflows | The maximum byte-mode payload fits at each fixed version/level; one more byte raises `QRCapacityError` instead of silently resizing or truncating. |
| Fixed text recipes | **9** cases | Numeric, alphanumeric, the literal mixed example, ISO-8859-1, UTF-8/ECI 26, half-width kana/ECI 20, compacted Kanji/ECI 20, multiple changes of ECI, and optional UTF-8 without ECI. |
| Strict Shift_JIS repertoire | **186** accepted single-byte characters; **6,871** accepted double-byte characters | Five symbols compare the documented portable text profile with Python's independent `shift_jis` codec, reference Kanji compaction and scanner readback. This is the supported subset, not all CP932. |

**Live image check:** the suite generates **1,454 actual PNGs**: 1,280 fixed-mask binary cases, 160 maximum-length binary cases, nine text examples, and the five Shift_JIS repertoire symbols. Every raster is compared pixel for pixel to an independent grid at 3 pixels/module with a four-module quiet zone. ZXing-C++ then locates and decodes each PNG in normal detection mode, not its aligned-symbol shortcut. The check compares the reported symbology, version, ECC level, data mask and raw bytes. Binary cases include `00` and `FF`; they are not checked via a decoded text string. For text, the suite also checks the Unicode output and the original ECI transmission bytes, including any character-set changes. It does not confuse the reader's UTF-8 display format with the symbol's ECI. [ZXing-C++: content and ECI output](https://github.com/zxing-cpp/zxing-cpp/blob/v3.2.0/core/src/Content.cpp)

### Two useful witnesses

* `MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide` uses a 50-character alphanumeric prefix through the last slash, then 10 lowercase bytes. It takes **380 bits**, leaving four bits in version **4-Q**. Version 3-Q cannot hold it. One byte segment for the unchanged text takes **492 bits** and needs **5-Q**. The tested automatic mask for the optimized sample is **1**; its 33 × 33 grid is identical to the forced-mask independent reference. The letters and URL are not rewritten.
* `é` × 12, `😀` × 4, `点茗` × 10, and `ñ` × 12 require a useful sequence of character-set changes in this profile. The independently prescribed route is initial ISO-8859-1 → ECI 26 → ECI 20 with Kanji compaction → ECI 3. It costs **664 bits** at the fixed version 6-M. An apparently correct displayed string alone would not prove the wire assignments were present.

## Reproduce the checks

On Node 20 or later, from the project directory:

```sh
node --test test/interop.test.js
```

Four tests run without Python packages. The first uses independently generated, checked-in SHA-256 fingerprints of complete matrices, not PNG file hashes, so it remains useful offline. Each version fingerprint covers L/M/Q/H in that order, masks 0-7 at each level, and the row-major cells as one byte `00`/`01` each, with no border. The independent character cases pin both pre-termination bit counts and fixed-mask matrices. The fifth test reports **SKIP** if the optional oracles are missing. A skip is not a successful scanner run.

For the full check, use a temporary Python environment. Tested versions: [python-qrcode 8.2](https://pypi.org/project/qrcode/8.2/) for full binary/RS/matrix references; [Nayuki qrcodegen 1.8.0](https://pypi.org/project/qrcodegen/1.8.0/) for explicitly controlled text segments (including ECI and Kanji); [ZXing-C++ 3.2.0.post1](https://pypi.org/project/zxing-cpp/3.2.0.post1/) for scanner readback; [Pillow 13.0.0](https://pypi.org/project/Pillow/13.0.0/) for opening PNGs and comparing pixels. The following SHA-256 pins match **CPython 3.12, x86-64 Linux, manylinux 2.28**. For a different platform, use the matching wheel hashes on the linked release pages.

```sh
QA="$(mktemp -d)"
python3 -m venv "$QA/venv"
cat > "$QA/requirements.txt" <<'EOF'
qrcode==8.2 --hash=sha256:16e64e0716c14960108e85d853062c9e8bba5ca8252c0b4d0231b9df4060ff4f
qrcodegen==1.8.0 --hash=sha256:06bf87021bc351f1c6e722ac67db8a059c4fe27bbfbca39ed7a9a2364abdd7a6
zxing-cpp==3.2.0.post1 --hash=sha256:580c019d79399edf7f5f066aa9b87624d83e08bf110a098d39fd270dc762a753
Pillow==13.0.0 --hash=sha256:42d63be3af4f9b951b199b0a9d23365d37ab14687e6d77b74940432c8515c4ca
EOF
"$QA/venv/bin/python" -m pip install --index-url https://pypi.org/simple \
  --require-hashes --only-binary=:all: --no-deps -r "$QA/requirements.txt"
QR_PYTHON="$QA/venv/bin/python" QR_REQUIRE_INTEROP=1 node --test test/interop.test.js
```

`QR_REQUIRE_INTEROP=1` turns missing test oracles into a failure. The helper also rejects incompatible pinned oracle versions rather than silently switching them or skipping a broken installation. Set the same two environment variables for `npm test` to include the live scan in the whole suite. To independently regenerate the golden fingerprints, run `"$QA/venv/bin/python" test/interop-verify.py --fingerprints`; it reads **no JavaScript output**.

**Limits:** these checks verify generated digital symbols against named independent implementations. They do not certify every possible payload, automatic-mask policy, printer, camera, scale, color combination or third-party reader. A reader may ignore ECI or guess the encoding of an unlabelled byte segment. Fixed-mask reference tests deliberately avoid treating one library's automatic mask preference as a universal requirement. See [the specification notes](specification.md) for mode, character-set and mask policies.

## Lossless PNG downloads

The QR generator uses `renderPngAsync`. The browser test checks compressed downloads against Canvas pixels and checks the fallback against deterministic `renderPng` files. Compressed sizes depend on the platform and the image. Separate Node tests inflate the actual PNG data, verify the chunk checksums and palette, compare transparent and numbered images, and exercise both stream failures and the no-size-saving fallback.

To repeat the browser test, use Python with Playwright (tested with 1.62.0) and Chromium. It opens `../index.html` as a local file in an offline context, clicks **PNG**, and reads the downloaded files. It also delays one in-flight compression while changing the message, appearance and ECC to check that no stale or duplicate file downloads.

```sh
npm run build
QR_CHROMIUM=/absolute/path/to/chromium python3 test/png-download-browser.py
```

Omit `QR_CHROMIUM` to use Playwright's installed Chromium. Set `QR_REQUIRE_INTEROP=1` with the Pillow and ZXing-C++ versions listed above to decode the standard sample from each of the two actual downloads and check the text, raw bytes, version, ECC level and mask.

## Single-mode planner checks

`test/text-fast-path.test.js` covers the fast path, profile and version/count fallbacks, and public errors.

## Dotted finder patterns

The three large finder patterns stay solid so scanners can locate the code. In an offline Chromium check, ZXing-C++ 3.2.0.post1 decoded none of 96 images with dots throughout and all 96 with just the three finders and their separators kept solid. The check rendered `STYLE CHECK` at level M with 12 pixels per module, versions 1, 2, 4, 7, 14 and 40, all eight masks, with and without gaps. Each canvas was composited on white before decoding. This tests digital images with one reader.

## Branded QR verification

The ISO/IEC 18004 specification defines QR Code Model 2, not a generic safe logo size. [DENSO WAVE's guidance](https://www.qrcode.com/en/faq.html) warns that artwork overlays can impair scan reliability. Its [error-correction explanation](https://www.qrcode.com/en/about/error_correction.html) describes recovery in codewords, not an area percentage; its [layout guidance](https://www.qrcode.com/en/howto/code.html) calls for four quiet modules on every side.

The artwork policy is intentionally more restrictive than the mathematical correction limit: ECC H, centered outer plate at most one quarter of the symbol width, protected function cells untouched, and at most one quarter of the parity word count potentially disturbed in any individual Reed-Solomon block. The one-quarter width cap is a library policy, not a standards-based scanning guarantee. A center alignment pattern is restored above the logo. At fixed version 1 the library may refuse the logo; the QR generator starts logo encoding at version 2. Capacity errors do not silently omit the logo or change the payload.

The browser checks use the same installed Python oracle packages as above, plus development-only Playwright and a local Chromium executable. Run from the package directory after `npm run build`:

```sh
export QR_CHROMIUM=/absolute/path/to/chromium
export QR_REQUIRE_INTEROP=1
for check in logo-input-browser appearance-browser module-style-scans styled-render-browser png-download-browser; do
  python3 -B "test/$check.py"
done
```

As a separate geometry check (not optical certification), the Python-qrcode-based oracle in `test/logo-geometry-oracle.py` compares all forty versions' protected modules, wire positions and per-block byte layout.
