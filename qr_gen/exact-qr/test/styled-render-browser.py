"""Offline Chromium readback of public renderers; Python/Pillow/ZXing-C++ as in docs/verification.md."""
import base64
import io
import json
import os
from importlib.metadata import version
from pathlib import Path

import qrcode
import zxingcpp as zxing
from PIL import Image, ImageChops
from playwright.sync_api import sync_playwright

TOOL = (Path(__file__).resolve().parents[2] / 'index.html').as_uri()


def markers(version_number, shape):
    n = 17 + 4 * version_number
    q = qrcode.QRCode(version=version_number)
    q.modules_count, q.modules = n, [[None] * n for _ in range(n)]
    for r, c in [(0, 0), (0, n - 7), (n - 7, 0)]:
        q.setup_position_probe_pattern(r, c)
    if shape != "dots":
        q.setup_position_adjust_pattern()
    return [int(value is not None) for row in q.modules for value in row]


DRAW = """async ({v,shape,gap,photo,logo,mask,fn}) => {
  const text = 'QR'+v+'m'+mask, qr=ExactQR.encodeText(text,{version:v,ecc:'H',mask});
  const scale=gap ? 12 : 8, options={moduleShape:shape,moduleGap:gap,scale,
      foreground:'#18446a',background:'#fff3ec'};
  if (logo) {
    const w=photo?49:16,h=photo?32:12,rgba=new Uint8ClampedArray(w*h*4);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const k=4*(y*w+x); rgba.set(photo?[x*5%256,y*7%256,(5*x+3*y)%256,180+((x+3*y)%76)] :
          ((x+y)%7<3?[19,60,120,255]:[219,118,45,230]),k);
    }
    options.logo={width:w,height:h,rgba};
  }
  const preview=document.createElement('canvas');ExactQR.renderCanvas(qr,preview,options);
  const side=preview.width, rg=preview.getContext('2d').getImageData(0,0,side,side).data;
  const png=await ExactQR.renderPngAsync(qr,options);
  const svg=ExactQR.renderSvg(qr,options);
  const img=new Image(),url=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));
  try { img.src=url; await img.decode(); } finally { URL.revokeObjectURL(url); }
  const vec=document.createElement('canvas');vec.width=vec.height=side;
  const ctx=vec.getContext('2d');ctx.drawImage(img,0,0);
  const vd=ctx.getImageData(0,0,side,side).data;
  let exact=0, edges=0, qq=0, protectedPixels=0;
  for(let y=0;y<side;y++)for(let x=0;x<side;x++){
    const mx=Math.floor(x/scale)-4,my=Math.floor(y/scale)-4;
    const quiet=mx<0||my<0||mx>=qr.size||my>=qr.size, fixed=!quiet&&fn[my*qr.size+mx];
    const mid=x%scale===Math.floor(scale/2)&&y%scale===Math.floor(scale/2), k=4*(side*y+x);
    const roundedFinder = fixed && shape!=='square' &&
      ((mx<7 && my<7) || (mx>=qr.size-7 && my<7) || (mx<7 && my>=qr.size-7));
    const axis = x%scale===Math.floor(scale/2)||y%scale===Math.floor(scale/2);
    const exactCell = fixed && (!roundedFinder || axis);
    if(quiet||exactCell){
      if(quiet)qq++;else protectedPixels++;
      const expected=quiet||!qr.getModule(mx,my)?[255,243,236,255]:[24,68,106,255];
      for(let j=0;j<4;j++) if(rg[k+j]!==expected[j]||vd[k+j]!==expected[j]) throw Error('protected or quiet pixel: '+[v,x,y,j,rg[k+j],vd[k+j],expected[j]]);
    }
    if(rg[k]===vd[k]&&rg[k+1]===vd[k+1]&&rg[k+2]===vd[k+2]&&rg[k+3]===vd[k+3])exact++;
    else if(quiet||exactCell||mid||shape==='square') throw Error('SVG interior differs: '+[v,shape,gap,x,y,rg.slice(k,k+4),vd.slice(k,k+4)]);
    else edges++;
  }
  const unsigned=buf=>{let s=''; for(let i=0;i<buf.length;i+=16000)s+=String.fromCharCode(...buf.subarray(i,i+16000));return btoa(s);};
  return {raster:unsigned(png),canvas:preview.toDataURL('image/png').split(',')[1],
    svgPng:vec.toDataURL('image/png').split(',')[1],side,text,exact,edges,qq,protectedPixels};
}"""


def pixels(value):
    with Image.open(io.BytesIO(base64.b64decode(value))) as im:
        return im.convert('RGBA')


def scan(im, text, v, mask):
    paper = Image.new('RGBA', im.size, (255, 255, 255, 255)); paper.alpha_composite(im)
    code = zxing.read_barcode(paper.convert('L'), formats=zxing.BarcodeFormat.QRCode, is_pure=False)
    assert code is not None and code.valid and code.text == text and bytes(code.bytes) == text.encode('ascii'), (text, code)
    assert (int(code.extra['Version']), code.ec_level, code.extra['DataMask']) == (v, 'H', mask)


def run():
    assert version('qrcode') == '8.2' and version('zxing-cpp') == '3.2.0.post1' and version('pillow') == '13.0.0'
    cases = [(2, 'square', False, False, True), (2, 'square', True, True, True),
             (3, 'rounded', False, True, True), (6, 'dots', True, False, True),
             (7, 'square', False, False, True), (7, 'rounded', True, True, True),
             (8, 'dots', False, True, True), (14, 'square', True, True, False),
             (20, 'rounded', False, True, True), (32, 'dots', True, True, True),
             (40, 'square', False, True, True), (40, 'dots', True, True, True),
             (2, 'connected', False, False, False), (7, 'connected', False, True, True),
             (40, 'connected', False, False, True), (7, 'dots', True, True, True)]
    records = []
    with sync_playwright() as pw:
        with pw.chromium.launch(executable_path=os.environ.get('QR_CHROMIUM'), args=['--disable-gpu']) as browser:
            with browser.new_context(offline=True) as context:
                page = context.new_page(); requests = []; errors = []
                page.on('request', lambda r: requests.append(r.url) if r.url.startswith(('http:', 'https:')) else None)
                page.on('pageerror', lambda e: errors.append(str(e))); page.goto(TOOL)
                for i, (v, shape, gap, photo, logo) in enumerate(cases):
                    mask = i % 8
                    obj = page.evaluate(DRAW, dict(v=v, shape=shape, gap=gap, photo=photo, logo=logo, mask=mask, fn=markers(v, shape)))
                    raster = pixels(obj.pop('raster')); canvas = pixels(obj.pop('canvas')); svg = pixels(obj.pop('svgPng'))
                    assert raster.size == canvas.size == svg.size == (obj['side'], obj['side'])
                    diff = ImageChops.difference(raster, canvas).getbbox(alpha_only=False)
                    assert diff is None, (v, shape, gap, diff, raster.getpixel(diff[:2]), canvas.getpixel(diff[:2]))
                    for img in (raster, svg): scan(img, obj['text'], v, mask)
                    records.append(dict(version=v, shape=shape, gap=gap, photo=photo, logo=logo, **obj))
                assert not requests and not errors, (requests, errors)
                print(json.dumps(dict(browser=browser.version, cases=records, independentScans=len(records)*2), indent=2))

if __name__ == '__main__': run()
