"""Independent, development-only reference and scanner checks. Never imported by the encoder."""

import argparse
import base64
import hashlib
import io
import json
import sys
from functools import lru_cache
from importlib.metadata import PackageNotFoundError, version as package_version

LEVELS = "LMQH"
SAMPLE = "MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide"
# Exact segment recipes, independent of the JavaScript planner. Mode K values are
# the published 13-bit examples (点, 茗) in both Shift_JIS ranges of QR Kanji.
KANJI = "点茗"
KANJI_VALUES = {"点": 0x0D9F, "茗": 0x1AAA}
MIXED = "é" * 12 + "😀" * 4 + KANJI * 10 + "ñ" * 12
VECTORS = {
    "numeric": (1, "M", 2, "01234567", [("N", "01234567")]),
    "alphanumeric": (2, "M", 4, "HELLO WORLD $%*+-./:", [("A", "HELLO WORLD $%*+-./:")]),
    "sample": (4, "Q", 1, SAMPLE, [("A", SAMPLE[:50]), ("B", b"eventguide")]),
    "latin1": (2, "Q", 0, "Grüße\0ÿ", [("B", "Grüße\0ÿ".encode("latin1"))]),
    "utf8": (3, "M", 3, "🙂\\é", [("E", 26), ("B", "🙂\\é".encode())]),
    "shiftjis": (2, "Q", 5, "ｱｲｳｴｵ", [("E", 20), ("B", "ｱｲｳｴｵ".encode("shift_jis"))]),
    "kanji": (2, "M", 6, KANJI * 4, [("E", 20), ("K", KANJI * 4)]),
    "mixed": (6, "M", 7, MIXED, [("B", b"\xe9" * 12), ("E", 26), ("B", "😀".encode() * 4),
                                 ("E", 20), ("K", KANJI * 10), ("E", 3), ("B", b"\xf1" * 12)]),
    "utf8-unlabeled": (2, "M", 2, "🌍é", [("B", "🌍é".encode())]),
}
PINS = {"qrcode": "8.2", "qrcodegen": "1.8.0", "zxing-cpp": "3.2.0.post1"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def dependencies():
    missing = []
    wrong = []
    versions = {}
    for name in (*PINS, "pillow"):
        try:
            versions[name] = package_version(name)
        except PackageNotFoundError:
            missing.append(name)
            continue
        if name in PINS and PINS[name] != versions[name]:
            wrong.append(f"{name}=={versions[name]} (need {PINS[name]})")
    if wrong:
        print("Incompatible oracle versions: " + ", ".join(wrong), file=sys.stderr)
        return 2
    if missing:
        print("Missing independent test dependencies: " + ", ".join(missing), file=sys.stderr)
        return 77
    # Import failures from broken/incompatible installations are failures, not skips.
    import qrcode, qrcodegen, zxingcpp  # noqa: F401
    from PIL import Image, ImageChops, ImageOps  # noqa: F401
    return versions


def level_key(ecc):
    from qrcode import constants
    return getattr(constants, "ERROR_CORRECT_" + ecc)


def capacity_bytes(v, ecc):
    from qrcode import base
    return sum(block.data_count for block in base.rs_blocks(v, level_key(ecc)))


def sample_bytes(v, ecc, full=False):
    max_payload = capacity_bytes(v, ecc) - (2 if v <= 9 else 3)
    n = max_payload if full else (max_payload * 3) // 5
    b = bytearray((i * 149 + (i * i // 8) + v * 19 + LEVELS.index(ecc) * 53) % 256 for i in range(n))
    b[0:2] = b"\x00\xff"
    return bytes(b)


@lru_cache(maxsize=12)
def binary_qr(v, ecc, full):
    import qrcode
    from qrcode.util import QRData, MODE_8BIT_BYTE
    q = qrcode.QRCode(version=v, error_correction=level_key(ecc), border=0)
    q.add_data(QRData(sample_bytes(v, ecc, full), mode=MODE_8BIT_BYTE))
    return q


def reference_binary(v, ecc, mask, full=False):
    q = binary_qr(v, ecc, full)
    q.mask_pattern = mask
    q.make(fit=False)
    return b"".join(bytes(row) for row in q.modules)



@lru_cache(maxsize=1)
def repertoire():
    """Python's strict codec defines the independent set, not the JavaScript ICU map."""
    disputed = {0x815C, 0x815F, 0x8160, 0x8161, 0x817C, 0x8191, 0x8192, 0x81CA}
    singles = [b for b in (*range(128), *range(0xA1, 0xE0)) if b not in (0x1A, 0x1C, 0x5C, 0x7E, 0x7F)]
    require(len(singles) == 186, "unexpected single-byte profile size")
    # Separate ASCII characters with half-width ア (B1), to require a single
    # byte segment rather than introducing numeric/alphanumeric runs.
    raw = bytes(b for value in singles for b in (0xB1, value))
    out = {"jis-singles": (17, "M", 5, raw.decode("shift_jis"), [("E", 20), ("B", raw)])}
    pairs = []
    for lead in (*range(0x81, 0xA0), *range(0xE0, 0xEC)):
        for trail in range(0x40, 0xFD):
            value = (lead << 8) | trail
            if value in disputed:
                continue
            pair = bytes((lead, trail))
            try:
                char = pair.decode("shift_jis")
            except UnicodeDecodeError:
                continue
            require(len(char) == 1 and char.encode("shift_jis") == pair, "non-bijective Python JIS pair")
            pairs.append(pair)
    require(len(pairs) == 6871, "unexpected double-byte profile size")
    for i, start in enumerate(range(0, len(pairs), 1750)):
        data = b"".join(pairs[start:start + 1750])
        out[f"jis-pairs-{i + 1}"] = (40, "L", 2 * i, data.decode("shift_jis"), [("E", 20), ("K-from-pairs", data)])
    return out

def named_reference(name):
    from qrcodegen import QrCode, QrSegment
    v, ecc, mask, text, recipe = (VECTORS if name in VECTORS else repertoire())[name]
    segments, blocks = [], []
    eci = 3
    had_eci = False
    for mode, value in recipe:
        if mode == "E":
            segments.append(QrSegment.make_eci(value))
            eci, had_eci = value, True
            continue
        if mode == "N":
            segments.append(QrSegment.make_numeric(value))
            data = value.encode("ascii")
        elif mode == "A":
            segments.append(QrSegment.make_alphanumeric(value))
            data = value.encode("ascii")
        elif mode == "B":
            segments.append(QrSegment.make_bytes(value))
            data = value
        elif mode == "K":
            bits = [int(bit) for char in value for bit in f"{KANJI_VALUES[char]:013b}"]
            segments.append(QrSegment(QrSegment.Mode.KANJI, len(value), bits))
            data = value.encode("shift_jis")
        elif mode == "K-from-pairs":
            bits = []
            for i in range(0, len(value), 2):
                pair = int.from_bytes(value[i:i + 2], "big")
                delta = pair - (0x8140 if pair <= 0x9FFC else 0xC140)
                compact = (delta >> 8) * 0xC0 + (delta & 255)
                bits.extend(int(bit) for bit in f"{compact:013b}")
            segments.append(QrSegment(QrSegment.Mode.KANJI, len(value) // 2, bits))
            data = value
        else:
            raise ValueError(f"unknown vector mode {mode}")
        if blocks and blocks[-1][0] == eci:
            blocks[-1] = (eci, blocks[-1][1] + data)
        else:
            blocks.append((eci, data))
    ecl = dict(zip(LEVELS, [QrCode.Ecc.LOW, QrCode.Ecc.MEDIUM, QrCode.Ecc.QUARTILE, QrCode.Ecc.HIGH]))[ecc]
    q = QrCode.encode_segments(segments, ecl, minversion=v, maxversion=v, mask=mask, boostecl=False)
    matrix = bytes(q.get_module(x, y) for y in range(q.get_size()) for x in range(q.get_size()))
    raw = b"".join(data for _, data in blocks)
    protocol = b"]Q2" + b"".join(f"\\{n:06d}".encode() + data.replace(b"\\", b"\\\\") for n, data in blocks) if had_eci else b"]Q1" + raw
    return matrix, raw, text, protocol, QrSegment.get_total_bits(segments, v)


def fingerprints():
    rows = []
    for v in range(1, 41):
        h = hashlib.sha256()
        for ecc in LEVELS:
            for m in range(8):
                h.update(reference_binary(v, ecc, m))
        rows.append([*[capacity_bytes(v, e) for e in LEVELS], h.hexdigest()])
    return {"versions": rows, "examples": {
        k: [result[-1], hashlib.sha256(result[0]).hexdigest()]
        for k in VECTORS for result in [named_reference(k)]}}


def scan(record):
    import zxingcpp as z
    from PIL import Image, ImageChops, ImageOps
    kind = record["case"]
    if kind in ("grid", "limit"):
        v, ecc, m = record["v"], record["ecc"], record["mask"]
        require(type(v) is int and 1 <= v <= 40 and ecc in tuple(LEVELS) and type(m) is int and 0 <= m <= 7, "invalid test coordinates")
        full = kind == "limit"
        raw, text, protocol = sample_bytes(v, ecc, full), None, None
        cells = reference_binary(v, ecc, m, full)
    else:
        v, ecc, m, _, _ = (VECTORS if kind in VECTORS else repertoire())[kind]
        cells, raw, text, protocol, _ = named_reference(kind)
    size = 17 + 4 * v
    with Image.open(io.BytesIO(base64.b64decode(record["png"], validate=True))) as im:
        extent = (size + 8) * 3
        require(im.format == "PNG" and im.size == (extent, extent), f"not a {extent}×{extent} PNG")
        require(im.convert("RGBA").getchannel("A").getextrema() == (255, 255), "transparent pixel in PNG")
        img = im.convert("L")
    # Compare every output pixel (not merely module centers) to the independent grid tiled at 3×.
    modules = Image.frombytes("L", (size, size), cells).point([255, 0] + [0] * 254)
    expected = ImageOps.expand(modules, border=4, fill=255).resize(img.size, Image.Resampling.NEAREST)
    diff = ImageChops.difference(img, expected).getbbox()
    require(diff is None, f"raster/reference mismatch, differing bounding box {diff}")
    opts = dict(formats=z.BarcodeFormat.QRCode, try_rotate=False, try_downscale=False, try_invert=False, is_pure=False)
    symbol = z.read_barcode(img, text_mode=z.TextMode.Plain, **opts)
    require(symbol is not None and symbol.valid, "ZXing-C++ did not scan a valid QR Code")
    require(symbol.format == z.BarcodeFormat.QRCode, f"unexpected symbology: {symbol.format}")
    require(bytes(symbol.bytes) == raw, "ZXing-C++ raw bytes differ")
    require((symbol.ec_level, int(symbol.extra["Version"]), symbol.extra["DataMask"]) == (ecc, v, m), f"decoder metadata differs: {symbol.extra}")
    if text is not None:
        require(symbol.text == text, f"decoded text differs: {symbol.text!r}, expected {text!r}")
        # HexECI exposes the original ECI assignments and bytes (not a reader's UTF-8/HRI display).
        transmission = z.read_barcode(img, text_mode=z.TextMode.HexECI, **opts)
        require(transmission is not None and transmission.valid, "ZXing-C++ did not recover ECI transmission")
        actual = bytes.fromhex(transmission.text)
        require(actual == protocol, f"ECI transmission differs: {actual!r}, expected {protocol!r}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    for name in ("probe", "fingerprints", "repertoire", "verify"):
        group.add_argument("--" + name, action="store_true")
    args = parser.parse_args()
    deps = dependencies()
    if isinstance(deps, int):
        return deps
    if args.probe:
        print(json.dumps(deps))
    elif args.fingerprints:
        print(json.dumps(fingerprints(), indent=2))
    elif args.repertoire:
        # Inputs only: expected grids, raw bytes and decoded text are reconstructed independently.
        print(json.dumps([{"case": key, "version": v, "ecc": e, "mask": m, "text": t}
                          for key, (v, e, m, t, _) in repertoire().items()]))
    else:
        count = 0
        for line in sys.stdin:
            rec = json.loads(line)
            try:
                scan(rec)
            except Exception as exc:
                label = {k: v for k, v in rec.items() if k != "png"}
                raise RuntimeError(f"failed interop vector {label}: {exc}") from exc
            count += 1
        print(json.dumps({"rasterMatched": count, "decoded": count}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
