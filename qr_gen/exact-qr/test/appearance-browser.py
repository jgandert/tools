"""Exercise the integrated QR generator, offline. Requires Playwright and Chromium."""
import base64
import hashlib
import io
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import struct
import zlib

from playwright.sync_api import sync_playwright


TOOL = (Path(__file__).resolve().parents[2] / "index.html").as_uri()
SVG = b'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8" viewBox="0 0 12 8"><rect width="12" height="8" fill="#dc1414"/></svg>'


def png():
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 3, 2, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + b"\x18\x38\xdc" * 3) * 2)) + chunk(b"IEND", b""))


def opened(page):
    return not page.locator("#code").is_hidden() and page.locator("#svg").is_enabled()


def ready(page):
    try:
        # Wait for the preview and export controls to reflect the completed render.
        page.locator("#code:not([hidden])").wait_for(timeout=10000)
        page.locator("#png:enabled").wait_for(timeout=10000)
    except Exception as error:
        raise AssertionError((page.locator("#status").inner_text(), page.locator("#logo-error").inner_text())) from error


def no_output(page):
    assert page.locator("#code").is_hidden() and page.locator("#png").is_disabled() and page.locator("#svg").is_disabled()


def fingerprint(page):
    assert opened(page)
    raster = page.locator("#code").evaluate("canvas => canvas.toDataURL('image/png').split(',')[1]")
    return hashlib.sha256(base64.b64decode(raster)).hexdigest()


def choose(page, name, mime, data):
    page.locator("#logo").set_input_files({"name": name, "mimeType": mime, "buffer": data})


def center_color(page):
    return page.locator("#code").evaluate("""c => Array.from(c.getContext('2d')
        .getImageData(Math.floor(c.width/2),Math.floor(c.height/2),1,1).data)""")


def export(page, kind):
    with page.expect_download() as event:
        page.locator("#" + kind).click()
    item = event.value
    assert re.fullmatch(r"qr-code_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\." + kind, item.suggested_filename) and item.failure() is None
    data = Path(item.path()).read_bytes()
    # Read the downloaded image in the browser, not the library's in-memory result.
    strict = os.environ.get('QR_REQUIRE_INTEROP') == '1'
    comparison = page.evaluate("""async ([encoded, type, strict]) => {
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], {type}));
      try {
        const image = new Image(); image.src = url; await image.decode();
        const ref = document.getElementById('code'), dst = document.createElement('canvas');
        const w = dst.width = image.naturalWidth, h = dst.height = image.naturalHeight;
        if (w !== ref.width || h !== ref.height || ref.hidden) return {size: false};
        const ctx = dst.getContext('2d'); ctx.drawImage(image, 0, 0);
        const a = ctx.getImageData(0,0,w,h).data, b = ref.getContext('2d').getImageData(0,0,w,h).data;
        const size = Number(document.getElementById('status').textContent.split(' ')[0]);
        const scale = w / (size + 8);
        for (let y=0; y<h; y++) for (let x=0; x<w; x++) {
          const mx=Math.floor(x/scale)-4, my=Math.floor(y/scale)-4;
          const structural=mx<0 || my<0 || mx>=size || my>=size;
          const center=x%scale===Math.floor(scale/2) && y%scale===Math.floor(scale/2);
          // Curved vector outlines can anti-alias differently. Compare full quiet
          // zone plus every cell center; PNG must agree at every pixel.
          if (type !== 'image/png' && !structural && !center) continue;
          const start=4*(y*w+x);
          for (let i=start; i<start+4; i++) if (a[i] !== b[i]) return {mismatch:i, actual:a[i], expected:b[i]};
        }
        return {match:true, side:w, raster:strict ? dst.toDataURL('image/png').split(',')[1] : null};
      } finally { URL.revokeObjectURL(url); }
    }""", [base64.b64encode(data).decode(), "image/png" if kind == "png" else "image/svg+xml", strict])
    assert comparison.get("match"), (kind, comparison)
    result = {"bytes": len(data), "side": comparison["side"]}
    if strict:
        import zxingcpp as z
        from PIL import Image
        assert version("zxing-cpp") == "3.2.0.post1" and version("pillow") == "13.0.0"
        with Image.open(io.BytesIO(base64.b64decode(comparison["raster"]))) as decoded_png:
            rgba = decoded_png.convert("RGBA")
            light = Image.new("RGBA", rgba.size, "white")
            light.alpha_composite(rgba)
            found = z.read_barcode(light.convert("L"), formats=z.BarcodeFormat.QRCode, is_pure=False)
        text = page.locator("#message").input_value()
        meta = re.match(r"\d+ x \d+ modules .*? Version (\d+) .*? Correction ([LMQH])", page.locator("#status").inner_text())
        assert meta and found and found.valid and bytes(found.bytes) == text.encode("ascii") and found.text == text
        assert (int(found.extra["Version"]), found.ec_level) == (int(meta[1]), meta[2])
        result["scanner"] = "ZXing-C++: original text and bytes, version and ECC"
    return result


# Hold one real image decode to exercise serialized logo loading while editing text.
GATE = """
() => {
  const decode = HTMLImageElement.prototype.decode;
  const t = globalThis.appearanceTest = {
    pause: true,
    resume: null
  };
  HTMLImageElement.prototype.decode = async function() {
    if (t.pause) {
      t.pause = false;
      await new Promise(resolve => { t.resume = resolve; });
    }
    return decode.call(this);
  };
}
"""


def exercise(browser):
    with browser.new_context(offline=True, accept_downloads=True, viewport={"width": 1280, "height": 800}) as context:
        page = context.new_page()
        errors, requests, downloads = [], [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: requests.append(r.url) if r.url.startswith(("http:", "https:")) else None)
        page.on("download", lambda d: downloads.append(d.suggested_filename))
        page.goto(TOOL)
        shape = page.locator("#shape")
        gap = page.locator("#gap")
        logo = page.locator("#logo")
        remove = page.locator("#remove")
        level = page.locator("#level")
        message = page.locator("#message")
        transparent = page.locator("#transparent")
        markers = page.locator("#smooth-markers")
        ready(page)
        initial = fingerprint(page)
        assert shape.input_value() == "square" and not gap.is_checked() and remove.is_hidden()
        page.set_viewport_size({"width": 320, "height": 700})
        assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth")
        page.locator('label[for="aside-state"]').click()
        gap.focus()
        page.keyboard.press("Space")
        assert gap.is_checked()
        page.keyboard.press("Space")
        assert not gap.is_checked() and fingerprint(page) == initial
        page.keyboard.press("Escape")
        page.set_viewport_size({"width": 1280, "height": 800})

        styles = {}
        for choice in ("square", "rounded", "dots", "connected"):
            shape.select_option(choice)
            for spaced in ((False,) if choice == "connected" else (False, True)):
                if choice == "connected":
                    assert gap.is_disabled() and gap.is_hidden()
                else:
                    gap.set_checked(spaced)
                ready(page)
                styles[choice, spaced] = fingerprint(page)
                if spaced:
                    has_alpha = page.locator("#code").evaluate("""c => {
                      const a=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
                      for(let i=3;i<a.length;i+=4) if(!a[i]) return true; return false;
                    }""")
                    assert has_alpha
        assert len(set(styles.values())) == 7 and styles["square", False] == initial
        shape.select_option("rounded")
        gap.uncheck()
        smooth = fingerprint(page)
        markers.uncheck()
        assert fingerprint(page) != smooth
        markers.check()
        assert fingerprint(page) == smooth
        transparent.check()
        assert page.locator("#code").evaluate("c => c.getContext('2d').getImageData(0,0,1,1).data[3]") == 0
        transparent.uncheck()
        assert fingerprint(page) == smooth
        page.locator("#ink").fill("#ffffff")
        no_output(page)
        assert "darker" in page.locator("#error").inner_text()
        page.locator("#ink").fill("#000000")
        ready(page)

        level.select_option("M")
        jpeg = base64.b64decode(page.evaluate("""() => {
          const c = document.createElement('canvas'); c.width = 12; c.height = 9;
          const ctx = c.getContext('2d'); ctx.fillStyle = '#109923'; ctx.fillRect(0,0,12,9);
          return c.toDataURL('image/jpeg', 0.95).split(',')[1];
        }"""))
        for name, mime, data, dominant in (("red.svg", "image/svg+xml", SVG, 0),
                                         ("blue.png", "image/png", png(), 2),
                                         ("green.jpg", "image/jpeg", jpeg, 1)):
            choose(page, name, mime, data)
            ready(page)
            assert level.is_disabled() and level.input_value() == "H"
            assert "Correction H" in page.locator("#status").inner_text()
            assert remove.is_visible() and remove.is_enabled()
            color = center_color(page)
            assert color[3] == 255 and color[dominant] > 2 * max(color[i] for i in range(3) if i != dominant), color

        shape.select_option("dots")
        gap.check()
        ready(page)
        files = {kind: export(page, kind) for kind in ("svg", "png")}

        # The current UI serializes logo reads instead of racing replacements.
        page.evaluate(GATE)
        choose(page, "wait-edited.svg", "image/svg+xml", SVG)
        page.wait_for_function("appearanceTest.resume !== null")
        assert logo.is_disabled() and remove.is_disabled()
        assert page.locator("#png").is_disabled() and page.locator("#svg").is_disabled()
        message.fill("EXPLICIT REGENERATION")
        page.evaluate("appearanceTest.resume()")
        ready(page)
        edited = fingerprint(page)
        assert "Correction H" in page.locator("#status").inner_text()
        assert center_color(page)[0] > 170
        message.fill("SOMETHING ELSE")
        assert fingerprint(page) != edited
        message.fill("EXPLICIT REGENERATION")
        assert fingerprint(page) == edited

        # A rejected replacement must preserve the previous valid logo.
        choose(page, "not-a-logo.png", "image/png", b"not an image")
        page.wait_for_function("document.getElementById('logo-error').textContent !== ''")
        ready(page)
        assert fingerprint(page) == edited and level.is_disabled()
        message.fill("7")
        ready(page)
        assert "Version 2" in page.locator("#status").inner_text()
        assert "Correction H" in page.locator("#status").inner_text() and center_color(page)[0] > 170
        too_long = "7" * 3300
        message.fill(too_long)
        no_output(page)
        assert message.input_value() == too_long
        assert "remove the logo" in page.locator("#error").inner_text()
        message.fill("7")
        remove.click()
        ready(page)
        assert remove.is_hidden() and logo.evaluate("el => el === document.activeElement")
        assert level.input_value() == "M" and level.is_enabled()
        assert "Version 1" in page.locator("#status").inner_text()
        assert page.locator("#logo-error").inner_text() == ""
        assert shape.input_value() == "dots" and gap.is_checked()

        message.fill("")
        no_output(page)
        message.fill("7")
        ready(page)
        assert not errors and not requests and [Path(name).suffix for name in downloads] == [".svg", ".png"], (errors, requests, downloads)
        return {"styles": len(styles), "localFormats": ["SVG", "PNG", "JPEG"], "exports": files,
                "externalRequests": len(requests), "uncaughtErrors": len(errors)}


if __name__ == "__main__":
    with sync_playwright() as pw:
        exe = os.environ.get("QR_CHROMIUM")
        with pw.chromium.launch(executable_path=exe, headless=True, args=["--disable-gpu"]) as browser:
            print(json.dumps({"chromium": browser.version, "appearance": exercise(browser)}, indent=2))
