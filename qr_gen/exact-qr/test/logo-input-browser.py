"""Offline functional checks for the local File -> bounded RGBA logo adapter.
Run from the built project with Python Playwright, Pillow and a Chromium executable.
All fixtures below are local, ordinary image files or benign invalid inputs.
"""
import io
import json
import os
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
TOOL = (ROOT.parent / "index.html").as_uri()
NS = "http://www.w3.org/2000/svg"


def image_bytes(image, kind, **settings):
    out = io.BytesIO()
    image.save(out, format=kind, **settings)
    return out.getvalue()


def svg(inner, attrs='viewBox="0 0 8 4"'):
    return (f'<svg xmlns="{NS}" {attrs}>{inner}</svg>').encode("utf-8")


CHECK = r"""
async ({points, file=true}) => {
  const blob = document.getElementById('uploadFixture').files[0];
  const before = window.resourceCounts();
  try {
    const logo = await ExactQR.loadLogo(file ? blob : 'not-a-file.png');
    if (Object.keys(logo).sort().join() !== 'height,rgba,width' ||
        !(logo.rgba instanceof Uint8ClampedArray) || logo.rgba.length !== logo.width * logo.height * 4 ||
        !(logo.width >= 1 && logo.width <= 256 && logo.height >= 1 && logo.height <= 256)) throw Error('RGBA descriptor contract');
    return {size:[logo.width,logo.height], samples:points.map(([x,y]) => {
      const i = 4 * (y * logo.width + x);
      return Array.from(logo.rgba.slice(i, i + 4));
    }), resources:window.resourceCounts().map((n,i) => n - before[i])};
  } catch (error) {
    return {error:error.message, resources:window.resourceCounts().map((n,i) => n - before[i])};
  }
}
"""


def run(browser):
    with browser.new_context(offline=True) as context:
        page = context.new_page()
        errors, requests = [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: requests.append(r.url) if r.url.startswith(("http:", "https:")) else None)
        page.goto(TOOL)
        assert page.evaluate("typeof ExactQR.loadLogo === 'function'"), "Build dist/exact-qr.js first."
        page.evaluate("""() => {
          const field = document.createElement('input'); field.type='file'; field.id='uploadFixture';
          document.body.appendChild(field);
          const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
          let made = 0, freed = 0;
          URL.createObjectURL = blob => { ++made; return create(blob); };
          URL.revokeObjectURL = url => { ++freed; revoke(url); };
          window.resourceCounts = () => [made,freed];
        }""")
        field = page.locator("#uploadFixture")
        initial_nodes = page.locator("svg, img").count()
        passed = []

        def read(name, data, mime, points=(), file=True):
            field.set_input_files(dict(name=name, mimeType=mime, buffer=data))
            return page.evaluate(CHECK, dict(points=list(points), file=file))

        def good(name, data, mime, size, samples, tolerance=0):
            observed = read(name, data, mime, samples)
            assert observed.get("size") == list(size), (name, observed, size)
            assert observed["resources"] == [1, 1], (name, observed)
            for actual, expected in zip(observed["samples"], samples.values(), strict=True):
                assert len(actual) == 4 and max(abs(a - b) for a, b in zip(actual, expected)) <= tolerance, (name, actual, expected)
            passed.append(name)

        def reject(name, data, mime, message, decoded=False, file=True):
            observed = read(name, data, mime, file=file)
            assert message in observed.get("error", ""), (name, message, observed)
            assert observed["resources"] == ([1, 1] if decoded else [0, 0]), (name, observed)
            passed.append(name)

        # Pixel/dimension expectations originate in the fixtures, not the adapter.
        img = Image.new("RGBA", (8, 4))
        for x in range(4):
            for y in range(4):
                img.putpixel((x, y), (0, 255, 0, 128))
        png = image_bytes(img, "PNG")
        good("alpha.png", png, "image/png", (8, 4), {(0, 0): (0, 255, 0, 128), (7, 3): (0, 0, 0, 0)})
        good("mislabelled.dat", png, "application/octet-stream", (8, 4), {(3, 3): (0, 255, 0, 128)})
        big = image_bytes(Image.new("RGB", (700, 350), "#123456"), "PNG")
        good("large.png", big, "image/png", (256, 128), {(155, 73): (18, 52, 86, 255)})
        rgb = Image.new("RGB", (31, 17), (186, 43, 98))
        for progressive in (False, True):
            jpg = image_bytes(rgb, "JPEG", quality=95, progressive=progressive)
            good(f"progressive-{progressive}.jpg", jpg, "image/jpeg", (31, 17), {(15, 8): (186, 43, 98, 255)}, 3)
        oriented = Image.new("RGB", (32, 16), "blue")
        for x in range(16):
            for y in range(16):
                oriented.putpixel((x, y), (255, 0, 0))
        exif = Image.Exif()
        exif[274] = 6  # standard 90-degree orientation
        jpg = image_bytes(oriented, "JPEG", quality=98, exif=exif)
        good("oriented.jpg", jpg, "image/jpeg", (16, 32),
             {(8, 5): (255, 0, 0, 255), (8, 26): (0, 0, 255, 255)}, 4)

        artwork = svg('<title>Leaf &amp; seed</title><!-- local path --><g transform="translate(-2,0)">'
                      '<path d="M0 0h4v4H0z" style="fill:#ff00cc;stroke:none"/></g>', 'viewBox="-2 0 8 4"')
        good("viewbox.svg", b'\xef\xbb\xbf<?xml version="1.0" encoding="UTF-8"?>\n' + artwork, "image/svg+xml",
             (256, 128), {(50, 64): (255, 0, 204, 255), (200, 64): (0, 0, 0, 0)})
        good("pixel-dimensions.svg", svg('<rect x="10" width="10" height="10" fill="navy"/>', 'width="20px" height="10"'),
             "image/svg+xml", (256, 128), {(32, 64): (0, 0, 0, 0), (200, 64): (0, 0, 128, 255)})
        good("different-aspects.svg", svg('<rect width="10" height="10" fill="#ff0"/>', 'width="80" height="20" viewBox="0 0 10 10"'),
             "image/svg+xml", (256, 64), {(16, 32): (0, 0, 0, 0), (128, 32): (255, 255, 0, 255)})
        good("one-dimension.svg", svg('<polygon points="0,0 5,0 5,1 0,1" fill="#0ab"/>', 'width="120" viewBox="0 0 5 1"'),
             "image/svg+xml", (256, 51), {(128, 25): (0, 170, 187, 255)})

        # These are format/profile/resource acceptance checks, not exploit tests.
        reject("wrong.gif", image_bytes(Image.new("RGB", (3, 3)), "GIF"), "image/png", "Choose a local")
        reject("empty.png", b"", "image/png", "Choose a local")
        reject("unfinished.png", png[:-7], "image/png", "incomplete")
        reject("unfinished.jpg", jpg[:-5], "image/jpeg", "complete")
        reject("big-file.bin", bytes(4 * 1024 * 1024 + 1), "image/png", "4 MiB")
        for kind, suffix in (("JPEG", "jpg"), ("PNG", "png")):
            reject(f"too-wide.{suffix}", image_bytes(Image.new("RGB", (4097, 2)), kind), f"image/{kind.lower()}", "4096")
        reject("too-many-pixels.svg", svg('<rect width="1" height="1"/>', 'viewBox="0 0 3000 3000"'), "image/svg+xml", "8 million")
        reject("too-large.svg", svg(" " * (128 * 1024)), "image/svg+xml", "128 KiB")
        reject("negative-size.svg", svg('<circle r="1"/>', 'width="-1" height="50"'), "image/svg+xml", "positive")
        reject("no-viewport.svg", svg('<circle r="1"/>', ''), "image/svg+xml", "viewBox")
        reject("broken.svg", b'<svg xmlns="http://www.w3.org/2000/svg"><g>', "image/svg+xml", "simple static")
        good("gradient.svg", svg('<defs><linearGradient id="t"><stop offset="0" stop-color="#fff"/></linearGradient></defs>'
                                 '<style>.paper{fill:url(#t)}</style><rect class="paper" width="8" height="4"/>'),
             "image/svg+xml", (256, 128), {(128, 64): (255, 255, 255, 255)})
        good("instances.svg", svg('<defs><rect id="unit" width="2" height="4" fill="blue"/>'
                                  '<g id="pair"><use href="#unit"/><use href="#unit" x="2"/></g></defs>'
                                  '<use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="#pair" x="4"/>'),
             "image/svg+xml", (256, 128), {(48, 64): (0, 0, 0, 0), (210, 64): (0, 0, 255, 255)})
        assert page.evaluate("""async () => {
          const logo = await ExactQR.loadLogo(document.getElementById('uploadFixture').files[0]);
          const qr = ExactQR.encodeText('Vector logo', {ecc:'H', version:4});
          const svg = ExactQR.renderSvg(qr, {logo, moduleShape:'connected', scale:12});
          const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
          const uri = doc.querySelector('image').getAttribute('href');
          if (!uri.startsWith('data:image/svg+xml;base64,') || !atob(uri.split(',')[1]).includes('<use')) return false;
          const img = new Image();
          img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = img.width;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const mid = img.width / 2;
          return ctx.getImageData(mid+8, mid, 1, 1).data.join() === '0,0,255,255';
        }""")
        good("text.svg", svg('<rect width="8" height="4" fill="red"/><text y="2" font-size="1">AB</text>'),
             "image/svg+xml", (256, 128), {(224, 116): (255, 0, 0, 255)})
        for name, body in [
            ("external", '<use href="outside.svg#item"/>'),
            ("cycle", '<g id="loop"><use href="#loop"/></g>'),
            ("stylesheet", '<style>.item {fill:url(outside.svg#paint)}</style>'),
            ("animation", '<animate attributeName="x"/>'),
        ]:
            reject(name + ".svg", svg(body), "image/svg+xml", "simple static")
        transpar = image_bytes(Image.new("RGBA", (3, 3)), "PNG")
        reject("transparent.png", transpar, "image/png", "no visible pixels", decoded=True)
        animated = image_bytes(Image.new("RGB", (3, 3), "red"), "PNG", save_all=True,
                               append_images=[Image.new("RGB", (3, 3), "blue")], duration=100)
        reject("animated.png", animated, "image/png", "still PNG")
        reject("wrong-api-argument.png", png, "image/png", "Choose a local", file=False)
        assert not errors and not requests and initial_nodes == page.locator("svg, img").count(), (errors, requests)
        return {"cases": len(passed), "passed": passed, "network_requests": requests, "page_errors": errors,
                "object_urls_created_revoked": page.evaluate("window.resourceCounts()")}


if __name__ == "__main__":
    with sync_playwright() as pw:
        with pw.chromium.launch(executable_path=os.environ.get("QR_CHROMIUM"),
                                headless=True, args=["--disable-gpu"]) as browser:
            print(json.dumps({"chromium": browser.version, **run(browser)}, indent=2))
