'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(process.env.TRACER_CORE||path.join(__dirname,'..','tracer.js'),'utf8');
const exposed=source.replace('return {trace};',
  'return {fitOpen,fitJunctionBranch,prepareJunctionTerminal,fitJunctionTerminal,transportJunctionTerminal,cubicSelfIntersects,flatten,reverse};');
assert.notEqual(source,exposed);
const api=Function(exposed+'\nreturn createTracer();')();
const p=(x,y)=>({x,y}),unit=(x,y)=>{const size=Math.hypot(x,y);return p(x/size,y/size);};
const failures=[];
let cases=0;
function test(name,check) {
  cases++;
  try {check();} catch(error) {failures.push(new Error(name,{cause:error}));}
}
function oriented(segments,start) {return start?segments:segments.slice().reverse().map(api.reverse);}
function chain(segments,samples) {
  return {a:{id:0,p:samples[0]},b:{id:1,p:samples.at(-1)},segments,samples,fitTolerance:.25,flatTolerance:.0125};
}

// Four source samples fit one simple cubic. A subpixel diagonal endpoint
// shift creates a loop, although the original/shifted curves fit their samples.
const points=[p(5,5),p(5.498,6.055),p(6.033,6.217),p(6.635,5)];
const ta=unit(.349,.937),tb=unit(-.199,.98);
const shifted=(point,dx)=>p(point.x+dx,point.y-dx);
for(const start of [true,false]) {
  const samples=start?points:points.slice().reverse();
  const tangents=start?[ta,tb]:[p(-tb.x,-tb.y),p(-ta.x,-ta.y)];
  const fitted=api.fitOpen(samples,.25,...tangents,false);
  assert.equal(fitted.length,1);assert.equal(fitted[0].type,'C');assert(!api.cubicSelfIntersects(fitted[0]));
  const c=chain(fitted,samples),endpoint=start?'a':'b',before=JSON.stringify(c);
  for(const dx of [0,-.118,.118])test(`transport at ${endpoint}, shift ${dx}`,()=>{
    const moved={...c[endpoint],p:shifted(c[endpoint].p,dx)};
    const trial=api.transportJunctionTerminal({c,start},moved);
    assert.equal(!!trial,dx!==.118);
    if(trial){assert.equal(trial[endpoint],moved);assert(!api.cubicSelfIntersects(trial.segments[0]));}
    assert.equal(JSON.stringify(c),before);
  });
  for(const [dx,both] of [[0,false],[-.118,false],[.118,false],[.118,true]])test(`branch at ${endpoint}, shift ${dx}, both ${both}`,()=>{
    const near=start?0:samples.length-1,far=samples.length-1-near,modified=samples.slice();
    const saved={[start?'junctionOriginalA':'junctionOriginalB']:samples[near]};
    modified[near]=shifted(samples[near],dx);
    if(both){saved[start?'junctionOriginalB':'junctionOriginalA']=samples[far];modified[far]=shifted(samples[far],dx);}
    const result=api.fitJunctionBranch(modified,saved,.25,...tangents,false);
    // Moving both handles and endpoints together restores simplicity.
    assert.equal(!!result,both||dx!==.118);
    if(result){assert(!api.cubicSelfIntersects(result[0]));assert.deepEqual([result[0].a,result[0].b],[modified[0],modified.at(-1)]);}
  });
}

// This horizontal cubic has a strictly positive derivative. The middle
// derivative control is negative but its square is below the endpoint product.
// A one-grid-unit change selects either side of the snapped suffix's fold.
const tick=1/65536;
for(const start of [true,false])for(const offset of [1,2])test(`split cubic at ${start?'start':'end'}, control ${offset}`,()=>{
  const a=p(5,5),b=p(21+5*tick,5),seg={type:'C',a,b,c1:b,c2:p(5+offset*tick,5)};
  const dx0=seg.c1.x-a.x,dx1=seg.c2.x-seg.c1.x,dx2=b.x-seg.c2.x;
  assert(dx1<0&&dx1*dx1<dx0*dx2);
  const samples=Array.from({length:34},(_,i)=>p(a.x+(b.x-a.x)*i/33,5));
  const c=chain(oriented([seg],start),start?samples:samples.reverse());
  const prepared=api.prepareJunctionTerminal(c,start,a);
  assert.equal(!!prepared,offset===2);
  if(prepared){const trial=api.fitJunctionTerminal(prepared,p(start?1:-1,0),.25);assert(trial);assert(trial.segments.every(s=>s.type!=='C'||!api.cubicSelfIntersects(s)));}
});

for(const start of [true,false])test(`repeated mixed-primitive terminal trials at ${start?'start':'end'}`,()=>{
  const canonical=[{type:'L',a:p(0,0),b:p(8,0)},
    {type:'C',a:p(8,0),c1:p(8,3),c2:p(20,4),b:p(20,0),smoothStart:true},
    {type:'A',a:p(20,0),b:p(28,0),cx:24,cy:3,rx:5,ry:5,start:Math.atan2(-3,-4),
      delta:Math.atan2(-3,4)-Math.atan2(-3,-4),angle:0,large:0,sweep:1}];
  const segments=oriented(canonical,start),samples=api.flatten(segments,.002);
  const near=Array.from({length:9},(_,i)=>p(i,0));
  if(start)samples.splice(0,2,...near);else samples.splice(-2,2,...near.reverse());
  const c=chain(segments,samples),prepared=api.prepareJunctionTerminal(c,start,p(0,0));
  assert(prepared);
  const suffix=oriented(oriented(segments,start).slice(1),start),before=JSON.stringify(c);
  let first;
  for(const [angle,move,valid] of [[Math.PI,0,false],[.05,0,true],[-Math.PI/2,0,false],[.1,.025,true],[.05,0,true]]) {
    const endpoint=start?'a':'b',node=move?{...c[endpoint],p:p(move,-move)}:c[endpoint];
    const attempt=move?{...prepared,c:{...c,[endpoint]:node},points:[node.p,...prepared.points.slice(1)]}:prepared;
    const sign=start?1:-1,tangent=p(sign*Math.cos(angle),sign*Math.sin(angle));
    const trial=api.fitJunctionTerminal(attempt,tangent,.25);
    assert.equal(!!trial,valid);
    if(!trial)continue;
    assert.deepEqual(start?trial.segments.slice(-suffix.length):trial.segments.slice(0,suffix.length),suffix);
    assert.deepEqual(trial.flat,api.flatten(trial.segments,.0125));
    assert.deepEqual(start?trial.flat[0]:trial.flat.at(-1),node.p);
    if(!move){if(first)assert.deepEqual(trial,first);else first=trial;}
  }
  assert.equal(JSON.stringify(c),before);
});

// A long retained suffix must work through preparation and final assembly.
// Eight lands exactly at a segment boundary, nine cuts inside the first line.
for(const first of [8,9])for(const start of [true,false])test(`150000 segments, first ${first}, start ${start}`,()=>{
  const n=150000,points=Array.from({length:n+1},(_,i)=>p(i?first+i-1:0,0));
  if(!start)points.reverse();
  const segments=points.slice(1).map((b,i)=>({type:'L',a:points[i],b}));
  const c=chain(segments,points),prepared=api.prepareJunctionTerminal(c,start,p(0,0));
  assert(prepared);assert.deepEqual(prepared.points.at(-1),p(8,0));
  const trial=api.fitJunctionTerminal(prepared,p(start?1:-1,0),.25);
  assert(trial);assert.equal(trial.segments.length,n+(first===9?1:0));
  assert.equal(trial.flat.length,trial.segments.length+1);
  assert.deepEqual(trial.flat[start?1:trial.flat.length-2],p(8,0));
  assert.deepEqual(start?trial.flat.at(-1):trial.flat[0],p(first+n-1,0));
});

if(failures.length)throw new AggregateError(failures,`${failures.length} terminal geometry checks failed`);
console.log(JSON.stringify({test:'junction terminal geometry and suffix assembly',passed:true,cases}));
