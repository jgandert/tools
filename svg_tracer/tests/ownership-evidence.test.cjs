'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const corePath = path.resolve(process.env.TRACER_CORE || path.join(__dirname, '..', 'tracer.js'));
const {createTracer} = require(corePath);
const core = fs.readFileSync(corePath, 'utf8');
const exposed = core.replace('return {trace};', 'return {trace,components,recoverAutoFragments,refineSourceOwnership};');
assert.notEqual(exposed, core, 'Expose existing ownership stages for isolated alpha and contact controls');
const stages = new Function(exposed + '\nreturn createTracer();')();
const gray = n => [n,n,n];
const white = (width,height) => ({width,height,data:new Uint8ClampedArray(width*height*4).fill(255)});
function put(image,x,y,rgb) {
  image.data.set(typeof rgb === 'number' ? gray(rgb) : rgb, 4*(y*image.width+x));
}
function rect(image,x0,y0,x1,y1,rgb) {
  for(let y=y0;y<y1;y++) for(let x=x0;x<x1;x++) put(image,x,y,rgb);
}
const row = (image,y,rgb,x0=11,x1=90) => rect(image,x0,y,x1,y+1,rgb);
function crowded() {
  const image=white(192,112);
  for(let y=4;y<80;y++) for(let x=112;x<187;x++) if((x+y)%2===0) put(image,x,y,0);
  rect(image,113,84,184,109,0);
  return image;
}
const swatch = (image,grayValue) => rect(image,6,5,80,35,grayValue);
const options = {colors:0,noise:5,minArea:2,preserveDetails:true,debug:true};
let publicCases=0, stageCases=0;
function trace(image,expectedMerges,extra={}) {
  const progress=[];
  const result=createTracer().trace(image,{...options,...extra},message=>progress.push(message));
  assert.match(result.stats.validation,/^passed/);
  assert.equal(result.stats.autoMergedFragments,expectedMerges);
  assert.equal(progress.includes('Resolving mixture-color fragments in Auto'),!extra.colors && extra.minArea!==0);
  publicCases++;
  return result;
}
function expectRow(result,width,y,expected,first=11,last=90) {
  for(let x=first;x<last;x++){
    const color=typeof expected==='function'?expected(x):expected;
    assert.equal(result.stats.palette[result.debug.labels[y*width+x]],color,'Paint at ('+x+', '+y+')');
  }
}

// The three-pixel tip witness cannot support the far end of this 79-pixel mark.
for(const left of [6,5]) {
  const image=crowded(); swatch(image,128); rect(image,left,48,left+3,51,0);
  for(let x=11;x<90;x++) put(image,x,49,128+(x%2?12:0));
  expectRow(trace(image,0),image.width,49,'#808080');
}
// A distant swatch must not change the recipient of the same source coverage.
for(const value of [121,139]) {
  const image=crowded(); swatch(image,value); row(image,49,130); row(image,50,0);
  const result=trace(image,1);
  assert.equal(result.stats.autoMergedPixels,79);
  expectRow(result,image.width,49,'#ffffff');
}
// The longer black/white segment fits the swatch but fails the original samples.
for(const blackY of [52,53]) {
  const image=crowded(), C=[130,126,128], A=[240,16,128], B=[16,240,128];
  rect(image,6,5,30,35,C); rect(image,32,5,55,35,A); rect(image,57,5,80,35,B);
  row(image,48,B); row(image,49,[139,117,128]); row(image,50,A); row(image,blackY,0);
  expectRow(trace(image,1),image.width,49,'#f01080');
}
// Two genuine dots must remain distinct, independent of how long the gap group is.
for(const length of [16,128]) for(const colors of [0,3]) {
  const image=white(156,48), C=[138,122,128];
  image.data[3]=254; // Exercise ordinary local decoding, outside the verified opaque three-paint model.
  rect(image,6,5,27,18,C); rect(image,31,5,58,18,0);
  row(image,30,128,11,11+length); row(image,31,0,11,11+length);
  put(image,14,30,C); put(image,23,30,C);
  const result=trace(image,0,{colors,minArea:0});
  expectRow(result,image.width,30,x=>x===14||x===23?'#8a7a80':'#ffffff',11,11+length);
  assert.notEqual(result.debug.componentIds[30*image.width+14],result.debug.componentIds[30*image.width+23]);
}
// Both possible simultaneous witnesses disappear in the first case. The one-sided
// cases retain a real recipient and must still merge the independently proved row.
for(const [blackY,whiteY,first,second,count] of [
  [44,51,'#5e5e5e','#a0a0a0',0],[43,51,'#5e5e5e','#5e5e5e',1],
  [44,52,'#a0a0a0','#a0a0a0',1],[43,52,'#5e5e5e','#a0a0a0',0],
]) {
  const image=crowded(), blue=[15,136,250];
  rect(image,6,5,30,35,94); rect(image,32,5,56,35,160); rect(image,58,5,82,35,blue);
  rect(image,5,38,96,59,blue); row(image,blackY,0); row(image,47,85); row(image,48,169); row(image,whiteY,255);
  const result=trace(image,count);
  expectRow(result,image.width,47,first); expectRow(result,image.width,48,second);
}
for(const tips of [0,1,2]) for(const representative of [127,128,129]) {
  const image=crowded(); swatch(image,representative);
  for(let x=11;x<90;x++) put(image,x,49,x>=90-tips?178:128);
  row(image,52,0);
  expectRow(trace(image,0),image.width,49,'#'+representative.toString(16).repeat(3));
}

// A tied black/white pair does not veto a different fully supported pair.
{
  const image=crowded();
  rect(image,6,5,30,35,119); rect(image,32,5,56,35,160);
  for(let x=11;x<89;x++) put(image,x,49,x%2?127:128);
  row(image,50,160,11,89); row(image,52,0,11,89);
  expectRow(trace(image,1),image.width,49,'#a0a0a0',11,89);
}

// Isolate the recovery evidence from palette learning and the 5,000-region trigger.
// Every input explicitly specifies both decoded ownership and original RGBA.
function decoded(width,height,colors,background) {
  const data=new Uint8ClampedArray(width*height*4), labels=new Int16Array(width*height);
  const palette=colors.map(rgb=>({rgb}));
  function paint(x,y,color,source=colors[color],alpha=255) {
    const p=y*width+x; labels[p]=color;
    data.set([...source,alpha],4*p);
    return p;
  }
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) paint(x,y,background);
  return {width,height,data,labels,palette,paint,mixtures:new Map()};
}
const basic=[gray(0),gray(255),gray(100)];
function recover(image,expected) {
  const {width,height,data,labels,palette,mixtures}=image;
  const before=stages.components(labels,width,height);
  const stats=stages.recoverAutoFragments(data,labels,before.ids,before.list,palette,width,height,5,mixtures);
  assert.deepEqual(stats,expected);
  if(stats.fragments) {
    const after=stages.components(labels,width,height);
    assert(before.list.length-after.list.length>=stats.fragments,'Every counted merge joined an existing four-connected recipient');
  }
  stageCases++;
}
const retained={pixels:0,fragments:0};
for(const diagonal of [true,false]) {
  const image=decoded(15,11,basic,0), p=image.paint(6,5,2,gray(180));
  image.paint(7,diagonal?4:5,1);
  const dependent=p-1, independent=p-2;
  const stable={paints:[{seed:independent,color:0}]};
  image.mixtures.set(p,{paints:[{seed:independent,color:0}]});
  image.mixtures.set(dependent,{paints:[{seed:p,color:2}]});
  image.mixtures.set(independent,stable);
  recover(image,diagonal?retained:{pixels:1,fragments:1});
  assert.equal(image.labels[p],diagonal?2:1);
  assert.equal(image.mixtures.has(p),diagonal);
  assert.equal(image.mixtures.has(dependent),diagonal);
  assert.equal(image.mixtures.get(independent),stable);
}
// Black on the other side of a wall cannot support the white merge. A nearby
// opening restores the same pair, while a distant opening leaves the seed unsupported.
for(const alpha of [0,128,254]) for(const gap of [-1,0,7]) {
  const image=decoded(18,13,basic,1), p=image.paint(6,5,2,gray(180));
  for(let y=0;y<image.height;y++){
    if(y!==gap) image.paint(8,y,alpha?1:-1,gray(255),alpha);
    image.paint(9,y,0);
  }
  recover(image,gap===7?{pixels:1,fragments:1}:retained);
  assert.equal(image.labels[p],gap===7?1:2);
}
// An otherwise opaque component cannot make use of a translucent endpoint; a
// component with a single translucent member must also remain whole.
for(const partialCandidate of [true,false]) {
  const image=decoded(18,13,basic,1), p=image.paint(6,5,2,gray(180));
  image.paint(6,6,2,gray(180),partialCandidate?254:255);
  image.paint(6,4,0,gray(0),partialCandidate?255:254);
  recover(image,retained);
  assert.equal(image.labels[p],2); assert.equal(image.labels[p+image.width],2);
}
for(const [samples,to] of [[[127,128],2],[[128,127],2],[[126,128],0],[[127,129],1]]) {
  const image=decoded(15,11,basic,1);
  const pixels=samples.map((v,i)=>image.paint(6+i,5,2,gray(v)));
  image.paint(6,6,0); image.paint(7,6,0);
  recover(image,to===2?retained:{pixels:2,fragments:1});
  for(const p of pixels) assert.equal(image.labels[p],to);
}
// The source-seeded extension is inclusive at twelve pixels. A required thirteenth
// pixel is outside the bound even though all source RGB still fits the same segment.
for(const length of [12,13]) {
  const image=decoded(22,11,basic,1), p=image.paint(3,5,0);
  for(let i=1;i<=length;i++) image.paint(3+i,5,2,gray(180));
  recover(image,length===12?{pixels:12,fragments:1}:retained);
  assert.equal(image.labels[p+length],length===12?1:2);
}
{
  const extended=Array.from({length:32},(_,i)=>[20+i,130,220]);
  extended[0]=gray(0); extended[2]=gray(100); extended[31]=gray(255);
  const image=decoded(15,11,extended,31), p=image.paint(6,5,2,gray(180));
  image.paint(6,6,0);
  recover(image,{pixels:1,fragments:1});
  assert.equal(image.labels[p],31,'The highest supported Auto paint bit survives every mask operation');
}

// Source correction uses eight-neighbor evidence independently of the Auto merge
// count. A diagonal recipient can be source-supported through an opaque cardinal
// neighbor, but both intervening cardinals cannot be translucent.
for(const mode of ['diagonal-open','diagonal-blocked','translucent-endpoint']) {
  const colors=[gray(0),gray(255),[138,122,128]], image=decoded(36,23,colors,1);
  for(let y=2;y<10;y++) for(let x=2;x<10;x++) image.paint(x,y,2);
  for(let y=2;y<10;y++) for(let x=16;x<24;x++) image.paint(x,y,0);
  const p=image.paint(9,15,2,gray(100));
  image.paint(10,16,0,gray(0),mode==='translucent-endpoint'?254:255);
  image.paint(10,15,1,gray(255),254);
  image.paint(9,16,1,gray(255),mode==='diagonal-blocked'?254:255);
  const {width,height,data,labels,palette,mixtures}=image, {ids,list}=stages.components(labels,width,height);
  const changes=stages.refineSourceOwnership(data,labels,ids,list,palette,width,height,5,mixtures);
  assert.equal(changes,mode==='diagonal-open'?1:0,mode);
  assert.equal(labels[p],mode==='diagonal-open'?0:2,mode);
  stageCases++;
}
console.log(JSON.stringify({test:'source evidence and stable fragment ownership',passed:true,publicCases,stageCases}));
