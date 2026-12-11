'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const corePath=process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js');
const source=fs.readFileSync(corePath,'utf8');
const exposed=source.replace('return {trace};','return {trace,prepare,quantize,removeSpeckles};');
assert.notEqual(exposed,source,'Expose the existing source stages without changing their implementations');
const {trace,prepare,quantize,removeSpeckles}=new Function(`${exposed}\nreturn createTracer();`)();

// Original three-paint source, including exact flat color swatches. A nearby
// two-pixel shade component supplies a valid coverage seed before area cleanup.
// One mixed background pixel refers to that seed but retains its own label.
// Independent pair and three-paint records have stable, large-region seeds.
function artwork() {
  const width=48,height=40,paints=[[255,255,255],[37,116,201],[74,145,218]];
  const data=new Uint8ClampedArray(width*height*4);
  const put=(x,y,rgb)=>data.set([...rgb,255],4*(y*width+x));
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)put(x,y,paints[0]);
  for(let y=22;y<height;y++)for(let x=12;x<width;x++)put(x,y,paints[1]);
  for(let y=2;y<9;y++)for(let x=2;x<9;x++)put(x,y,paints[2]);
  for(let y=2;y<9;y++)for(let x=10;x<17;x++)put(x,y,paints[1]);
  const mix=(x,y,weights)=>put(x,y,[0,1,2].map(c=>Math.round(weights.reduce((sum,w,i)=>sum+w*paints[i][c],0))));
  const sites={seed:{x:20,y:20},dependent:{x:21,y:21},changed:{x:20,y:21},ownChanged:{x:9,y:10},stableThree:{x:9,y:5},stablePair:{x:24,y:21}};
  put(sites.seed.x,sites.seed.y,paints[2]);
  mix(sites.dependent.x,sites.dependent.y,[.5,.3,.2]);
  mix(sites.changed.x,sites.changed.y,[.2,.2,.6]);
  mix(sites.ownChanged.x,sites.ownChanged.y,[.2,.6,.2]);
  mix(sites.stableThree.x,sites.stableThree.y,[.4,.3,.3]);
  mix(sites.stablePair.x,sites.stablePair.y,[.5,.5,0]);
  return {input:{width,height,data},sites};
}
function transform(shape,kind) {
  const {width:w,height:h,data}=shape.input;
  const transpose=kind==='transpose',width=transpose?h:w,height=transpose?w:h;
  const map=kind==='horizontal'?p=>({x:w-1-p.x,y:p.y}):kind==='vertical'?p=>({x:p.x,y:h-1-p.y}):transpose?p=>({x:p.y,y:p.x}):p=>({...p});
  const next=new Uint8ClampedArray(data.length);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=map({x,y});next.set(data.subarray(4*(y*w+x),4*(y*w+x)+4),4*(p.y*width+p.x));}
  return {input:{width,height,data:next},sites:Object.fromEntries(Object.entries(shape.sites).map(([key,p])=>[key,map(p)]))};
}
const records=[];
for(const orientation of ['original','horizontal','vertical','transpose'])for(const colors of [0,3]) {
  const shape=transform(artwork(),orientation),{width,height,data}=shape.input;
  const index=p=>p.y*width+p.x,sites=Object.fromEntries(Object.entries(shape.sites).map(([key,p])=>[key,index(p)]));
  const context=`${orientation}, colors=${colors}`;
  const {rgb,opaque,alpha}=prepare(data,width,height,0);
  const decoded=quantize(rgb,opaque,width,height,colors,0,true,alpha,null);
  const {labels,palette,mixtures}=decoded,oldLabels=labels.slice();
  const white=palette.findIndex(p=>p.hex==='#ffffff'),shade=palette.findIndex(p=>p.hex==='#4a91da');
  assert.equal(labels[sites.dependent],white,context);
  assert.equal(labels[sites.seed],shade,context);
  assert.equal(labels[sites.changed],shade,context);
  assert(mixtures.get(sites.dependent)?.paints.some(p=>p.color===shade&&p.seed===sites.seed),`${context}: the unchanged pixel depends on the removable seed`);
  assert.equal(mixtures.get(sites.changed)?.paints.length,3,context);
  assert.equal(mixtures.get(sites.ownChanged)?.paints.length,3,context);
  assert.equal(mixtures.get(sites.stableThree)?.paints.length,3,context);
  assert.equal(mixtures.get(sites.stablePair)?.paints.length,2,context);
  const stableThree=JSON.stringify(mixtures.get(sites.stableThree)),stablePair=JSON.stringify(mixtures.get(sites.stablePair));
  const ownChangedSeeds=mixtures.get(sites.ownChanged).paints.map(p=>p.seed);
  const beforeCount=[...mixtures.values()].filter(m=>m.paints.length===3).length;
  const {removed}=removeSpeckles(labels,width,height,6,palette,true,mixtures);
  assert(removed>0,context);
  assert.equal(labels[sites.dependent],oldLabels[sites.dependent],`${context}: dependent pixel keeps its original ownership`);
  assert.notEqual(labels[sites.seed],oldLabels[sites.seed],`${context}: cleanup recolors the supporting seed`);
  assert.notEqual(labels[sites.changed],oldLabels[sites.changed],`${context}: cleanup recolors the mixed pixel`);
  assert(!mixtures.has(sites.dependent),`${context}: discard a mixture whose seed paint was recolored`);
  assert(!mixtures.has(sites.changed),`${context}: discard a mixture at a recolored pixel`);
  assert.notEqual(labels[sites.ownChanged],oldLabels[sites.ownChanged],`${context}: cleanup recolors an independent mixture pixel`);
  for(const seed of ownChangedSeeds)assert.equal(labels[seed],oldLabels[seed],`${context}: that mixture's original seeds remain unchanged`);
  assert(!mixtures.has(sites.ownChanged),`${context}: pixel recoloring alone invalidates its record`);
  assert.equal(JSON.stringify(mixtures.get(sites.stableThree)),stableThree,`${context}: retain independent three-paint evidence`);
  assert.equal(JSON.stringify(mixtures.get(sites.stablePair)),stablePair,`${context}: retain independent pair evidence`);
  for(const mixture of mixtures.values())for(const paint of mixture.paints)assert.equal(labels[paint.seed],paint.color,`${context}: every retained seed still owns its recorded paint`);
  const afterCount=[...mixtures.values()].filter(m=>m.paints.length===3).length;
  assert(afterCount<beforeCount,context);
  const result=trace(shape.input,{colors,noise:0,minArea:6,debug:true});
  assert.equal(result.stats.threePaintPixels,afterCount,`${context}: report surviving three-paint records after cleanup`);
  assert.deepEqual(result.debug.labels,Array.from(labels),`${context}: the public trace uses the same cleaned ownership`);
  assert.match(result.stats.validation,/^passed/,context);
  assert.equal(result.stats.fallbackChains,0,context);
  assert.equal(result.stats.sampleFallbackChains,0,context);
  const unchanged=trace(shape.input,{colors,noise:0,minArea:0,debug:true});
  assert.equal(unchanged.stats.threePaintPixels,beforeCount,`${context}: disabled cleanup retains source records`);
  records.push({orientation,colors,beforeCount,afterCount,removed});
}
console.log(JSON.stringify({test:'cleanup invalidates changed mixture ownership',passed:true,cases:records.length,records}));
