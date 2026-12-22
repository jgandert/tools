"""Offline QR generator PNG readback. Requires Python Playwright and a Chromium executable."""
import base64
import hashlib
import io
from importlib.metadata import version
import json
import os
from pathlib import Path
import re

from playwright.sync_api import sync_playwright


TOOL = (Path(__file__).resolve().parents[2] / "index.html").as_uri()
SAMPLE = "MAP FAIR ON SUNDAY. DETAILS: HTTPS://EXAMPLE.TEST/eventguide"
STATUS = "33 x 33 modules · Version 4 · Correction Q"
FILENAME = re.compile(r"qr-code_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.png")
# Deterministic stored files for the mixed-case sample.
STORED = {
    False: (492, 31082, "5fc5d7bb2e41998124064ca804d644412094244aa6580726394ba111d101edeb"),
    True: (492, 31096, "efed39f05f9f6383bbe0b9be5747e3b8d259193679f8f8f1a5f6159a7e2700af"),
}

# A real native DEFLATE stream with a test-controlled gate on its output.
# Count attempted downloads (including any stale click) synchronously.
DELAY_FIRST = """
(() => {
  const Native = CompressionStream;
  const gate = globalThis.pngTest = { starts: 0, downloads: 0 };
  const wait = new Promise(resolve => { gate.release = resolve; });
  globalThis.CompressionStream = class {
    constructor(format) {
      const first = ++gate.starts === 1;
      const native = new Native(format);
      if (!first) return native;
      return { writable: native.writable, readable: native.readable.pipeThrough(new TransformStream({
        async transform(chunk, controller) { await wait; controller.enqueue(chunk); }
      })) };
    }
  };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function() {
    if (this.download) ++gate.downloads;
    return click.call(this);
  };
})();
"""

COMPARE_PIXELS = """
async (encoded) => {
  const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
  try {
    const img = new Image(); img.src = url; await img.decode();
    const ref = document.getElementById('code'), canvas = document.createElement('canvas');
    const w = canvas.width = img.naturalWidth, h = canvas.height = img.naturalHeight;
    if (ref.hidden || w !== ref.width || h !== ref.height) throw new Error('size or visibility mismatch');
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
    const a = ref.getContext('2d').getImageData(0,0,w,h).data, b = ctx.getImageData(0,0,w,h).data;
    for (let i=0; i<a.length; ++i) if (a[i] !== b[i]) throw new Error('RGBA mismatch at byte ' + i);
    return w;
  } finally { URL.revokeObjectURL(url); }
}
"""


def download_png(page, *, scan_sample=False):
    with page.expect_download(timeout=10000) as event:
        page.locator("#png").click()
    item = event.value
    assert FILENAME.fullmatch(item.suggested_filename) and item.failure() is None
    data = Path(item.path()).read_bytes()
    side = page.evaluate(COMPARE_PIXELS, base64.b64encode(data).decode("ascii"))
    result = {"side": side, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    if scan_sample and os.environ.get("QR_REQUIRE_INTEROP") == "1":
        import zxingcpp as z
        from PIL import Image
        assert version("zxing-cpp") == "3.2.0.post1" and version("pillow") == "13.0.0"
        with Image.open(io.BytesIO(data)) as img:
            decoded = z.read_barcode(img.convert("L"), formats=z.BarcodeFormat.QRCode, is_pure=False)
        assert decoded and decoded.valid and decoded.format == z.BarcodeFormat.QRCode
        assert bytes(decoded.bytes) == SAMPLE.encode("ascii") and decoded.text == SAMPLE
        assert (int(decoded.extra["Version"]), decoded.ec_level, decoded.extra["DataMask"]) == (4, "Q", 1)
        result["scanner"] = "ZXing-C++: original text and bytes, version 4, ECC Q, mask 1"
    return result


def run(browser, mode):
    with browser.new_context(offline=True, accept_downloads=True) as context:
        if mode == "unavailable":
            context.add_init_script("globalThis.CompressionStream = undefined")
        elif mode == "delayed":
            context.add_init_script(DELAY_FIRST)
        page = context.new_page()
        errors, requests, downloads = [], [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: requests.append(r.url) if r.url.startswith(("http:", "https:")) else None)
        page.on("download", lambda item: downloads.append(item.suggested_filename))
        page.goto(TOOL)
        page.locator("#message").fill(SAMPLE)
        page.locator("#level").select_option("Q")
        has_native = page.evaluate("typeof CompressionStream === 'function'")
        assert has_native == (mode != "unavailable")
        assert page.locator("#status").inner_text() == STATUS
        assert page.locator("#code").is_visible()
        results = []
        if mode == "delayed":
            button = page.locator("#png")
            button.click()
            assert button.is_disabled()
            button.dispatch_event("click")  # Even a synthetic double-click cannot queue another export.
            assert page.evaluate("pngTest.starts") == 1
            page.locator("#message").fill("A newer QR for offline download")
            assert page.locator("#code").is_visible() and button.is_disabled() and page.locator("#svg").is_disabled()
            page.locator("#transparent").check()
            page.locator("#level").select_option("H")
            new_status = page.locator("#status").inner_text()
            assert "Correction H" in new_status and new_status != STATUS
            assert button.is_disabled() and page.locator("#svg").is_disabled()
            page.evaluate("pngTest.release()")
            page.locator("#png:enabled").wait_for()
            assert page.evaluate("pngTest.downloads") == 0 and not downloads
            results.append(download_png(page))
            assert page.evaluate("pngTest.downloads") == 1 and page.evaluate("pngTest.starts") == 2
            assert page.locator("#status").inner_text() == new_status
        else:
            for transparent, (side, stored_len, stored_hash) in STORED.items():
                page.locator("#transparent").set_checked(transparent)
                result = download_png(page, scan_sample=not transparent)
                assert result["side"] == side and page.locator("#status").inner_text() == STATUS
                if mode == "unavailable":
                    assert (result["bytes"], result["sha256"]) == (stored_len, stored_hash)
                else:
                    assert result["bytes"] < stored_len // 2, result
                results.append(result)
        assert not errors and not requests, (errors, requests)
        assert len(downloads) == len(results) and all(FILENAME.fullmatch(name) for name in downloads), downloads
        return results


if __name__ == "__main__":
    with sync_playwright() as pw:
        exe = os.environ.get("QR_CHROMIUM")
        with pw.chromium.launch(executable_path=exe, headless=True, args=["--disable-gpu"]) as browser:
            print(json.dumps({"chromium": browser.version, "results": {
                mode: run(browser, mode) for mode in ("native", "unavailable", "delayed")
            }}, indent=2))
