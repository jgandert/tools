'use strict';
const assert=require('node:assert/strict');
const {createTracer}=require(process.env.TRACER_CORE||'../tracer.js');

// Original binary artwork. A tiny body-colored pixel has exactly the same
// local paint neighbors in two images. Only a remote bridge changes whether
// its two shade-colored neighbors belong to one component or two.
function artwork(connected) {
  const width=40,height=40,paints=[[255,255,255],[37,116,201],[74,145,218]];
  const data=new Uint8ClampedArray(width*height*4);
  const paint=(x,y,color)=>data.set([...paints[color],255],4*(y*width+x));
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)paint(x,y,0);
  for(let y=2;y<9;y++)for(let x=2;x<9;x++)paint(x,y,1);
  for(let y=30;y<37;y++)for(let x=30;x<37;x++)paint(x,y,2);
  const center={x:19,y:19},speckle={x:32,y:5};
  paint(center.x,center.y,1);paint(speckle.x,speckle.y,1);
  for(let i=1;i<=7;i++){paint(center.x+i,center.y,2);paint(center.x,center.y+i,2);}
  if(connected)for(let i=0;i<=7;i++){paint(center.x+7,center.y+i,2);paint(center.x+i,center.y+7,2);}
  return {input:{width,height,data},center,speckle};
}
function transform(shape,kind) {
  const {width:w,height:h,data}=shape.input;
  const map=kind==='horizontal'?p=>({x:w-1-p.x,y:p.y}):kind==='vertical'?p=>({x:p.x,y:h-1-p.y}):kind==='transpose'?p=>({x:p.y,y:p.x}):p=>({...p});
  const next=new Uint8ClampedArray(data.length);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=map({x,y});next.set(data.subarray(4*(y*w+x),4*(y*w+x)+4),4*(p.y*w+p.x));}
  return {input:{width:w,height:h,data:next},center:map(shape.center),speckle:map(shape.speckle)};
}
const records=[];
for(const orientation of ['original','horizontal','vertical','transpose'])for(const colors of [0,3]) {
  const preserveDetails=true;
  const results=[];
  for(const connected of [false,true]) {
    const shape=transform(artwork(connected),orientation),result=createTracer().trace(shape.input,{colors,noise:0,minArea:6,preserveDetails,debug:true});
    const pixel=p=>result.stats.palette[result.debug.labels[p.y*shape.input.width+p.x]];
    assert.match(result.stats.validation,/^passed/);
    assert.equal(pixel(shape.speckle),'#ffffff','An isolated subminimum component still merges into its only neighboring paint');
    const retained=createTracer().trace(shape.input,{colors,noise:0,minArea:0,preserveDetails,debug:true});
    assert.equal(retained.stats.palette[retained.debug.labels[shape.center.y*shape.input.width+shape.center.x]],'#2574c9','Disabled area cleanup retains the source pixel');
    results.push({connected,center:pixel(shape.center),regions:result.stats.regions,fallbacks:[result.stats.fallbackChains,result.stats.sampleFallbackChains]});
  }
  const record={orientation,colors,preserveDetails,results};records.push(record);
  assert.equal(results[0].center,results[1].center,`A remote shade bridge cannot change the selected neighboring paint: ${JSON.stringify(record)}`);
  assert.equal(results[0].center,'#4a91da','Equal paint-contact support favors the substantially closer shade');
}
console.log(JSON.stringify({test:'cleanup recipient is independent of remote same-paint connectivity',passed:true,cases:records.length,records}));
