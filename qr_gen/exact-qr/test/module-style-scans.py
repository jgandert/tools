"""Offline public-artifact checks for square, rounded and dot module styles.

Build the library first. Requires Playwright/Chromium and the development
oracles from docs/verification.md. This is not a physical-camera test.
"""
import base64
import hashlib
import io
import json
import os
from importlib.metadata import version
from pathlib import Path

import qrcode
import zxingcpp
from PIL import Image
from playwright.sync_api import sync_playwright

BUNDLE = Path(os.environ.get("QR_BUNDLE", Path(__file__).resolve().parents[1] / "dist" / "exact-qr.js"))
SAMPLE = "MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide"
# Includes a version-1 symbol and larger versions with version information and
# alignment cells on timing rows/columns. Exact bytes must survive each style.
CASES = (
    (1, "L", 2, "SQUARE 1", "square", False, 8),
    (2, "M", 0, "SQUARE / CLEAR GUTTERS", "square", True, 4),
    (4, "Q", 1, SAMPLE, "rounded", False, 8),
    (7, "H", 3, "ROUNDED / SEVEN / http://example.test/a?b=1", "rounded", True, 13),
    (8, "M", 5, "DOTS / EIGHT / Hi there", "dots", False, 8),
    (14, "Q", 7, "DOTS / FOURTEEN / 001-002", "dots", True, 8),
)
BACKINGS = ((255, 255, 255), (247, 244, 232))

RENDER = """async ([version,ecc,mask,text,shape,gap,scale]) => {
  const qr = ExactQR.encodeText(text, {version,ecc,mask});
  const options = {moduleShape:shape,moduleGap:gap,scale};
  const canvas = () => document.createElement('canvas');
  const dataUrl = blob => new Promise((ok,fail) => {
    const f = new FileReader(); f.onload=()=>ok(f.result); f.onerror=()=>fail(f.error);
    f.readAsDataURL(blob);
  });
  const image = new Image();
  const url = URL.createObjectURL(new Blob([ExactQR.renderSvg(qr,options)],{type:'image/svg+xml'}));
  let svgData;
  try {
    image.src = url; await image.decode();
    const c = canvas(); c.width=image.naturalWidth; c.height=image.naturalHeight;
    c.getContext('2d').drawImage(image, 0, 0);
    svgData=c.toDataURL('image/png');
  } finally { URL.revokeObjectURL(url); }
  const c = ExactQR.renderCanvas(qr, canvas(), options);
  return {size:qr.size, grid:Array.from(qr.getMatrix()), images:{
    canvas:c.toDataURL('image/png'), svg:svgData,
    png:await dataUrl(new Blob([ExactQR.renderPng(qr,options)],{type:'image/png'})),
    pngAsync:await dataUrl(new Blob([await ExactQR.renderPngAsync(qr,options)],{type:'image/png'}))
  }};
}"""


def function_cells(v, ecc, mask, markers_only=False, dots=False):
    """Use the independent encoder to mark function cells BEFORE data placement."""
    side = 4 * v + 17
    level = getattr(qrcode.constants, "ERROR_CORRECT_" + ecc)
    q = qrcode.QRCode(version=v, error_correction=level)
    q.modules_count = side
    q.modules = [[None] * side for _ in range(side)]
    for row, col in ((0, 0), (side - 7, 0), (0, side - 7)):
        q.setup_position_probe_pattern(row, col)
    if not dots:
        q.setup_position_adjust_pattern()
    if markers_only:
        return q.modules
    q.setup_timing_pattern()
    q.setup_type_info(False, mask)
    if v >= 7:
        q.setup_type_number(False)
    return q.modules


def decode_image(uri):
    header, data = uri.split(",", 1)
    assert header == "data:image/png;base64"
    with Image.open(io.BytesIO(base64.b64decode(data, validate=True))) as im:
        im.load()
        return im.convert("RGBA")


def full_color(im, rgba):
    return im.getextrema() == tuple((n, n) for n in rgba)


def check_layout(im, grid, functions, markers, pitch, shape, gap):
    n = len(functions)
    margin = 4 * pitch
    side = (n + 8) * pitch
    white = (255,) * 4
    black = (0, 0, 0, 255)
    assert im.size == (side, side), (im.size, side)
    for box in ((0, 0, side, margin), (0, side - margin, side, side),
                (0, margin, margin, side - margin), (side - margin, margin, side, side - margin)):
        assert full_color(im.crop(box), white), ("quiet zone", box)
    assert im.getchannel("A").getextrema() == ((0, 255) if gap else (255, 255))
    sample = {}
    counts = [0, 0]
    for row, cells in enumerate(functions):
        for col, value in enumerate(cells):
            x, y = margin + col * pitch, margin + row * pitch
            dark = bool(grid[row * n + col])
            base = black if dark else white
            if value is not None:
                # The independent reference also computes actual format/version bits.
                assert dark == bool(value), ("reference bit", col, row)
            if markers[row][col] is not None:
                tile = im.crop((x, y, x + pitch, y + pitch))
                if shape != "square" and ((col < 7 and row < 7) or (col >= n-7 and row < 7) or (row >= n-7 and col < 7)):
                    assert tile.getchannel("A").getextrema() == (255, 255)
                    assert full_color(tile.crop((0, pitch // 2, pitch, pitch // 2 + 1)), base)
                    assert full_color(tile.crop((pitch // 2, 0, pitch // 2 + 1, pitch)), base)
                else:
                    assert full_color(tile, base), ("function tile", col, row)
                counts[int(dark)] += 1
            else:
                assert im.getpixel((x + pitch // 2, y + pitch // 2)) == base, ("data center", col, row)
                if gap:
                    for dx, dy in ((0, pitch // 2), (pitch - 1, pitch // 2),
                                   (pitch // 2, 0), (pitch // 2, pitch - 1)):
                        assert im.getpixel((x + dx, y + dy))[3] == 0, ("gutter", col, row, dx, dy)
                if shape == "dots":
                    # Timing, format and version cells should have the same curved edge as data.
                    corner = im.getpixel((x, y))
                    if gap:
                        assert corner[3] == 0, ("dot corner", col, row)
                    elif dark:
                        assert corner[0] > 127, ("dot corner", col, row)
                if dark not in sample:
                    sample[dark] = im.crop((x, y, x + pitch, y + pitch))
    assert min(counts) > 0 and len(sample) == 2
    if not gap and shape == "square":
        assert full_color(sample[True], black)
    if not gap and shape != "square":
        assert sample[True].getpixel((0, 0))[0] > 0, "shape must cut the dark data corner"
        assert full_color(sample[False], white)
    if gap:
        assert all(t.getpixel((0, 0))[3] == 0 for t in sample.values())
    if shape == "dots":
        # At a 45-degree diagonal, the circle leaves space that an only-slightly
        # rounded square would fill. Use a point unambiguously outside the disc.
        a = round(pitch / 12) if gap else 0
        assert (sample[True].getpixel((a, a))[3] < 128 if gap
                else sample[True].getpixel((a, a))[0] > 127)
    return counts


def on_backing(im, backing):
    return Image.alpha_composite(Image.new("RGBA", im.size, (*backing, 255)), im).convert("RGB")


def verify_scan(im, v, ecc, mask, text):
    read = zxingcpp.read_barcode(im.convert("L"), formats=zxingcpp.BarcodeFormat.QRCode, is_pure=False)
    assert read and read.valid and read.format == zxingcpp.BarcodeFormat.QRCode, (v, ecc, mask)
    assert read.text == text and bytes(read.bytes) == text.encode("ascii")
    assert (int(read.extra["Version"]), read.ec_level, int(read.extra["DataMask"])) == (v, ecc, mask)


def run():
    assert version("qrcode") == "8.2" and version("zxing-cpp") == "3.2.0.post1"
    result = []
    bundle = BUNDLE.read_bytes()  # hash and execute the same immutable bytes
    with sync_playwright() as pw:
        exe = os.environ.get("QR_CHROMIUM")
        with pw.chromium.launch(executable_path=exe, headless=True, args=["--disable-gpu"]) as browser:
            browser_version = browser.version
            with browser.new_context(offline=True) as ctx:
                page = ctx.new_page()
                requests = []
                page.on("request", lambda r: requests.append(r.url) if r.url.startswith(("http:", "https:")) else None)
                page.add_script_tag(content=bundle.decode("utf-8"))
                for case in CASES:
                    v, ecc, mask, text, shape, gap, scale = case
                    pitch = max(scale, 12 if gap else 4 if shape != "square" else 1)
                    out = page.evaluate(RENDER, case)
                    assert out["size"] == 4 * v + 17
                    functions = function_cells(v, ecc, mask)
                    markers = function_cells(v, ecc, mask, markers_only=True, dots=shape == "dots")
                    images = {name: decode_image(uri) for name, uri in out["images"].items()}
                    for im in images.values():
                        counts = check_layout(im, out["grid"], functions, markers, pitch, shape, gap)
                        for backing in BACKINGS:
                            verify_scan(on_backing(im, backing), v, ecc, mask, text)
                    png = images["png"]
                    for name in ("canvas", "pngAsync"):
                        # Hidden RGB of fully transparent pixels is not an observable colour.
                        assert png.getchannel("A").tobytes() == images[name].getchannel("A").tobytes(), name
                        for backing in BACKINGS:
                            assert on_backing(png, backing).tobytes() == on_backing(images[name], backing).tobytes(), name
                    result.append({"version": v, "ecc": ecc, "mask": mask, "shape": shape, "gap": gap,
                                   "pitch": pitch, "protectedLight": counts[0], "protectedDark": counts[1],
                                   "artifacts": list(images), "scanCount": len(images) * len(BACKINGS)})
                assert requests == [], requests
    print(json.dumps({"bundleSha256": hashlib.sha256(bundle).hexdigest(), "chromium": browser_version, "zxing-cpp": version("zxing-cpp"), "qrcode": version("qrcode"),
                      "pillow": version("pillow"), "backings": BACKINGS, "cases": result,
                      "scanCount": sum(row["scanCount"] for row in result)}, indent=2))


if __name__ == "__main__":
    run()
